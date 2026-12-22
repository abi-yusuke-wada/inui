import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { TaskStore } from '@inui/feature-tasks/store';
import { BoardStore } from '@inui/feature-whiteboard/store';
import { restoreBackup, writeBackup } from '../src/db-backup.ts';
import { CHANGED_WHILE_READING, clearData, configuredDatabase, copyData, NEWER_DATABASE, openAppDatabase, unknownMigrations } from '../src/db.ts';
import type { Database } from '@inui/feature-kit/db';
import { HistoryStore } from '../src/history.ts';
import { createLogger } from '../src/logger.ts';
import { resetData } from '../src/reset.ts';

function temporaryDirectory(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'inui-backup-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** 自分のタスク2件、ボード1枚、やり取りの履歴2件を保存したDBのファイルを作る。 */
async function filledDatabase(path: string) {
  const { db } = await openAppDatabase(path);
  try {
    const tasks = new TaskStore(db);
    const first = await tasks.add('ADRを書く');
    await tasks.add('レビューする');
    await tasks.setStatus(first.id, 'doing');
    const boards = new BoardStore(db);
    const board = await boards.create('認証の流れ');
    await boards.update(board.id, { scene: { elements: [{ id: 'e1', type: 'rectangle' }], files: {}, appState: { viewBackgroundColor: '#fff' } } });
    const history = new HistoryStore(db);
    await history.add({ source: 'intent', text: '自分のタスクを確認したい', kind: 'screen', target: 'task_board' });
    await history.add({ source: 'shortcut', kind: 'screen', target: 'whiteboard' });
  } finally { await db.close(); }
}

async function snapshot(path: string) {
  const { db } = await openAppDatabase(path);
  try {
    return {
      tasks: (await db.query('SELECT * FROM local_tasks ORDER BY id')).map((row) => ({ ...row })),
      boards: (await db.query('SELECT * FROM whiteboards ORDER BY id')).map((row) => ({ ...row })),
      history: (await db.query('SELECT * FROM chat_history ORDER BY id')).map((row) => ({ ...row })),
    };
  } finally { await db.close(); }
}

test('接続先の指定がなければ、このチェックアウトのファイルを使い、指定があればサーバーを使う', () => {
  assert.ok('path' in configuredDatabase({}));
  assert.deepEqual(configuredDatabase({ INUI_DB_URL: 'http://127.0.0.1:8767' }), { url: 'http://127.0.0.1:8767' });
  assert.throws(() => configuredDatabase({ INUI_DB_URL: 'https://example.com' }));
});

test('バックアップは業務データの行をそのまま新しいファイルへ写し、同じ名前のファイルは上書きしない', async (t) => {
  const directory = temporaryDirectory(t);
  const source = join(directory, 'app.sqlite');
  await filledDatabase(source);
  const now = new Date('2026-11-30T01:02:03.456Z');
  const { path, counts } = await writeBackup({ path: source }, join(directory, 'backups'), now);
  assert.equal(path, join(directory, 'backups', 'app-20261130T010203Z.sqlite'));
  assert.deepEqual(counts, { local_tasks: 2, whiteboards: 1, chat_history: 2 });
  assert.deepEqual(await snapshot(path), await snapshot(source));
  const published = readFileSync(path);
  await assert.rejects(writeBackup({ path: source }, join(directory, 'backups'), now), /同じ名前のバックアップ/);
  // 先にあったバックアップは変わらず、一時的なファイルも残らない。
  assert.deepEqual(readFileSync(path), published);
  assert.deepEqual(readdirSync(join(directory, 'backups')), ['app-20261130T010203Z.sqlite']);
});

test('写す途中で失敗したバックアップは、正式な名前でも一時的な名前でも残さない', async (t) => {
  const directory = temporaryDirectory(t);
  const source = join(directory, 'app.sqlite');
  await filledDatabase(source);
  // 写す元のボードの表を壊し、タスクを写した後の読み込みで失敗させる。
  const { db } = await openAppDatabase(source);
  await db.run('DROP TABLE whiteboards');
  await db.close();
  const backups = join(directory, 'backups');
  mkdirSync(backups);
  await assert.rejects(writeBackup({ path: source }, backups, new Date('2026-11-30T00:00:00Z')));
  assert.deepEqual(readdirSync(backups), []);
});

test('戻すときは、接続先の業務データをバックアップの内容に置き換え、バックアップのファイルは変えない', async (t) => {
  const directory = temporaryDirectory(t);
  const source = join(directory, 'app.sqlite');
  await filledDatabase(source);
  const { path } = await writeBackup({ path: source }, directory, new Date('2026-11-30T00:00:00Z'));
  const before = await snapshot(path);
  // 戻す先には、バックアップにない別のデータがある。
  const target = join(directory, 'other.sqlite');
  const { db } = await openAppDatabase(target);
  await new TaskStore(db).add('消えるはずのタスク');
  await db.close();
  assert.deepEqual(await restoreBackup(path, { path: target }), { local_tasks: 2, whiteboards: 1, chat_history: 2 });
  assert.deepEqual(await snapshot(target), before);
  assert.deepEqual(await snapshot(path), before);
  // DBサーバーへ切り替える前のファイル（.local-poc/app.sqlite）からも、同じ方法で写せる。
  const fresh = join(directory, 'fresh.sqlite');
  assert.deepEqual(await restoreBackup(source, { path: fresh }), { local_tasks: 2, whiteboards: 1, chat_history: 2 });
  assert.deepEqual(await snapshot(fresh), await snapshot(source));
});

test('看板の列がない以前の版のファイルから戻しても、完了したタスクは完了のまま写り、元のファイルは変えない', async (t) => {
  const directory = temporaryDirectory(t);
  // マイグレーションの仕組みより前の版の app.sqlite（statusの列も、適用の記録もない）。
  const legacy = join(directory, 'legacy.sqlite');
  const old = new DatabaseSync(legacy);
  old.exec(`CREATE TABLE local_tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, done INTEGER NOT NULL, created_at TEXT NOT NULL) STRICT;
    INSERT INTO local_tasks VALUES ('00000000-0000-4000-8000-000000000001', '終わった作業', 1, '2026-11-01T00:00:00.000Z'),
      ('00000000-0000-4000-8000-000000000002', 'まだの作業', 0, '2026-11-02T00:00:00.000Z');`);
  old.close();
  const original = readFileSync(legacy);
  const target = join(directory, 'app.sqlite');
  // 履歴の表がない以前の版のファイルからは、履歴を空にして戻す。
  assert.deepEqual(await restoreBackup(legacy, { path: target }), { local_tasks: 2, whiteboards: 0, chat_history: 0 });
  const { db } = await openAppDatabase(target);
  const tasks = await new TaskStore(db).list();
  await db.close();
  assert.deepEqual(tasks.map((task) => [task.title, task.status, task.done]).sort(),
    [['まだの作業', 'todo', false], ['終わった作業', 'done', true]]);
  assert.deepEqual(readFileSync(legacy), original);
});

test('写す途中で失敗したら、写し先は元のまま残る', async (t) => {
  const directory = temporaryDirectory(t);
  const source = join(directory, 'app.sqlite');
  await filledDatabase(source);
  const target = join(directory, 'target.sqlite');
  const { db: kept } = await openAppDatabase(target);
  await new TaskStore(kept).add('残るはずのタスク');
  const { db: from } = await openAppDatabase(source);
  // 写す元の行に、写し先の表にない列がある（壊れたバックアップを想定）。
  await from.run('ALTER TABLE whiteboards ADD COLUMN unknown_column TEXT');
  await assert.rejects(copyData(from, kept));
  assert.deepEqual((await kept.query('SELECT title FROM local_tasks')).map((row) => row.title), ['残るはずのタスク']);
  await from.close();
  await kept.close();
});

test('写す元を読む途中で空に戻された・置き換えられたら、前後の内容を混ぜて写さずに失敗し、写し先を元のまま残す', async (t) => {
  const directory = temporaryDirectory(t);
  const source = join(directory, 'app.sqlite');
  await filledDatabase(source);
  const { db: from } = await openAppDatabase(source);
  t.after(() => from.close());
  const target = join(directory, 'target.sqlite');
  const { db: kept } = await openAppDatabase(target);
  t.after(() => kept.close());
  await new TaskStore(kept).add('残るはずのタスク');
  // タスクとボードを読んだ後、履歴を読む前に、運用コマンドが写す元を空に戻す。
  let cleared = false;
  const racing: Database = {
    query: async (sql, args) => {
      if (!cleared && sql === 'SELECT * FROM chat_history') { cleared = true; await clearData(from); }
      return from.query(sql, args);
    },
    run: (sql, args) => from.run(sql, args),
    batch: (statements) => from.batch(statements),
    close: async () => {},
  };
  await assert.rejects(copyData(racing, kept), { message: CHANGED_WHILE_READING });
  assert.equal(cleared, true);
  assert.deepEqual((await kept.query('SELECT title FROM local_tasks')).map((row) => row.title), ['残るはずのタスク']);
  assert.deepEqual(await kept.query('SELECT id FROM chat_history'), []);
});

test('空に戻すときは、タスク・ボード・やり取りの履歴を1つのトランザクションで消し、途中で失敗したら元のまま残す', async (t) => {
  const directory = temporaryDirectory(t);
  const path = join(directory, 'app.sqlite');
  await filledDatabase(path);
  const before = await snapshot(path);
  const { db } = await openAppDatabase(path);
  t.after(() => db.close());
  const epoch = await new HistoryStore(db).epoch();
  // 最後の文で失敗するDB（履歴を消す途中で中断した場合を想定）。表ごとに確定する文（run）は使わせない。
  const failing: Database = {
    query: (sql, args) => db.query(sql, args),
    run: async () => { throw new Error('表ごとに確定しない'); },
    batch: (statements) => db.batch([...statements, { sql: 'DELETE FROM missing_table' }]),
    close: async () => {},
  };
  await assert.rejects(clearData(failing));
  assert.deepEqual(await snapshot(path), before);
  assert.equal(await new HistoryStore(db).epoch(), epoch);
  await clearData(db);
  assert.deepEqual(await snapshot(path), { tasks: [], boards: [], history: [] });
  assert.notEqual(await new HistoryStore(db).epoch(), epoch);
});

test('ないファイルやDBでないファイルからは戻さず、接続先を変えない', async (t) => {
  const directory = temporaryDirectory(t);
  const target = join(directory, 'app.sqlite');
  await filledDatabase(target);
  const before = await snapshot(target);
  await assert.rejects(restoreBackup(join(directory, 'missing.sqlite'), { path: target }), /見つかりません/);
  const notDatabase = join(directory, 'note.txt');
  writeFileSync(notDatabase, 'DBではないファイル');
  await assert.rejects(restoreBackup(notDatabase, { path: target }));
  assert.deepEqual(await snapshot(target), before);
});

test('業務データの表がないファイル（空のファイルや別のSQLiteのDB）からは戻さず、正規の0件のバックアップは受け付ける', async (t) => {
  const directory = temporaryDirectory(t);
  const target = join(directory, 'app.sqlite');
  await filledDatabase(target);
  const before = await snapshot(target);
  // 0バイトのファイルは、SQLiteでは空のDBとして開ける。マイグレーションで表を補うと、接続先を空にしてしまう。
  const empty = join(directory, 'empty.sqlite');
  writeFileSync(empty, '');
  await assert.rejects(restoreBackup(empty, { path: target }), /タスクとボードの表がありません/);
  assert.equal(readFileSync(empty).length, 0);
  const other = join(directory, 'other.sqlite');
  const db = new DatabaseSync(other);
  db.exec('CREATE TABLE notes (body TEXT)');
  db.close();
  await assert.rejects(restoreBackup(other, { path: target }), /タスクとボードの表がありません/);
  // 今の形のやり取りの履歴の表だけがあるファイルも、タスクとボードを空にしてしまうため戻さない。
  const historyOnly = join(directory, 'history-only.sqlite');
  const { db: full } = await openAppDatabase(historyOnly);
  await new HistoryStore(full).add({ source: 'intent', text: '自分のタスクを確認したい', kind: 'screen', target: 'task_board' });
  await full.run('DROP TABLE local_tasks');
  await full.run('DROP TABLE whiteboards');
  await full.close();
  await assert.rejects(restoreBackup(historyOnly, { path: target }), /タスクとボードの表がありません/);
  assert.deepEqual(await snapshot(target), before);
  // 表はあるが行のないバックアップは正規のもので、接続先を空にする。
  const blank = join(directory, 'blank.sqlite');
  await (await openAppDatabase(blank)).db.close();
  assert.deepEqual(await restoreBackup(blank, { path: target }), { local_tasks: 0, whiteboards: 0, chat_history: 0 });
  assert.deepEqual(await snapshot(target), { tasks: [], boards: [], history: [] });
});

test('同じ名前でも列の形が違う業務の表を含むファイルからは戻さず、接続先を変えない', async (t) => {
  const directory = temporaryDirectory(t);
  const target = join(directory, 'app.sqlite');
  await filledDatabase(target);
  const before = await snapshot(target);
  // 別のアプリのDB等。マイグレーション（CREATE TABLE IF NOT EXISTS）では表の形は変わらず、行が0件だと、写すと接続先を空にしてしまう。
  const other = join(directory, 'other-whiteboards.sqlite');
  const db = new DatabaseSync(other);
  db.exec('CREATE TABLE whiteboards (id INTEGER PRIMARY KEY, title TEXT)');
  db.close();
  await assert.rejects(restoreBackup(other, { path: target }), /表の形が/);
  assert.deepEqual(await snapshot(target), before);
});

/** より新しい版で更新されたDBにする（この版が知らないマイグレーションの記録を足す）。 */
async function markNewer(path: string) {
  const { db } = await openAppDatabase(path);
  try {
    await db.run("INSERT INTO schema_migrations (id, applied_at) VALUES ('9999-future-feature', '2027-01-01T00:00:00.000Z')");
  } finally { await db.close(); }
}

/** ログの行を集める。 */
function collectLogs() {
  const lines: { level: string; event: string; error_code?: string }[] = [];
  const logger = createLogger({ write: (line) => { lines.push(JSON.parse(line)); } });
  return { logger, events: () => lines.map(({ level, event, error_code }) => (error_code ? { level, event, error_code } : { level, event })) };
}

test('より新しい版で更新されたDBや、より新しい版で書き出したファイルは、空に戻す・書き出す・戻す処理で扱わず、アプリの起動では開く', async (t) => {
  const directory = temporaryDirectory(t);
  const newer = join(directory, 'newer.sqlite');
  await filledDatabase(newer);
  await markNewer(newer);
  const before = await snapshot(newer);
  const { db } = await openAppDatabase(newer);
  assert.deepEqual(await unknownMigrations(db), ['9999-future-feature']);
  await db.close();
  // 空に戻す処理は、この版が知らない表を残してしまうため断り、理由をログに出す。
  const logs = collectLogs();
  assert.equal(await resetData({ path: newer }, logs.logger), false);
  assert.deepEqual(logs.events(), [{ level: 'error', event: 'data_reset_refused', error_code: 'newer_database' }]);
  // 書き出す処理は、この版が知らない表を写せないため断り、書きかけのファイルも残さない。
  const backups = join(directory, 'backups');
  mkdirSync(backups);
  await assert.rejects(writeBackup({ path: newer }, backups), { message: NEWER_DATABASE });
  assert.deepEqual(readdirSync(backups), []);
  // より新しい版で更新された接続先へは、戻さない。
  const plain = join(directory, 'plain.sqlite');
  await filledDatabase(plain);
  const { path: backup } = await writeBackup({ path: plain }, backups, new Date('2026-11-30T00:00:00Z'));
  await assert.rejects(restoreBackup(backup, { path: newer }), { message: NEWER_DATABASE });
  assert.deepEqual(await snapshot(newer), before);
  // より新しい版で書き出したファイルからは、戻さない（この版が知らない表の内容を落としてしまうため）。
  await markNewer(backup);
  const target = join(directory, 'target.sqlite');
  await filledDatabase(target);
  const kept = await snapshot(target);
  await assert.rejects(restoreBackup(backup, { path: target }), /より新しい版のinuiで書き出されています/);
  assert.deepEqual(await snapshot(target), kept);
  // アプリの起動（運用コマンドでない接続）では断らない。
  const { db: app, applied } = await openAppDatabase(newer);
  await app.close();
  assert.deepEqual(applied, []);
});

test('空に戻す処理は確定した後に接続を閉じられなくても、空に戻したと返して警告し、確定する前の失敗は失敗と返す', async (t) => {
  const directory = temporaryDirectory(t);
  const path = join(directory, 'app.sqlite');
  await filledDatabase(path);
  const failingClose: typeof openAppDatabase = async (target, options) => {
    const opened = await openAppDatabase(target, options);
    return { ...opened, db: { ...opened.db, close: async () => { await opened.db.close(); throw new Error('閉じられない'); } } };
  };
  const logs = collectLogs();
  assert.equal(await resetData({ path }, logs.logger, failingClose), true);
  assert.deepEqual(logs.events(), [
    { level: 'info', event: 'data_reset' },
    { level: 'warn', event: 'data_reset_cleanup_failed', error_code: 'cleanup_failed' },
  ]);
  assert.deepEqual(await snapshot(path), { tasks: [], boards: [], history: [] });
  // 空にする前に失敗したときは、失敗と返す。
  const failingClear: typeof openAppDatabase = async (target, options) => {
    const opened = await openAppDatabase(target, options);
    return { ...opened, db: { ...opened.db, batch: async () => { throw new Error('空にできない'); } } };
  };
  await filledDatabase(path);
  const failed = collectLogs();
  assert.equal(await resetData({ path }, failed.logger, failingClear), false);
  assert.deepEqual(failed.events(), [{ level: 'error', event: 'data_reset_failed', error_code: 'reset_failed' }]);
  assert.equal((await snapshot(path)).tasks.length, 2);
});

test('書き出し・置き換えが済んだ後に一時ファイルを消せなくても、済んだと返して残った場所を案内し、済む前の失敗では元の失敗を返す', async (t) => {
  const directory = temporaryDirectory(t);
  const source = join(directory, 'app.sqlite');
  await filledDatabase(source);
  const backups = join(directory, 'backups');
  mkdirSync(backups);
  const warnings: string[] = [];
  const left: string[] = [];
  const cannotRemove = { warn: (message: string) => { warnings.push(message); }, remove: async (path: string) => { left.push(path); throw new Error('消せない'); } };
  // 公開した後は、バックアップの場所を返し、残った一時ファイルの場所を案内する。
  const { path, counts } = await writeBackup({ path: source }, backups, new Date('2026-11-30T00:00:00Z'), cannotRemove);
  assert.deepEqual(counts, { local_tasks: 2, whiteboards: 1, chat_history: 2 });
  assert.deepEqual(await snapshot(path), await snapshot(source));
  assert.equal(left.length, 1);
  assert.deepEqual(warnings, [`一時ファイルを消せませんでした。入力した文を含むことがあるため、手で消してください: ${left[0]}`]);
  // 置き換えを確定した後は、件数を返し、残った一時ディレクトリの場所を案内する。
  const target = join(directory, 'target.sqlite');
  await (await openAppDatabase(target)).db.close();
  warnings.length = 0;
  left.length = 0;
  assert.deepEqual(await restoreBackup(path, { path: target }, cannotRemove), { local_tasks: 2, whiteboards: 1, chat_history: 2 });
  assert.equal(left.length, 1);
  assert.deepEqual(warnings, [`置き換えは済みました。一時ディレクトリ（バックアップの複製。入力した文を含む）を消せなかったため、手で消してください: ${left[0]}`]);
  rmSync(left[0] as string, { recursive: true, force: true });
  // 確定する前に失敗したときは、元の失敗を返し、残った一時ディレクトリの場所も案内する。
  warnings.length = 0;
  left.length = 0;
  const notDatabase = join(directory, 'note.txt');
  writeFileSync(notDatabase, 'DBではないファイル');
  await assert.rejects(restoreBackup(notDatabase, { path: target }, cannotRemove), (error: Error) => error.message !== '消せない');
  assert.deepEqual(warnings, [`一時ディレクトリ（バックアップの複製。入力した文を含む）を消せなかったため、手で消してください: ${left[0]}`]);
  rmSync(left[0] as string, { recursive: true, force: true });
});
