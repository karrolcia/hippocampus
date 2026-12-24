import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unlinkSync, existsSync } from 'node:fs';

const DB_PATH = join(tmpdir(), `hippo-test-recall-literal-${process.pid}-${Date.now()}.db`);
process.env.HIPPO_PASSPHRASE = 'test-passphrase-for-recall-literal';
process.env.HIPPO_DB_PATH = DB_PATH;

const { initDatabase, closeDatabase, getDatabase } = await import('../src/db/index.js');
const { remember } = await import('../src/mcp/tools/remember.js');
const { recall } = await import('../src/mcp/tools/recall.js');
const { createObservation, findLiteralMatches, searchObservations } = await import('../src/db/observations.js');
const { findOrCreateEntity } = await import('../src/db/entities.js');
const { createRelationship } = await import('../src/db/relationships.js');
const { generateEmbedding, semanticSearch, storeEmbedding } = await import('../src/embeddings/embedder.js');

/**
 * `recall("Boris Cherny")` at limit 50 did not return the entity whose text
 * opens with that name: semantic search found 50 rows above its floor, and
 * literal matches were appended after them and sliced off (D33).
 *
 * The fixture is that store in small: plenty of rows near the query's meaning,
 * and one entity that carries the name while being about something else.
 */
const QUERY = 'Boris Cherny';
const TARGET = 'raw:framework:adoption-steps';
const LIMIT = 10;
const LATE = 'note:late';
const LATE_QUERY = 'Boris Zhukov';
const BROKEN = 'zorb\ud83d';

type Full = { count: number; memories: Array<{ entity: string; content: string; similarity?: number }> };
const ask = (query: string, extra: Record<string, unknown> = {}) =>
  recall({ query, limit: LIMIT, spread: false, format: 'full', ...extra } as Parameters<typeof recall>[0]) as Promise<Full>;
const entities = (r: Full) => r.memories.map(m => m.entity);

const PEOPLE = ['Boris Grebenshchikov', 'Boris Becker', 'Boris Karloff', 'Boris Yeltsin', 'Boris Pasternak', 'Boris Spassky'];

/** Stores a row whose cosine to `query` is exactly `cosine`. Returns its entity id. */
async function placeRow(name: string, content: string, query: string, cosine: number, type = 'note'): Promise<string> {
  const q = await generateEmbedding(query);
  const axis = q.reduce((min, v, i) => (Math.abs(v) < Math.abs(q[min]) ? i : min), 0);
  const side = q.map((v, i) => (i === axis ? 1 : 0) - q[axis] * v);
  const length = Math.hypot(...side);
  const entity = findOrCreateEntity(name, type);
  const vector = q.map((v, i) => cosine * v + (Math.sqrt(1 - cosine ** 2) * side[i]) / length);
  storeEmbedding(entity.id, createObservation(entity.id, content).id, vector, content);
  return entity.id;
}

