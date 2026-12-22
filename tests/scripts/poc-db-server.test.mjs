import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { databaseToken, ensureDatabaseKeys } from '../../src/db-auth.ts';

// ビルドしたサーバー（dist/server.js）を実際に起動して確かめる。同梱した依存（libSQLのクライアントが使うws等）の
// 読み込みで落ちないこと、DBサーバーへ保存した内容が起動し直しても残ることを見る（ADR-0013）。
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
// 実行ファイルがない（ENOENT）ときだけ「sqldがない」として飛ばす。権限のエラーや異常終了は、飛ばさずに失敗にする。
const SQLD_PROBE = spawnSync('sqld', ['--version'], { encoding: 'utf8' });
const SQLD_MISSING = SQLD_PROBE.error?.code === 'ENOENT';
const skip = SQLD_MISSING && !process.env.CI ? 'sqldがありません（開発環境に入り直してください）' : false;

/** sqldを実行できることを確かめる（CIでは、ないときも失敗にする）。 */
function assertSqld() {
  assert.ok(!SQLD_MISSING, 'sqldがありません。CIでは開発環境（nix develop）にsqldを入れてください。');
  assert.ok(SQLD_PROBE.error === undefined && SQLD_PROBE.status === 0, 'sqldを実行できません（sqld --version が失敗しました）。');
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** 子プロセスを起動し、テストの終わりに止める。標準出力・標準エラーはまとめて保持する。 */
function start(t, command, args, env) {
  const child = spawn(command, args, { cwd: ROOT, env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  // exitの時点では、標準出力・標準エラーを読み終えていないことがあるため、closeを待つ。
  const exited = new Promise((resolve) => child.once('close', (code) => resolve(code)));
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    return exited;
  };
  t.after(stop);
  return { exited, stop, output: () => output };
}

/**
 * 認証を求める形（make app-dev と同じ）で空のsqldを起動し、接続先とトークンを返す。
 * トークンのない問い合わせが拒否されることも確かめる。
 */
async function startDatabase(t, directory) {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const keyDir = join(directory, 'sqld-auth');
  const publicKey = ensureDatabaseKeys(keyDir);
  const token = databaseToken(keyDir);
  start(t, 'sqld', ['--no-welcome', '--http-listen-addr', `127.0.0.1:${port}`, '-d', join(directory, 'sqld'), '--auth-jwt-key-file', publicKey], {});
  const query = (authorization) => fetch(`${url}/v2/pipeline`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(authorization ? { Authorization: `Bearer ${authorization}` } : {}) },
    body: JSON.stringify({ requests: [{ type: 'execute', stmt: { sql: 'SELECT 1' } }, { type: 'close' }] }),
  });
  await waitFor(async () => (await query(token)).ok, 'DBサーバーが起動しませんでした。');
  assert.equal((await query()).status, 401);
  return { url, port, keyDir, token };
}

