import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unlinkSync, existsSync } from 'node:fs';

const DB_PATH = join(tmpdir(), `hippo-test-recall-named-${process.pid}-${Date.now()}.db`);
process.env.HIPPO_PASSPHRASE = 'test-passphrase-for-recall-named';
process.env.HIPPO_DB_PATH = DB_PATH;

const { initDatabase, closeDatabase, getDatabase } = await import('../src/db/index.js');
const { recall } = await import('../src/mcp/tools/recall.js');
const { createObservation, findNamedEntities } = await import('../src/db/observations.js');
const { findOrCreateEntity } = await import('../src/db/entities.js');
const { generateEmbedding, semanticSearch, storeEmbedding } = await import('../src/embeddings/embedder.js');

/**
 * The lookups that started D33, on a store shaped like the one they failed on:
 * the entity is a long document with "cherny" in its name and the full name
 * once in its text, beside shorter notes and logs that mention him too.
 */
const TARGET = 'notes:cherny-adoption-steps';
const LOOKUPS = ['Cherny', 'Boris Cherny', 'Hippocampus origin, where we started, Cherny framework'];

type Full = { count: number; memories: Array<{ entity: string; content: string; similarity?: number }> };
const ask = (query: string, extra: Record<string, unknown> = {}) =>
  recall({ query, limit: 10, spread: false, format: 'full', ...extra } as Parameters<typeof recall>[0]) as Promise<Full>;
const entities = (r: Full) => r.memories.map(m => m.entity);
const named = (query: string, extra = {}) => findNamedEntities({ query, ...extra }).map(m => m.entity_name);

const add = (name: string, content: string, type = 'note', kind?: string) =>
  createObservation(findOrCreateEntity(name, type).id, content, undefined, undefined, kind);

/** A row whose cosine to `query` is exactly `cosine`. */
async function place(name: string, content: string, query: string, cosine: number, type = 'note'): Promise<void> {
  const q = await generateEmbedding(query);
  const axis = q.reduce((min, v, i) => (Math.abs(v) < Math.abs(q[min]) ? i : min), 0);
  const side = q.map((v, i) => (i === axis ? 1 : 0) - q[axis] * v);
  const length = Math.hypot(...side);
  storeEmbedding(findOrCreateEntity(name, type).id, add(name, content, type).id,
    q.map((v, i) => cosine * v + (Math.sqrt(1 - cosine ** 2) * side[i]) / length), content);
}

