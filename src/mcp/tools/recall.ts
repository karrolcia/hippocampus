import { z } from 'zod';
import { findLiteralMatches, findNamedEntities, getObservationWithEntity, readForQuery, searchObservations, touchRecalledObservations, type LiteralMatch, type QueryReading, type ObservationWithEntity } from '../../db/observations.js';
import { findEntityByName, getEntityVersion } from '../../db/entities.js';
import { getRelatedEntities } from '../../db/relationships.js';
import { generateEmbedding, semanticSearchWithVector, getEmbeddingsByEntity, semanticSearch, RECALL_BOOST_ALPHA, type SemanticSearchResult } from '../../embeddings/embedder.js';
import { cosineSimilarity } from '../../embeddings/similarity.js';
import { isAppendOnlyEntity } from '../../config.js';
import { normalizeSinceBound, parseStoredTimestamp, SINCE_CONTRACT_ERROR } from '../../db/timestamps.js';

export const recallSchema = z.object({
  query: z
    .string()
    .min(1, 'Query is required')
    .max(500, 'Query must be 500 characters or less'),
  limit: z.coerce.number().min(1).max(50).default(10),
  type: z.string().max(50).optional(),
  // No FORMAT validation here: `normalizeSinceBound` in recall() below is the
  // single arbiter of shape, and it accepts forms Zod's `.datetime()` rejects
  // (the space-separated stored form) while rejecting nothing it accepts. Two
  // validators disagreeing about a format is how the documented ISO spelling
  // ended up being the one that returned nothing. The `.max(64)` on the MCP
  // schema is not a second opinion about format — it is the input-length cap
  // every other string param carries, and a length cap cannot disagree.
  since: z.string().optional(),
  kind: z.string().min(1).max(50).optional(),
  spread: z.boolean().default(false),
  format: z.enum(['full', 'compact', 'wire', 'index']).default('full'),
});

export type RecallInput = z.infer<typeof recallSchema>;

/**
 * Raw-cosine floor for direct semantic hits. Exported so tests compute against
 * the real value instead of a copy: a test that mirrors a constant drifts with
 * it and reports nothing, which is what the first version of these guards did.
 */
export const SIMILARITY_THRESHOLD = 0.15;
/**
 * Damping applied to spreading-activation rows. Exported for the same reason.
 * It does two jobs — it is the rank penalty that keeps related memories below
 * directly-matched ones, and (because the threshold comparison is made on the
 * damped value) it is also their entry bar.
 */
export const SPREAD_DECAY = 0.5;
/** Most of `limit` that what the query names may take from other rows (one, at small limits). */
export const LITERAL_SHARE = 0.3;

interface MemoryResult {
  observation_id: string;
  entity: string;
  type: string | null;
  content: string;
  source: string | null;
  kind: string | null;
  remembered_at: string;
  /**
   * RAW cosine against the query, on EVERY path that computes one — the direct
   * semantic search and the spreading-activation walk alike. It used to mean
   * two different things in one response (D22): the direct path reported raw
   * cosine while the spread path reported `sim * recallBoost * importance *
   * SPREAD_DECAY` in the same field, so two rows of a single `spread: true`
   * result were not comparable and the composite could exceed 1, which no
   * cosine can. Ranking is done on a separate internal key — the pattern the
   * direct search has always used internally, though as of D22 that function
   * RETURNS its composite as `rank_score` rather than stripping it, because
   * this file needs it to merge two differently-scored sets. Keeping the
   * composite off the wire is therefore this file's job now, not the search's.
   *
   * Absent on keyword-fallback rows, where no vector comparison happened. That
   * is the absence of a similarity, not a third meaning of one.
   */
  similarity?: number;
  stale?: boolean;
  version_hash?: string | null;
}

