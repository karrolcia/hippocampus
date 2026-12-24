import { findEntityByName, searchEntities, getEntityVersion } from '../../db/entities.js';
import { countObservationsByEntity, findNamedEntities, getObservationsByEntity, type Observation } from '../../db/observations.js';
import { foldName } from '../../db/lookups.js';
import { getRelationshipsByEntity, getRelatedEntities } from '../../db/relationships.js';
import { semanticSearch } from '../../embeddings/embedder.js';
import { config, isAppendOnlyEntity } from '../../config.js';

export interface ContextInput {
  topic: string;
  depth?: number;
  /** Budget for the serialized response; 0 = no limit. Defaults to the config value. */
  maxChars?: number;
  /** Newest observations of the asked entity to skip. */
  offset?: number;
}

interface ContextObservation {
  content: string;
  source: string | null;
  remembered_at: string;
  kind: string | null;
  /** Present only when `content` is the start of a longer text. */
  cut?: true;
  full_chars?: number;
}

interface EntityContext {
  name: string;
  type: string | null;
  version_hash?: string | null;
  observation_count: number;
  observations: ContextObservation[];
}

/** Why a related entity is not here in full. null = it is. */
type Collapsed = 'append_only' | 'preview' | 'name_only' | null;

interface RelatedEntityContext extends EntityContext {
  collapsed: Collapsed;
}

interface RelationshipInfo {
  from: string;
  to: string;
  type: string;
}

/** How `topic` led to the entity. `name_contains` may be another entity than the one meant. */
type Matched = 'exact' | 'name_contains' | 'none';

export interface ContextResult {
  success: boolean;
  matched: Matched;
  /** Other names to try: nearest when nothing was opened, also containing `topic` when one of several was. */
  closest: string[];
  entity?: EntityContext;
  relationships: RelationshipInfo[];
  related_entities: RelatedEntityContext[];
  /** More of the asked entity, or neighbours not even named. Always present, so absence never reads as "you have everything". */
  truncated: boolean;
  offset: number;
  next_offset: number | null;
  omitted_observations: number;
  relationships_omitted: number;
  related_entities_omitted: number;
  message: string;
}

const MAX_CLOSEST = 5;
/** Kept free for the first observation, however short its cut has to be. */
const MIN_ANSWER_CHARS = 1_500;
/** Raw cosine under which a text is not worth suggesting. */
const SUGGEST_THRESHOLD = 0.2;
const PREVIEW_CHARS = 200;
/** More rows than this are not read to see whether they would fit in a preview. */
const SMALL_NEIGHBOUR_ROWS = 5;
/** Share of the budget held back so a long entity still shows what is around it. */
const SURROUNDINGS_SHARE = 0.25;

/** The exact text the tool returns. The budget is a promise about THIS string. */
export function serializeContext(result: ContextResult): string {
  return JSON.stringify(result, null, 2);
}

/** What one array item adds to `serializeContext`'s output at a given indent. */
function itemSize(item: unknown, indent: number): number {
  const text = JSON.stringify(item, null, 2);
  const lines = text.split('\n').length;
  return text.length + lines * indent + 2; // comma + newline
}

const OBSERVATION_INDENT = 6; // result > entity > observations > item
const LIST_INDENT = 4; // result > relationships | related_entities > item

/**
 * Names to suggest for a topic that is in no name: those sharing a distinctive
 * word with it, then those whose text is closest in meaning.
 *
 * By raw similarity, not by the ranking score (D21): the score also weighs how
 * often a memory is recalled, which says nothing about what the caller meant.
 * A failing search is deliberately not caught (D16). "No such name" would still
 * be true, but an empty list would read as "nothing comes near".
 */
async function closestNames(topic: string): Promise<string[]> {
  const byMeaning = await semanticSearch(topic, { limit: 50, orderBy: 'similarity', minSimilarity: SUGGEST_THRESHOLD });
  const names = [...findNamedEntities({ query: topic }), ...byMeaning].map(row => row.entity_name);
  return [...new Set(names)].slice(0, MAX_CLOSEST);
}

