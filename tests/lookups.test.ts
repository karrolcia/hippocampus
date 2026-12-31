import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unlinkSync, existsSync } from 'node:fs';

const DB_PATH = join(tmpdir(), `hippo-test-lookups-${process.pid}-${Date.now()}.db`);
process.env.HIPPO_PASSPHRASE = 'test-passphrase-for-lookups';
process.env.HIPPO_DB_PATH = DB_PATH;
process.env.HIPPO_LOOKUP_DAYS = ''; // what compose forwards for an unset variable

const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
const { config, DEFAULT_LOOKUP_DAYS, DEFAULT_CONTEXT_MAX_CHARS } = await import('../src/config.js');
const { initDatabase, closeDatabase, getDatabase } = await import('../src/db/index.js');
const { recordLookup } = await import('../src/db/lookups.js');
const { findOrCreateEntity } = await import('../src/db/entities.js');
const { createMcpServer } = await import('../src/mcp/server.js');
const { remember } = await import('../src/mcp/tools/remember.js');
const { forget } = await import('../src/mcp/tools/forget.js');
const { mergeEntities } = await import('../src/mcp/tools/merge-entities.js');
const { context, serializeContext } = await import('../src/mcp/tools/context.js');
const { exportMemories } = await import('../src/mcp/tools/export.js');
const { reportMisses, MAYBE_REFUSED_CHARS } = await import('../src/mcp/tools/misses.js');
const { semanticSearch } = await import('../src/embeddings/embedder.js');

type Row = { id: number; connection: string; tool: string; query: string; ended: string; started: number; answered: number; chars: number; filters: string; format: string | null; reason: string | null; best_similarity: number | null };
const rows = () => getDatabase().prepare('SELECT * FROM lookups ORDER BY id').all() as Row[];
const clear = () => getDatabase().exec('DELETE FROM lookups');

async function connect() {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1' });
  await createMcpServer('full').connect(serverSide);
  await client.connect(clientSide);
  return async (name: string, args: Record<string, unknown>) => {
    const answer = await client.callTool({ name, arguments: args }) as { content: Array<{ text: string }>; isError?: boolean };
    return { text: answer.content[0].text, isError: answer.isError === true };
  };
}

before(async () => {
  initDatabase();
  await remember({ content: 'Nine steps for bringing assistants into a team, by M. Quillfeather.', entity: 'raw:framework:quillfeather-steps' });
  await remember({ content: 'Notes on which adoption steps to take first and which to leave.', entity: 'ops:log:winter-market' });
  await remember({ content: 'Heat pump serviced, filter replaced.', entity: 'house:pump' });
  await remember({ content: 'Pump spare parts are in the shed.', entity: 'house:pump-parts' });
  await remember({ content: 'Colour a.', entity: 'plan_b' });
  await remember({ content: 'Colour b.', entity: 'planXb' });
});

after(() => {
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) if (existsSync(DB_PATH + suffix)) unlinkSync(DB_PATH + suffix);
});

beforeEach(clear);