/**
 * A `MemoryResult` plus the key the merged set is ordered by — never returned.
 * Stripped before the response is built. Note this is the LAST such barrier:
 * `semanticSearchWithVector` used to strip its own composite at its exit and
 * stopped when D22 needed to read it, so a future caller of that function is
 * responsible for its own stripping. `rank_score` is named so a leak reads as
 * a ranking detail rather than as a similarity, which is the least this can do.
 *
 * The scale is shared across every source so the merge is meaningful: the
 * direct path contributes the search's own `rank_score`, the spread path the
 * same composite damped by `SPREAD_DECAY`, and keyword rows a literal 0 (no
 * vector was compared, so there is no score — they sort last, which is where
 * the pre-D22 `?? 0` put them too, but now by statement rather than by the
 * default value of a field whose meaning changed).
 */
type ScoredMemory = MemoryResult & { rank: number };

/**
 * `degraded` is present on EVERY recall response, `false` on the healthy path,
 * for the same reason `remember` carries `replaced: false` (D10): a field that
 * only appears when something went wrong cannot be distinguished from an older
 * server that never had the field. Absence must not be the all-clear signal —
 * that is precisely how an empty `near_matches` came to mean "nothing was
 * destroyed" when it meant the opposite.
 */
interface DegradationFlags {
  degraded: boolean;
  /** Error class + message only. Never the query, the content, or a vector. */
  degraded_reason?: string;
}

export interface RecallResult extends DegradationFlags {
  success: boolean;
  count: number;
  memories: MemoryResult[];
}

export interface RecallCompactResult extends DegradationFlags {
  success: boolean;
  count: number;
  text: string;
}

export interface RecallIndexResult extends DegradationFlags {
  success: boolean;
  count: number;
  entity_count: number;
  text: string;
}

/** Cap on the error text echoed back; a driver error can be arbitrarily long. */
const MAX_DEGRADED_REASON_CHARS = 300;

/**
 * Error class + message, truncated. Deliberately never interpolates the query
 * or any observation content: this string is both returned to the caller and
 * written to the server log, and the log is the side that must never carry
 * memory content (SECURITY.md / CLAUDE.md security rules).
 */
function describeEmbeddingFailure(err: unknown): string {
  if (!(err instanceof Error)) return 'unknown error';
  const name = err.name || 'Error';
  const detail = err.message ? `${name}: ${err.message}` : name;
  return detail.length > MAX_DEGRADED_REASON_CHARS
    ? `${detail.slice(0, MAX_DEGRADED_REASON_CHARS)}…`
    : detail;
}

// A degraded answer is also announced INSIDE the text formats, not only in the
// sibling JSON field. `compact`, `wire` and `index` exist to be read as text,
// and a caller reading `text` while the disclosure sits in a field it never
// looks at is the same miss the field was added to close. Added only when
// degraded, so the healthy output of every format is byte-identical to before.
const DEGRADED_NOTICE_WIRE = '#DEGRADED semantic search unavailable — keyword-only results, may be incomplete';
const DEGRADED_NOTICE_COMPACT = '**DEGRADED** — semantic search unavailable; these are keyword-only matches and may be incomplete.';

/** What the caller of the tool cannot read from every format: entities in order of the answer, and the highest raw cosine. */
export interface RecallAnswer {
  entities: string[];
  bestSimilarity?: number;
}