before(async () => {
  initDatabase();
  for (const [i, person] of PEOPLE.entries()) {
    for (const [j, fact] of ['is a person named Boris', 'was called Boris by friends', 'signed the letter as Boris'].entries()) {
      await remember({ entity: `person:${i}-${j}`, content: `${person} ${fact}` });
    }
  }
  await remember({
    entity: TARGET,
    content:
      'Quarterly depreciation schedule for office furniture, tables, chairs, shelving and lamps, with the rates ' +
      'the accountant applies to each class of asset and the month each one is written off. Source: Boris Cherny.',
  });
  // Newer, longer, and mentions the name once in passing: what a daily log does.
  await remember({
    entity: 'ops:daily-log:somewhere',
    content: 'Ledger of plumbing repairs, valves, gaskets and boiler pressure. '.repeat(40) + 'Also read Boris Cherny.',
  });
  // A word that is everywhere, in names and in text.
  for (let i = 0; i < 40; i++) {
    await remember({ entity: `ledger-${i}`, content: `Ledger ${i}: invoice number ${i * 37} was paid on day ${i}` });
  }
  await remember({ entity: 'ledger', content: 'Tide tables for the harbour' });

  // Written past the embedder, so only the literal leg can find these.
  // one entity with enough rows to fill a short list by itself.
  const chatty = findOrCreateEntity('zorblat', 'note');
  for (let i = 0; i < 6; i++) createObservation(chatty.id, `entry ${i}`);
  createObservation(findOrCreateEntity('zorblat-notes', 'note').id, 'one entry');
  createObservation(findOrCreateEntity('elsewhere', 'note').id, 'zorblat');

  // A name whose own entity semantic search DOES find, but not near the top,
  // while three logs mention it in passing.
  // Its vector is placed between the sixth and seventh scored row.
  const near = await semanticSearch(LATE_QUERY, { limit: LIMIT });
  const cosine = (near[5].similarity + near[6].similarity) / 2;
  await placeRow(LATE, `Shelving and lamps, says ${LATE_QUERY}`, LATE_QUERY, cosine);

  // Every scored row names the query, some better than others.
  await placeRow('strong-a', 'quokka', 'quokka', 0.95);
  await placeRow('weak-b', 'Valves and gaskets. '.repeat(20) + 'quokka', 'quokka', 0.9);
  await placeRow('strong-c', 'numbat', 'numbat', 0.95);
  await placeRow('strong-d', 'a numbat', 'numbat', 0.9);
  createObservation(findOrCreateEntity('quokka', 'note').id, 'nothing about the word');
  createObservation(findOrCreateEntity('weak-e', 'note').id, 'Valves and gaskets. '.repeat(20) + 'numbat');

  // Seven scored rows that all name the query, and two better or worse ones that
  // no leg finds: the worse one must not keep the better one out.
  for (let i = 1; i <= 7; i++) await placeRow(`wombat-${i}`, 'a burrow', 'wombat', 0.95 - i / 100);
  createObservation(findOrCreateEntity('wombat', 'note').id, 'nothing about the word');
  createObservation(findOrCreateEntity('weak-w', 'note').id, 'Valves and gaskets. '.repeat(20) + 'wombat');

  // The log is found through a row about something else; its row that has the
  // word comes last. The rows between have nothing to do with it.
  await placeRow('mixed-log', 'about valves', 'dunnart', 0.95);
  for (let i = 0; i < 3; i++) await placeRow(`other-${i}`, 'about gaskets', 'dunnart', 0.9 - i / 100);
  await placeRow('mixed-log', 'saw a dunnart', 'dunnart', 0.8);
  createObservation(findOrCreateEntity('elsewhere-d', 'note').id, 'dunnart');

  // Two rows that carry the word sit below one that does not.
  await placeRow('top-b', 'about valves', 'bandicoot', 0.95);
  await placeRow('other-b', 'about gaskets', 'bandicoot', 0.9);
  await placeRow('two-rows', 'a bandicoot', 'bandicoot', 0.85);
  await placeRow('two-rows', 'the other bandicoot', 'bandicoot', 0.8);
  createObservation(findOrCreateEntity('elsewhere-b', 'note').id, 'bandicoot');

  // The better match by the caller's filter is found by no leg. `both-kinds`
  // looks better still, but only through a row the filter leaves out.
  const buried = 'Valves and gaskets. '.repeat(20);
  for (const [i, name] of ['first-k', 'both-kinds'].entries()) {
    await placeRow(name, buried + 'numbfish', 'numbfish', 0.9 - i / 10);
  }
  getDatabase().prepare("UPDATE observations SET kind = 'fact' WHERE content LIKE '%numbfish'").run();
  createObservation(findOrCreateEntity('both-kinds', 'note').id, 'numbfish');
  createObservation(findOrCreateEntity('short-k', 'note').id, 'the numbfish note', undefined, undefined, 'fact');

  // The same with a date bound instead of a kind.
  for (const [i, name] of ['first-s', 'both-dates'].entries()) {
    await placeRow(name, buried + 'kowari', 'kowari', 0.9 - i / 10);
  }
  createObservation(findOrCreateEntity('both-dates', 'note').id, 'kowari');
  getDatabase().prepare("UPDATE observations SET created_at = '2020-01-01 00:00:00' WHERE content = 'kowari'").run();
  createObservation(findOrCreateEntity('short-s', 'note').id, 'the kowari note');

  // A word in many names and few texts: only the last row says anything about it.
  for (let i = 0; i < 12; i++) createObservation(findOrCreateEntity(`gizmo-${i}`, 'ticket').id, 'out of ink');
  for (let i = 0; i < 3; i++) await placeRow(`gizmo-${i}`, `out of toner ${i}`, 'gizmo', 0.95 - i / 100);
  await placeRow('gizmo-0', 'gizmo pays late', 'gizmo', 0.9);
  createObservation(findOrCreateEntity('client-g', 'note').id, 'gizmo');

  // Half an emoji: SQLite stores a replacement character, JavaScript keeps the half.
  for (let i = 0; i < 3; i++) await placeRow(`broken-${i}`, 'about gaskets', BROKEN, 0.95 - i / 10, 'broken');
  createObservation(findOrCreateEntity('broken-text', 'broken').id, `saw ${BROKEN}`);

  // Upper-case sigma lower-cases by position in JavaScript, not in SQLite.
  for (let i = 0; i < 3; i++) await placeRow(`greek-${i}`, 'about gaskets', 'ΟΔΟΣ', 0.95 - i / 10, 'street');
  await placeRow('greek-late', 'πάλι στην ΟΔΟΣΑ', 'ΟΔΟΣ', 0.5, 'street');
  createObservation(findOrCreateEntity('greek-street', 'street').id, 'στην ΟΔΟΣΑ');

  await placeRow('top-d', 'about valves', 'dibbler', 0.95);
  await placeRow('pair', 'a dibbler', 'dibbler', 0.9);
  await placeRow('pair', 'the other dibbler', 'dibbler', 0.85);
  createObservation(findOrCreateEntity('elsewhere-e', 'note').id, 'dibbler');

  await placeRow('twice', 'about the quoll', 'quoll', 0.95);
  await placeRow('other-q', 'about gaskets', 'quoll', 0.9);
  createObservation(findOrCreateEntity('twice', 'note').id, 'quoll');

  // Found only through a row that does not have the word.
  await placeRow('half-log', 'about valves', 'potoroo', 0.95);
  await placeRow('other-p', 'about gaskets', 'potoroo', 0.9);
  createObservation(findOrCreateEntity('half-log', 'note').id, 'saw a potoroo');

  // A named row that spreading brings in from outside the type filter.
  const burrow = await placeRow('den', 'no name here', 'bettong', 0.95, 'animal');
  createRelationship(burrow, await placeRow('bettong-notes', 'nor here', 'bettong', 0.9), 'relates_to');
  await placeRow('den-2', 'nor here', 'bettong', 0.3, 'animal');
  createObservation(findOrCreateEntity('far', 'animal').id, 'Valves and gaskets. '.repeat(20) + 'bettong');

  // Spreading ignores the type filter, so `spoke` lands above the named row.
  const hub = await placeRow('hub', 'no name here', 'bilby', 0.95, 'animal');
  await placeRow('burrow', 'about the bilby', 'bilby', 0.3, 'animal');
  const spoke = await placeRow('spoke', 'nor here', 'bilby', 0.9);
  createRelationship(hub, spoke, 'relates_to');
  for (let i = 0; i < 3; i++) {
    createObservation(findOrCreateEntity(`ops:daily-log:late-${i}`, 'operations').id, 'Valves and gaskets. '.repeat(30) + LATE_QUERY);
  }

  // A term in many names, and in the text of one note named something else.
  for (let i = 0; i < 40; i++) {
    createObservation(findOrCreateEntity(`acme-ticket-${i}`, 'ticket').id, `Printer ${i} is out of toner`);
  }
  createObservation(findOrCreateEntity('client-note', 'note').id, 'acme is the one that pays late');
});

