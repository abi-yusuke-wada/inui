import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { appOrigin, appPort, buildId, dbPort, dbUrl, DEFAULT_APP_PORT } from '../src/local-config.ts';

test('未指定では8766、指定時は検証したポートでloopback URLを作る', () => {
  assert.equal(DEFAULT_APP_PORT, 8766);
  assert.equal(appPort({}), 8766);
  assert.equal(appOrigin(appPort({})), 'http://127.0.0.1:8766');
  assert.equal(appPort({ INUI_POC_PORT: '18766' }), 18766);
  assert.equal(appOrigin(appPort({ INUI_POC_PORT: '18766' })), 'http://127.0.0.1:18766');
  assert.equal(appPort({ INUI_POC_PORT: '1024' }), 1024);
  assert.equal(appPort({ INUI_POC_PORT: '65535' }), 65535);
});

test('範囲外・URL・不正な表記を拒否し、実際の環境値をエラーへ含めない', () => {
  for (const raw of ['', '0', '80', '1023', '65536', '-8766', '8766.0', '8e3', ' 8766', '08766', 'http://external.example', 'private-port-detail', '8765', '8767']) {
    assert.throws(() => appPort({ INUI_POC_PORT: raw }), {
      message: 'INUI_POC_PORTは1024〜65535の整数（推論サーバーの8765・DBサーバーの8767を除く）で指定してください。',
    });
  }
  for (const port of [NaN, Infinity, 0, 1023, 65536, 8766.5, 8765, 8767]) assert.throws(() => appOrigin(port));
});

test('DBサーバーのURLは、loopbackのhttpでポートを明示したものだけを受け付け、未設定ならファイルを使う', () => {
  assert.equal(dbUrl({}), undefined);
  assert.equal(dbUrl({ INUI_DB_URL: '' }), undefined);
  assert.equal(dbUrl({ INUI_DB_URL: 'http://127.0.0.1:8767' }), 'http://127.0.0.1:8767');
  assert.equal(dbUrl({ INUI_DB_URL: 'http://localhost:18767/' }), 'http://localhost:18767');
  for (const raw of ['127.0.0.1:8767', 'http://127.0.0.1', 'https://127.0.0.1:8767', 'libsql://example.turso.io',
    'http://192.168.0.10:8767', 'http://example.com:8767', 'http://user:secret@127.0.0.1:8767', 'http://127.0.0.1:8767/v2',
    'http://127.0.0.1:8767?token=secret', 'http://127.0.0.1:8767#x', 'private-db-detail']) {
    assert.throws(() => dbUrl({ INUI_DB_URL: raw }), (error: unknown) => error instanceof Error
      && error.message === 'INUI_DB_URLには http://127.0.0.1:<ポート> か http://localhost:<ポート> を指定してください。', raw);
  }
});

test('DBサーバーのURLは、明示した80も受け付け、推論サーバーとアプリのポートは拒否する（DBサーバーの8767は受け付ける）', () => {
  // URLはhttpの既定のポート（80）を空にするが、元の入力で明示していれば受け付ける。
  assert.equal(dbUrl({ INUI_DB_URL: 'http://127.0.0.1:80' }), 'http://127.0.0.1:80');
  assert.equal(dbUrl({ INUI_DB_URL: 'http://localhost:80/' }), 'http://localhost:80');
  assert.equal(dbPort('http://127.0.0.1:80'), 80);
  assert.equal(dbPort(dbUrl({ INUI_DB_URL: 'http://localhost:18767/' }) ?? ''), 18767);
  assert.equal(dbUrl({ INUI_DB_URL: 'http://127.0.0.1:8767', INUI_POC_PORT: '18766' }), 'http://127.0.0.1:8767');
  const conflict = 'INUI_DB_URLには、推論サーバー（8765）やアプリ（INUI_POC_PORT。既定は8766）と違うポートを指定してください。';
  for (const env of [
    { INUI_DB_URL: 'http://127.0.0.1:8765' },
    { INUI_DB_URL: 'http://localhost:8766' },
    { INUI_DB_URL: 'http://127.0.0.1:18766', INUI_POC_PORT: '18766' },
  ]) {
    assert.throws(() => dbUrl(env), { message: conflict }, JSON.stringify(env));
  }
  // アプリのポートの誤りは、ここでは問わない（アプリや起動スクリプトが案内する）。
  assert.equal(dbUrl({ INUI_DB_URL: 'http://127.0.0.1:18767', INUI_POC_PORT: 'private-port-detail' }), 'http://127.0.0.1:18767');
});

test('ビルドIDは場所・サーバー・画面の入口とCSS・コアの出力で変わり、同じ場所と内容なら一致する', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'inui-build-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const core = join(root, 'core.js');
  writeFileSync(core, 'export const core = 1;');
  /** 同じ内容のビルドを別の場所に作る（同じリビジョンの別のworktreeを想定）。 */
  const dist = (name: string) => {
    const directory = join(root, name, 'dist');
    mkdirSync(join(directory, 'public'), { recursive: true });
    for (const [file, content] of [['server.js', 'server'], ['public/app.js', 'app'], ['public/app.css', 'css']] as const) {
      writeFileSync(join(directory, file), content);
    }
    return pathToFileURL(directory + '/');
  };
  const first = dist('first');
  const coreUrl = pathToFileURL(core);
  const original = await buildId(first, coreUrl);
  assert.match(original, /^[0-9a-f]{64}$/);
  assert.equal(await buildId(first, coreUrl), original);
  assert.notEqual(await buildId(dist('second'), coreUrl), original);
  writeFileSync(new URL('public/app.css', first), 'css changed');
  const cssChanged = await buildId(first, coreUrl);
  assert.notEqual(cssChanged, original);
  writeFileSync(core, 'export const core = 2;');
  assert.notEqual(await buildId(first, coreUrl), cssChanged);
});