describe('context opens a name, never a guess (D36)', () => {
  const TOPIC = 'notes:quillfeather-adoption-steps';

  test('CONTROL: the closest text belongs to another entity, above the bar that used to open it', async () => {
    const [best] = await semanticSearch(TOPIC, { limit: 1, orderBy: 'similarity' });
    assert.ok(best.similarity >= 0.2);
    assert.notEqual(best.entity_name, TOPIC);
  });

  test('a name that does not exist opens nothing and suggests the name that shares its distinctive word', async () => {
    const result = await context({ topic: TOPIC });
    assert.equal(result.success, false);
    assert.equal(result.matched, 'none');
    assert.equal(result.entity, undefined);
    assert.equal(result.closest[0], 'raw:framework:quillfeather-steps');
    assert.doesNotMatch(result.message, /Found/);
  });

  test('a part of a name opens one, says so, and lists the others', async () => {
    const result = await context({ topic: 'pump' });
    assert.equal(result.matched, 'name_contains');
    assert.deepEqual([result.entity!.name, ...result.closest].sort(), ['house:pump', 'house:pump-parts']);
    assert.match(result.message, /^No entity is named "pump"/);
  });

  test('the name itself, in any case, wins over a newer name that contains it', async () => {
    getDatabase().prepare("UPDATE entities SET updated_at = '2000-01-01 00:00:00' WHERE name = 'house:pump'").run();
    const result = await context({ topic: 'House:Pump' });
    assert.equal(result.entity?.name, 'house:pump');
    assert.equal(result.matched, 'exact');
    assert.deepEqual(result.closest, []);
  });

  test('letters outside A-Z fold too, composed or not', async () => {
    await remember({ content: 'Bake for ten minutes.', entity: 'dish:Éclair' });
    for (const topic of ['dish:éclair', 'dish:e\u0301clair', 'DISH:ÉCLAIR']) {
      const result = await context({ topic });
      assert.deepEqual([topic, result.entity?.name, result.matched], [topic, 'dish:Éclair', 'exact']);
    }
    assert.equal((await context({ topic: 'éclair' })).matched, 'name_contains');
  });

  test('an underscore in a topic is an underscore, not any character', async () => {
    const result = await context({ topic: 'an_b' });
    assert.equal(result.entity?.name, 'plan_b');
    assert.deepEqual(result.closest, []);
  });

  test('the size budget holds with the longest names in the list of others', async () => {
    const id = findOrCreateEntity(`budget-${'x'.repeat(193)}`).id;
    for (let i = 0; i < 9; i++) findOrCreateEntity(`budget-${i}${'"'.repeat(192)}`);
    getDatabase().prepare("UPDATE entities SET updated_at = '2999-01-01 00:00:00' WHERE id = ?").run(id);
    await remember({ content: 'long '.repeat(3000), entity: `budget-${'x'.repeat(193)}` });
    getDatabase().prepare("UPDATE entities SET updated_at = '2999-01-01 00:00:00' WHERE id = ?").run(id);
    const result = await context({ topic: 'budget-', maxChars: 4000 });
    assert.ok(result.closest.length > 0);
    assert.ok(serializeContext(result).length <= 4000, `${serializeContext(result).length} chars`);
    assert.ok(result.entity!.observations[0].content.length > 0);
    getDatabase().exec("DELETE FROM entities WHERE name LIKE 'budget-%'");

    const quotes = '"'.repeat(198);
    for (let i = 0; i < 9; i++) await remember({ content: 'long '.repeat(3000), entity: `${quotes}${i}` });
    for (const maxChars of [4000, 4100, 5000, 40_000]) {
      const size = serializeContext(await context({ topic: quotes, maxChars })).length;
      assert.ok(size <= maxChars, `${size} chars for ${maxChars}`);
    }
    getDatabase().prepare('DELETE FROM entities WHERE name LIKE ?').run(`${quotes}%`);
  });
});

