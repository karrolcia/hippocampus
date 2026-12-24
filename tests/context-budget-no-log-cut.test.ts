import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unlinkSync, existsSync } from 'node:fs';

/**
 * The budget must hold on its own. With the append-only list off, nothing is
 * collapsed for being a log, so this fails if the log cut was doing the work.
 * Separate file because config is read once per process.
 */
const DB_PATH = join(tmpdir(), `hippo-test-context-budget-none-${process.pid}-${Date.now()}.db`);
process.env.HIPPO_PASSPHRASE = 'test-passphrase-for-context-budget-none';
process.env.HIPPO_DB_PATH = DB_PATH;
process.env.HIPPO_APPEND_ONLY_PREFIXES = 'none';
process.env.HIPPO_CONTEXT_MAX_CHARS = '15000';

const { initDatabase, closeDatabase } = await import('../src/db/index.js');
const { findOrCreateEntity } = await import('../src/db/entities.js');
const { createObservation } = await import('../src/db/observations.js');
const { createRelationship } = await import('../src/db/relationships.js');
const { context, serializeContext } = await import('../src/mcp/tools/context.js');

before(() => {
  initDatabase();
  const hub = findOrCreateEntity('hub', 'note');
  createObservation(hub.id, 'hub fact');
  for (let i = 0; i < 12; i++) {
    const log = findOrCreateEntity(`ops:daily-log:${i}`, 'operations');
    for (let j = 0; j < 30; j++) createObservation(log.id, `entry ${j} ` + 'x'.repeat(2000));
    createRelationship(hub.id, log.id, 'relates_to');
  }
});

after(() => {
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(DB_PATH + suffix)) unlinkSync(DB_PATH + suffix);
  }
});

test('the server-wide budget holds with the log cut switched off', async () => {
  const r = await context({ topic: 'hub' });
  assert.ok(serializeContext(r).length <= 15_000);
  assert.equal(r.related_entities.length, 12);
  assert.ok(r.related_entities.every(e => e.collapsed === 'preview' && e.observations.length === 1));
  assert.ok(serializeContext(await context({ topic: 'hub', maxChars: 0 })).length > 700_000);
});