export async function recall(input: RecallInput, onAnswer?: (answer: RecallAnswer) => void): Promise<RecallResult | RecallCompactResult | RecallIndexResult> {
  // Normalize once, here, and feed both search paths from the same variable:
  // the semantic and keyword halves compare `created_at >= ?` independently, so
  // a bound normalized in only one of them would return half an answer. Throws
  // on an unparseable value rather than filtering everything out (D13).
  const since = input.since === undefined ? undefined : normalizeSinceBound(input.since);

  const searchOpts = {
    limit: input.limit,
    type: input.type,
    since,
    kind: input.kind,
    // The raw-similarity floor is pushed INTO the search so it applies before
    // the sort-and-slice, rather than being applied to the rows that come back
    // (D22). The search ranks by the boosted composite, so a row whose raw
    // cosine is under this floor could out-rank a qualifying one, take one of
    // the `limit` slots, and then be dropped by the filter below — `limit: 5`
    // answering with 4 while a fifth qualifying row sat in the database, with
    // nothing in the response to say so. Reachable on `recallBoost` alone, at
    // the recall count of 100 CLAUDE.md uses as its own worked example.
    minSimilarity: SIMILARITY_THRESHOLD,
  };

  let semanticResults: SemanticSearchResult[];
  let queryVector: Float32Array | null = null;
  let degradedReason: string | undefined;

  if (input.spread) {
    // Generate embedding once, reuse for base search + spreading.
    //
    // This branch deliberately does NOT take the keyword fallback below, and the
    // asymmetry is the decision rather than an oversight (D16). The shared rule is
    // that an embedding failure is always DISCLOSED; what differs is what can
    // honestly be returned instead. Without a query vector there is no dampened
    // relationship scoring at all, so keyword-only results are not a degraded
    // spread — they are a different operation, silently substituted for the one
    // that was explicitly asked for. Narrowing `spread: true` into `spread: false`
    // under a flag is the same fail-toward-fewer-results this entry exists to
    // remove. No recoverable answer, so: loud.
    queryVector = await generateEmbedding(input.query);
    semanticResults = semanticSearchWithVector(queryVector, searchOpts);
  } else {
    // Semantic search is the PRIMARY leg here; keyword LIKE is the fallback. A
    // swallowed failure therefore returns a real but badly incomplete answer
    // wearing a complete answer's shape — `success: true` and a smaller result
    // set, with nothing to distinguish it from the memory simply holding less.
    // The fallback is worth keeping (a read-only caller still gets its keyword
    // hits while the embedder is down), but only on the condition that it says
    // so — see the empty-degraded check after the merge for the one case where
    // saying so is not enough.
    //
    // A `since` contract violation is NOT a degradation and keeps its rethrow
    // (D15). The distinction is whose fault the thin answer is: the bound is
    // the caller's QUESTION, and answering a malformed question with a flagged
    // partial answer is the silent-empty failure that assert exists to prevent,
    // reintroduced by the error handling wrapped around it. An embedder failure
    // is the server's MACHINERY, where a keyword-only answer is honest as long
    // as it says so. The rethrow first is also what lets the flag below mean
    // something precise: everything that reaches `degradedReason` is an
    // embedding-side failure, which is exactly what `degraded` claims.
    try {
      semanticResults = await semanticSearch(input.query, searchOpts);
    } catch (err) {
      if ((err as Error | undefined)?.name === SINCE_CONTRACT_ERROR) throw err;
      semanticResults = [];
      degradedReason = describeEmbeddingFailure(err);
      // The app logs almost nothing per-request (request diagnostics live in
      // Caddy's journal), so this line is the only server-side trace that the
      // primary search leg is down. Error class and message only.
      console.error(`recall: semantic search unavailable, falling back to keyword-only — ${degradedReason}`);
    }
  }

  const reading = readForQuery(input.query);
  const keywordResults = searchObservations({
    query: input.query,
    limit: input.limit,
    type: input.type,
    since,
    kind: input.kind,
  }, reading);

  // Merge and deduplicate by observation ID
  const seen = new Set<string>();
  const memories: ScoredMemory[] = [];

  // Semantic results first (primary). The threshold is now enforced inside the
  // search (`minSimilarity` above), so this filter is a redundant guard rather
  // than the mechanism — kept deliberately, so "no DIRECT row is returned below
  // the floor" holds here whatever a future caller passes or a future search
  // does, instead of resting on an argument two modules away.
  //
  // Scoped to direct rows on purpose. A spread row is admitted on its DAMPED
  // score, so once `similarity` became the raw cosine a spread row can report a
  // value under this floor (D22, and pinned in tests/recall-scoring.test.ts).
  // That is the same set of rows spreading has always returned — the inclusion
  // rule did not move — but the number shown for them did, and the two floors
  // are no longer commensurable. Do not "restore" the invariant across both
  // paths without deciding what `spread: true` should return.
  for (const r of semanticResults) {
    if (r.similarity < SIMILARITY_THRESHOLD) continue;
    if (!seen.has(r.observation_id)) {
      seen.add(r.observation_id);
      memories.push({
        observation_id: r.observation_id,
        entity: r.entity_name,
        type: r.entity_type,
        content: r.content,
        source: r.source,
        kind: r.kind,
        remembered_at: r.created_at,
        similarity: Math.round(r.similarity * 1000) / 1000,
        // The search's own composite, carried through unrounded. The spread
        // re-sort below used to order these rows by raw cosine, silently
        // discarding the boost the search had just ranked them by — so a
        // heavily-recalled row was promoted by the search and demoted again by
        // its caller, and only when `spread: true` (D22).
        rank: r.rank_score,
      });
    }
  }

  // Keyword results as fallback. Rank 0: no vector was compared, so there is no
  // score to place them by, and last is the honest position for a row that
  // matched on a LIKE.
  for (const obs of keywordResults) {
    if (!seen.has(obs.id)) {
      seen.add(obs.id);
      memories.push({ ...formatObservation(obs), rank: 0 });
    }
  }

  // An empty degraded answer is the one cell the flag cannot rescue. Everything
  // downstream of this — every scheduled sweep, every briefing — reads
  // `success: true, count: 0` as "the memory holds nothing about this", and that
  // reading is indistinguishable from the truth here, which is that half the
  // search never ran. D13 settled the disposal for exactly this shape: a bound
  // that could not be resolved throws rather than answering with an empty set,
  // "because returning nothing is indistinguishable from nothing was stored".
  // Same argument, same answer. Thrown before any side effect — nothing reaches
  // `touchRecalledObservations` on this path anyway, since the throw's own
  // condition empties the result set that guards it, but keeping the throw ahead
  // of it is what makes that invariant hold by construction rather than by two
  // conditions happening to agree.
  if (degradedReason !== undefined && memories.length === 0) {
    throw new Error(
      'Semantic search failed and the keyword fallback matched nothing. An empty result here ' +
      'would be indistinguishable from an empty memory, so this is an error rather than a result. ' +
      `Cause: ${degradedReason}`
    );
  }

  // Spreading activation: follow relationships 1 hop from matched entities
  if (input.spread && queryVector) {
    const matchedEntityNames = new Set(memories.map(m => m.entity));

    // `since` has to gate these too. Spreading walks relationships and reads
    // embeddings directly, so it never passes through either SQL statement and
    // the bound applied there does not reach it. The consequence is worse than
    // extra rows: the re-sort below is followed by a slice to `limit`, so
    // damped out-of-window results can DISPLACE the in-window rows that were
    // actually asked for — a filtered query returning a full-looking answer
    // containing nothing new. Same fail-toward-absence family as the bound
    // itself (D13), in a shape that looks healthier than an empty result.
    //
    // Compared as instants rather than strings. `created_at` is TEXT with no
    // format constraint — every write path in src goes through the schema
    // default, but test fixtures backdate it with `toISOString()`, so ISO
    // values do occur in the column — and a lexicographic `>=` over a mixed
    // column is the exact trap D13 removed. The two SQL legs cannot do this
    // (comparing instants there would cost `idx_observations_created`); in
    // memory it is free.
    const sinceMs = since === undefined ? undefined : parseStoredTimestamp(since);

    for (const entityName of matchedEntityNames) {
      const entity = findEntityByName(entityName);
      if (!entity) continue;

      const related = getRelatedEntities(entity.id, 1);
      for (const [relatedId] of related) {
        const vectors = getEmbeddingsByEntity(relatedId);
        for (const v of vectors) {
          if (seen.has(v.observation_id)) continue;
          // Apply kind filter if set
          if (input.kind && v.kind !== input.kind) continue;
          // `type` is deliberately NOT applied here — spreading exists to reach
          // related entities, which are usually of a different type (a person's
          // projects), so filtering it would make `spread` + `type` inert. Pinned
          // by "spread: true includes related entity observations across type
          // boundary" in tests/new-features.test.ts. `since` is the opposite
          // case and is enforced below: "what landed since X" means the same
          // thing whichever entity it came from, and a temporal bound crossed
          // by accident is how this whole entry started.
          // Drop only what is provably before the bound: an unparseable
          // timestamp is included and stays visible, rather than being dropped
          // where nobody would ever see it go.
          if (sinceMs !== undefined && parseStoredTimestamp(v.created_at) < sinceMs) continue;

          const sim = cosineSimilarity(queryVector, v.vector);
          const recallBoost = 1 + RECALL_BOOST_ALPHA * Math.log(1 + (v.recall_count ?? 0));
          const importance = v.importance ?? 1.0;
          const score = sim * recallBoost * importance * SPREAD_DECAY;

          // The INCLUSION bar stays on the damped score, unchanged (D22).
          // `SPREAD_DECAY` does two jobs here — a rank penalty, and an entry bar
          // — and only the first is what this change is about. Comparing raw
          // `sim` to the threshold instead would admit a whole class of spread
          // rows that are currently excluded, which is a decision about what
          // `spread: true` returns, not about what a number in the response
          // means. Left for whoever wants to make it deliberately.
          //
          // Note the bar is NOT simply "twice the direct floor". In raw-cosine
          // terms it is `SIMILARITY_THRESHOLD / (SPREAD_DECAY * recallBoost *
          // importance)` — double only for an unboosted row at neutral
          // importance, and LOWER than the direct floor once the multipliers
          // grow. So a frequently-recalled spread row can be returned with a
          // reported similarity under the direct floor.
          if (score >= SIMILARITY_THRESHOLD) {
            seen.add(v.observation_id);
            memories.push({
              observation_id: v.observation_id,
              entity: v.entity_name,
              type: v.entity_type,
              content: v.content,
              source: v.source,
              kind: v.kind,
              remembered_at: v.created_at,
              // Raw cosine, as on the direct path. This is the field that used
              // to carry `score` — a composite, in the same key a sibling row
              // filled with a plain cosine, and one that passes 1.0 outright
              // once the multipliers do their job.
              similarity: Math.round(sim * 1000) / 1000,
              // ...while the damped composite keeps doing the ranking, so the
              // decay still holds spread hits below direct ones. It just does
              // it where a caller cannot mistake it for a similarity.
              rank: score,
            });
          }
        }
      }
    }

    // Re-sort the merged set on the shared rank scale — the search's composite
    // for direct hits, the same composite damped by SPREAD_DECAY for spread
    // hits, 0 for keyword rows. Sorting on `similarity` here (raw cosine) would
    // throw away both the boost the direct rows were ranked by and the damping
    // that is the whole point of the decay.
    memories.sort((a, b) => b.rank - a.rank);
  }

  const selected = keepLiteralMatches(memories, { ...input, since }, reading);

  // Reconsolidation hints: flag observations that may need updating
  const STALE_AGE_DAYS = 30;
  const now = Date.now();
  const entityUpdateCache = new Map<string, string>(); // entity name → updated_at

  for (const m of selected) {
    // Append-only entities are never stale (D12). The flag means "this may need
    // updating", and `update` is create-new + delete-old — so on a log entity it
    // invites destroying a dated record. Worse, it fires on ALL of them: the
    // condition is "older than 30 days AND the entity has newer information
    // since", and an active log always has newer information since. Measured on
    // prod before the fix: 5 of 5 recalled log observations flagged stale. An old
    // log entry is not out of date; it is the entry for that date.
    if (isAppendOnlyEntity(m.entity)) continue;

    const createdAt = parseStoredTimestamp(m.remembered_at);
    const ageDays = (now - createdAt) / (1000 * 60 * 60 * 24);
    if (ageDays <= STALE_AGE_DAYS) continue;

    // Look up entity updated_at (cached per entity name)
    let updatedAt = entityUpdateCache.get(m.entity);
    if (updatedAt === undefined) {
      const entity = findEntityByName(m.entity);
      updatedAt = entity?.updated_at ?? '';
      entityUpdateCache.set(m.entity, updatedAt);
    }

    if (updatedAt && parseStoredTimestamp(updatedAt) > createdAt) {
      m.stale = true;
    }
  }

  // Inject version_hash per entity (cached)
  const versionCache = new Map<string, string | null>();
  for (const m of selected) {
    if (!versionCache.has(m.entity)) {
      const version = getEntityVersion(m.entity);
      versionCache.set(m.entity, version?.version_hash ?? null);
    }
    m.version_hash = versionCache.get(m.entity) ?? null;
  }

  // Strip the internal rank key here, once, so every return path below is
  // handed the wire shape and none of them can leak it. A single exit for the
  // same reason the search used to have one — and it is the only one left,
  // since D22 made the search return its composite instead of stripping it.
  const limited: MemoryResult[] = selected.map(({ rank, ...rest }) => rest);

  const similarities = limited.flatMap(m => m.similarity ?? []);
  onAnswer?.({
    entities: [...new Set(limited.map(m => m.entity))],
    bestSimilarity: similarities.length > 0 ? Math.max(...similarities) : undefined,
  });

  // Track access for recall-frequency analysis
  if (limited.length > 0) {
    touchRecalledObservations(limited.map(m => m.observation_id));
  }

  const degradation: DegradationFlags = degradedReason === undefined
    ? { degraded: false }
    : { degraded: true, degraded_reason: degradedReason };

  if (input.format === 'compact') {
    return {
      success: true,
      count: limited.length,
      text: prependNotice(formatCompact(limited), DEGRADED_NOTICE_COMPACT, degradedReason),
      ...degradation,
    };
  }

  if (input.format === 'wire') {
    return {
      success: true,
      count: limited.length,
      text: prependNotice(formatWire(limited), DEGRADED_NOTICE_WIRE, degradedReason),
      ...degradation,
    };
  }

  if (input.format === 'index') {
    const index = formatIndex(limited);
    return {
      ...index,
      text: prependNotice(index.text, DEGRADED_NOTICE_WIRE, degradedReason),
      ...degradation,
    };
  }

  return {
    success: true,
    count: limited.length,
    memories: limited,
    ...degradation,
  };
}