beforeEach(() => {
  // recall bumps recall_count, which feeds the ranking the next test measures.
  getDatabase().prepare('UPDATE observations SET recall_count = 0').run();
});

after(() => {
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(DB_PATH + suffix)) unlinkSync(DB_PATH + suffix);
  }
});

describe('a literal match survives a full semantic result', () => {
  test('PRECONDITION: semantic search fills the limit and misses the target', async () => {
    const semantic = await semanticSearch(QUERY, { limit: LIMIT, minSimilarity: 0.15 });
    assert.equal(semantic.length, LIMIT);
    assert.ok(!semantic.some(r => r.entity_name === TARGET));
  });

  for (const spread of [false, true]) {
    test(`the entity carrying the name is returned (spread: ${spread})`, async () => {
      const r = await ask(QUERY, { spread });
      assert.equal(r.memories.length, LIMIT);
      assert.ok(entities(r).includes(TARGET), entities(r).join(', '));
    });
  }

  test('with room for only one, the entity about the name beats the log that mentions it', async () => {
    const r = await ask(QUERY, { limit: 5 });
    assert.equal(r.memories.length, 5);
    assert.equal(r.memories[4].entity, TARGET);
    assert.ok(!entities(r).includes('ops:daily-log:somewhere'));
  });

  test('scored rows keep their order and stay on top; literal rows carry no similarity', async () => {
    const semantic = await semanticSearch(QUERY, { limit: LIMIT, minSimilarity: 0.15 });
    const r = await ask(QUERY);
    const scored = r.memories.filter(m => m.similarity !== undefined);
    assert.equal(scored.length, 8, 'two entities are missing from the scored rows, so two slots are given up and no more');
    assert.deepEqual(scored.map(m => m.content), semantic.slice(0, 8).map(s => s.content));
    assert.ok(r.memories.slice(8).every(m => m.similarity === undefined));
  });

  test('limit 1 stays the best semantic row', async () => {
    const [best] = await semanticSearch(LATE_QUERY, { limit: 1 });
    const r = await ask(LATE_QUERY, { limit: 1 });
    assert.deepEqual(r.memories.map(m => m.content), [best.content]);
  });

  test('limit 2 gives up one place, limit 3 gives up one', async () => {
    for (const limit of [2, 3]) {
      const r = await ask(QUERY, { limit });
      assert.equal(r.memories.length, limit);
      assert.equal(r.memories.filter(m => m.similarity === undefined).length, 1);
    }
  });

  test('a term common in names does not hide the one note about it', async () => {
    const r = await ask('acme');
    assert.equal(r.memories.length, LIMIT);
    assert.ok(entities(r).includes('client-note'), entities(r).join(', '));
  });

  test('filters still apply to literal matches', async () => {
    const r = await ask(QUERY, { since: '2099-01-01' });
    assert.equal(r.memories.length, 0);
  });
});