export async function context(input: ContextInput): Promise<ContextResult> {
  const depth = Math.min(Math.max(input.depth ?? 1, 0), 3);
  const offset = Math.max(input.offset ?? 0, 0);
  const maxChars = input.maxChars ?? config.contextMaxChars;

  // An entity is opened by its name, or by a part of its name, and by nothing
  // else (D36). Closest in meaning used to be opened too, from a cosine of 0.2
  // up and with the same "Found" as an exact name, so a name that does not exist
  // was answered with the whole of some other entity.
  let entity = findEntityByName(input.topic);
  let matched: Matched = 'exact';
  let closest: string[] = [];

  if (!entity) {
    const [first, ...others] = searchEntities(input.topic);
    if (first) {
      entity = first;
      if (foldName(first.name) !== foldName(input.topic)) {
        matched = 'name_contains';
        closest = others.slice(0, MAX_CLOSEST).map(other => other.name);
      }
    }
  }

  if (!entity) {
    closest = await closestNames(input.topic);
    return {
      success: false,
      matched: 'none',
      closest,
      relationships: [],
      related_entities: [],
      truncated: false,
      offset,
      next_offset: null,
      omitted_observations: 0,
      relationships_omitted: 0,
      related_entities_omitted: 0,
      message:
        `No entity found for topic "${input.topic}": it is not in any name. ` +
        (closest.length > 0
          ? 'Nothing was opened. closest lists the nearest names; call context on one of them, or use recall to search the text.'
          : 'Use recall to search the text.'),
    };
  }

  const all = getObservationsByEntity(entity.id);
  const result: ContextResult = {
    success: true,
    matched,
    closest,
    entity: {
      name: entity.name,
      type: entity.type,
      version_hash: getEntityVersion(entity.name)?.version_hash ?? null,
      observation_count: all.length,
      observations: [],
    },
    relationships: [],
    related_entities: [],
    truncated: false,
    offset,
    next_offset: null,
    omitted_observations: 0,
    relationships_omitted: 0,
    related_entities_omitted: 0,
    message: '',
  };

  const relationships: RelationshipInfo[] = getRelationshipsByEntity(entity.id).map(r => ({
    from: r.from_name,
    to: r.to_name,
    type: r.relation_type,
  }));

  // BFS to depth N. A log is reported but not walked through: it mentions
  // everything, so two entities joined only by a log are not related.
  const related = [...getRelatedEntities(entity.id, depth, { stopAt: isAppendOnlyEntity })].map(([id, info]) => ({
    id,
    entry: {
      name: info.name,
      type: info.type,
      observation_count: countObservationsByEntity(id),
      collapsed: null as Collapsed,
      observations: [] as ContextObservation[],
    },
  }));
  for (const { entry } of related) {
    if (isAppendOnlyEntity(entry.name)) entry.collapsed = 'append_only';
    else if (entry.observation_count > 0) entry.collapsed = 'name_only'; // until a preview fits; the longest label, so it is paid for
  }

  // Later pages carry observations only; the surroundings came with the first.
  const firstPage = offset === 0;
  const listed = firstPage ? relationships : [];
  const neighbours = firstPage ? related : [];

  // On the smallest budgets the names of others would take the place of the answer.
  while (maxChars !== 0 && result.closest.length > 0 &&
    maxChars - fixedSize(input.topic, result, all.length, relationships.length, related.length) < MIN_ANSWER_CHARS) result.closest.pop();

  let room = maxChars === 0 ? Infinity : maxChars - fixedSize(input.topic, result, all.length, relationships.length, related.length);

  // 1. The asked entity, newest first, contiguous from `offset`. Part of the
  //    room is held back, but only as much as the surroundings can use.
  const surroundings =
    listed.reduce((sum, r) => sum + itemSize(r, LIST_INDENT), 0) +
    neighbours.reduce((sum, n) => sum + itemSize(n.entry, LIST_INDENT), 0);
  const heldBack = room === Infinity ? 0 : Math.min(surroundings, Math.floor(room * SURROUNDINGS_SHARE));
  const shown = result.entity!.observations;
  let cut: ContextObservation | undefined;
  let wholeAt: number | undefined;
  for (const obs of all.slice(offset)) {
    const item = formatObs(obs);
    const size = itemSize(item, OBSERVATION_INDENT);
    // The first one may use the held-back part too: a memory that fits is not
    // cut to make room for what surrounds it.
    if (size <= (shown.length === 0 ? room : room - heldBack)) {
      shown.push(item);
      room -= size;
      continue;
    }
    // One observation bigger than the page: its start, marked, rather than an
    // empty page the caller cannot get past.
    if (shown.length === 0) {
      wholeAt = maxChars - room + size;
      cut = cutToFit(item, room - heldBack);
      shown.push(cut);
      room -= itemSize(cut, OBSERVATION_INDENT);
    }
    break;
  }
  const next = offset + shown.length;
  result.omitted_observations = Math.max(all.length - next, 0);
  result.next_offset = next < all.length ? next : null;

  // 2. Relationships, newest first. Under pressure they yield to the names of
  //    the neighbours, but never below half of what is left.
  const stubs = neighbours.reduce((sum, n) => sum + itemSize(n.entry, LIST_INDENT), 0);
  let relationshipRoom = room === Infinity ? Infinity : Math.max(Math.floor(room / 2), room - stubs);
  for (const relationship of listed) {
    const size = itemSize(relationship, LIST_INDENT);
    if (size > relationshipRoom) break;
    result.relationships.push(relationship);
    relationshipRoom -= size;
    room -= size;
  }

  // 3. Neighbours, nearest first and breadth before depth: every name, then a
  //    preview of each. They tell a reader where to go next, and are not filled
  //    in because there is room: on a real store that spent two thirds of the
  //    answer on text nobody had asked for. No limit means everything.
  const included: typeof neighbours = [];
  for (const neighbour of neighbours) {
    const size = itemSize(neighbour.entry, LIST_INDENT);
    if (size > room) break;
    included.push(neighbour);
    room -= size;
  }
  const replaceIfFits = (entry: RelatedEntityContext, candidate: Partial<RelatedEntityContext>): boolean => {
    const extra = itemSize({ ...entry, ...candidate }, LIST_INDENT) - itemSize(entry, LIST_INDENT);
    if (extra > room) return false;
    Object.assign(entry, candidate);
    room -= extra;
    return true;
  };
  for (const { id, entry } of included) {
    if (entry.collapsed !== 'name_only') continue;
    const small = maxChars === 0 || entry.observation_count <= SMALL_NEIGHBOUR_ROWS;
    const observations = getObservationsByEntity(id, small ? undefined : 1).map(formatObs);
    const whole = maxChars === 0 || (small && observations.reduce((sum, o) => sum + o.content.length, 0) <= PREVIEW_CHARS);
    if (whole && replaceIfFits(entry, { observations, collapsed: null })) continue;
    replaceIfFits(entry, { observations: [preview(observations[0])], collapsed: 'preview' });
  }
  result.related_entities = included.map(n => n.entry);

  result.relationships_omitted = listed.length - result.relationships.length;
  result.related_entities_omitted = neighbours.length - result.related_entities.length;
  result.truncated =
    cut !== undefined ||
    result.omitted_observations > 0 ||
    result.relationships_omitted > 0 ||
    result.related_entities_omitted > 0;
  result.message = buildMessage(input.topic, result, relationships.length, related.length, cut && { chars: cut.full_chars!, wholeAt: wholeAt! });
  return result;
}

