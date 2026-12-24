import { randomUUID } from 'crypto';
import { getDatabase } from './index.js';
import { updateEntityTimestamp } from './entities.js';
import { assertStoredSinceBound } from './timestamps.js';

/**
 * `importance` is a per-observation multiplier on recall ranking
 * (`similarity * recallBoost * importance`, see `semanticSearchWithVector`).
 *
 * 1.0 is the NEUTRAL point, not the ceiling. Values below it de-prioritise;
 * values above it boost. The range used to stop at 1.0, which made the neutral
 * default the maximum and left the parameter unable to do the one thing its own
 * description promised — "use for facts that should always surface" — while
 * `onboard` told callers to pass 1.5-2.0 and had every such write rejected (D21).
 *
 * The ceiling is bounded rather than open: at 2.0 a maximally-boosted
 * observation outranks a neutral one only when its raw similarity is more than
 * half the neutral one's, so a boost reorders results without letting one
 * observation dominate every recall.
 *
 * Any change here is a client-visible contract change. The bounds are exported
 * so the zod schemas, the tool descriptions and the `onboard` prompts all read
 * the same numbers; `tests/importance-range.test.ts` pins the prompt text
 * against the bounds `tools/list` actually advertises.
 */
export const IMPORTANCE_MIN = 0;
export const IMPORTANCE_NEUTRAL = 1.0;
export const IMPORTANCE_MAX = 2;

export interface Observation {
  id: string;
  entity_id: string;
  content: string;
  source: string | null;
  kind: string | null;
  created_at: string;
  last_recalled_at: string | null;
  recall_count: number;
  importance: number;
}

export interface ObservationWithEntity extends Observation {
  entity_name: string;
  entity_type: string | null;
}

