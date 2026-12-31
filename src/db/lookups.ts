import { config } from '../config.js';
import { getDatabase } from './index.js';

/**
 * What was looked up and how it ended (D36). A miss is only visible in what
 * comes after it, so every lookup is kept and `misses.ts` reads the sequence.
 *
 * Queries are the owner's own words: they stay in the encrypted database, expire,
 * and are never logged or exported. No observation text is stored here.
 *
 * Store facts, not verdicts. The rule for what counts as a miss can be changed
 * afterwards; a fact that was not stored cannot be added.
 */
export type LookupEnd = 'found' | 'name_contains' | 'no_such_name' | 'nothing_found' | 'degraded' | 'error';

export interface Lookup {
  /** Random per connection, NOT the MCP session id: that one is a key to a live connection. */
  connection: string;
  tool: 'recall' | 'context';
  query: string;
  end: LookupEnd;
  /** When the call came in, ms since 1970. */
  started: number;
  /** Size of the answer as sent. A client that refuses an answer for its size does not tell the server. */
  chars: number;
  /** Names of the filters that were set, never their values: an empty answer to "since yesterday" is not a miss. */
  filters?: string[];
  /** An open is expected after `index`, and not after `full`. */
  format?: string;
  /** Why it ended in an error. A fixed word, never the message. */
  reason?: 'unknown_argument' | 'invalid_argument' | 'failed';
  /** Entities the answer held or suggested, in the order of the answer. */
  entities: string[];
  /** Highest raw cosine in the answer. */
  bestSimilarity?: number;
}

export interface StoredLookup {
  id: number;
  connection: string;
  tool: 'recall' | 'context';
  /** Empty when something it was about has been forgotten. */
  query: string;
  end: LookupEnd;
  started: number;
  answered: number;
  chars: number;
  filters: string[];
  format: string | null;
  entities: string[];
}

const DAY_MS = 86_400_000;
export const MAX_QUERY_CHARS = 500;

export const foldName = (text: string): string => text.normalize('NFC').toLowerCase();

function deleteExpired(now: number): void {
  // 0 days = off, and off means nothing is kept, including what was there before.
  getDatabase().prepare('DELETE FROM lookups WHERE answered <= ?').run(now - config.lookupDays * DAY_MS);
}

/** Never throws: a lookup that cannot be recorded is still a good answer. */
export function recordLookup(lookup: Lookup, now = Date.now()): void {
  try {
    const db = getDatabase();
    db.transaction(() => {
      deleteExpired(now);
      if (config.lookupDays === 0) return;
      const { lastInsertRowid } = db.prepare(`
        INSERT INTO lookups (connection, tool, query, ended, started, answered, chars, filters, format, reason, best_similarity)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        lookup.connection, lookup.tool, lookup.query.slice(0, MAX_QUERY_CHARS), lookup.end, lookup.started, now,
        lookup.chars, (lookup.filters ?? []).join(','), lookup.format ?? null, lookup.reason ?? null, lookup.bestSimilarity ?? null
      );
      const link = db.prepare(`
        INSERT OR IGNORE INTO lookup_entities (lookup_id, entity_id, position) SELECT ?, id, ? FROM entities WHERE name = ?
      `);
      lookup.entities.forEach((name, position) => link.run(lastInsertRowid, position, name));
    })();
  } catch (err) {
    // The class only. A message could quote what was being stored.
    console.error(`lookup not recorded: ${err instanceof Error ? err.name : 'unknown error'}`);
  }
}

/** Lookups of the last `days` days, in the order they came in. */
export function readLookups(days: number, now = Date.now()): StoredLookup[] {
  const db = getDatabase();
  deleteExpired(now);
  const rows = db.prepare(`
    SELECT id, connection, tool, query, ended AS "end", started, answered, chars, filters, format
    FROM lookups WHERE answered > ? ORDER BY started, id
  `).all(now - days * DAY_MS) as Array<Omit<StoredLookup, 'entities' | 'filters'> & { filters: string }>;
  const names = db.prepare(`
    SELECT e.name FROM lookup_entities l JOIN entities e ON e.id = l.entity_id WHERE l.lookup_id = ? ORDER BY l.position
  `).pluck();
  return rows.map(row => ({
    ...row,
    filters: row.filters === '' ? [] : row.filters.split(','),
    entities: names.all(row.id) as string[],
  }));
}

/**
 * Forgetting takes the words of a query away and leaves the row. A row that is
 * gone joins the lookup before it to the one after it, and the report would
 * then pair two things that have nothing to do with each other.
 *
 * For one memory: every query that returned its entity, since it may repeat what
 * was in it. For a whole entity a trigger does the same (schema V8), because its
 * links are gone once the row is.
 */
export function clearQueriesAbout(entityId: string): void {
  getDatabase()
    .prepare("UPDATE lookups SET query = '' WHERE id IN (SELECT lookup_id FROM lookup_entities WHERE entity_id = ?)")
    .run(entityId);
}

/**
 * A merge forgets nothing, so what was learned about the source moves with it.
 * The source gives up its name first: deleting it would clear every query with
 * that name in it.
 */
export function moveLookups(sourceId: string, targetId: string): void {
  const db = getDatabase();
  db.prepare('UPDATE OR IGNORE lookup_entities SET entity_id = ? WHERE entity_id = ?').run(targetId, sourceId);
  db.prepare('DELETE FROM lookup_entities WHERE entity_id = ?').run(sourceId);
  db.prepare('UPDATE entities SET name = ? WHERE id = ?').run(`merged:${sourceId}`, sourceId);
}

/** Queries that contain the name of a deleted entity. In JavaScript: SQLite folds A-Z only. */
export function clearQueriesNaming(name: string): void {
  const db = getDatabase();
  const wanted = foldName(name.trim());
  if (wanted === '') return;
  const clear = db.prepare("UPDATE lookups SET query = '' WHERE id = ?");
  const rows = db.prepare("SELECT id, query FROM lookups WHERE query <> ''").all() as Array<{ id: number; query: string }>;
  for (const row of rows) if (foldName(row.query).includes(wanted)) clear.run(row.id);
}