describe('every lookup leaves one row', () => {
  test('how it ended, what it returned and the exact size of the answer', async () => {
    const call = await connect();
    const recalled = await call('recall', { query: 'heat pump service', format: 'wire' });
    const opened = await call('context', { topic: 'house:pump' });
    const part = await call('context', { topic: 'parts' });
    const none = await call('context', { topic: 'boat:engine' });
    const bad = await call('recall', { query: 'heat pump', since: 'last week' });
    assert.ok(bad.isError);

    assert.deepEqual(rows().map(r => [r.tool, r.query, r.ended, r.chars]), [
      ['recall', 'heat pump service', 'found', recalled.text.length],
      ['context', 'house:pump', 'found', opened.text.length],
      ['context', 'parts', 'name_contains', part.text.length],
      ['context', 'boat:engine', 'no_such_name', none.text.length],
      ['recall', 'heat pump', 'error', bad.text.length],
    ]);
    const returned = getDatabase().prepare(`
      SELECT e.name FROM lookup_entities l JOIN entities e ON e.id = l.entity_id WHERE l.lookup_id = ?
    `).pluck().all(rows()[0].id);
    assert.ok(returned.includes('house:pump'));
  });

  test('the order of the answer, the best similarity, and which filters were set but not their values', async () => {
    const call = await connect();
    const full = JSON.parse((await call('recall', { query: 'pump', limit: 5, since: '2020-01-01', type: undefined })).text);
    const [row] = rows();
    assert.equal(row.filters, 'since');
    assert.equal(row.format, 'full');
    assert.equal(row.best_similarity, Math.max(...full.memories.flatMap((m: { similarity?: number }) => m.similarity ?? [])));
    assert.ok(row.started <= row.answered);
    const stored = getDatabase().prepare(`
      SELECT e.name FROM lookup_entities l JOIN entities e ON e.id = l.entity_id WHERE l.lookup_id = ? ORDER BY l.position
    `).pluck().all(row.id);
    assert.deepEqual(stored, [...new Set(full.memories.map((m: { entity: string }) => m.entity))]);
  });

  test('a call refused for its arguments leaves one too, and one only', async () => {
    const call = await connect();
    const refused: Array<[string, Record<string, unknown>, string]> = [
      ['recall', { query: 'a', limit: 100 }, 'a'],
      ['recall', { query: 'q'.repeat(501) }, 'q'.repeat(500)],
      ['recall', { query: 'b', from: 'yesterday' }, 'b'],
      ['recall', {}, ''],
      ['context', { topic: 't'.repeat(201) }, 't'.repeat(201)],
      ['context', { entity: 'c', max_chars: 100 }, 'c'],
    ];
    for (const [name, args] of refused) {
      const failed = await call(name, args).then(answer => answer.isError, () => true);
      assert.ok(failed, JSON.stringify(args).slice(0, 60));
    }
    assert.deepEqual(rows().map(r => [r.tool, r.query, r.ended]), refused.map(([name, , query]) => [name, query, 'error']));
    assert.deepEqual(rows().map(r => r.reason), ['invalid_argument', 'invalid_argument', 'unknown_argument', 'invalid_argument', 'invalid_argument', 'invalid_argument']);
    assert.ok(rows().every(r => r.chars > 0));
    clear();
    await call('context', { topic: 'house:pump', offset: 2, max_chars: 100 });
    assert.deepEqual(rows(), [], 'a refused later page');
    await call('recall', { query: 'pump', offset: 2 }).catch(() => undefined);
    assert.equal(rows().length, 1, 'recall has no pages');
  });

  test('one id per connection', async () => {
    const [a, b] = [await connect(), await connect()];
    await a('context', { topic: 'house:pump' });
    await a('context', { topic: 'plan_b' });
    await b('context', { topic: 'plan_b' });
    const ids = rows().map(r => r.connection);
    assert.equal(ids[0], ids[1]);
    assert.notEqual(ids[1], ids[2]);
  });

  test('a later page and a call that is not a lookup leave none', async () => {
    const call = await connect();
    await call('context', { topic: 'house:pump', offset: 1 });
    await call('check_version', { entity: 'house:pump' });
    await call('export', { format: 'wire', entity: 'house:pump' });
    assert.deepEqual(rows(), []);
  });

  test('a lookup that cannot be recorded is still answered, and the log does not say what it was', async () => {
    const db = getDatabase();
    const logged: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => { logged.push(args.join(' ')); };
    db.exec('ALTER TABLE lookups RENAME TO lookups_away');
    try {
      const answer = await (await connect())('context', { topic: 'house:pump' });
      assert.equal(JSON.parse(answer.text).entity.name, 'house:pump');
    } finally {
      db.exec('ALTER TABLE lookups_away RENAME TO lookups');
      console.error = original;
    }
    assert.equal(logged.length, 1);
    assert.doesNotMatch(logged[0], /pump/);
  });

  test('the server log and the exports never hold a query', async () => {
    const logged: string[] = [];
    const originals = { log: console.log, error: console.error, warn: console.warn };
    for (const key of ['log', 'error', 'warn'] as const) console[key] = (...args: unknown[]) => { logged.push(args.join(' ')); };
    try {
      const call = await connect();
      await call('recall', { query: 'zanzibar ferry timetable' });
      await call('context', { topic: 'zanzibar' });
    } finally {
      Object.assign(console, originals);
    }
    assert.equal(rows().length, 2);
    assert.deepEqual(logged.filter(line => /zanzibar/i.test(line)), []);
    for (const format of ['json', 'markdown', 'wire', 'obsidian', 'claude-md'] as const) {
      assert.doesNotMatch(exportMemories({ format }).data, /zanzibar/i);
    }
  });
});