export function createObservation(
  entityId: string,
  content: string,
  source?: string,
  importance: number = IMPORTANCE_NEUTRAL,
  kind?: string
): Observation {
  const db = getDatabase();
  const id = randomUUID();

  db.prepare(`
    INSERT INTO observations (id, entity_id, content, source, importance, kind)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, entityId, content, source ?? null, importance, kind ?? null);

  updateEntityTimestamp(entityId);

  return db.prepare('SELECT * FROM observations WHERE id = ?').get(id) as Observation;
}

/**
 * Newest first. `created_at` has one-second resolution, so `rowid` breaks ties:
 * without it two rows written in the same second have no defined order, and
 * paging `context` by offset could skip one and repeat the other.
 */
export function getObservationsByEntity(entityId: string, limit = -1): Observation[] {
  const db = getDatabase();
  return db.prepare(`
    SELECT * FROM observations
    WHERE entity_id = ?
    ORDER BY created_at DESC, rowid DESC LIMIT ?
  `).all(entityId, limit) as Observation[];
}

export function countObservationsByEntity(entityId: string): number {
  const db = getDatabase();
  const row = db.prepare('SELECT COUNT(*) as count FROM observations WHERE entity_id = ?').get(entityId) as { count: number };
  return row.count;
}

export interface SearchOptions {
  query: string;
  limit?: number;
  type?: string;
  /**
   * Lower bound on `created_at`, **already normalized** to the stored UTC form
   * `YYYY-MM-DD HH:MM:SS` — the comparison below is lexicographic, so any other
   * spelling silently matches nothing (an ISO `T` sorts above every stored
   * row). Callers normalize via `normalizeSinceBound`. That precondition is
   * asserted, not merely documented: a violation throws rather than returning
   * the empty set (D15).
   */
  since?: string;
  kind?: string;
}

/** `%term%` with LIKE's own wildcards escaped, so `a_b` finds only `a_b`. */
function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, '\\$&')}%`;
}

export function searchObservations(options: SearchOptions, reading = readForQuery(options.query)): ObservationWithEntity[] {
  assertStoredSinceBound(options.since, 'searchObservations');

  const db = getDatabase();
  const limit = Math.min(options.limit ?? 10, 50);

  let sql = `
    SELECT
      o.*,
      e.name as entity_name,
      e.type as entity_type
    FROM observations o
    JOIN entities e ON o.entity_id = e.id
    WHERE (o.rowid IN (SELECT value FROM json_each(?)) OR e.name LIKE ? ESCAPE '\\')
  `;

  const params: (string | number)[] = [JSON.stringify(reading.whole), likePattern(reading.term)];

  if (options.type) {
    sql += ' AND e.type = ?';
    params.push(options.type);
  }

  if (options.since) {
    sql += ' AND o.created_at >= ?';
    params.push(options.since);
  }

  if (options.kind) {
    sql += ' AND o.kind = ?';
    params.push(options.kind);
  }

  sql += ' ORDER BY o.created_at DESC LIMIT ?';
  params.push(limit);

  return db.prepare(sql).all(...params) as ObservationWithEntity[];
}

/** The row that best represents one entity for a literal query. */
export interface LiteralMatch {
  id: string;
  entity_name: string;
  entity_type: string | null;
}
export interface NamedMatch extends LiteralMatch {
  /** Name and row together hold every word of the query. */
  complete: boolean;
}

const RARE_TERM_SHARE = 0.02;
/** On a small store 2% is less than one row; this many matches is always few. */
const RARE_TERM_MIN_ROWS = 10;

/**
 * Entities a query points at by containing it literally: one row each, best
 * first. Empty for a common word. "Cherny" in twenty rows is evidence;
 * "memory" in a thousand is not.
 *
 * An entity qualifies when its whole name is the query, when the query is rare
 * among names and in this one, or when it is rare in the text and in this
 * entity's. Names and text are judged apart, and BEFORE anything is ranked or
 * cut: a word in every name would otherwise hide the one note about it.
 *
 * Order: name matches (shortest name = closest to the query), then the share of
 * the text the query takes up, then recency. So the entity about a name comes
 * before a long log that mentions it once.
 */
export function findLiteralMatches(options: Omit<SearchOptions, 'limit'>, reading = readForQuery(options.query)): LiteralMatch[] {
  assertStoredSinceBound(options.since, 'findLiteralMatches');
  const query = options.query.trim();
  if (query === '') return [];

  // A phrase made only of words that many names share ("daily log") describes a
  // group. What is asked for then is the group, not a note that mentions it. A
  // number or a short code makes it specific again: "daily log hr".
  const words = wordsOf(query);
  if (words.length > 1 && words.length === partsOf(query).length && words.every(word => (reading.namesWith.get(word) ?? 0) > DISTINCTIVE_MAX_NAMES)) return [];

  const db = getDatabase();
  const pattern = likePattern(query);
  const isRare = (hits: number, total: number): number => (hits <= Math.max(RARE_TERM_MIN_ROWS, total * RARE_TERM_SHARE) ? 1 : 0);
  const names = db.prepare("SELECT COUNT(*) AS total, COALESCE(SUM(name LIKE ? ESCAPE '\\'), 0) AS hits FROM entities")
    .get(pattern) as { total: number; hits: number };

  let filters = '';
  const filterParams: string[] = [];
  if (options.type) {
    filters += ' AND e.type = ?';
    filterParams.push(options.type);
  }
  if (options.since) {
    filters += ' AND o.created_at >= ?';
    filterParams.push(options.since);
  }
  if (options.kind) {
    filters += ' AND o.kind = ?';
    filterParams.push(options.kind);
  }

  return db.prepare(`
    WITH matches AS (
      SELECT
        o.id, o.entity_id, o.created_at, o.rowid AS row_order, e.name AS entity_name, e.type AS entity_type,
        lower(e.name) = lower(@query) OR (@rareNames AND e.name LIKE @pattern ESCAPE '\\') AS by_name,
        (length(o.content) - length(replace(lower(o.content), lower(@query), ''))) * 1.0 / length(o.content) AS density
      FROM observations o
      JOIN entities e ON o.entity_id = e.id
      WHERE (
        lower(e.name) = lower(@query)
        OR (@rareNames AND e.name LIKE @pattern ESCAPE '\\')
        OR (@rareText AND o.rowid IN (SELECT value FROM json_each(@rows)))
      )${filters}
    ),
    ranked AS (
      SELECT *, ROW_NUMBER() OVER (
        PARTITION BY entity_id ORDER BY density DESC, created_at DESC, row_order DESC
      ) AS place
      FROM matches
    )
    SELECT id, entity_name, entity_type FROM ranked
    WHERE place = 1
    ORDER BY by_name DESC, CASE WHEN by_name THEN length(entity_name) END, density DESC, created_at DESC, row_order DESC
  `).all(...filterParams, {
    query,
    pattern,
    rows: JSON.stringify(reading.whole),
    rareNames: isRare(names.hits, names.total),
    rareText: isRare(reading.whole.length, reading.texts),
  }) as LiteralMatch[];
}

/** A word in more names than this describes a group of entities, not one. */
const DISTINCTIVE_MAX_NAMES = 5;
/** In a sentence, a word in a larger share of the texts than this is vocabulary, not a name. */
const DISTINCTIVE_TEXT_SHARE = 0.005;
/** On a small store a name that is worked on a lot is in more than that. */
const DISTINCTIVE_MIN_TEXTS = 25;
/** Up to this many words a query is a lookup, and how often the text has them does not matter. */
const LOOKUP_MAX_WORDS = 2;

/** Lower-cased parts of a name or text. Hyphen, underscore, colon and space all separate. */
function partsOf(text: string): string[] {
  return (text.normalize('NFC').match(/[\p{L}\p{N}]+/gu) ?? []).map(part => part.toLowerCase());
}

const isNumber = (part: string) => /^\p{N}+$/u.test(part);

/** The parts that can name something: three characters or more, and not a number. */
export function wordsOf(text: string): string[] {
  return partsOf(text).filter(part => part.length >= 3 && !isNumber(part));
}

/**
 * Entities a query names, best first: those with a distinctive word of the
 * query in their name, however the query is phrased. "where we started, Cherny
 * framework" names `notes:cherny-adoption-steps` through one word; the others
 * are in many names or all over the text and say nothing.
 *
 * Thresholds come from replaying real searches against real names (D33).
 * Replay again before moving them: at four times the text share, twice as many
 * answers change.
 *
 * Each comes with its row closest to the query: the one with the most
 * distinctive words, then most words, then newest. Order: how many distinctive
 * words name and row cover together, so for "Boris Cherny" the document about
 * Cherny that says Boris comes before another Boris; then shared numbers, so a
 * dated name finds its own date; then the name alone; then the shortest. An
 * entity whose whole name is the query comes first, distinctive or not.
 */
export function findNamedEntities(options: Omit<SearchOptions, 'limit' | 'type'>, reading = readForQuery(options.query)): NamedMatch[] {
  assertStoredSinceBound(options.since, 'findNamedEntities');
  const queryParts = partsOf(options.query);
  const wholeQuery = queryParts.join(' ');
  if (wholeQuery === '') return [];
  const asked = new Set(wordsOf(options.query));
  const askedNumbers = new Set(queryParts.filter(part => /\p{N}/u.test(part))); // 2026, q3, v2

  const db = getDatabase();
  const { entities, namesWith, distinctive } = reading;
  const weight = new Map(
    distinctive.map(word => [word, Math.round(1000 * Math.log(1 + entities.length / namesWith.get(word)!))])
  );
  // Whole numbers, so the same words add up to the same in any order and a tie is a tie.
  const weigh = (...sources: Array<Set<string>>) =>
    [...asked].reduce((sum, word) => sum + (sources.some(words => words.has(word)) ? weight.get(word) ?? 0 : 0), 0);

  let filters = '';
  const filterParams: string[] = [];
  if (options.since) {
    filters += ' AND created_at >= ?';
    filterParams.push(options.since);
  }
  if (options.kind) {
    filters += ' AND kind = ?';
    filterParams.push(options.kind);
  }
  const rowsOf = db.prepare(`SELECT id, content FROM observations WHERE entity_id = ?${filters} ORDER BY created_at DESC, rowid DESC`);

  const named = entities.flatMap(entity => {
    const isWhole = entity.parts.join(' ') === wholeQuery;
    const byName = isWhole ? Infinity : weigh(entity.words);
    if (byName === 0) return [];
    let best: { id: string; content: string; words: Set<string>; weight: number } | undefined;
    for (const row of rowsOf.iterate(entity.id, ...filterParams) as Iterable<{ id: string; content: string }>) {
      const words = new Set(wordsOf(row.content).filter(word => asked.has(word)));
      const candidate = { ...row, words, weight: weigh(words) };
      if (!best || candidate.weight > best.weight || (candidate.weight === best.weight && words.size > best.words.size)) best = candidate;
    }
    if (!best) return []; // nothing of it passes the filters
    const { id, words } = best;
    const has = new Set([...entity.parts, ...partsOf(best.content)]);
    return [{
      match: {
        id,
        entity_name: entity.name,
        entity_type: entity.type,
        complete: queryParts.every(part => has.has(part)), // short words and numbers too: "Phase 2" is not phase 1
      },
      covered: isWhole ? Infinity : weigh(entity.words, words),
      numbers: new Set(entity.parts.filter(part => askedNumbers.has(part))).size,
      byName,
    }];
  });
  const down = (a: number, b: number) => (a === b ? 0 : b - a); // Infinity - Infinity is NaN
  return named
    .sort((a, b) =>
      down(a.covered, b.covered) || down(a.numbers, b.numbers) || down(a.byName, b.byName) ||
      a.match.entity_name.length - b.match.entity_name.length)
    .map(({ match }) => match);
}

/** What one search needs to know about all names and all texts. */
export interface QueryReading {
  term: string;
  /** Rows whose text contains the whole query. */
  whole: number[];
  texts: number;
  entities: Array<{ id: string; name: string; type: string | null; parts: string[]; words: Set<string> }>;
  /** Per word of the query, how many names have it. */
  namesWith: Map<string, number>;
  /** Words of the query that can name something. */
  distinctive: string[];
}

/**
 * Reads every name, and every text once (twice when a name in the query has
 * no three plain letters in a row). Decrypting the text is what a search
 * pays for: on a store of 19 MB one pass is about 70 ms whatever is looked for,
 * and each step reading for itself added 190 ms to a search on the server.
 */
export function readForQuery(query: string): QueryReading {
  const db = getDatabase();
  const term = query.trim() || query;
  const queryParts = partsOf(query);
  const asked = new Set(wordsOf(query));

  const entities = (db.prepare(
    'SELECT id, name, type FROM entities e WHERE EXISTS (SELECT 1 FROM observations o WHERE o.entity_id = e.id)'
  ).all() as Array<{ id: string; name: string; type: string | null }>)
    .map(entity => ({ ...entity, parts: partsOf(entity.name), words: new Set(wordsOf(entity.name)) }));
  const namesWith = new Map<string, number>();
  for (const { words } of entities) {
    for (const word of words) if (asked.has(word)) namesWith.set(word, (namesWith.get(word) ?? 0) + 1);
  }
  const candidates = [...namesWith.keys()].filter(word => namesWith.get(word)! <= DISTINCTIVE_MAX_NAMES);

  const toCount = queryParts.length <= LOOKUP_MAX_WORDS ? [] : candidates;
  // LIKE folds A-Z only, so any other letter may be anything here ("l%mp%pumppu")
  // and the word itself is checked below. Without three plain letters in a row
  // that finds nearly every text, which is dearer than reading them all once.
  const viaLike = toCount.filter(word => /[a-z0-9]{3}/.test(word));
  const otherScripts = toCount.filter(word => !viaLike.includes(word));
  const patterns = [likePattern(term), ...viaLike.map(word => `%${word.replace(/[^a-z0-9]+/g, '%')}%`)];
  const columns = patterns.map((_, i) => `content LIKE ? ESCAPE '\\' AS m${i}`).join(', ');
  const rows = db.prepare(
    `SELECT * FROM (SELECT rowid AS row, ${columns} FROM observations) WHERE ${patterns.map((_, i) => `m${i}`).join(' OR ')}`
  ).all(...patterns) as Array<Record<string, number>>;
  const having = (i: number) => rows.filter(row => row[`m${i}`]).map(row => row.row);

  const { texts } = db.prepare('SELECT COUNT(*) AS texts FROM observations').get() as { texts: number };
  const most = Math.max(DISTINCTIVE_MIN_TEXTS, texts * DISTINCTIVE_TEXT_SHARE);
  const contentOf = db.prepare('SELECT content FROM observations WHERE rowid = ?').pluck();
  const asWord = (word: string) => new RegExp(`(?<![\\p{L}\\p{N}])${word}(?![\\p{L}\\p{N}])`, 'iu'); // letters and digits only, nothing to escape
  const common = new Set(viaLike.filter((word, i) => {
    const pattern = asWord(word);
    let count = 0;
    for (const row of having(1 + i)) if (pattern.test((contentOf.get(row) as string).normalize('NFC')) && ++count > most) return true;
    return false;
  }));
  if (otherScripts.length > 0) {
    let open = otherScripts.map(word => ({ word, pattern: asWord(word), count: 0 }));
    for (const content of db.prepare('SELECT content FROM observations').pluck().iterate() as Iterable<string>) {
      const text = content.normalize('NFC');
      for (const entry of open) if (entry.pattern.test(text) && ++entry.count > most) common.add(entry.word);
      open = open.filter(entry => !common.has(entry.word));
      if (open.length === 0) break;
    }
  }
  return { term, whole: having(0), texts, entities, namesWith, distinctive: candidates.filter(word => !common.has(word)) };
}

export function getObservationWithEntity(id: string): ObservationWithEntity | undefined {
  return getDatabase().prepare(`
    SELECT o.*, e.name AS entity_name, e.type AS entity_type
    FROM observations o JOIN entities e ON o.entity_id = e.id
    WHERE o.id = ?
  `).get(id) as ObservationWithEntity | undefined;
}

export function getObservationsByIds(ids: string[]): Observation[] {
  if (ids.length === 0) return [];
  const db = getDatabase();
  const placeholders = ids.map(() => '?').join(',');
  const rows = db.prepare(
    `SELECT * FROM observations WHERE id IN (${placeholders})`
  ).all(...ids) as Observation[];

  // Preserve requested order
  const byId = new Map(rows.map(r => [r.id, r]));
  return ids.map(id => byId.get(id)).filter((r): r is Observation => r !== undefined);
}

export function deleteObservationsByEntity(entityId: string): number {
  const db = getDatabase();
  const result = db.prepare('DELETE FROM observations WHERE entity_id = ?').run(entityId);
  return result.changes;
}

export function touchRecalledObservations(ids: string[]): void {
  if (ids.length === 0) return;
  const db = getDatabase();
  const placeholders = ids.map(() => '?').join(',');
  db.prepare(`
    UPDATE observations
    SET last_recalled_at = datetime('now'),
        recall_count = recall_count + 1
    WHERE id IN (${placeholders})
  `).run(...ids);
}

export function getObservationsByEntityAndKind(entityId: string, kind: string): Observation[] {
  const db = getDatabase();
  return db.prepare(`
    SELECT * FROM observations
    WHERE entity_id = ? AND kind = ?
    ORDER BY created_at DESC
  `).all(entityId, kind) as Observation[];
}

export function deleteObservation(id: string): boolean {
  const db = getDatabase();
  const result = db.prepare('DELETE FROM observations WHERE id = ?').run(id);
  return result.changes > 0;
}

export function moveObservationsToEntity(fromEntityId: string, toEntityId: string): number {
  const db = getDatabase();
  const result = db.prepare(
    'UPDATE observations SET entity_id = ? WHERE entity_id = ?'
  ).run(toEntityId, fromEntityId);
  updateEntityTimestamp(toEntityId);
  return result.changes;
}
