import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * @hono/node-server replaces two globals when it starts.
 * - `Response` has to go back: transformers.js stores a downloaded file only when
 *   `response instanceof Response`, so a first install could never load its model.
 * - `Request` has to stay replaced: `bodyLimit` rebuilds a chunked request from
 *   it, and with the built-in class every chunked OAuth POST answered 500.
 * Needs a real listener; `app.request()` never sees the replaced classes. (D34)
 */
describe('the globals the running server leaves behind', () => {
  it('keep the built-in Response, and still accept a chunked OAuth POST', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hippo-globals-'));
    try {
      const script = `
        const before = globalThis.Response;
        // index.ts only starts the server when it is the entry point.
        process.argv[1] = process.cwd() + '/src/index.ts';
        await import('./src/index.ts');
        const url = 'http://127.0.0.1:' + process.env.PORT + '/health';
        let status = 0;
        for (let i = 0; i < 100 && status !== 200; i++) {
          status = await fetch(url).then((r) => r.status, () => 0);
          if (status !== 200) await new Promise((r) => setTimeout(r, 50));
        }
        const same = globalThis.Response === before;
        const body = new Blob([JSON.stringify({ client_name: 't', redirect_uris: ['http://127.0.0.1/cb'] })]).stream();
        const register = await fetch(url.replace('/health', '/register'), {
          method: 'POST', duplex: 'half', body, headers: { 'content-type': 'application/json' },
        }).then((r) => r.status);
        console.log('RESULT ' + JSON.stringify({ status, same, register }));
        process.exit(0);
      `;
      const run = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
        encoding: 'utf8',
        timeout: 30_000,
        env: {
          ...process.env,
          HIPPO_PASSPHRASE: 'test-only-passphrase-for-globals',
          HIPPO_DB_PATH: join(dir, 'hippo.db'),
          HIPPO_OAUTH_ISSUER: 'https://test.local',
          HIPPO_OAUTH_USER: 'test',
          HIPPO_OAUTH_PASSWORD_HASH: 'unused-in-this-test',
          HOST: '127.0.0.1',
          PORT: String(20000 + (process.pid % 12000)),
        },
      });
      const line = run.stdout.split('\n').find((l) => l.startsWith('RESULT '));
      assert.ok(line, `server did not report: ${run.stderr}`);
      assert.deepEqual(JSON.parse(line.slice(7)), { status: 200, same: true, register: 201 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
