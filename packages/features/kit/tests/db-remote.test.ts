import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { migrate, openRemoteDatabase } from '../src/db.ts';
import type { Database, Migration } from '../src/db.ts';

// 実際のlibSQLのサーバー（nixpkgsのsqld）で、ローカルの実装と同じ約束を守るかを確かめる（ADR-0013）。
// 開発環境に入っていない手元ではsqldがないため飛ばすが、CIでは開発環境に入るため、ないときは失敗にする。
// 飛ばすのは実行ファイルがない（ENOENT）ときだけで、権限のエラーや異常終了は失敗にする。
const SQLD_PROBE = spawnSync('sqld', ['--version'], { encoding: 'utf8' });
const SQLD_MISSING = (SQLD_PROBE.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
const skip = SQLD_MISSING && !process.env.CI ? 'sqldがありません（開発環境に入り直してください）' : false;

/** 空いているポートを1つ選ぶ。 */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  assert.ok(address && typeof address === 'object');
  return address.port;
}

/** Ed25519の鍵で署名したトークン（EdDSAのJWT）。sqldは公開鍵で検証する（アプリと同じ形。src/db-auth.ts）。 */
function signedToken(privateKey: ReturnType<typeof generateKeyPairSync>['privateKey']): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${part({ alg: 'EdDSA', typ: 'JWT' })}.${part({ iat: Math.floor(Date.now() / 1000) })}`;
  return `${unsigned}.${sign(null, Buffer.from(unsigned), privateKey).toString('base64url')}`;
}

/**
 * テストごとに空のsqldを、認証を求める形（公開鍵でトークンを検証する）で起動し、トークンを付けた接続を返す。
 * テストの終わりに止めて、データも消す。
 */
async function remoteDatabase(t: TestContext): Promise<Database> {
  return (await remoteServer(t)).db;
}

async function remoteServer(t: TestContext): Promise<{ db: Database; url: string }> {
  assert.ok(!SQLD_MISSING, 'sqldがありません。CIでは開発環境（nix develop）にsqldを入れてください。');
  assert.ok(SQLD_PROBE.error === undefined && SQLD_PROBE.status === 0, 'sqldを実行できません（sqld --version が失敗しました）。');
  const directory = mkdtempSync(join(tmpdir(), 'inui-sqld-'));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  writeFileSync(join(directory, 'public.pem'), publicKey.export({ type: 'spki', format: 'pem' }));
  const port = await freePort();
  const child = spawn('sqld', ['--no-welcome', '--http-listen-addr', `127.0.0.1:${port}`, '-d', join(directory, 'data'),
    '--auth-jwt-key-file', join(directory, 'public.pem')], {
    stdio: 'ignore',
  });
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  t.after(async () => {
    child.kill('SIGTERM');
    await exited;
    rmSync(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${port}`;
  const db = openRemoteDatabase(url, { authToken: signedToken(privateKey) });
  t.after(() => db.close());
  // 起動を待つ（応答するまで、短い間隔で問い合わせる）。
  for (let attempt = 0; ; attempt++) {
    try {
      await db.query('SELECT 1');
      return { db, url };
    } catch (error) {
      if (attempt > 100) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

async function tables(db: Database): Promise<string[]> {
  return (await db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'libsql_%' AND name NOT LIKE 'sqlite_%' ORDER BY name"))
    .map((row) => row.name as string);
}

const NOTES: Migration = { id: 'notes/001', up: ['CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT'] };

test('サーバーでも、引数を渡して実行し、行・変更した行数・RETURNINGの行を返す', { skip }, async (t) => {
  const db = await remoteDatabase(t);
  await db.run('CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT NOT NULL, size INTEGER NOT NULL) STRICT');
  assert.deepEqual(await db.run('INSERT INTO notes VALUES (?, ?, ?), (?, ?, ?)', ['a', 'メモ', 1, 'b', 'いいえ', 2]), { changes: 2 });
  assert.deepEqual(await db.run('UPDATE notes SET size = size + 1'), { changes: 2 });
  assert.deepEqual((await db.query('SELECT id, size FROM notes WHERE body = ?', ['メモ'])).map((row) => ({ ...row })), [{ id: 'a', size: 2 }]);
  assert.deepEqual((await db.query('UPDATE notes SET body = ? WHERE id = ? RETURNING id, body', ['更新', 'a'])).map((row) => ({ ...row })),
    [{ id: 'a', body: '更新' }]);
  assert.deepEqual((await db.query('DELETE FROM notes WHERE id = ? RETURNING id', ['b'])).map((row) => row.id), ['b']);
  await assert.rejects(db.query('SELECT * FROM missing'));
});

test('サーバーでも、STRICT表の型とjson_validの制約が効く', { skip }, async (t) => {
  const db = await remoteDatabase(t);
  await db.run('CREATE TABLE boards (id TEXT PRIMARY KEY, scene TEXT NOT NULL CHECK (json_valid(scene)), size INTEGER NOT NULL) STRICT');
  await db.run('INSERT INTO boards VALUES (?, ?, ?)', ['a', '{"elements":[]}', 1]);
  await assert.rejects(db.run('INSERT INTO boards VALUES (?, ?, ?)', ['b', '{壊れたJSON', 1]));
  await assert.rejects(db.run('INSERT INTO boards VALUES (?, ?, ?)', ['c', '{}', '数ではない']));
  assert.deepEqual((await db.query('SELECT id FROM boards')).map((row) => row.id), ['a']);
});

test('サーバーでも、batchは途中の文が失敗したらすべて取り消し、その後も使い続けられる', { skip }, async (t) => {
  const db = await remoteDatabase(t);
  await db.run('CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT');
  await assert.rejects(db.batch([
    { sql: 'INSERT INTO notes VALUES (?, ?)', args: ['a', '1件目'] },
    { sql: 'INSERT INTO notes VALUES (?, ?)', args: ['a', '同じID'] },
  ]));
  assert.deepEqual(await db.query('SELECT * FROM notes'), []);
  await db.batch([
    { sql: 'INSERT INTO notes VALUES (?, ?)', args: ['a', '1件目'] },
    { sql: "UPDATE notes SET body = body || '（更新）'" },
  ]);
  assert.deepEqual((await db.query('SELECT body FROM notes')).map((row) => row.body), ['1件目（更新）']);
});

test('サーバーでも、マイグレーションを1回だけ適用し、失敗したものは表も記録も残さない', { skip }, async (t) => {
  const db = await remoteDatabase(t);
  const now = () => new Date('2026-11-30T00:00:00Z');
  assert.deepEqual(await migrate(db, [NOTES], { now }), ['notes/001']);
  assert.deepEqual(await migrate(db, [NOTES], { now }), []);
  const broken: Migration = { id: 'tags/001', up: ['CREATE TABLE tags (id TEXT PRIMARY KEY) STRICT', 'CREATE TABLE broken ('] };
  await assert.rejects(migrate(db, [NOTES, broken]));
  assert.deepEqual(await tables(db), ['notes', 'schema_migrations']);
  assert.deepEqual((await db.query('SELECT id, applied_at FROM schema_migrations')).map((row) => ({ ...row })),
    [{ id: 'notes/001', applied_at: '2026-11-30T00:00:00.000Z' }]);
});

test('サーバーでも、1回に渡せるSQLは1文だけで、2文目以降を実行しない', { skip }, async (t) => {
  const db = await remoteDatabase(t);
  await db.run('CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT) STRICT');
  await db.run("INSERT INTO notes VALUES ('a', 'セミコロン;を含む値')");
  for (const run of [
    () => db.query('SELECT * FROM notes; SELECT 1'),
    () => db.run("INSERT INTO notes VALUES ('b', 'b'); DELETE FROM notes"),
    () => db.batch([{ sql: "INSERT INTO notes VALUES ('c', 'c'); DROP TABLE notes" }]),
  ]) {
    await assert.rejects(run());
  }
  assert.deepEqual((await db.query('SELECT id, body FROM notes')).map((row) => ({ ...row })), [{ id: 'a', body: 'セミコロン;を含む値' }]);
});

test('サーバーでも、トランザクションの開始・確定・取り消しは文として受け付けない', { skip }, async (t) => {
  const db = await remoteDatabase(t);
  await db.run('CREATE TABLE notes (id TEXT PRIMARY KEY) STRICT');
  // 先頭の空の文（「;」）を付けても、すり抜けない（sqldも空の文を読み飛ばして次の文を実行するため）。
  for (const sql of ['BEGIN', 'COMMIT', 'ROLLBACK', '-- 確定する\n  COMMIT', '; COMMIT', ';;BEGIN', ' ; /* c */ ; ROLLBACK']) {
    await assert.rejects(db.run(sql), /batchに任せて/, sql);
    await assert.rejects(db.batch([{ sql: "INSERT INTO notes VALUES ('a')" }, { sql }]), /batchに任せて/, sql);
  }
  assert.deepEqual(await db.query('SELECT id FROM notes'), []);
});

test('サーバーでも、64ビットの整数とBLOBを読み、範囲内の整数は数値で返す', { skip }, async (t) => {
  const db = await remoteDatabase(t);
  await db.run('CREATE TABLE counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL, data BLOB) STRICT');
  await db.run('INSERT INTO counters VALUES (?, ?, ?), (?, ?, ?)', ['large', 9007199254740993n, new Uint8Array([1, 2, 3]), 'small', 42, null]);
  const rows = await db.query('SELECT name, value, data FROM counters ORDER BY name');
  assert.deepEqual(rows.map((row) => [row.name, row.value]), [['large', 9007199254740993n], ['small', 42]]);
  // 型の指定だけで展開せず、Uint8Arrayであることを確かめてから展開する。
  const data = rows[0]?.data;
  assert.ok(data instanceof Uint8Array);
  assert.deepEqual([...data], [1, 2, 3]);
  assert.equal(rows[1]?.data, null);
  // 列名が __proto__ でも、行のプロトタイプは書き換わらない。
  const [row] = await db.query('SELECT 1 AS __proto__');
  assert.equal(Object.getPrototypeOf(row), null);
  assert.equal(row?.__proto__, 1);
});

test('サーバーは、トークンのない接続や別の鍵で署名したトークンの接続を拒否する', { skip }, async (t) => {
  const { db, url } = await remoteServer(t);
  await db.run('CREATE TABLE notes (id TEXT PRIMARY KEY) STRICT');
  const anonymous = openRemoteDatabase(url);
  const other = openRemoteDatabase(url, { authToken: signedToken(generateKeyPairSync('ed25519').privateKey) });
  t.after(async () => { await anonymous.close(); await other.close(); });
  for (const intruder of [anonymous, other]) {
    await assert.rejects(intruder.run("INSERT INTO notes VALUES ('x')"), /401/);
    await assert.rejects(intruder.query('SELECT id FROM notes'), /401/);
  }
  assert.deepEqual(await db.query('SELECT id FROM notes'), []);
});