/**
 * Cuts the ordered rows to `limit` without losing what the query names.
 *
 * Semantic search nearly always finds `limit` rows above its floor, so keyword
 * rows, which sort after it, were cut on every busy store: `recall("Boris
 * Cherny")` at limit 50 left out the entity named after Cherny (D33).
 *
 * Two ways to be named. A distinctive word of the query is in an entity's name:
 * then any row of that entity answers. Or a row contains the whole query, and
 * that is rare: then only such a row does. An entity whose name and text have
 * every word comes first, then rows with the whole query, then entities that
 * share only part of it: another Anna does not outrank the note on Anna Virtanen.
 *
 * A row that answers the name often sits last among the scored ones, exactly
 * where room would be made, so places come in this order: rows that do not
 * answer it, lowest first; second rows of an entity that does; and last, an
 * entity the query names less well than the one coming in.
 * The first row is never given up. Places still empty are used before any of
 * this, since a phrase can name an entity that no search leg found.
 */
function keepLiteralMatches(ordered: ScoredMemory[], input: RecallInput, reading: QueryReading): ScoredMemory[] {
  const answer = ordered.slice(0, input.limit);

  // Ranked without the type filter, the one that spreading ignores: its rows
  // must be weighed too rather than taken for unrelated.
  const named = findNamedEntities(input, reading);
  const names = new Set(named.map(match => match.entity_name));
  const matches: LiteralMatch[] = [
    ...named.filter(match => match.complete),
    ...findLiteralMatches({ ...input, type: undefined }, reading).filter(match => !names.has(match.entity_name)),
    ...named.filter(match => !match.complete),
  ];
  // Folds A-Z only, as SQLite does: both must agree on what contains the query.
  const fold = (text: string) => text.replace(/[A-Z]+/g, letters => letters.toLowerCase());
  const needle = fold(input.query.trim());
  const carries = (row: ScoredMemory) =>
    names.has(row.entity) || fold(row.entity).includes(needle) || fold(row.content).includes(needle);

  const carriers = answer.filter(carries);
  const present = new Set(carriers.map(row => row.entity));
  const empty = input.limit - answer.length;
  const missing = matches
    .filter(match => !input.type || match.entity_type === input.type)
    // By id as well: text SQLite had to repair can match there and not here.
    .filter(match => !present.has(match.entity_name) && !answer.some(row => row.observation_id === match.id))
    .slice(0, empty + Math.max(1, Math.floor(input.limit * LITERAL_SHARE)));
  if (missing.length === 0) return answer;

  const placeOf = new Map(matches.map((match, place) => [match.entity_name, place]));
  const best = new Map<string, ScoredMemory>();
  for (const row of carriers) {
    const place = placeOf.get(row.entity);
    if (place === undefined) continue; // carries it only where it is too common to count
    // The row that earned the place, if it is here: with a word common in names,
    // every row of the entity carries it, and only that one says anything about it.
    if (!best.has(row.entity) || row.observation_id === matches[place].id) best.set(row.entity, row);
  }

  const fromTheEnd = answer.slice(1).reverse();
  const free = [
    ...fromTheEnd.filter(row => !carries(row)),
    ...fromTheEnd.filter(row => carries(row) && best.get(row.entity) !== row),
  ];
  const weakestFirst = [...best.values()].filter(row => row !== answer[0]).sort((x, y) => placeOf.get(y.entity)! - placeOf.get(x.entity)!);

  const chosen = new Set(answer);
  const added: ScoredMemory[] = [];
  for (const match of missing) {
    const full = chosen.size >= input.limit;
    let out = full ? free.shift() : undefined;
    if (full && !out && weakestFirst.length > 0 && placeOf.get(weakestFirst[0].entity)! > placeOf.get(match.entity_name)!) {
      out = weakestFirst.shift();
    }
    if (full && !out) break; // matches come best first, so no later one does better

    // Spreading can push a scored row past the cut. It comes back as itself,
    // with its similarity; only a row no leg found is read from the store.
    let row = ordered.find(r => r.observation_id === match.id);
    if (!row) {
      const obs = getObservationWithEntity(match.id);
      if (!obs) continue;
      row = { ...formatObservation(obs), rank: 0 };
    }
    if (out) chosen.delete(out);
    chosen.add(row);
    added.push(row);
  }

  const unscored = (row: ScoredMemory) => row.similarity === undefined;
  return [
    ...ordered.filter(row => !unscored(row) && chosen.has(row)),
    ...added.filter(unscored),
    ...answer.filter(row => unscored(row) && chosen.has(row)),
  ];
}

