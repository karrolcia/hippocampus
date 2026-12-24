import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unlinkSync, existsSync } from 'node:fs';

const DB_PATH = join(tmpdir(), `hippo-test-context-budget-${process.pid}-${Date.now()}.db`);
process.env.HIPPO_PASSPHRASE = 'test-passphrase-for-context-budget';
process.env.HIPPO_DB_PATH = DB_PATH;
// What docker-compose sends for a variable nobody set. It must mean "default",
// not 0, because 0 is "no limit".
process.env.HIPPO_CONTEXT_MAX_CHARS = '';

const { initDatabase, closeDatabase, getDatabase } = await import('../src/db/index.js');
const { config, DEFAULT_CONTEXT_MAX_CHARS, MIN_CONTEXT_MAX_CHARS } = await import('../src/config.js');
const { findOrCreateEntity } = await import('../src/db/entities.js');
const { createObservation } = await import('../src/db/observations.js');
const { createRelationship, getRelatedEntities } = await import('../src/db/relationships.js');
const { context, serializeContext } = await import('../src/mcp/tools/context.js');
const { createMcpServer } = await import('../src/mcp/server.js');

type Result = Awaited<ReturnType<typeof context>>;

/** Seeds through the DB layer: no embedder, and no dedup folding fixtures together. */
function seed(name: string, contents: string[], linkTo?: string): string {
  const entity = findOrCreateEntity(name, 'note');
  for (const content of contents) createObservation(entity.id, content);
  if (linkTo) createRelationship(findOrCreateEntity(linkTo, 'note').id, entity.id, 'relates_to');
  return entity.id;
}
const seedAlone = (name: string, content: string) => (seed(name, [content]), name);
const neighbour = (r: Result, name: string) => r.related_entities.find(e => e.name === name);
const contents = (r: Result) => r.entity!.observations.map(o => o.content);

const LOG = 'ops:daily-log:busy';
const NASTY = 'line "quoted" \\ back\nnext\t';

before(() => {
  initDatabase();

  // Small entity beside a big log, a small note and a big note.
  seed('hub', ['hub fact one', 'hub fact two']);
  seed(LOG, Array.from({ length: 60 }, (_, i) => `log entry ${i} ` + 'x'.repeat(3000)), 'hub');
  seed('small-note', ['small fact a', 'small fact b'], 'hub');
  seed('big-note', Array.from({ length: 20 }, (_, i) => `big ${i} ` + 'y'.repeat(4000)), 'hub');
  seed('behind-log', ['only reachable through the log'], LOG);
  seed('behind-note', ['reachable through the small note'], 'small-note');

  // Everything small: nothing here should need the budget.
  seed('tiny', ['tiny fact']);
  seed('tiny-friend', ['friend fact 1', 'friend fact 2'], 'tiny');

  // Same-second rows, the case an unstable sort reorders between pages.
  seed('same-second', Array.from({ length: 40 }, (_, i) => `row ${i} ` + 'z'.repeat(700)));
  getDatabase().prepare("UPDATE observations SET created_at = '2026-01-01 00:00:00' WHERE content LIKE 'row %'").run();

  // Escape-heavy content and hundreds of long-named neighbours.
  seed('hostile "name" ' + '"'.repeat(150), Array.from({ length: 80 }, (_, i) => `${i} ` + NASTY.repeat(60)));
  const hostile = findOrCreateEntity('hostile "name" ' + '"'.repeat(150), 'note');
  for (let i = 0; i < 400; i++) {
    const id = seed(`neighbour ${i} ` + '"'.repeat(120), [NASTY.repeat(30), 'second']);
    createRelationship(hostile.id, id, 'relates_to');
  }

  // Rows small enough to pack a page to the brim: without room held back, the
  // names of its neighbours would have nowhere to go.
  seed('fine-grained', Array.from({ length: 900 }, (_, i) => `fine ${i}`));
  for (let i = 0; i < 5; i++) seed(`beside-fine-${i}`, ['beside'], 'fine-grained');

  seed('emoji-hub', ['hub']);
  seed('emoji-friend', ['a' + '😀'.repeat(5_000)], 'emoji-hub');

  // Neighbours enough to claim the whole held-back share, beside one long memory.
  seed('long-memory', ['m'.repeat(35_000)]);
  seed('worst-memory', ['older', NASTY.repeat(2_600)]);
  for (let i = 0; i < 60; i++) {
    seed(`beside-long-${i}`, ['b'.repeat(400)], 'long-memory');
    seed(`beside-worst-${i}`, ['b'.repeat(400)], 'worst-memory');
  }

  seed('one-giant', ['older', '😀'.repeat(24_000)]);
});

