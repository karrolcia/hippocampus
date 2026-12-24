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

export function searchObservations(options: SearchOptions): ObservationWithEntity[] {
  assertStoredSinceBound(options.since, 'searchObservations');

  const db = getDatabase();
  const limit = Math.min(options.limit ?? 10, 50);
  const searchTerm = `%${options.query}%`;

  let sql = `
    SELECT
      o.*,
      e.name as entity_name,
      e.type as entity_type
    FROM observations o
    JOIN entities e ON o.entity_id = e.id
    WHERE (o.content LIKE ? OR e.name LIKE ?)
  `;

  const params: (string | number)[] = [searchTerm, searchTerm];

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