describe('lookups go away', () => {
  const lookup = (query: string, entities: string[] = []) =>
    ({ connection: 'c', tool: 'recall' as const, query, end: 'found' as const, started: Date.now(), chars: 1, entities });

  test('after the set number of days, on the next lookup; a blank setting means the default', () => {
    assert.equal(config.lookupDays, DEFAULT_LOOKUP_DAYS);
    const now = Date.now();
    recordLookup(lookup('old'), now - 91 * 86_400_000);
    recordLookup(lookup('recent'), now - 89 * 86_400_000);
    recordLookup(lookup('new'), now);
    assert.deepEqual(rows().map(r => r.query), ['recent', 'new']);
    assert.equal(reportMisses(365).days, DEFAULT_LOOKUP_DAYS, 'claimed a longer window than is kept');
  });

  test('0 days keeps nothing, deletes what was there, and the report says it is off', () => {
    recordLookup(lookup('before'));
    config.lookupDays = 0;
    try {
      recordLookup(lookup('after'));
      assert.deepEqual(rows(), []);
      const report = reportMisses(30);
      assert.equal(report.recording, false);
      assert.equal(report.share_without_sign_of_a_miss, null);
    } finally {
      config.lookupDays = DEFAULT_LOOKUP_DAYS;
    }
  });

  test('the words go with the entity they returned or named; the row stays', async () => {
    await remember({ content: 'Likes sailing.', entity: 'person:Zoë' });
    recordLookup(lookup('who likes sailing', ['person:Zoë']));
    recordLookup(lookup('PERSON:ZOË birthday'));
    recordLookup(lookup('house', ['house:pump']));
    forget({ entity: 'person:Zoë' });
    assert.deepEqual(rows().map(r => r.query), ['', '', 'house']);
  });

  test('the trigger alone clears them too, for an older version on this schema', () => {
    findOrCreateEntity('person:tamsin');
    recordLookup(lookup('sailing', ['person:tamsin']));
    recordLookup(lookup('Person:Tamsin birthday'));
    recordLookup(lookup('house', ['house:pump']));
    getDatabase().prepare("DELETE FROM entities WHERE name = 'person:tamsin'").run();
    assert.deepEqual(rows().map(r => r.query), ['', '', 'house']);
  });

  test('a merge forgets nothing: the lookups of the source move to the target', async () => {
    await remember({ content: 'Heat pump, second note.', entity: 'house:pump-double' });
    recordLookup(lookup('house:pump-double noise', ['house:pump-double', 'house:pump']));
    recordLookup(lookup('noise', ['house:pump-double']));
    await mergeEntities({ source_entities: ['house:pump-double'], target_entity: 'house:pump' });
    assert.deepEqual(rows().map(r => r.query), ['house:pump-double noise', 'noise']);
    const linked = getDatabase().prepare('SELECT e.name FROM lookup_entities l JOIN entities e ON e.id = l.entity_id').pluck().all();
    assert.deepEqual(linked, ['house:pump', 'house:pump']);
  });

  test('and with a single memory that is forgotten, by id or by content', async () => {
    for (const byId of [true, false]) {
      clear();
      const { observationId } = await remember({ content: 'Tamsin has a peanut allergy.', entity: 'health' });
      recordLookup(lookup('peanut allergy', ['health']));
      recordLookup(lookup('house', ['house:pump']));
      forget(byId ? { observation_id: observationId } : { entity: 'health', content: 'Tamsin has a peanut allergy.' });
      assert.deepEqual(rows().map(r => r.query), ['', 'house']);
    }
  });
});