after(() => {
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(DB_PATH + suffix)) unlinkSync(DB_PATH + suffix);
  }
});

describe('context stays inside its budget (D32)', () => {
  test('a blank env var is the default, not "no limit"', () => {
    assert.equal(config.contextMaxChars, DEFAULT_CONTEXT_MAX_CHARS);
  });

  test('every entity, depth and budget: the serialized text never exceeds max_chars', async () => {
    const topics = ['hub', LOG, 'tiny', 'same-second', 'one-giant', 'big-note', 'hostile "name" ' + '"'.repeat(150)];
    let truncated = 0;
    for (const topic of topics) {
      for (const depth of [0, 1, 2, 3]) {
        for (const maxChars of [MIN_CONTEXT_MAX_CHARS, 5_003, 12_000, DEFAULT_CONTEXT_MAX_CHARS]) {
          const r = await context({ topic, depth, maxChars });
          assert.equal(r.entity!.name, topic);
          const size = serializeContext(r).length;
          assert.ok(size <= maxChars, `${topic.slice(0, 20)} depth ${depth} budget ${maxChars}: ${size} chars`);
          assert.ok(r.entity!.observations.length > 0, 'the asked entity must never come back empty');
          if (r.truncated) truncated++;
        }
      }
    }
    assert.ok(truncated > 50, `only ${truncated} cases hit the budget, so the bound is barely tested`);
  });

  test('PRECONDITION: without a limit these answers are far bigger than the default', async () => {
    const r = await context({ topic: LOG, maxChars: 0 });
    assert.ok(serializeContext(r).length > 4 * DEFAULT_CONTEXT_MAX_CHARS);
    assert.equal(r.entity!.observations.length, 60);
    assert.equal(r.next_offset, null);
  });
});

describe('what the budget buys', () => {
  test('a small entity keeps all its own text and shows what surrounds it', async () => {
    const r = await context({ topic: 'hub' });
    assert.deepEqual(contents(r), ['hub fact two', 'hub fact one']);
    assert.equal(r.omitted_observations, 0);

    const log = neighbour(r, LOG)!;
    assert.equal(log.collapsed, 'append_only');
    assert.equal(log.observation_count, 60);
    assert.deepEqual(log.observations, []);

    const small = neighbour(r, 'small-note')!;
    assert.equal(small.collapsed, null);
    assert.equal(small.observations.length, 2);

    seed('few-rows', ['older '.repeat(20), 'newer '.repeat(20)], 'hub');
    const few = neighbour(await context({ topic: 'hub' }), 'few-rows')!;
    assert.equal(few.observations.length, 1);
    assert.ok(few.observations[0].content.startsWith('newer'));

    const big = neighbour(r, 'big-note')!;
    assert.equal(big.collapsed, 'preview');
    assert.equal(big.observation_count, 20);
    assert.equal(big.observations.length, 1);
    assert.equal(big.observations[0].cut, true);
    assert.ok(big.observations[0].content.startsWith('big 19 '), 'the preview is the newest one');
    assert.equal(r.truncated, false, 'all of what was asked for is here');
    assert.match(r.message, /1 related entities are previews/);
  });

  test('room left over is not filled with neighbours; no limit means everything', async () => {
    const r = await context({ topic: 'hub', maxChars: 1_000_000 });
    assert.equal(neighbour(r, 'big-note')!.observations.length, 1);
    const all = await context({ topic: 'hub', maxChars: 0 });
    assert.equal(neighbour(all, 'big-note')!.observations.length, 20);
    assert.equal(neighbour(all, 'big-note')!.collapsed, null);
  });

  test('an answer that fits is complete and says so', async () => {
    const r = await context({ topic: 'tiny' });
    assert.equal(r.truncated, false);
    assert.equal(r.next_offset, null);
    assert.deepEqual(r.relationships, [{ from: 'tiny', to: 'tiny-friend', type: 'relates_to' }]);
    assert.deepEqual(neighbour(r, 'tiny-friend')!.observations.map(o => o.content), ['friend fact 2', 'friend fact 1']);
    assert.ok(!('cut' in r.entity!.observations[0]), 'an uncut observation carries no cut marker');
  });

  test('a long entity still names what is around it', async () => {
    const r = await context({ topic: 'fine-grained' });
    assert.ok(r.omitted_observations > 0, 'fixture does not fill the page');
    assert.equal(r.related_entities.length, 5);
    assert.equal(r.relationships.length, 5);
  });

  test('a log is never walked through, other entities are', async () => {
    const r = await context({ topic: 'hub', depth: 2 });
    assert.ok(neighbour(r, 'behind-note'));
    assert.equal(neighbour(r, 'behind-log'), undefined);
  });

  test("recall's spreading still walks through logs", () => {
    const hub = findOrCreateEntity('hub', 'note');
    const names = [...getRelatedEntities(hub.id, 2).values()].map(e => e.name);
    assert.ok(names.includes('behind-log'));
  });
});