describe('a named entity already in the answer is never the one that makes room', () => {
  const place = async () => {
    const semantic = await semanticSearch(LATE_QUERY, { limit: 100, minSimilarity: 0.15 });
    return { semantic, last: semantic.findIndex(r => r.entity_name === LATE) + 1 };
  };

  test('PRECONDITION: semantic search finds it below the top, and three logs are literal-only', async () => {
    const { semantic, last } = await place();
    assert.equal(last, 7);
    assert.ok(!semantic.some(r => r.entity_name.startsWith('ops:daily-log:late')));
    assert.equal(findLiteralMatches({ query: LATE_QUERY })[0].entity_name, LATE);
  });

  test('it stays, with its similarity, when it is the last scored row', async () => {
    const { last } = await place();
    for (const limit of [last, last + 1, last + 2]) {
      const row = (await ask(LATE_QUERY, { limit })).memories.find(m => m.entity === LATE);
      assert.ok(row, `lost at limit ${limit}`);
      assert.notEqual(row.similarity, undefined);
    }
  });

  test('past the cut it comes back ahead of the logs that mention it', async () => {
    const r = await ask(LATE_QUERY, { limit: 3 });
    assert.equal(r.memories.length, 3);
    assert.ok(entities(r).includes(LATE), entities(r).join(', '));
    assert.ok(!entities(r).some(e => e.startsWith('ops:daily-log')));
  });

  test('between named entities, only a better match replaces a weaker one', async () => {
    assert.deepEqual(entities(await ask('quokka', { limit: 2 })), ['strong-a', 'quokka']);
    assert.deepEqual(entities(await ask('numbat', { limit: 2 })), ['strong-c', 'strong-d']);
  });

  test('a scored row that spreading pushed past the cut comes back with its similarity', async () => {
    const r = await ask('bilby', { limit: 2, spread: true, type: 'animal' });
    assert.deepEqual(entities(r), ['hub', 'burrow']);
    assert.ok(Math.abs(r.memories[1].similarity! - 0.3) < 0.01, `${r.memories[1].similarity}`);
  });

  test('a weak missing match does not keep out the best one', async () => {
    const r = await ask('wombat', { limit: 7 });
    assert.equal(r.memories.length, 7);
    // The weakest named row makes room, and never the first.
    assert.deepEqual(entities(r), ['wombat-1', 'wombat-3', 'wombat-4', 'wombat-5', 'wombat-6', 'wombat-7', 'wombat']);
  });

  test('limit 1 keeps the best row even when a better-named entity is missing', async () => {
    assert.deepEqual(entities(await ask('wombat', { limit: 1 })), ['wombat-1']);
  });

  test('a row the kind filter leaves out does not protect its entity', async () => {
    const r = await ask('numbfish', { limit: 2, kind: 'fact' });
    assert.deepEqual(entities(r), ['first-k', 'short-k']);
  });

  test('nor does a row older than since', async () => {
    const r = await ask('kowari', { limit: 2, since: '2021-01-01' });
    assert.deepEqual(entities(r), ['first-s', 'short-s']);
  });

  test('with a word common in names, the row whose text has it is the one kept', async () => {
    const r = await ask('gizmo', { limit: 4 });
    assert.deepEqual(r.memories.map(m => m.content), ['out of toner 0', 'out of toner 1', 'gizmo pays late', 'gizmo']);
  });

  test('half an emoji in the query cannot duplicate a row', async () => {
    const r = await ask(BROKEN, { limit: 4, type: 'broken' });
    assert.deepEqual(entities(r), ['broken-0', 'broken-1', 'broken-2', 'broken-text']);
  });

  test('letters SQLite does not fold neither duplicate a row nor hide that it carries the word', async () => {
    // The filter leaves room for the keyword row, so it is in the answer already.
    const five = await ask('ΟΔΟΣ', { limit: 5, type: 'street' });
    assert.deepEqual(entities(five), ['greek-0', 'greek-1', 'greek-2', 'greek-late', 'greek-street']);
    const four = await ask('ΟΔΟΣ', { limit: 4, type: 'street' });
    assert.deepEqual(entities(four), ['greek-0', 'greek-1', 'greek-late', 'greek-street']);
  });

  test('the row that has the word outlasts rows that do not', async () => {
    const r = await ask('dunnart', { limit: 5 });
    assert.deepEqual(entities(r), ['mixed-log', 'other-0', 'other-1', 'mixed-log', 'elsewhere-d']);
  });

  test('an entity here through an unrelated row still gets the row that has the word', async () => {
    const r = await ask('potoroo', { limit: 2 });
    assert.deepEqual(r.memories.map(m => m.content), ['about valves', 'saw a potoroo']);
  });

  test('a named row from outside the type filter is not given up for a weaker one', async () => {
    const r = await ask('bettong', { limit: 2, spread: true, type: 'animal' });
    assert.deepEqual(entities(r), ['den', 'bettong-notes']);
  });

  test('a second row that carries the word outlasts one that does not', async () => {
    const r = await ask('bandicoot', { limit: 4 });
    assert.deepEqual(entities(r), ['top-b', 'two-rows', 'two-rows', 'elsewhere-b']);
  });

  test('an entity that carries the word already takes no second place', async () => {
    for (const query of ['quoll', 'QUOLL']) {
      const r = await ask(query, { limit: 2 });
      assert.deepEqual(r.memories.map(m => m.content), ['about the quoll', 'about gaskets']);
    }
  });

  test('of two rows that carry the word, the lower one makes room', async () => {
    const r = await ask('dibbler', { limit: 3 });
    assert.deepEqual(r.memories.map(m => m.content), ['about valves', 'a dibbler', 'dibbler']);
  });
});