/**
 * Everything that is not an array item, measured with the longest message this
 * result could produce, so the message can be written last without overrunning.
 */
function fixedSize(topic: string, empty: ContextResult, observations: number, relationships: number, related: number): number {
  const widest = 9_999_999_999;
  const worst: ContextResult = {
    ...empty,
    next_offset: widest,
    omitted_observations: widest,
    relationships_omitted: widest,
    related_entities_omitted: widest,
    related_entities: [],
  };
  worst.message = buildMessage(topic, worst, relationships, related, { chars: widest, wholeAt: widest }, { logs: widest, previews: widest, namesOnly: widest });
  // Three arrays gain a closing line of their own once they hold anything.
  return serializeContext(worst).length + 3 * (OBSERVATION_INDENT + 1);
}

function buildMessage(
  topic: string,
  result: ContextResult,
  relationships: number,
  related: number,
  cut: { chars: number; wholeAt: number } | undefined,
  collapsed = {
    logs: result.related_entities.filter(e => e.collapsed === 'append_only').length,
    previews: result.related_entities.filter(e => e.collapsed === 'preview').length,
    namesOnly: result.related_entities.filter(e => e.collapsed === 'name_only').length,
  }
): string {
  const { name, observation_count } = result.entity!;
  const parts = [
    (result.matched === 'exact' ? '' : `No entity is named "${topic}"; this is one whose name contains it${result.closest.length > 0 ? ', and closest lists others' : ''}. `) +
    `Found "${name}" with ${observation_count} observations, ${relationships} relationships, and ${related} related entities.`,
  ];
  if (cut !== undefined) {
    parts.push(
      `The first observation here is cut: it is ${cut.chars} chars in full. To read all of it, repeat this call with ` +
      `offset ${result.offset} and max_chars ${cut.wholeAt}.`
    );
  }
  if (result.next_offset !== null) {
    parts.push(`${result.omitted_observations} older observations omitted; continue with offset ${result.next_offset}.`);
  }
  if (result.offset > 0) {
    parts.push('Relationships and related entities are returned with offset 0 only.');
  } else {
    const left = result.relationships_omitted + result.related_entities_omitted;
    if (left > 0) {
      parts.push(
        `No room for ${result.relationships_omitted} relationships and ${result.related_entities_omitted} related entities; a larger max_chars shows more.`
      );
    }
    if (collapsed.previews > 0) {
      parts.push(`${collapsed.previews} related entities are previews; call context on a name to read it.`);
    }
    if (collapsed.namesOnly > 0) {
      parts.push(`${collapsed.namesOnly} related entities had no room for a preview.`);
    }
    if (collapsed.logs > 0) {
      parts.push(`${collapsed.logs} append-only logs are listed by name only.`);
    }
  }
  return parts.join(' ');
}

/** Longest start of `text` up to `length` that does not split a surrogate pair. */
function startOf(text: string, length: number): string {
  const last = text.charCodeAt(length - 1);
  const splitsPair = length < text.length && last >= 0xd800 && last <= 0xdbff;
  return text.slice(0, splitsPair ? length - 1 : length);
}

function cutObservation(obs: ContextObservation, length: number): ContextObservation {
  return { ...obs, content: startOf(obs.content, length), cut: true, full_chars: obs.content.length };
}

function cutToFit(obs: ContextObservation, room: number): ContextObservation {
  // Escaping makes serialized length unpredictable from content length, so
  // search for the cut rather than computing it.
  let low = 0;
  let high = obs.content.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (itemSize(cutObservation(obs, middle), OBSERVATION_INDENT) <= room) low = middle;
    else high = middle - 1;
  }
  return cutObservation(obs, low);
}

function preview(obs: ContextObservation): ContextObservation {
  return obs.content.length <= PREVIEW_CHARS ? obs : cutObservation(obs, PREVIEW_CHARS);
}

function formatObs(obs: Observation): ContextObservation {
  return {
    content: obs.content,
    source: obs.source,
    remembered_at: obs.created_at,
    kind: obs.kind ?? null,
  };
}