describe('consolidate mode "misses"', () => {
  const START = Date.now() - 3_600_000;
  type End = Parameters<typeof recordLookup>[0]['end'];
  /** [seconds from the start, tool, query, end, entities, connection]. Answered 200 ms after the call came in. */
  type Step = [number, 'recall' | 'context', string, End, string[]?, string?];
  const play = (...steps: Step[]) => {
    for (const [second, tool, query, end, entities = [], connection = 'a'] of steps) {
      const started = START + second * 1000;
      recordLookup({ connection, tool, query, end, started, chars: 100, entities }, started + 200);
    }
    return reportMisses(30);
  };
  const open = (second: number, name: string, connection?: string): Step => [second, 'context', name, 'found', [name], connection];
  const listed = (report: ReturnType<typeof reportMisses>) => report.misses.map(m => [m.query, m.miss, m.then_opened, m.support]);

  before(async () => {
    for (const name of ['boat:engine', 'tax:2026', 'raw:quillnotes', 'log:a', 'log:b', 'log:c', 'log:d', 'log:e', 'log:gallery', 'log:kitchen']) {
      await remember({ content: `What the note about ${name} says.`, entity: name });
    }
  });

  test('a name that does not exist, then the right one', () => {
    const report = play([0, 'context', 'pump-house', 'no_such_name'], open(5, 'house:pump'));
    assert.equal(report.certain_misses.no_such_name, 1);
    assert.equal(report.share_without_sign_of_a_miss, 0.5);
    assert.deepEqual(listed(report), [['pump-house', 'no_such_name', 'house:pump', 'name']]);
    assert.equal(report.clear_pairs, 1);
  });

  test('a suggested name that is then opened is what was meant, though no word is shared', () => {
    const report = play([0, 'context', 'heating', 'no_such_name', ['boat:engine', 'house:pump']], open(5, 'house:pump'));
    assert.deepEqual(listed(report), [['heating', 'no_such_name', 'house:pump', 'suggested']]);
  });

  test('a search in other words is listed with both, for the reader to judge, and is not a clear pair', () => {
    const report = play(
      [0, 'recall', 'warm water machine', 'found', ['plan_b']],
      [10, 'recall', 'cellar unit', 'found', ['house:pump']],
      open(20, 'house:pump'),
      [100, 'recall', 'warm water machine', 'found', ['plan_b'], 'b'],
      [110, 'recall', 'cellar unit', 'found', ['house:pump'], 'b'],
      open(120, 'house:pump', 'b')
    );
    assert.deepEqual(report.rephrasings, [{ query: 'warm water machine', then_searched: 'cellar unit', opened: 'house:pump', times: 2 }]);
    assert.equal(report.unclear.then_other_words, 2);
    assert.equal(report.clear_pairs, 0);
    assert.deepEqual(report.misses, []);
  });

  test('the same words that work the second time are nothing to learn', () => {
    for (const [end, filters] of [['degraded', []], ['nothing_found', ['type']], ['found', []]] as const) {
      clear();
      recordLookup({ connection: 'a', tool: 'recall', query: 'pump machine', end, filters: [...filters], started: START, chars: 1, entities: [] }, START + 100);
      const report = play([10, 'recall', 'Pump machine', 'found', ['house:pump']], open(20, 'house:pump'));
      assert.equal(report.clear_pairs, 0, end);
      assert.deepEqual(report.rephrasings, [], end);
    }
  });

  test('the index first and then the full text of the same search is not searching again', () => {
    for (const [i, format] of ['index', 'full'].entries()) {
      recordLookup({ connection: 'a', tool: 'recall', query: 'pump', end: 'found', format, started: START + i * 5000, chars: 1, entities: ['house:pump'] }, START + i * 5000 + 200);
    }
    assert.equal(reportMisses(30).share_without_sign_of_a_miss, 1);
  });

  test('but the other way round, or with another filter, it is', () => {
    for (const [first, second, filters] of [['full', 'index', []], ['index', 'full', ['type']]] as const) {
      clear();
      for (const [i, format] of [first, second].entries()) {
        recordLookup({ connection: 'a', tool: 'recall', query: 'pump', end: 'found', format, filters: i === 0 ? [...filters] : [], started: START + i * 5000, chars: 1, entities: ['house:pump'] }, START + i * 5000 + 200);
      }
      assert.equal(reportMisses(30).possible_misses.searched_again, 1);
    }
  });

  test('of many rephrasings the most recent come first, and only the last searches before the open count', () => {
    const report = play(
      [0, 'recall', 'subject one', 'found', ['plan_b']],
      [10, 'recall', 'topic two', 'found', ['plan_b']],
      [20, 'recall', 'matter three', 'found', ['plan_b']],
      [30, 'recall', 'cellar unit', 'found', ['house:pump']],
      open(40, 'house:pump')
    );
    assert.deepEqual(report.rephrasings.map(r => r.query), ['matter three', 'topic two']);
  });

  test('a busy session does not make the report slow', () => {
    getDatabase().transaction(() => {
      for (let i = 0; i < 3000; i++) {
        const started = START + i * 1100;
        recordLookup({ connection: 'a', tool: i % 2 ? 'context' : 'recall', query: 'cellar unit', end: 'found', format: 'full', started, chars: 1, entities: i % 2 ? ['house:pump'] : ['plan_b'] }, started + 100);
      }
    })();
    const start = performance.now();
    reportMisses(30);
    const ms = performance.now() - start;
    assert.ok(ms < 3000, `${Math.round(ms)} ms`);
  });

  test('the prefix of a name is no evidence for it', () => {
    const report = play([0, 'context', 'house insurance', 'no_such_name'], open(300, 'house:pump'));
    assert.deepEqual(listed(report), [['house insurance', 'no_such_name', null, null]]);
  });

  test('the share leaves out what could not be judged', () => {
    for (let i = 0; i < 10; i++) recordLookup({ connection: 'a', tool: 'recall', query: `subject${i}`, end: 'found', started: START + i * 20_000, chars: 1, entities: ['plan_b'] }, START + i * 20_000 + 200);
    const report = reportMisses(30);
    assert.equal(report.unclear.then_other_words, 9);
    assert.equal(report.share_without_sign_of_a_miss, 1);
  });

  test('opening an answer and then asking the same again is unclear', () => {
    const report = play(
      [0, 'recall', 'pump service', 'found', ['house:pump']],
      open(10, 'house:pump'),
      [20, 'recall', 'pump service', 'found', ['house:pump']]
    );
    assert.equal(report.unclear.opened_then_searched_again, 1);
    assert.deepEqual(report.misses, []);
  });

  test('an entity the search did return is not something to learn, however late it is opened', () => {
    const report = play(
      [0, 'recall', 'pump cellar', 'found', ['house:pump']],
      [10, 'recall', 'cellar heating', 'found', ['house:pump']],
      open(20, 'house:pump')
    );
    assert.deepEqual(listed(report), [['pump cellar', 'searched_again', null, null]]);
  });

  test('opening something the search did not return is a possible miss; without evidence it is no pair', () => {
    const report = play(
      [0, 'recall', 'pump', 'found', ['house:pump', 'plan_b']],
      open(5, 'house:pump'),
      [100, 'recall', 'colours', 'found', ['plan_b'], 'b'],
      open(105, 'house:pump', 'b')
    );
    assert.deepEqual(listed(report), [['colours', 'opened_something_else', 'house:pump', null]]);
    assert.equal(report.misses[0].certain, false);
    assert.equal(report.clear_pairs, 0);
  });

  test('part of a name that opened the wrong one of several', () => {
    const report = play(
      [0, 'context', 'waterpump', 'no_such_name', ['house:pump', 'house:pump-parts']],
      [5, 'context', 'pump', 'name_contains', ['house:pump-parts']],
      open(10, 'house:pump')
    );
    assert.equal(report.possible_misses.opened_another_name, 1);
    assert.deepEqual(listed(report).sort(), [
      ['pump', 'opened_another_name', 'house:pump', 'name'],
      ['waterpump', 'no_such_name', 'house:pump', 'suggested'],
    ]);
  });

  test('calls sent together are one step: what a sibling found says nothing about this one', () => {
    const report = play(
      [0, 'recall', 'tax deadline', 'found', ['tax:2026']],
      [0.1, 'recall', 'motor winter service', 'found', ['boat:engine']],
      open(10, 'boat:engine'),
      open(10.1, 'tax:2026')
    );
    assert.deepEqual(report.misses, []);
    assert.equal(report.share_without_sign_of_a_miss, 1);
  });

  test('on a slow server too, where calls sent together are answered seconds apart', () => {
    for (let i = 0; i < 5; i++) {
      const started = START + i * 530;
      recordLookup({ connection: 'a', tool: 'recall', query: `cellar ${i}`, end: 'found', started, chars: 1, entities: [] }, started + 529);
    }
    assert.deepEqual(reportMisses(30).misses, []);
  });

  test('two wrong names sent together are each paired with their own', () => {
    const report = play(
      [0, 'context', 'quillnotes-old', 'no_such_name', ['raw:quillnotes', 'plan_b']],
      [0.1, 'context', 'motor', 'no_such_name', ['boat:engine', 'house:pump']],
      open(10, 'raw:quillnotes'),
      open(10.1, 'boat:engine')
    );
    assert.deepEqual(listed(report).sort(), [
      ['motor', 'no_such_name', 'boat:engine', 'suggested'],
      ['quillnotes-old', 'no_such_name', 'raw:quillnotes', 'name'],
    ]);
  });

  test('coming next is not enough: no pair without evidence, none for an error, none across a new question', () => {
    const report = play(
      [0, 'context', 'zebra crossing', 'no_such_name'],
      open(400, 'tax:2026'),
      [0, 'context', 'house:pump', 'error', [], 'b'],
      open(5, 'house:pump', 'b'),
      [0, 'recall', 'cellar machine', 'nothing_found', [], 'c'],
      [10, 'recall', 'holiday ferry', 'found', ['plan_b'], 'c'],
      [20, 'recall', 'cellar heating', 'found', ['house:pump'], 'c'],
      open(30, 'house:pump', 'c')
    );
    assert.deepEqual(listed(report).sort(), [
      ['cellar machine', 'nothing_found', null, null],
      ['house:pump', 'error', null, null],
      ['zebra crossing', 'no_such_name', null, null],
    ]);
  });

  test('a word that half the store has does not make two searches the same question', () => {
    const report = play(
      [0, 'recall', 'what does the log gallery say', 'found', ['log:gallery']],
      [10, 'recall', 'what does the log kitchen say', 'found', ['log:kitchen']],
      open(20, 'log:kitchen')
    );
    assert.deepEqual(report.misses, []);
    assert.equal(report.unclear.then_other_words, 1, 'and it is not reported as fine either');
    assert.equal(report.without_sign_of_a_miss, 2);
  });

  test('an empty answer to a filtered search, and a name that is saved later, are not misses', () => {
    recordLookup({ connection: 'a', tool: 'recall', query: 'boat', end: 'nothing_found', filters: ['since'], started: START, chars: 1, entities: [] }, START + 100);
    recordLookup({ connection: 'a', tool: 'context', query: 'TAX:2026', end: 'no_such_name', started: START + 5000, chars: 1, entities: [] }, START + 5100);
    const report = reportMisses(30);
    assert.deepEqual(report.misses, []);
    assert.deepEqual(report.unclear, { maybe_refused_for_size: 0, empty_with_a_filter: 1, name_saved_later: 1, then_other_words: 0, opened_then_searched_again: 0 });
    assert.equal(report.share_without_sign_of_a_miss, null);
  });

  test('a reaction is on the same connection and within ten minutes', () => {
    const report = play(
      [0, 'recall', 'pump cellar', 'found', ['plan_b']],
      open(2, 'house:pump', 'other'),
      [700, 'recall', 'pump cellar', 'found', ['plan_b']]
    );
    assert.deepEqual(report.misses, []);
  });

  test('forgetting one memory does not join what came before it to what came after', async () => {
    const { observationId } = await remember({ content: 'Passing remark.', entity: 'passing' });
    play([0, 'context', 'zebra-pump', 'no_such_name'], [5, 'recall', 'ferry', 'found', ['passing']], open(10, 'house:pump'));
    forget({ observation_id: observationId });
    assert.deepEqual(listed(reportMisses(30)), [['zebra-pump', 'no_such_name', null, null]]);
  });

  test('the same miss is listed once with its count, and a clear pair comes first', () => {
    const report = play(
      [0, 'context', 'nowhere', 'no_such_name'],
      [2000, 'context', 'Nowhere', 'no_such_name'],
      [2700, 'context', 'pump-house', 'no_such_name', [], 'b'],
      open(2705, 'house:pump', 'b')
    );
    assert.deepEqual(report.misses.map(m => [m.query, m.times]), [['pump-house', 1], ['nowhere', 2]]);
  });

  test('an answer a client may have refused is not counted as fine, whatever the budget is', () => {
    const budget = config.contextMaxChars;
    config.contextMaxChars = 70_000;
    try {
      for (const [tool, chars] of [['recall', MAYBE_REFUSED_CHARS + 1], ['context', 68_255], ['context', MAYBE_REFUSED_CHARS]] as const) {
        recordLookup({ connection: tool, tool, query: 'house:pump', end: 'found', started: Date.now(), chars, entities: ['house:pump'] });
      }
      const report = reportMisses(30);
      assert.deepEqual(report.large_answers, { over_chars: MAYBE_REFUSED_CHARS, recall: 1, context: 1, largest: 68_255 });
      assert.equal(report.unclear.maybe_refused_for_size, 2);
      assert.equal(report.without_sign_of_a_miss, 1);
      assert.equal(report.share_without_sign_of_a_miss, 1);
    } finally {
      config.contextMaxChars = budget;
    }
  });

  test('the report stays small and says what it left out', () => {
    for (let i = 0; i < 200; i++) {
      const [connection, chars] = [`${i}`, 1];
      recordLookup({ connection, tool: 'recall', query: `${i} ${'q'.repeat(490)}`, end: 'nothing_found', started: START, chars, entities: [] }, START + 200);
      recordLookup({ connection, tool: 'recall', query: `${i} ${'w'.repeat(490)}`, end: 'found', started: START + 5000, chars, entities: ['house:pump'] }, START + 5200);
      recordLookup({ connection, tool: 'context', query: 'house:pump', end: 'found', started: START + 9000, chars, entities: ['house:pump'] }, START + 9200);
    }
    const report = reportMisses(30);
    assert.equal(report.rephrasings.length + report.rephrasings_omitted, 200);
    assert.ok(JSON.stringify(report, null, 2).length < DEFAULT_CONTEXT_MAX_CHARS);
    assert.equal(report.misses.length + report.misses_omitted, 200);
    assert.ok(report.misses.length > 0);
  });

  test('through the tool, with age_days as the window', async () => {
    recordLookup({ connection: 'a', tool: 'recall', query: 'older', end: 'nothing_found', started: Date.now(), chars: 1, entities: [] }, Date.now() - 10 * 86_400_000);
    const call = await connect();
    const week = JSON.parse((await call('consolidate', { mode: 'misses', age_days: 7 })).text);
    assert.equal(week.lookups, 0);
    assert.equal(week.share_without_sign_of_a_miss, null);
    const month = JSON.parse((await call('consolidate', { mode: 'misses' })).text);
    assert.equal(month.certain_misses.nothing_found, 1);
  });
});

test('a V7 database gets the new tables and keeps its data', () => {
  const db = getDatabase();
  const before = (db.prepare('SELECT COUNT(*) AS n FROM observations').get() as { n: number }).n;
  db.exec('DROP TRIGGER clear_lookups_of_entity; DROP TABLE lookup_entities; DROP TABLE lookups; UPDATE schema_version SET version = 7;');
  closeDatabase();
  initDatabase();
  assert.equal((getDatabase().prepare('SELECT COUNT(*) AS n FROM observations').get() as { n: number }).n, before);
  assert.equal(getDatabase().prepare('SELECT version FROM schema_version').pluck().get(), 8);
  recordLookup({ connection: 'a', tool: 'recall', query: 'q', end: 'found', started: Date.now(), chars: 1, entities: ['house:pump'] });
  assert.equal(rows().length, 1);
});
