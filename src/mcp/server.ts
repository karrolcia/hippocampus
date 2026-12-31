import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { config, MIN_CONTEXT_MAX_CHARS, VERSION } from '../config.js';
import { remember } from './tools/remember.js';
import { recall, type RecallAnswer } from './tools/recall.js';
import { forget } from './tools/forget.js';
import { update } from './tools/update.js';
import { merge } from './tools/merge.js';
import { mergeEntities } from './tools/merge-entities.js';
import { context, serializeContext } from './tools/context.js';
import { consolidate } from './tools/consolidate.js';
import { exportMemories } from './tools/export.js';
import { checkVersion } from './tools/check-version.js';
import { getObservation } from './tools/get-observation.js';
import { onboard } from './tools/onboard.js';
import { registerContextResources } from './resources/context.js';
import { normalizeParams } from './param-normalization.js';
import { MAX_QUERY_CHARS, recordLookup, type Lookup } from '../db/lookups.js';
import { IMPORTANCE_MAX, IMPORTANCE_MIN, IMPORTANCE_NEUTRAL } from '../db/observations.js';
import { TOOL_MIN_SCOPE, scopeAllows, scopeRefusal, type Scope } from '../auth/scopes.js';

// `scope` is required, not defaulted: a caller that forgets it must not get a
// full-scope server by accident. The /mcp route passes the scope bearerAuth
// resolved for the request that created the session (D28).
// Most array elements plus object members one tools/call `arguments` may hold
// (D29). Checked by the SDK before zod runs, so an oversized array is refused
// in O(limit) instead of zod allocating one issue object per bad element (a
// 1 MiB `merge.observation_ids` of numbers cost ~416 MB of heap and a ~32 MB
// error response without it). Legitimate calls count under 20, except `merge`,
// which counts its ids + 2; a 1,000-id merge is far past any real cluster.
export const MAX_TOOL_INPUT_ELEMENTS = 1000;