describe('reading on', () => {
  for (const topic of [LOG, 'same-second', 'one-giant']) {
    test(`${topic}: following next_offset returns every observation once, in order`, async () => {
      const full = contents(await context({ topic, maxChars: 0 }));
      const seen: string[] = [];
      let offset: number | null = 0;
      let pages = 0;
      while (offset !== null) {
        const r: Result = await context({ topic, offset, maxChars: 9_000 });
        assert.equal(r.offset, offset);
        for (const [i, o] of r.entity!.observations.entries()) {
          // A cut row counts as delivered, so compare it by its start.
          assert.ok(full[offset + i].startsWith(o.content));
          seen.push(full[offset + i]);
        }
        assert.equal(r.omitted_observations, full.length - seen.length);
        if (offset > 0) assert.deepEqual(r.related_entities, []);
        offset = r.next_offset;
        assert.ok(++pages < 100, 'paging does not terminate');
      }
      assert.deepEqual(seen, full);
      assert.ok(pages > 1, 'fixture fits one page, so paging is untested');
    });
  }

  test('a preview does not end on half an emoji', async () => {
    const r = await context({ topic: 'emoji-hub', maxChars: 4_000 });
    const [shown] = neighbour(r, 'emoji-friend')!.observations;
    assert.equal(shown.cut, true);
    assert.equal(shown.content.length, 199, 'char 200 is the first half of a pair, so the preview stops before it');
  });

  test('an oversized observation is cut, marked, and readable as instructed', async () => {
    const r = await context({ topic: 'one-giant' });
    const [giant] = r.entity!.observations;
    assert.equal(giant.cut, true);
    assert.equal(giant.full_chars, 48_000);
    assert.ok(giant.content.length > 10_000);
    assert.equal(r.truncated, true);
  });

  for (const topic of ['one-giant', 'worst-memory']) {
    test(`${topic}: the max_chars the message names is exactly what it takes`, async () => {
      const r = await context({ topic });
      const named = Number(r.message.match(/offset 0 and max_chars (\d+)\./)![1]);
      const again = await context({ topic, offset: 0, maxChars: named });
      assert.equal(again.entity!.observations[0].cut, undefined);
      assert.equal(again.entity!.observations[0].content.length, r.entity!.observations[0].full_chars);
      assert.ok(serializeContext(again).length <= named);
      assert.equal((await context({ topic, offset: 0, maxChars: named - 1 })).entity!.observations[0].cut, true);
    });
  }

  test('a memory that fits is not cut to make room for its neighbours', async () => {
    const r = await context({ topic: 'long-memory' });
    assert.equal(r.entity!.observations[0].cut, undefined);
    assert.equal(r.entity!.observations[0].content.length, 35_000);
    assert.equal(r.truncated, true, 'some of its sixty neighbours are not named');
    assert.ok(serializeContext(r).length <= DEFAULT_CONTEXT_MAX_CHARS);
  });

  test('a neighbour without room for a preview says so', async () => {
    seed('nearly-full', ['n'.repeat(38_300)]);
    seed('beside-full', ['p'.repeat(400)], 'nearly-full');
    const r = await context({ topic: 'nearly-full' });
    assert.equal(neighbour(r, 'beside-full')!.collapsed, 'name_only');
    assert.deepEqual(neighbour(r, 'beside-full')!.observations, []);
    assert.match(r.message, /1 related entities had no room for a preview/);
  });

  test('hundreds of neighbours without a preview still fit', async () => {
    seed('roof', ['r'.repeat(47)]);
    seed('roof-client', [], 'roof');
    for (let i = 0; i < 320; i++) seed(`roof-note-${i}`, ['q'.repeat(400)], 'roof-client');
    const r = await context({ topic: 'roof', depth: 2 });
    assert.ok(r.related_entities.filter(e => e.collapsed === 'name_only').length > 100);
    assert.ok(serializeContext(r).length <= DEFAULT_CONTEXT_MAX_CHARS, `${serializeContext(r).length}`);
  });

  test('a small neighbour that does not fit whole still gets a preview', async () => {
    seed('tight', ['t'.repeat(38_010)]);
    seed('three-rows', ['a'.repeat(60), 'b'.repeat(60), 'c'.repeat(60)], 'tight');
    const r = await context({ topic: 'tight' });
    assert.deepEqual(neighbour(r, 'three-rows')!.observations.map(o => o.content), ['c'.repeat(60)]);
    assert.equal(neighbour(r, 'three-rows')!.collapsed, 'preview');
  });

  test('truncated turns false on the last page', async () => {
    const r = await context({ topic: 'hub', offset: 1 });
    assert.deepEqual(contents(r), ['hub fact one']);
    assert.equal(r.truncated, false);
    assert.equal(r.relationships_omitted + r.related_entities_omitted, 0);
    assert.match(r.message, /offset 0 only/);
  });

  test('an offset past the end is empty and final, not an error', async () => {
    const r = await context({ topic: 'tiny', offset: 5 });
    assert.deepEqual(r.entity!.observations, []);
    assert.equal(r.next_offset, null);
    assert.equal(r.omitted_observations, 0);
  });
});