before(async () => {
  initDatabase();
  add(TARGET, 'Four steps by which a team takes up a new tool, from trying to relying on it. '.repeat(50) + 'Source: Boris Cherny.');
  for (let i = 0; i < 12; i++) add(i % 2 ? `ops:daily-log:area-${i}` : `thought-${i}`, `Read Boris Cherny, note ${i}`);
  // Sixty scored rows for each lookup, so every limit is filled before the target.
  for (const [l, query] of LOOKUPS.entries()) {
    for (let i = 0; i < 60; i++) await place(`topic-${l}-${i}`, `hippocampus framework item ${i}`, query, 0.9 - i / 100);
  }
  for (const i of [1, 2, 3, 4, 5, 6, 7]) add(`framework:number-${i}`, 'where we started with hippocampus, origin story');
  add('project:hippocampus', 'where we started');

  add('person:boris-kowalski', 'plays chess');
  add('kafé-łódź', 'closed on Mondays');
  add('artifact:x', 'art');
  add('note-2026', 'a year');

  // Common in the text, though in one name only.
  add('what-good-looks-like', 'a standard');
  for (let i = 0; i < 30; i++) add(`filler-${i}`, `what happened on day ${i}, roving about`);
  add('prospect:rovi', 'an investor');

  // Another Anna, and the note that has the whole name.
  for (let i = 0; i < 9; i++) await place(`bank-${i}`, 'about gaskets', 'Anna Virtanen', 0.95 - i / 100);
  await place('meeting-notes', 'Met Anna Virtanen from the bank.', 'Anna Virtanen', 0.5);
  add('person:anna-kowalska', 'Physiotherapist.');

  // Names that differ only in a number, the right one neither first nor last.
  for (const day of ['11-30', '12-14', '12-07']) add(`artifact:weekly-digest-2026-${day}`, 'a digest');

  for (const q of ['q1', 'q3', 'q2']) add(`tax:vat-return-${q}`, 'filed');

  // A namesake for each word of three letters, none for the short part.
  for (let i = 0; i < 6; i++) await place(`road-${i}`, 'about gaskets', 'Phase 2', 0.95 - i / 100);
  add('phase-1-plan', 'the plan');
  add('spring-note', 'Phase 2 starts in May.');

  // Logs, all scored, and documents that only talk about daily logs.
  for (let i = 0; i < 8; i++) await place(`ops:daily-log:unit-${i}`, `did things on day ${i}`, 'daily log', 0.95 - i / 100, 'operations');
  for (let i = 0; i < 4; i++) add(`handbook-${i}`, 'Write a daily log entry when you stop.');

  // All words in name and text together, beside a row with the whole query.
  for (let i = 0; i < 6; i++) await place(`pond-${i}`, 'about gaskets', 'Otto Heron', 0.95 - i / 100);
  add('person:otto', 'a heron, he says');
  add('pond-note', 'Otto Heron');

  // The same three words in another order.
  add('zebra-gecko-heron', 'x');
  add('client:heron-gecko-zebra', 'x');
  add('gecko-a', 'x');
  add('heron-a', 'x');
  add('heron-b', 'x');

  // In five names, in six, in five plus one that has no rows.
  for (let i = 0; i < 5; i++) add(`ibex-${'abcde'[i]}`, 'x', 'note', 'species');
  for (let i = 0; i < 6; i++) add(`lynx-${'abcdef'[i]}`, 'x');
  findOrCreateEntity('ibex-empty', 'note');

  // In 25 texts, in 26, and in 26 capitalised in another script.
  add('project:marmot', 'x');
  add('project:badger', 'x');
  add('договор-оплата', 'x');
  add('dom-łódka', 'x');
  add('dom-żaba', 'x');
  for (let i = 0; i < 26; i++) add(`count-${i}`, `${i < 25 ? 'marmot ' : ''}badger Оплата ${i % 2 ? 'Łódka' : 'łódka'.normalize('NFD')} ${i < 25 ? 'Żaba' : 'żabami'}`);

  add('count-other', 'supermarmot');
  add('count-more', 'marmots');

  add('ab-team', 'x');
  add('yak', 'x');
  add('client:walrus', 'the walrus pays in fourteen days');
  add('client:walrus', 'when do we agree and what did they say about the rest');

  // In the answer already, as its last scored row and as one of two.
  for (let i = 0; i < 9; i++) await place(`near-${i}`, 'about gaskets', 'quarterly tapir review', 0.95 - i / 100);
  await place('project:tapir', 'the review', 'quarterly tapir review', 0.5);
  add('tapir-log', 'tapir', 'log');

  // Every row of the answer is named, by one word or by two.
  await place('okapi', 'first', 'okapi zebu', 0.9);
  await place('zebu', 'second', 'okapi zebu', 0.8);
  await place('okapi-farm', 'third, a zebu', 'okapi zebu', 0.7);
  add('okapi-zebu-trip', 'fourth');

  // The row that shares most with the query, not the newest.
  add('client:narwhal', 'narwhal pays invoices late');
  add('client:narwhal', 'moved to a new office');
  add('client:narwhal', 'a narwhal called');
  add('client:narwhal', 'invoices go to finance', 'client', 'fact');
  for (let i = 0; i < 12; i++) await place(`inv-${i}`, 'about paper', 'does narwhal pay invoices late', 0.9 - i / 100);
});

beforeEach(() => {
  getDatabase().prepare('UPDATE observations SET recall_count = 0').run();
});

after(() => {
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(DB_PATH + suffix)) unlinkSync(DB_PATH + suffix);
  }
});