export function createMcpServer(scope: Scope): McpServer {
  const server = new McpServer(
    {
      name: 'hippocampus',
      version: VERSION,
    },
    { maxToolInputElements: MAX_TOOL_INPUT_ELEMENTS }
  );

  // One server per connection, so this ties a lookup to the ones after it (D36).
  // Answers are recorded where they are made; every kind of refusal and error in
  // recordFailedLookups, because a call refused for its arguments never gets here.
  const connection = randomUUID();
  const record = (lookup: Omit<Lookup, 'connection'>) => recordLookup({ connection, ...lookup });

  server.tool(
    'remember',
    'Store a memory or piece of information. Use this to save facts, preferences, decisions, reasoning, or exploratory thinking. For facts and preferences, use telegraphic form — "PhD atmospheric physics, TU Delft" not "Karolina has a PhD in atmospheric physics from TU Delft". For rationale and exploration, capture the full reasoning — why a decision was made, what tradeoffs were weighed, or half-formed ideas worth preserving. Near-duplicate writes are deduplicated, which can DELETE the observation being duplicated: if the response has replaced: true, check replaced_observation before moving on — that text is gone otherwise. Dedup never touches observations from an earlier day, or entities in the configured append-only namespaces (log-style entities, flagged append_only in the response).',
    {
      content: z
        .string()
        .min(1)
        .max(50000)
        .describe('The information to remember (max 50000 chars. Note: semantic search uses first ~1500 chars for matching; longer content is still fully stored and retrievable by entity name, keyword, or context tool). Telegraphic for facts. Richer for reasoning and exploration.'),
      entity: z
        .string()
        .max(200)
        .optional()
        .describe('Entity this memory relates to (e.g., "user", "project:myapp", "preference"). Defaults to "general".'),
      type: z
        .string()
        .max(50)
        .optional()
        .describe('Category of entity (e.g., "person", "project", "preference")'),
      source: z
        .string()
        .max(100)
        .optional()
        .describe('Source of the information (e.g., "conversation", "explicit")'),
      importance: z
        .number()
        .min(IMPORTANCE_MIN)
        .max(IMPORTANCE_MAX)
        .optional()
        .describe(
          `Importance score (${IMPORTANCE_MIN.toFixed(1)}-${IMPORTANCE_MAX.toFixed(1)}, default ` +
            `${IMPORTANCE_NEUTRAL.toFixed(1)} = neutral). Multiplies into recall ranking: above ` +
            `${IMPORTANCE_NEUTRAL.toFixed(1)} boosts, below it de-prioritises. Use ` +
            `1.5-${IMPORTANCE_MAX.toFixed(1)} for facts that should always surface.`
        ),
      kind: z
        .string()
        .min(1)
        .max(50)
        .optional()
        .describe('Classification: fact, decision, preference, rationale (why a decision was made, tradeoffs weighed), exploration (half-formed ideas, open questions), question, or custom. Filterable in recall.'),
      replace_kind: z
        .boolean()
        .optional()
        .describe('When true, atomically replaces any existing observation(s) with the same kind on this entity. Requires kind to be set. Use for state that should have exactly one observation per kind (e.g., agent checkpoints, schedules). Skips dedup — the caller explicitly wants replacement.'),
    },
    async (args) => {
      try {
        const sanitizedArgs = {
          content: args.content.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, ''),
          entity: args.entity?.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, ''),
          type: args.type,
          source: args.source,
          importance: args.importance,
          // Sanitised like content/entity, and `|| undefined` so a control-char-only
          // kind cannot slip past zod's .min(1) as an empty string.
          kind: args.kind?.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '') || undefined,
          replace_kind: args.replace_kind,
        };

        const result = await remember(sanitizedArgs);
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Error: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    'recall',
    'Search memories by semantic similarity and keyword match. Returns relevant stored information ranked by relevance. ' +
      'Every response carries degraded: if true, the semantic leg failed and these are keyword-only matches that may be ' +
      'missing relevant memories — do not read the result as the full picture, and say so when reporting it. ' +
      'degraded_reason names the cause. A semantic failure with no keyword matches is an error, never an empty result. ' +
      'spread: true has no keyword fallback and errors outright on a semantic failure — retry it with spread: false to ' +
      'get the degraded keyword-only answer. ' +
      'The similarity field on each memory is the raw cosine between your query and that memory, on every path that ' +
      'computes one — never above 1.0, and comparable between any two rows of one response. It is NOT the ranking ' +
      'score: results are ordered by relevance, which also weights how often a memory has been recalled and its ' +
      'importance, so a row further down can carry a higher similarity. Memories matched only by keyword have no ' +
      'similarity field at all, because no vector was compared. An entity whose name holds a ' +
      'distinctive word of the query usually comes along, however the query is phrased. To look up a name, or find one ' +
      'that is only in the text of a memory, use the name alone as the query.',
    {
      query: z
        .string()
        .min(1)
        .max(500)
        .describe('Search query to find relevant memories'),
      limit: z
        .number()
        .min(1)
        .max(50)
        .default(10)
        .describe('Maximum number of results (default 10, max 50)'),
      type: z
        .string()
        .max(50)
        .optional()
        .describe(
          'Filter by entity type. Note: with spread: true, related entities ' +
          'reached by spreading are NOT type-filtered — that is the point of ' +
          'spreading, since related entities are usually a different type. ' +
          'The since bound IS enforced on spread results.'
        ),
      since: z
        .string()
        .max(64)
        .optional()
        .describe(
          'Only return memories at or after this UTC time. Accepts "YYYY-MM-DD", ' +
          '"YYYY-MM-DD HH:MM:SS", "2026-08-25T10:36:55" (no zone — read as UTC), ' +
          'and ISO-8601 with a zone ("2026-08-25T10:36:55Z", ' +
          '"2026-08-25T13:36:55+03:00"; offsets are converted, not stripped). ' +
          'An unparseable value is an error, never an empty result set.'
        ),
      kind: z
        .string()
        .min(1)
        .max(50)
        .optional()
        .describe('Filter by observation kind (e.g., "fact", "decision", "question")'),
      spread: z
        .boolean()
        .default(false)
        .describe(
          'Follow relationships 1 hop from matched entities and include related observations. Discovers contextually ' +
          'connected memories. Related observations are dampened: the damping lowers where they RANK and sets the bar ' +
          'they must clear to appear at all. It does not change the similarity reported for them, so a related ' +
          'memory can be returned with a lower similarity than a directly-matched one would need.'
        ),
      format: z
        .enum(['full', 'compact', 'wire', 'index'])
        .default('full')
        .describe('"full" (JSON with all fields), "compact" (grouped markdown), "wire" (minimal shorthand, ~2x fewer tokens than compact), "index" (entity summary only — use context tool to expand; it returns long entities in pages). Use compact or wire unless you need observation IDs. When using index format, call the context tool to get full details on entities you need.'),
    },
    async (args) => {
      try {
        // Sanitise the kind FILTER like the write paths do — but REJECT an empty
        // result rather than coercing to undefined: a control-char-only filter
        // coerced to "no filter" would widen a garbage query to match everything.
        const recallKind = args.kind?.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
        if (args.kind !== undefined && !recallKind) {
          throw new Error('kind filter must not be empty after removing control characters');
        }
        const started = Date.now();
        let answer: RecallAnswer = { entities: [] };
        const result = await recall({
          query: args.query,
          limit: args.limit,
          type: args.type,
          since: args.since,
          kind: recallKind,
          spread: args.spread,
          format: args.format,
        }, seen => { answer = seen; });
        const text = JSON.stringify(result, null, 2);
        record({
          tool: 'recall',
          query: args.query,
          end: result.degraded ? 'degraded' : result.count === 0 ? 'nothing_found' : 'found',
          started,
          chars: text.length,
          format: args.format,
          filters: (['type', 'since', 'kind'] as const).filter(name => args[name] !== undefined),
          ...answer,
        });
        return {
          content: [
            {
              type: 'text' as const,
              text,
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Error: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    'forget',
    'Delete a specific memory or an entire entity and all its associated data. Use with care — this is permanent. Scopes: observation_id deletes one observation; entity + content deletes the single observation matching that exact content; entity alone deletes the WHOLE entity.',
    {
      entity: z
        .string()
        .max(200)
        .optional()
        .describe('Entity name. Alone: delete the entity entirely (all observations, embeddings, relationships). With content: only scopes the content match.'),
      observation_id: z
        .string()
        .optional()
        .describe('Specific observation ID to delete (takes precedence over content)'),
      content: z
        .string()
        .min(1)
        .max(50000)
        .optional()
        .describe('Exact content of a single observation to delete (requires entity). Deletes only that observation, never the entity.'),
    },
    async (args) => {
      try {
        // Strip control chars like remember/update do at write — stored
        // content is sanitized, so an unsanitized needle can never match.
        const result = await forget({
          entity: args.entity?.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, ''),
          observation_id: args.observation_id,
          content: args.content?.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, ''),
        });
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Error: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    'update',
    'Replace an existing observation with new content. Finds the old observation by exact content match and replaces it. The old observation\'s kind and importance carry over unless kind is set explicitly.',
    {
      entity: z
        .string()
        .min(1)
        .max(200)
        .describe('Entity name that owns the observation'),
      old_content: z
        .string()
        .min(1)
        .max(50000)
        .describe('Exact content of the observation to replace'),
      new_content: z
        .string()
        .min(1)
        .max(50000)
        .describe('New content to replace with'),
      kind: z
        .string()
        .min(1)
        .max(50)
        .optional()
        .describe('Set the observation kind (e.g., "fact", "decision"). Omit to keep the old observation\'s kind.'),
    },
    async (args) => {
      try {
        const sanitized = {
          entity: args.entity.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, ''),
          // Sanitize the needle too — stored content is control-char-stripped
          // at write, so a raw needle with control chars can never match.
          old_content: args.old_content.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, ''),
          new_content: args.new_content.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, ''),
          // `|| undefined`: a control-char-only kind would otherwise reach update() as
          // "" — not nullish — and both store an empty kind and clear the carried one.
          kind: args.kind?.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '') || undefined,
        };
        const result = await update(sanitized);
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Error: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    'merge',
    'Merge multiple observations into one. Atomic operation: provide merged text + list of observation IDs. Creates the merged observation, deletes the originals, handles embeddings. Use after consolidate to act on clusters. Carries `kind` and `importance` through from the sources (importance takes the max). REFUSES — without deleting anything — when the sources carry two or more different kinds: merge each kind separately, or update() them to a common kind first. A null kind is no opinion, not a third kind.',
    {
      observation_ids: z
        .array(z.string())
        .min(2)
        // The same 998 the element cap allows (ids + 2 members). A second layer
        // under it: on zod 4 a failed .max() stops before the per-element pass
        // (a 1M-element array: 1 issue, ~0 MB, against 1M issues and ~334 MB
        // without it; on zod 3 it measured useless, D29). D30.
        .max(MAX_TOOL_INPUT_ELEMENTS - 2)
        .describe('IDs of observations to merge (minimum 2). All must belong to the same entity.'),
      content: z
        .string()
        .min(1)
        .max(50000)
        .describe('The merged content combining information from all observations'),
    },
    async (args) => {
      try {
        const sanitizedContent = args.content.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
        const result = await merge({
          observation_ids: args.observation_ids,
          content: sanitizedContent,
        });
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Error: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    'merge_entities',
    'Merge multiple entities into one. Moves all observations, embeddings, and relationships from source entities to target, then deletes sources. Use after consolidate mode:"entities" to act on detected duplicates.',
    {
      source_entities: z
        .array(z.string().min(1).max(200))
        .min(1)
        .max(10)
        .describe('Entity names to merge from (1-10). These entities will be deleted after their data is moved.'),
      target_entity: z
        .string()
        .min(1)
        .max(200)
        .describe('Entity name to merge into. Created if it does not exist.'),
      target_type: z
        .string()
        .max(50)
        .optional()
        .describe('Type for the target entity (only used if creating new)'),
    },
    async (args) => {
      try {
        const result = await mergeEntities({
          source_entities: args.source_entities,
          target_entity: args.target_entity.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, ''),
          target_type: args.target_type,
        });
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Error: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    'context',
    'Open an entity by its name: its observations (newest first), relationships, and related entities. ' +
      'matched says how the name was found: "exact", "name_contains" (one of the entities with the topic in their name, ' +
      'so check it is the one you meant), or "none", where nothing is opened and closest lists the nearest names. ' +
      'The whole response fits a size budget (max_chars). truncated says whether there is more to read: ' +
      'omitted_observations counts older observations of this entity, and next_offset is what to pass as offset to ' +
      'read them (null when there are none). A related entity with collapsed set is not here in full, so call ' +
      'context on its name to read it: "preview" shows the start of its newest observation, "name_only" had no room for one, "append_only" ' +
      'means it is a log, which is listed but never expanded or followed from here.',
    {
      topic: z
        .string()
        .min(1)
        .max(200)
        .describe('Entity name, or a part of it. To search by subject, use recall.'),
      depth: z
        .number()
        .min(0)
        .max(3)
        .default(1)
        .describe('How many relationship hops to follow (0-3, default 1)'),
      max_chars: z
        .number()
        .int()
        .min(0)
        .refine(n => n === 0 || n >= MIN_CONTEXT_MAX_CHARS, `max_chars must be 0 or at least ${MIN_CONTEXT_MAX_CHARS}`)
        .optional()
        .describe(
          `Size budget for the whole response in characters (server default ${config.contextMaxChars}, minimum ` +
          `${MIN_CONTEXT_MAX_CHARS}). 0 = no limit, for scripts; an AI client may reject an answer that large.`
        ),
      offset: z
        .number()
        .int()
        .min(0)
        .default(0)
        .describe(
          'How many of the newest observations to skip. Pass next_offset from the previous response to keep reading. ' +
          'Above 0, only observations are returned: relationships and related entities come with the first page.'
        ),
    },
    async (args) => {
      try {
        const started = Date.now();
        const result = await context({
          topic: args.topic,
          depth: args.depth,
          maxChars: args.max_chars,
          offset: args.offset,
        });
        const text = serializeContext(result);
        // A later page is more of the same answer, not another lookup.
        if (args.offset === 0) {
          record({
            tool: 'context',
            query: args.topic,
            end: result.matched === 'exact' ? 'found' : result.matched === 'none' ? 'no_such_name' : 'name_contains',
            started,
            chars: text.length,
            entities: result.entity ? [result.entity.name] : result.closest,
          });
        }
        return {
          content: [
            {
              type: 'text' as const,
              text,
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Error: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    'consolidate',
    'Identify groups of similar or overlapping memories that could be merged into fewer, denser observations. Returns clusters — review each cluster and use merge to consolidate. "sleep" mode runs batch lifecycle analysis: identifies observations to compress (redundant), prune (never recalled), or refresh (actively used but stale). Append-only entities (log-style namespaces) are excluded from every mode and never proposed for merging, pruning or refreshing — dated entries that share a format are not duplicates. The count is disclosed as excluded_append_only. "misses" is about lookups instead of memories: how often recall and context did not lead to what was asked for, and what was opened next.',
    {
      entity: z
        .string()
        .max(200)
        .optional()
        .describe('Entity name to consolidate. If omitted, scans all entities.'),
      threshold: z
        .number()
        .min(0.5)
        .max(1.0)
        .default(0.8)
        .describe('Cosine similarity threshold for clustering (0.5-1.0, default 0.8). Lower = more aggressive grouping.'),
      mode: z
        .enum(['observations', 'entities', 'contradictions', 'sleep', 'misses'])
        .default('observations')
        .describe('"observations" (default) finds similar observations to merge. "entities" finds entity names that likely refer to the same thing. "contradictions" finds same-topic observations with conflicting content. "sleep" runs batch lifecycle analysis — identifies compress/prune/refresh candidates. "misses" reports lookups that failed or probably did; it uses only age_days.'),
      age_days: z
        .number()
        .min(1)
        .max(365)
        .default(30)
        .describe('Minimum age in days for sleep mode candidates (default 30). Only observations older than this are analyzed. In misses mode: how many days back to look.'),
      include_append_only: z
        .boolean()
        .optional()
        .describe('Include append-only (log-style) entities, which are excluded by default because every cluster on them is a false positive — dated entries sharing a format are not duplicates. Set true ONLY to hunt accidental double-writes on a specific log entity; never for a routine or store-wide consolidation pass, and never act on the result without reading both entries in full.'),
    },
    async (args) => {
      try {
        const result = await consolidate({
          entity: args.entity,
          threshold: args.threshold,
          mode: args.mode,
          age_days: args.age_days,
          include_append_only: args.include_append_only,
        });
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Error: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    'export',
    'Export memories as a CLAUDE.md context file, readable markdown, JSON, wire format, or Obsidian vault. Use claude-md for context files, markdown for human reading, json for backup/portability, wire for minimal tokens, obsidian for vault export with wikilinks.',
    {
      format: z
        .enum(['claude-md', 'markdown', 'json', 'wire', 'obsidian'])
        .describe('Output format: claude-md (compact context), markdown (full with metadata), json (structured backup), wire (minimal shorthand, lowest tokens), obsidian (vault-ready files with YAML frontmatter and [[wikilinks]])'),
      entity: z
        .string()
        .max(200)
        .optional()
        .describe('Export a single entity by name'),
      type: z
        .string()
        .max(50)
        .optional()
        .describe('Filter entities by type (e.g., "person", "project")'),
    },
    async (args) => {
      try {
        const result = await exportMemories({
          format: args.format,
          entity: args.entity,
          type: args.type,
        });
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Error: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    'check_version',
    'Check if cached entity content is still current. Pass a previously received version_hash to verify freshness. Returns current version info.',
    {
      entity: z
        .string()
        .min(1)
        .max(200)
        .describe('Entity name to check version for'),
      version_hash: z
        .string()
        .optional()
        .describe('Previously received version_hash to compare against current'),
    },
    async (args) => {
      try {
        const result = checkVersion({
          entity: args.entity,
          version_hash: args.version_hash,
        });
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Error: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    'get_observation',
    'Read ONE observation by its observation_id. The only id-taking tool that does not destroy anything: `forget` deletes a row and `merge` deletes every source row it is given, so use this first to see what an id actually addresses. Ids come from `remember` (as `observationId`, and as `near_matches[].observation_id` on ordinary entities — withheld on append-only ones), from `recall` with `format: "full"`, and from `export` with `format: "json"`. Bounded: exactly the one row named, and a row is capped at 50000 chars on write (JSON escaping can up to double that on the wire). This is a read — it leaves `recall_count` and `last_recalled_at` untouched, unlike `recall`.',
    {
      observation_id: z
        .string()
        .min(1)
        .max(200)
        .describe('The id of the observation to read'),
    },
    async (args) => {
      try {
        const result = getObservation({ observation_id: args.observation_id });
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Error: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    'onboard',
    'Bootstrap memory from the current AI session. Returns extraction instructions — follow them to capture user context into Hippocampus.',
    {
      source: z
        .string()
        .optional()
        .describe('AI platform name (e.g., "claude", "chatgpt", "cursor", "gemini")'),
    },
    async (args) => {
      try {
        const result = onboard({ source: args.source });
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Error: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  // Resources — proactive context for warm-start AI sessions
  registerContextResources(server);

  // Lenient inbound param-name handling — see param-normalization.ts.
  installParamNormalization(server);

  // After it, so its wrapper runs around it: an argument that is refused there is a failed lookup too.
  recordFailedLookups(server, connection);

  // Scope last, so its wrapper runs FIRST: a read-only client calling
  // `forget({bogus: 1})` gets the scope refusal, not a strict-args error that
  // would tell it how to shape a call it is not allowed to make.
  applyScope(server, scope);

  return server;
}

type RegisteredToolHandle = { enabled: boolean; disable(): void };

/**
 * Restricts a server to the tools its scope allows (D28), in two layers:
 *
 * 1. Every out-of-scope tool is disabled, and the SDK filters disabled tools
 *    out of `tools/list` — a read-only client never sees `forget` at all.
 * 2. `tools/call` is wrapped so an out-of-scope call is refused with an error
 *    naming the tool and the scope, instead of the SDK's bare "disabled".
 *    The refusal is in-band (`isError: true`), the same shape the SDK uses for
 *    a disabled or unknown tool.
 *
 * Fails closed: a registered tool with no entry in TOOL_MIN_SCOPE throws here,
 * so a new tool cannot ship reachable from a read-only token by omission.
 */
function applyScope(server: McpServer, scope: Scope): void {
  const registered = (server as unknown as {
    _registeredTools: Record<string, RegisteredToolHandle>;
  })._registeredTools;
  const unmapped = Object.keys(registered).filter((name) => !Object.hasOwn(TOOL_MIN_SCOPE, name));
  if (unmapped.length > 0) {
    throw new Error(
      `scope: tool(s) ${unmapped.join(', ')} have no minimum scope. ` +
        'Add them to TOOL_MIN_SCOPE in src/auth/scopes.ts.'
    );
  }
  for (const [name, tool] of Object.entries(registered)) {
    if (!scopeAllows(scope, name)) tool.disable();
  }

  const handlers = (server as unknown as {
    server: { _requestHandlers: Map<string, RequestHandler> };
  }).server._requestHandlers;
  const original = handlers.get('tools/call');
  if (!original) {
    throw new Error('scope: SDK tools/call handler not found. Install after tool registrations.');
  }
  handlers.set('tools/call', (request, extra) => {
    const name = request?.params?.name;
    if (typeof name === 'string' && Object.hasOwn(registered, name) && !scopeAllows(scope, name)) {
      return { content: [{ type: 'text', text: scopeRefusal(name, scope) }], isError: true };
    }
    return original(request, extra);
  });
}

type CallToolRequest = {
  params?: { name?: string; arguments?: unknown };
};
type RequestHandler = (request: CallToolRequest, extra: unknown) => unknown;

/**
 * Records every `recall` and `context` that ends in an error, including the ones
 * refused before their handler runs: an unknown argument, a query that is too
 * long. Those are exactly the calls nobody hears about (D36).
 */
function recordFailedLookups(server: McpServer, connection: string): void {
  const handlers = (server as unknown as {
    server: { _requestHandlers: Map<string, RequestHandler> };
  }).server._requestHandlers;
  const original = handlers.get('tools/call');
  if (!original) {
    throw new Error('lookups: SDK tools/call handler not found. Install after tool registrations.');
  }
  handlers.set('tools/call', async (request, extra) => {
    const tool = request?.params?.name;
    if (tool !== 'recall' && tool !== 'context') return original(request, extra);
    const started = Date.now();
    const failed = (message: string, thrown: boolean) => {
      const args = (request.params?.arguments ?? {}) as Record<string, unknown>;
      if (tool === 'context' && Number(args.offset) > 0) return; // a later page, as in the handler
      const query = tool === 'recall' ? args.query : args.topic ?? args.entity ?? args.entity_name ?? args.entityName;
      // Our own check of argument names throws; the SDK answers a value outside
      // the schema with its code for invalid params.
      const reason = thrown ? 'unknown_argument' : /^MCP error -32602|^Error: (Invalid "since"|kind filter)/.test(message) ? 'invalid_argument' : 'failed';
      recordLookup({
        connection, tool, end: 'error', reason, started, chars: message.length, entities: [],
        query: typeof query === 'string' ? query.slice(0, MAX_QUERY_CHARS) : '',
      });
    };
    try {
      const result = await original(request, extra) as { isError?: boolean; content?: Array<{ text?: string }> };
      if (result?.isError) failed(result.content?.[0]?.text ?? '', false);
      return result;
    } catch (error) {
      failed(error instanceof Error ? error.message : '', true);
      throw error;
    }
  });
}

/**
 * Wraps the SDK's `tools/call` request handler so inbound `params.arguments`
 * is normalized to canonical names before Zod validates it. Installed after
 * all `server.tool()` registrations (the SDK wires its handler lazily on
 * first registration), so we replace an existing entry rather than creating
 * one. Reaches into the SDK's internal `_requestHandlers` Map — if a future
 * SDK version renames that field this will throw, which is the right failure
 * mode (loud) over silently dropping normalization.
 */
function installParamNormalization(server: McpServer): void {
  const handlers = (server as unknown as {
    server: { _requestHandlers: Map<string, RequestHandler> };
  }).server._requestHandlers;
  const method = 'tools/call';
  const original = handlers.get(method);
  if (!original) {
    throw new Error(
      'param normalization: SDK tools/call handler not found. Install after tool registrations.'
    );
  }
  handlers.set(method, (request, extra) => {
    const params = request?.params;
    if (
      params &&
      typeof params.name === 'string' &&
      params.arguments &&
      typeof params.arguments === 'object'
    ) {
      params.arguments = normalizeParams(params.name, params.arguments);
    }
    return original(request, extra);
  });
}

// Exposed for unit tests only (the fail-closed check needs a server with a
// tool that has no scope entry, which createMcpServer cannot produce).
export const _internal = { applyScope };