describe('through the tool handler', () => {
  const call = async (args: Record<string, unknown>) => {
    const handlers = (createMcpServer('full').server as unknown as {
      _requestHandlers: Map<string, (request: unknown, extra: unknown) => Promise<{ content: Array<{ text: string }> }>>;
    })._requestHandlers;
    const result = await handlers.get('tools/call')!(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'context', arguments: args } },
      { signal: new AbortController().signal, sendNotification: async () => {}, sendRequest: async () => ({}) }
    );
    return result.content[0].text;
  };

  // Losing any of these is silent: a script would save a cut memory, a reader
  // would get page 1 again, and the budget would be measured on other text.
  test('max_chars, offset and the measured text reach the caller', async () => {
    assert.equal(await call({ topic: LOG }), serializeContext(await context({ topic: LOG })));
    assert.equal(
      await call({ topic: LOG, max_chars: 0, offset: 7 }),
      serializeContext(await context({ topic: LOG, maxChars: 0, offset: 7 }))
    );
    assert.equal(JSON.parse(await call({ topic: LOG, max_chars: 0 })).entity.observations.length, 60);
  });
});

describe('truncated is true for each kind of omission on its own', () => {
  const only = (r: Result) => ({
    cut: r.entity!.observations.some(o => o.cut),
    observations: r.omitted_observations > 0,
    relationships: r.relationships_omitted > 0,
    related: r.related_entities_omitted > 0,
  });

  test('a cut observation', async () => {
    const r = await context({ topic: 'one-giant', offset: 0, maxChars: 0 });
    assert.equal(r.truncated, false);
    const single = seedAlone('single-giant', 'g'.repeat(20_000));
    const cut = await context({ topic: single, maxChars: 9_000 });
    assert.deepEqual(only(cut), { cut: true, observations: false, relationships: false, related: false });
    assert.equal(cut.truncated, true);
  });

  test('relationships at depth 0', async () => {
    const r = await context({ topic: 'hostile "name" ' + '"'.repeat(150), depth: 0, offset: 0, maxChars: 0 });
    assert.equal(r.truncated, false);
    const hub = seedAlone('many-links', 'one fact');
    for (let i = 0; i < 100; i++) seed(`linked-${i}`, [], hub);
    const cut = await context({ topic: hub, depth: 0, maxChars: 5_000 });
    assert.deepEqual(only(cut), { cut: false, observations: false, relationships: true, related: false });
    assert.equal(cut.truncated, true);
  });

  test('related entities, and relationships leave them half the room', async () => {
    const r = await context({ topic: 'many-links', maxChars: 9_000 });
    assert.ok(r.related_entities.length >= 10, `${r.related_entities.length} named`);
    assert.ok(r.relationships.length >= 10, `${r.relationships.length} links`);
    assert.equal(r.truncated, true);
  });

  test('a log beside the entity is not an omission', async () => {
    const hub = seedAlone('log-only', 'one fact');
    seed('ops:daily-log:beside', ['entry'], hub);
    const r = await context({ topic: hub });
    assert.equal(r.related_entities[0].collapsed, 'append_only');
    assert.equal(r.truncated, false);
  });
});