describe('the lookups that failed', () => {
  for (const query of LOOKUPS) {
    test(`PRECONDITION: semantic search fills every limit without it (${query})`, async () => {
      const rows = await semanticSearch(query, { limit: 50, minSimilarity: 0.15 });
      assert.equal(rows.length, 50);
      assert.ok(!rows.some(r => r.entity_name === TARGET));
    });
    for (const limit of [6, 12, 50]) {
      test(`${query} at limit ${limit}`, async () => {
        const r = await ask(query, { limit });
        assert.equal(r.memories.length, limit);
        assert.equal(entities(r).filter(e => e === TARGET).length, 1);
        assert.ok(r.memories.filter(m => m.similarity === undefined).length <= 2, 'him, and at most the other Boris');
      });
    }
  }
});

describe('what a query names', () => {
  test('hyphen, colon, underscore, space and case make no difference, accents do', () => {
    for (const query of ['Boris Kowalski', 'boris_kowalski', 'chess with KOWALSKI?']) {
      assert.equal(named(query)[0], 'person:boris-kowalski');
    }
    assert.deepEqual(named('weekend in ŁÓDŹ'), ['kafé-łódź']);
    assert.deepEqual(named('weekend in ŁÓDŹ'.normalize('NFD')), ['kafé-łódź']);
    assert.deepEqual(named('weekend in lodz'), []);
  });

  test('part of a word, a number and a word that is everywhere name nothing', () => {
    assert.deepEqual(named('modern art'), []);
    assert.deepEqual(named('dinner near Rovi'), ['prospect:rovi'], 'roving is not Rovi');
    assert.deepEqual(named('plans for 2026'), []);
    assert.deepEqual(named('tell me what happened'), [], 'in one name, but all over the text');
    assert.deepEqual(named('framework'), [], 'in too many names');
  });

  test('the whole name counts even when its words are common', () => {
    assert.deepEqual(named('what good looks like')[0], 'what-good-looks-like');
    assert.deepEqual(named('filler 3'), ['filler-3']);
  });

  test('a word in up to five names and 25 texts counts, one more does not', () => {
    assert.equal(named('about the ibex please').length, 5, 'an entity without rows is not one of the names');
    assert.deepEqual(named('about the lynx please'), []);
    assert.deepEqual(named('about the marmot please'), ['project:marmot']);
    assert.deepEqual(named('about the badger please'), []);
    assert.deepEqual(named('расскажи про оплата пожалуйста'), [], 'capitals count in every script');
    assert.deepEqual(named('gdzie jest moja łódka'), [], 'so do accents, however they are stored');
    assert.deepEqual(named('gdzie jest moja żaba'), ['dom-żaba']);
  });

  test('a query of one or two words is a lookup, however often the text has them', () => {
    assert.deepEqual(named('badger'), ['project:badger']);
    assert.deepEqual(named('badger status'), ['project:badger']);
    assert.deepEqual(named('is it badger'), [], 'short words count as words here');
  });

  test('three letters can name something, two cannot', () => {
    assert.deepEqual(named('news from the yak'), ['yak']);
    assert.deepEqual(named('news from the ab people'), []);
  });

  test('a number picks between names that share their words', () => {
    assert.equal(named('weekly digest of 2026-12-14')[0], 'artifact:weekly-digest-2026-12-14');
    assert.equal(named('weekly digest of 2026-12-07')[0], 'artifact:weekly-digest-2026-12-07');
    assert.equal(named('how did the vat return go in Q3')[0], 'tax:vat-return-q3');
  });

  test('a rarer word weighs more, and the same words weigh the same in any order', () => {
    assert.deepEqual(named('was the zebra near a gecko or a heron').slice(0, 2), ['zebra-gecko-heron', 'client:heron-gecko-zebra']);
    assert.ok(named('the rare tapir and an ibex').indexOf('project:tapir') < named('the rare tapir and an ibex').indexOf('ibex-a'));
  });

  test('more and rarer shared words come first', () => {
    assert.deepEqual(named('okapi zebu'), ['okapi-zebu-trip', 'okapi-farm', 'zebu', 'okapi']);
    assert.deepEqual(named('tapir'), ['tapir-log', 'project:tapir'], 'shortest name on a tie');
  });

  test('between two that share one word in the name, the one whose text has the rest', () => {
    assert.deepEqual(named('Boris Cherny'), [TARGET, 'person:boris-kowalski']);
  });

  test('kind and since restrict it', () => {
    assert.deepEqual(named('narwhal', { kind: 'decision' }), []);
    assert.deepEqual(named('narwhal', { since: '2099-01-01 00:00:00' }), []);
  });
});