describe('a common word changes nothing', () => {
  test('PRECONDITION: the word is common, and literal matches were cut', async () => {
    assert.deepEqual(findLiteralMatches({ query: 'invoice' }), []);
    const semantic = await semanticSearch('invoice', { limit: LIMIT, minSimilarity: 0.15 });
    const ids = new Set(semantic.map(s => s.observation_id));
    assert.equal(semantic.length, LIMIT);
    assert.ok(searchObservations({ query: 'invoice', limit: 50 }).some(o => !ids.has(o.id)));
  });

  test('the answer is the semantic one, row for row', async () => {
    const semantic = await semanticSearch('invoice', { limit: LIMIT, minSimilarity: 0.15 });
    const r = await ask('invoice');
    assert.deepEqual(r.memories.map(m => m.content), semantic.map(s => s.content));
  });

  for (const query of ['ledger', ' LEDGER ']) {
    test(`an entity's whole name is honoured even when the word is common (${JSON.stringify(query)})`, async () => {
      assert.deepEqual(findLiteralMatches({ query }).map(m => m.entity_name), ['ledger']);
      const r = await ask(query);
      assert.ok(entities(r).includes('ledger'), entities(r).join(', '));
      assert.equal(r.memories.filter(m => m.similarity === undefined).length, 1);
    });
  }
});

describe('findLiteralMatches', () => {
  const names = (query: string) => findLiteralMatches({ query }).map(m => m.entity_name);

  test('the entity about the term comes before a newer row that mentions it', () => {
    const found = names(QUERY);
    assert.ok(found.includes('ops:daily-log:somewhere'));
    assert.ok(found.indexOf(TARGET) < found.indexOf('ops:daily-log:somewhere'), found.join(', '));
  });

  test('one row per entity: exact name, longer name, then text', () => {
    assert.deepEqual(names('zorblat'), ['zorblat', 'zorblat-notes', 'elsewhere']);
  });

  test('% and _ are ordinary characters, and a blank query names nothing', () => {
    for (const query of ['%', 'Boris_Cherny', '   ']) assert.deepEqual(names(query), []);
    assert.equal(searchObservations({ query: '%', limit: 5 }).length, 0);
  });

  test('type, kind and since restrict it', () => {
    assert.deepEqual(findLiteralMatches({ query: 'zorblat', type: 'ticket' }), []);
    assert.deepEqual(findLiteralMatches({ query: 'zorblat', kind: 'fact' }), []);
    assert.deepEqual(findLiteralMatches({ query: 'zorblat', since: '2099-01-01 00:00:00' }), []);
  });
});