async function waitFor(probe, message) {
  for (let attempt = 0; attempt < 150; attempt++) {
    try { if (await probe()) return; } catch { /* まだ起動していない */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail(message);
}

test('ビルドしたサーバーは読み込みで落ちず、DBに接続できないときは固定のコードだけを記録して止まる', async (t) => {
  const port = await freePort();
  const app = start(t, process.execPath, ['dist/server.js'], {
    NODE_ENV: 'production', INUI_POC_PORT: String(await freePort()), INUI_DB_URL: `http://127.0.0.1:${port}`,
  });
  assert.equal(await app.exited, 1);
  const output = app.output();
  assert.match(output, /"event":"server_failed"/);
  assert.match(output, /"error_code":"db_setup_failed"/);
  assert.doesNotMatch(output, /Dynamic require|at file:|Error:/);
});

test('本体のDBサーバーに保存したタスクとボードは、アプリを起動し直しても残る', { skip }, async (t) => {
  assertSqld();
  const directory = mkdtempSync(join(tmpdir(), 'inui-sqld-app-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { url: db, port: dbPort, keyDir } = await startDatabase(t, directory);
  const appPort = await freePort();
  const origin = `http://127.0.0.1:${appPort}`;
  const startApp = async () => {
    const app = start(t, process.execPath, ['dist/server.js'], {
      NODE_ENV: 'production', INUI_POC_PORT: String(appPort), INUI_DB_URL: db, INUI_DB_KEY_DIR: keyDir, LOG_LEVEL: 'warn',
    });
    await waitFor(async () => (await fetch(`${origin}/api/health`)).ok, 'アプリが起動しませんでした。\n' + app.output());
    return app;
  };
  const post = (path, body) => fetch(`${origin}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body),
  });
  let app = await startApp();
  // 起動スクリプトが照合する接続先の識別子は、ビルドしたサーバーと同じ計算になる（URLそのものは返さない）。
  const { databaseId } = await import('../../src/local-config.ts');
  const health = await (await fetch(`${origin}/api/health`)).json();
  assert.equal(health.db, databaseId({ url: db }));
  assert.equal(JSON.stringify(health).includes(String(dbPort)), false);
  assert.equal((await post('/api/tasks/local', { title: 'DBサーバーに保存するタスク' })).status, 201);
  assert.equal((await post('/api/whiteboards', { name: '永続化の確認' })).status, 201);
  await app.stop();
  app = await startApp();
  const tasks = await (await fetch(`${origin}/api/tasks/local`)).json();
  const boards = await (await fetch(`${origin}/api/whiteboards`)).json();
  assert.deepEqual(tasks.tasks.map((task) => task.title), ['DBサーバーに保存するタスク']);
  assert.deepEqual(boards.boards.map((board) => board.name), ['永続化の確認']);
  await app.stop();
});

test('DBサーバーへ切り替える前のファイルのタスク・ボード・やり取りの履歴を、db-restoreの処理で実際のDBサーバーへ写せる', { skip }, async (t) => {
  assertSqld();
  const { openAppDatabase } = await import('../../src/db.ts');
  const { restoreBackup } = await import('../../src/db-backup.ts');
  const { TaskStore } = await import('../../packages/features/tasks/src/store.ts');
  const { BoardStore } = await import('../../packages/features/whiteboard/src/store.ts');
  const { HistoryStore } = await import('../../src/history.ts');
  const directory = mkdtempSync(join(tmpdir(), 'inui-sqld-restore-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  // 切り替える前の .local-poc/app.sqlite にあたるファイル。
  const file = join(directory, 'app.sqlite');
  const { db: local } = await openAppDatabase(file);
  const task = await new TaskStore(local).add('ファイルにあったタスク');
  await new TaskStore(local).setStatus(task.id, 'doing');
  const board = await new BoardStore(local).create('ファイルにあったボード');
  await new BoardStore(local).update(board.id, { scene: { elements: [{ id: 'e1', type: 'ellipse' }], files: {}, appState: {} } });
  await new HistoryStore(local).add({ source: 'intent', text: 'ボードを描きたい', kind: 'screen', target: 'whiteboard' });
  await local.close();
  const { url, token } = await startDatabase(t, directory);
  const { db: server } = await openAppDatabase({ url, authToken: token });
  t.after(() => server.close());
  // 戻すと履歴の世代も改まり、戻す前に開いた画面の記録を受け付けなくなる（sqldでも乱数で作れる）。
  const before = await new HistoryStore(server).epoch();
  assert.match(before, /^[0-9a-f]{32}$/);
  assert.deepEqual(await restoreBackup(file, { url, authToken: token }), { local_tasks: 1, whiteboards: 1, chat_history: 1 });
  assert.notEqual(await new HistoryStore(server).epoch(), before);
  assert.equal(await new HistoryStore(server).add({ source: 'shortcut', kind: 'screen', target: 'task_board' }, before), false);
  const tasks = await new TaskStore(server).list();
  assert.deepEqual(tasks.map((item) => [item.id, item.title, item.status]), [[task.id, 'ファイルにあったタスク', 'doing']]);
  const saved = await new BoardStore(server).get(board.id);
  assert.equal(saved?.name, 'ファイルにあったボード');
  assert.deepEqual(saved?.scene.elements, [{ id: 'e1', type: 'ellipse' }]);
  const history = await new HistoryStore(server).recent();
  assert.deepEqual(history.map((entry) => [entry.text, entry.kind, entry.target, entry.source]), [['ボードを描きたい', 'screen', 'whiteboard', 'intent']]);
  assert.deepEqual(await new HistoryStore(server).frequent(['markdown_view', 'task_board', 'whiteboard']),
    [{ screen: 'whiteboard', count: 1 }, { screen: 'markdown_view', count: 0 }, { screen: 'task_board', count: 0 }]);
});
