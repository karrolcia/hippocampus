import { randomUUID, createHash } from 'crypto';
import { getDatabase } from './index.js';
import { clearQueriesNaming, foldName } from './lookups.js';

export interface Entity {
  id: string;
  name: string;
  type: string | null;
  created_at: string;
  updated_at: string;
  version_hash: string | null;
  version_at: string | null;
}

export function findEntityById(id: string): Entity | undefined {
  const db = getDatabase();
  return db.prepare('SELECT * FROM entities WHERE id = ?').get(id) as Entity | undefined;
}

export function findEntityByName(name: string): Entity | undefined {
  const db = getDatabase();
  return db.prepare('SELECT * FROM entities WHERE name = ?').get(name) as Entity | undefined;
}

export function findOrCreateEntity(name: string, type?: string): Entity {
  const existing = findEntityByName(name);
  if (existing) {
    return existing;
  }

  const db = getDatabase();
  const id = randomUUID();

  db.prepare(`
    INSERT INTO entities (id, name, type)
    VALUES (?, ?, ?)
  `).run(id, name, type ?? null);

  return findEntityById(id)!;
}

export function listEntities(options?: { type?: string; limit?: number }): Entity[] {
  const db = getDatabase();
  const limit = options?.limit ?? 100;

  if (options?.type) {
    return db.prepare(`
      SELECT * FROM entities
      WHERE type = ?
      ORDER BY updated_at DESC
      LIMIT ?
    `).all(options.type, limit) as Entity[];
  }

  return db.prepare(`
    SELECT * FROM entities
    ORDER BY updated_at DESC
    LIMIT ?
  `).all(limit) as Entity[];
}

export function updateEntityTimestamp(id: string): void {
  const db = getDatabase();
  db.prepare(`
    UPDATE entities SET updated_at = datetime('now') WHERE id = ?
  `).run(id);
  updateEntityVersion(id);
}

export function updateEntityVersion(entityId: string): void {
  const db = getDatabase();

  // Fetch all observations for this entity, sorted by ID (UUID, stable order)
  const observations = db.prepare(
    'SELECT id, content FROM observations WHERE entity_id = ? ORDER BY id ASC'
  ).all(entityId) as Array<{ id: string; content: string }>;

  if (observations.length === 0) {
    db.prepare(
      'UPDATE entities SET version_hash = NULL, version_at = NULL WHERE id = ?'
    ).run(entityId);
    return;
  }

  // SHA-256 of concatenated content (sorted by observation ID)
  const hash = createHash('sha256');
  for (const obs of observations) {
    hash.update(obs.content);
    hash.update('\x00'); // null byte separator
  }
  const versionHash = hash.digest('hex');

  db.prepare(
    "UPDATE entities SET version_hash = ?, version_at = datetime('now') WHERE id = ?"
  ).run(versionHash, entityId);
}

export interface EntityVersion {
  name: string;
  version_hash: string | null;
  version_at: string | null;
  observation_count: number;
}

export function getEntityVersion(entityName: string): EntityVersion | null {
  const db = getDatabase();
  const row = db.prepare(`
    SELECT e.name, e.version_hash, e.version_at,
           (SELECT COUNT(*) FROM observations WHERE entity_id = e.id) as observation_count
    FROM entities e
    WHERE e.name = ?
  `).get(entityName) as (EntityVersion) | undefined;

  return row ?? null;
}

export function deleteEntity(id: string): boolean {
  const db = getDatabase();
  const name = db.prepare('SELECT name FROM entities WHERE id = ?').pluck().get(id) as string | undefined;
  if (name !== undefined) clearQueriesNaming(name);
  const result = db.prepare('DELETE FROM entities WHERE id = ?').run(id);
  return result.changes > 0;
}

/**
 * Entities with `query` in their name: the same name in another case first, then
 * most recently updated. In JavaScript, because SQLite folds A-Z only.
 */
export function searchEntities(query: string): Entity[] {
  const wanted = foldName(query);
  const holding = (getDatabase().prepare('SELECT * FROM entities ORDER BY updated_at DESC').all() as Entity[])
    .filter(entity => foldName(entity.name).includes(wanted));
  const isSame = (entity: Entity) => Number(foldName(entity.name) === wanted);
  return holding.sort((a, b) => isSame(b) - isSame(a)).slice(0, 10);
}