describe('what it does to the answer', () => {
  test('a named entity that is the last scored row stays, and takes no second place', async () => {
    const r = await ask('quarterly tapir review');
    assert.deepEqual(entities(r).slice(0, 8), Array.from({ length: 8 }, (_, i) => `near-${i}`));
    assert.deepEqual(entities(r).slice(8), ['project:tapir', 'tapir-log']);
    assert.ok(r.memories[8].similarity! > 0.4);
  });

  test('when every row is named, the one named least makes room, never the first', async () => {
    assert.deepEqual(entities(await ask('okapi zebu', { limit: 3 })), ['okapi', 'okapi-farm', 'okapi-zebu-trip']);
  });

  test('the note with the whole name is not given up for a namesake', async () => {
    const r = await ask('Anna Virtanen');
    assert.ok(entities(r).includes('meeting-notes'), entities(r).join(', '));
    const outside = await ask('Anna Virtanen', { limit: 3, type: 'note' });
    assert.ok(entities(outside).includes('meeting-notes'), entities(outside).join(', '));
  });

  test('every part of the query first, then the row that has it whole, then a namesake', async () => {
    assert.ok(entities(await ask('Otto Heron', { limit: 5 })).includes('person:otto'));
    const phase = entities(await ask('Phase 2', { limit: 5 }));
    assert.ok(phase.includes('spring-note'), phase.join(', '));
    assert.ok(!phase.includes('phase-1-plan'));
  });

  test('a phrase made of words that many names share does not push those out', async () => {
    assert.deepEqual(named('daily log'), []);
    add('note-hr', 'the daily log hr keeps');
    const hr = await ask('daily log hr', { limit: 8 });
    assert.ok(entities(hr).includes('note-hr'), 'a short code makes the phrase specific');
    const r = await ask('daily log', { limit: 8 });
    assert.deepEqual(entities(r), Array.from({ length: 8 }, (_, i) => `ops:daily-log:unit-${i}`));
  });

  test('every empty place can be used, and a type filter holds', async () => {
    const r = await ask('news about the ibex', { kind: 'species' });
    assert.equal(r.memories.length, 5, entities(r).join(', '));
    assert.deepEqual(entities(await ask('news about the ibex', { type: 'log' })).filter(e => e.startsWith('ibex-')), []);
  });

  test('it comes with the row closest to the question', async () => {
    const r = await ask('does narwhal pay invoices late');
    assert.equal(r.memories.find(m => m.entity === 'client:narwhal')!.content, 'narwhal pays invoices late');
    const walrus = findNamedEntities({ query: 'what did we agree with the walrus and when do they pay' })[0];
    assert.match(getDatabase().prepare('SELECT content FROM observations WHERE id = ?').pluck().get(walrus.id) as string, /fourteen/);
    const fact = await ask('does narwhal pay invoices late', { limit: 1, kind: 'fact' });
    assert.deepEqual(fact.memories.map(m => m.content), ['invoices go to finance']);
  });

  test('empty places are used without giving anything up', async () => {
    const r = await ask('quarterly tapir review', { type: 'log' });
    assert.deepEqual(entities(r), ['tapir-log']);
  });

  test('a sentence that names nothing gets the semantic answer, row for row', async () => {
    const query = 'where we started with the hippocampus framework';
    assert.deepEqual(named(query), []);
    const semantic = await semanticSearch(query, { limit: 10, minSimilarity: 0.15 });
    assert.equal(semantic.length, 10);
    assert.deepEqual((await ask(query)).memories.map(m => m.content), semantic.map(s => s.content));
  });
});