function prependNotice(text: string, notice: string, degradedReason: string | undefined): string {
  if (degradedReason === undefined) return text;
  return text ? `${notice}\n\n${text}` : notice;
}

function formatCompact(memories: MemoryResult[]): string {
  if (memories.length === 0) return '';

  // Group by entity
  const groups = new Map<string, { type: string | null; version_hash: string | null; items: MemoryResult[] }>();
  for (const m of memories) {
    const existing = groups.get(m.entity);
    if (existing) {
      existing.items.push(m);
    } else {
      groups.set(m.entity, { type: m.type, version_hash: m.version_hash ?? null, items: [m] });
    }
  }

  const sections: string[] = [];
  for (const [entity, { type, version_hash, items }] of groups) {
    const typeStr = type ? ` (${type})` : '';
    const hashStr = version_hash ? ` [v:${version_hash.slice(0, 8)}]` : '';
    const lines = [`**${entity}**${typeStr}${hashStr}`];
    for (const item of items) {
      const simStr = item.similarity !== undefined ? ` [${item.similarity.toFixed(2)}]` : '';
      lines.push(`- ${item.content}${simStr}`);
    }
    sections.push(lines.join('\n'));
  }

  return sections.join('\n\n');
}

function formatWire(memories: MemoryResult[]): string {
  if (memories.length === 0) return '';

  const groups = new Map<string, { type: string | null; version_hash: string | null; items: MemoryResult[] }>();
  for (const m of memories) {
    const existing = groups.get(m.entity);
    if (existing) {
      existing.items.push(m);
    } else {
      groups.set(m.entity, { type: m.type, version_hash: m.version_hash ?? null, items: [m] });
    }
  }

  const sections: string[] = [];
  for (const [entity, { type, version_hash, items }] of groups) {
    const typeStr = type ? `|${type}` : '';
    const hashStr = version_hash ? `|v:${version_hash.slice(0, 8)}` : '';
    const lines = [`#E ${entity}${typeStr}${hashStr}`];
    for (const item of items) {
      lines.push(`- ${item.content}`);
    }
    sections.push(lines.join('\n'));
  }

  return sections.join('\n\n');
}

// Returns everything EXCEPT the degradation flags, deliberately. A formatter
// cannot know whether the search that produced these rows ran whole, so letting
// it name a value here would mean a plausible `degraded: false` default sitting
// in the one format that has already lost the flag once — and the pre-fix shape
// was a bare `return formatIndex(limited)`, which is exactly what a later
// simplification would restore. Omitting it makes the call site the only place
// the flag can come from.
function formatIndex(memories: MemoryResult[]): Omit<RecallIndexResult, keyof DegradationFlags> {
  if (memories.length === 0) {
    return { success: true, count: 0, entity_count: 0, text: '#I 0 results, 0 entities' };
  }

  // `bestSimilarity` is null for an entity whose every row came from the keyword
  // leg. It used to coalesce to 0, which prints `0.00` — a real-looking cosine,
  // in the one format an AI reads to decide which entity to expand, for a row
  // that was never compared to a vector at all. The field stays in place (the
  // line is positional) and carries `-` instead, matching the `full` format's
  // contract that an absent similarity means no comparison happened.
  const entityMap = new Map<string, { type: string | null; version_hash: string | null; obsCount: number; bestSimilarity: number | null }>();
  for (const m of memories) {
    const existing = entityMap.get(m.entity);
    const sim = m.similarity ?? null;
    if (existing) {
      existing.obsCount++;
      if (sim !== null && (existing.bestSimilarity === null || sim > existing.bestSimilarity)) {
        existing.bestSimilarity = sim;
      }
    } else {
      entityMap.set(m.entity, { type: m.type, version_hash: m.version_hash ?? null, obsCount: 1, bestSimilarity: sim });
    }
  }

  // Entities keep the order of the rows they came from — `memories` is already
  // in relevance order, and a Map preserves insertion order, so first-appearance
  // IS that order. This used to re-sort by `bestSimilarity`, which was the same
  // thing back when the merged set was itself sorted on the displayed value; it
  // stopped being the same thing when ranking moved off `similarity` (D22), and
  // `index` would have listed entities in a different order from the `full`
  // answer to the identical query — while the tool description promises results
  // are ordered by relevance. The displayed number is still the best similarity
  // in the group, which is what makes it useful for deciding where to expand.
  const sorted = [...entityMap.entries()];

  const lines = [`#I ${memories.length} results, ${sorted.length} entities`];
  for (const [name, { type, version_hash, obsCount, bestSimilarity }] of sorted) {
    const typeStr = type ?? '';
    const hashStr = version_hash ? `|v:${version_hash.slice(0, 8)}` : '';
    const simStr = bestSimilarity === null ? '-' : bestSimilarity.toFixed(2);
    lines.push(`${name}|${typeStr}|${obsCount} obs|${simStr}${hashStr}`);
  }

  return {
    success: true,
    count: memories.length,
    entity_count: sorted.length,
    text: lines.join('\n'),
  };
}

function formatObservation(obs: ObservationWithEntity): MemoryResult {
  return {
    observation_id: obs.id,
    entity: obs.entity_name,
    type: obs.entity_type,
    content: obs.content,
    source: obs.source,
    kind: obs.kind,
    remembered_at: obs.created_at,
  };
}
