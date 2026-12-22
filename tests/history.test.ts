import assert from 'node:assert/strict';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { migrate, openLocalDatabase } from '@inui/feature-kit/db';
import { TaskStore } from '@inui/feature-tasks/server';
import { BoardStore } from '@inui/feature-whiteboard/server';
import { createApp } from '../src/api.ts';
import { copyData, openAppDatabase } from '../src/db.ts';
import { HistoryStore, historyMigrations, MAX_HISTORY, RENEW_HISTORY_EPOCH } from '../src/history.ts';
import type { HistoryStore as HistoryStoreType } from '../src/history.ts';
import { createLogger } from '../src/logger.ts';

const ORIGIN = 'http://127.0.0.1:8766';
const SCREENS = ['markdown_view', 'task_board', 'whiteboard'];

async function memoryDatabase(t: TestContext) {
  const { db } = await openAppDatabase(':memory:');
  t.after(() => db.close());
  return db;
}

/** 日時を進められる時計。 */
function clock(start: string) {
  let current = new Date(start);
  return { now: () => current, set: (value: string) => { current = new Date(value); } };
}

test('やり取りを古い順に返し、上限を超えたら、よく使う画面を数える期間（30日）より前の古いものから消す', async (t) => {
  const time = clock('2026-11-01T00:00:00.000Z');
  const store = new HistoryStore(await memoryDatabase(t), { now: time.now });
  await store.add({ source: 'intent', text: '開いて', kind: 'notice', target: 'clarify' });
  await store.add({ source: 'intent', text: '自分のタスクを確認したい', kind: 'screen', target: 'task_board' });
  await store.add({ source: 'shortcut', kind: 'screen', target: 'whiteboard' });
  assert.deepEqual((await store.recent()).map(({ text, kind, target, source }) => ({ text, kind, target, source })), [
    { text: '開いて', kind: 'notice', target: 'clarify', source: 'intent' },
    { text: '自分のタスクを確認したい', kind: 'screen', target: 'task_board', source: 'intent' },
    { text: null, kind: 'screen', target: 'whiteboard', source: 'shortcut' },
  ]);
  assert.deepEqual((await store.recent(2)).map((entry) => entry.target), ['task_board', 'whiteboard']);
  for (let index = 0; index < MAX_HISTORY; index++) {
    await store.add({ source: 'intent', text: `入力${index}`, kind: 'screen', target: 'markdown_view' });
  }
  // 30日の中の行は、上限を超えても消さない。
  assert.equal((await store.recent(MAX_HISTORY + 10)).length, MAX_HISTORY + 3);
  // 30日より後に追加すると、上限を超えた古いものを消す。
  time.set('2026-12-16T00:00:00.000Z');
  await store.add({ source: 'shortcut', kind: 'screen', target: 'task_board' });
  const kept = await store.recent(MAX_HISTORY + 10);
  assert.equal(kept.length, MAX_HISTORY);
  assert.equal(kept[0]?.text, '入力1');
  assert.equal(kept.at(-1)?.target, 'task_board');
  // 30日に500回より多く開いても、回数は実際の回数のまま（上限の整理で30日の中の行を消さないため）。
  time.set('2026-12-20T00:00:00.000Z');
  for (let index = 0; index < MAX_HISTORY + 100; index++) await store.add({ source: 'shortcut', kind: 'screen', target: 'whiteboard' });
  assert.equal((await store.recent(MAX_HISTORY * 2)).length, MAX_HISTORY + 101);
  assert.deepEqual(await store.frequent(SCREENS), [
    { screen: 'whiteboard', count: MAX_HISTORY + 100 }, { screen: 'task_board', count: 1 }, { screen: 'markdown_view', count: 0 },
  ]);
  // 30日を過ぎた行は、次に追加したときに上限まで消す。
  time.set('2027-01-25T00:00:00.000Z');
  await store.add({ source: 'shortcut', kind: 'screen', target: 'markdown_view' });
  assert.equal((await store.recent(MAX_HISTORY * 2)).length, MAX_HISTORY);
  const before = await store.epoch();
  assert.match(before, /^[0-9a-f]{32}$/);
  await store.reset();
  assert.deepEqual(await store.recent(), []);
  assert.notEqual(await store.epoch(), before);
});

test('文のない入力や、案内を「よく使うもの」から開いた形では保存しない', async (t) => {
  const db = await memoryDatabase(t);
  await assert.rejects(db.run("INSERT INTO chat_history (created_at, text, kind, target, source) VALUES ('2026-12-16T00:00:00.000Z', NULL, 'screen', 'task_board', 'intent')"));
  await assert.rejects(db.run("INSERT INTO chat_history (created_at, text, kind, target, source) VALUES ('2026-12-16T00:00:00.000Z', NULL, 'notice', 'clarify', 'shortcut')"));
  await assert.rejects(db.run("INSERT INTO chat_history (created_at, text, kind, target, source) VALUES ('2026-12-16T00:00:00.000Z', '', 'screen', 'task_board', 'intent')"));
});

test('候補の記録がない版の履歴の表を、行と世代と制約を保ったまま、候補から開いた画面も残せる表に置き換える', async (t) => {
  const db = openLocalDatabase(':memory:');
  t.after(() => db.close());
  await migrate(db, historyMigrations.slice(0, 2));
  const insert = (values: string) => db.run(`INSERT INTO chat_history (created_at, text, kind, target, source) VALUES ${values}`);
  await insert("('2026-12-16T00:00:00.000Z', '開いて', 'notice', 'clarify', 'intent')");
  await insert("('2026-12-16T00:00:01.000Z', NULL, 'screen', 'whiteboard', 'shortcut')");
  await assert.rejects(insert("('2026-12-16T00:00:02.000Z', NULL, 'screen', 'task_board', 'suggestion')"));
  const epoch = await new HistoryStore(db).epoch();
  assert.deepEqual(await migrate(db, historyMigrations), ['history/003-suggestion-source']);
  const store = new HistoryStore(db);
  assert.deepEqual((await store.recent()).map(({ id, text, kind, target, source }) => ({ id, text, kind, target, source })), [
    { id: 1, text: '開いて', kind: 'notice', target: 'clarify', source: 'intent' },
    { id: 2, text: null, kind: 'screen', target: 'whiteboard', source: 'shortcut' },
  ]);
  assert.equal(await store.epoch(), epoch);
  assert.equal(await store.add({ source: 'suggestion', kind: 'screen', target: 'task_board' }, epoch), true);
  const added = (await store.recent()).at(-1);
  assert.deepEqual(added && { id: added.id, text: added.text, kind: added.kind, target: added.target, source: added.source },
    { id: 3, text: null, kind: 'screen', target: 'task_board', source: 'suggestion' });
  // 文を持つ候補、案内を候補から開いた形、知らない出どころは、置き換えた後も受け付けない。
  await assert.rejects(insert("('2026-12-16T00:00:03.000Z', 'ボード', 'screen', 'whiteboard', 'suggestion')"));
  await assert.rejects(insert("('2026-12-16T00:00:03.000Z', NULL, 'notice', 'clarify', 'suggestion')"));
  await assert.rejects(insert("('2026-12-16T00:00:03.000Z', NULL, 'screen', 'whiteboard', 'other')"));
  await assert.rejects(insert("('2026-12-16T00:00:03.000Z', NULL, 'screen', 'whiteboard', 'intent')"));
  const tables = await db.query("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name LIKE 'chat_history%' ORDER BY name");
  assert.deepEqual(tables.map((row) => row.name), ['chat_history', 'chat_history_epoch']);
  assert.match(String(tables[0]?.sql), /\) STRICT$/);
  // もう一度適用しても何もしない。
  assert.deepEqual(await migrate(db, historyMigrations), []);
});

test('よく使う画面は、直近30日に開いた回数の多い順、同じ回数なら最近開いた順にし、開いていない画面は既定の順で後ろに置く', async (t) => {
  const time = clock('2026-11-01T00:00:00.000Z');
  const store = new HistoryStore(await memoryDatabase(t), { now: time.now });
  // 30日より前に何度も開いた画面は数えない。
  for (let index = 0; index < 5; index++) await store.add({ source: 'shortcut', kind: 'screen', target: 'markdown_view' });
  assert.deepEqual(await store.frequent(SCREENS), [
    { screen: 'markdown_view', count: 5 }, { screen: 'task_board', count: 0 }, { screen: 'whiteboard', count: 0 },
  ]);
  time.set('2026-12-10T00:00:00.000Z');
  await store.add({ source: 'intent', text: 'ボードを描きたい', kind: 'screen', target: 'whiteboard' });
  time.set('2026-12-11T00:00:00.000Z');
  await store.add({ source: 'shortcut', kind: 'screen', target: 'task_board' });
  // 案内は画面を開いていないので数えない。
  await store.add({ source: 'intent', text: '開いて', kind: 'notice', target: 'clarify' });
  time.set('2026-12-16T00:00:00.000Z');
  assert.deepEqual(await store.frequent(SCREENS), [
    { screen: 'task_board', count: 1 }, { screen: 'whiteboard', count: 1 }, { screen: 'markdown_view', count: 0 },
  ]);
  await store.add({ source: 'intent', text: 'ホワイトボード', kind: 'screen', target: 'whiteboard' });
  assert.deepEqual((await store.frequent(SCREENS)).map((usage) => usage.screen), ['whiteboard', 'task_board', 'markdown_view']);
});

async function harness(t: TestContext, options: { historyStore?: Pick<HistoryStoreType, 'add' | 'recent' | 'frequent' | 'epoch'>; routeIntent?: (text: string) => Promise<unknown> } = {}) {
  const db = await memoryDatabase(t);
  const records: Record<string, unknown>[] = [];
  const logger = createLogger({ level: 'debug', write: (line) => { records.push(JSON.parse(line) as Record<string, unknown>); } });
  // 同じミリ秒に記録しても順が決まるよう、記録のたびに1秒進む時計にする。
  let tick = Date.parse('2026-12-16T00:00:00.000Z');
  const historyStore = new HistoryStore(db, { now: () => { tick += 1000; return new Date(tick); } });
  const app = createApp({
    taskStore: new TaskStore(db), boardStore: new BoardStore(db), historyStore: options.historyStore ?? historyStore, logger,
    routeIntent: options.routeIntent ?? (async (text) => text.includes('タスク')
      ? { kind: 'screen', intent: 'task_board', ui: 'task_board' } : { kind: 'notice', intent: 'clarify', message: '?' }),
  });
  const send = (method: string, path: string, body?: unknown, headers: Record<string, string> = { Origin: ORIGIN }) => app.request(ORIGIN + path, {
    method, headers: { 'Content-Type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const get = (path: string) => app.request(ORIGIN + path);
  /** 画面と同じく、履歴を読み込んだときの世代。 */
  const epoch = async () => ((await (await get('/api/history')).json()) as { epoch: string }).epoch;
  return { db, historyStore, records, get, send, epoch };
}

test('画面が記録した入力と結果を返し、案内は今の文で返す。判定のAPIは履歴に残さない', async (t) => {
  const { historyStore, get, send, epoch } = await harness(t);
  // 判定だけ（20入力の検証等）では残さない。
  assert.equal((await send('POST', '/api/intent', { text: '自分のタスクを確認したい' })).status, 200);
  assert.deepEqual(await historyStore.recent(), []);
  const current = await epoch();
  assert.equal(current, await historyStore.epoch());
  const records = [
    { source: 'intent', text: '  自分のタスクを確認したい  ', kind: 'screen', target: 'task_board' },
    { source: 'intent', text: '開いて', kind: 'notice', target: 'clarify' },
    { source: 'shortcut', target: 'whiteboard' },
    { source: 'suggestion', target: 'markdown_view' },
  ];
  for (const body of records) assert.equal((await send('POST', '/api/history', { ...body, epoch: current })).status, 201, JSON.stringify(body));
  const response = await get('/api/history');
  assert.equal(response.status, 200);
  const { entries } = await response.json() as { entries: Record<string, unknown>[] };
  assert.deepEqual(entries.map(({ text, kind, target, source, message }) => ({ text, kind, target, source, message })), [
    { text: '自分のタスクを確認したい', kind: 'screen', target: 'task_board', source: 'intent', message: undefined },
    { text: '開いて', kind: 'notice', target: 'clarify', source: 'intent',
      message: '目的を特定できませんでした。文書・タスク・ホワイトボードのどれを扱いたいか入力してください。' },
    { text: null, kind: 'screen', target: 'whiteboard', source: 'shortcut', message: undefined },
    { text: null, kind: 'screen', target: 'markdown_view', source: 'suggestion', message: undefined },
  ]);
  // 候補から開いた画面も、よく使うものの回数に含める（同じ回数なら最近開いた順）。
  assert.deepEqual(await (await get('/api/history/frequent')).json(), { screens: [
    { screen: 'markdown_view', count: 1 }, { screen: 'whiteboard', count: 1 }, { screen: 'task_board', count: 1 },
  ] });
});

test('今の許可リストにない画面・案内の履歴（削除した機能等）は返さない', async (t) => {
  const { db, get } = await harness(t);
  await db.run("INSERT INTO chat_history (created_at, text, kind, target, source) VALUES ('2026-12-01T00:00:00.000Z', '予定を見たい', 'screen', 'schedule_compare', 'intent')");
  await db.run("INSERT INTO chat_history (created_at, text, kind, target, source) VALUES ('2026-12-01T00:00:00.000Z', '申請したい', 'notice', 'removed_notice', 'intent')");
  assert.deepEqual(((await (await get('/api/history')).json()) as { entries: unknown[] }).entries, []);
  assert.deepEqual((await (await get('/api/history/frequent')).json() as { screens: { screen: string }[] }).screens.map((usage) => usage.screen),
    ['markdown_view', 'task_board', 'whiteboard']);
});

test('記録は、許可した画面・案内と、空でなく長すぎない文だけを、同じ画面からの送信で受け付ける', async (t) => {
  const { historyStore, get, send, epoch } = await harness(t);
  const current = await epoch();
  const invalid = [
    { source: 'shortcut', target: 'schedule_compare' },
    { source: 'shortcut', target: 'task_board', extra: true },
    { source: 'shortcut', text: 'タスク', kind: 'screen', target: 'task_board' },
    { source: 'suggestion', target: 'schedule_compare' },
    { source: 'suggestion', target: 'clarify' },
    { source: 'suggestion', text: 'ボード', kind: 'screen', target: 'whiteboard' },
    { source: 'intent', text: '   ', kind: 'screen', target: 'task_board' },
    { source: 'intent', text: 'あ'.repeat(2001), kind: 'screen', target: 'task_board' },
    // NUL文字（U+0000）を含む文は、保存の制約（SQLiteのlengthはNULの手前までを数える）に反するため、入力の検査で断る。
    { source: 'intent', text: '\u0000タスク', kind: 'screen', target: 'task_board' },
    { source: 'intent', text: 'タスク\u0000を見たい', kind: 'screen', target: 'task_board' },
    { source: 'intent', text: 'タスク', kind: 'notice', target: 'task_board' },
    { source: 'intent', text: 'タスク', kind: 'screen', target: 'clarify' },
    { source: 'intent', text: 'タスク', target: 'task_board' },
    { text: 'タスク', kind: 'screen', target: 'task_board' },
    { source: 'other', target: 'task_board' },
    {},
  ].map((body) => ({ ...body, epoch: current }));
  // 世代がない・形が違う記録も受け付けない。
  invalid.push(
    { source: 'shortcut', target: 'task_board' } as never, { source: 'shortcut', target: 'task_board', epoch: 1 } as never,
    { source: 'shortcut', target: 'task_board', epoch: current.toUpperCase() }, { source: 'shortcut', target: 'task_board', epoch: `${current}0` },
    [] as never);
  for (const body of invalid) assert.equal((await send('POST', '/api/history', body)).status, 400, JSON.stringify(body));
  const valid = { source: 'shortcut', target: 'task_board', epoch: current };
  assert.equal((await send('POST', '/api/history', valid, {})).status, 403);
  assert.equal((await send('POST', '/api/history', valid, { Origin: 'https://example.com' })).status, 403);
  assert.equal((await get('/api/history?limit=1000')).status, 400);
  assert.equal((await get('/api/history/frequent?days=1')).status, 400);
  assert.deepEqual(await historyStore.recent(), []);
});

test('履歴を保存できないときは汎用の失敗を返し、ログにも応答にも入力した文を出さない', async (t) => {
  const failing = {
    add: async () => { throw new Error('書き込めない: 秘密のプロジェクト'); },
    recent: async () => [],
    frequent: async () => [],
    epoch: async () => '0'.repeat(32),
  };
  const { records, send } = await harness(t, { historyStore: failing });
  const response = await send('POST', '/api/history', {
    source: 'intent', text: '秘密のプロジェクトのタスク', kind: 'screen', target: 'task_board', epoch: '0'.repeat(32),
  });
  assert.equal(response.status, 500);
  assert.equal((await response.text()).includes('秘密'), false);
  assert.equal(records.at(-1)?.error_code, 'internal_error');
  assert.equal(JSON.stringify(records).includes('秘密'), false);
});

test('空に戻した・戻した後は、その前に読み込んだ画面からの記録（遅れて届いた判定の結果）を残さない', async (t) => {
  const { db, historyStore, records, send, epoch } = await harness(t);
  const body = { source: 'intent', text: '秘密のプロジェクトのタスク', kind: 'screen', target: 'task_board' };
  // 判定を送った画面が読み込んだ世代。結果が届く前に、運用コマンドが履歴を空にする。
  const before = await epoch();
  await historyStore.reset();
  const late = await send('POST', '/api/history', { ...body, epoch: before });
  assert.equal(late.status, 409);
  assert.equal(((await late.json()) as { error: { code: string } }).error.code, 'history_reset');
  assert.equal(records.at(-1)?.error_code, 'history_reset');
  assert.equal(JSON.stringify(records).includes('秘密'), false);
  assert.deepEqual(await historyStore.recent(), []);
  // 読み込み直した画面からは記録できる。
  const renewed = await epoch();
  assert.equal((await send('POST', '/api/history', { ...body, epoch: renewed })).status, 201);
  // バックアップから戻したときも、世代を改める（置き換えのトランザクションの後に届いた記録を残さない）。
  const { db: backup } = await openAppDatabase(':memory:');
  t.after(() => backup.close());
  await copyData(backup, db);
  assert.notEqual(await epoch(), renewed);
  assert.equal((await send('POST', '/api/history', { source: 'shortcut', target: 'whiteboard', epoch: renewed })).status, 409);
  assert.deepEqual(await historyStore.recent(), []);
});

test('世代を確かめた後に空にされても、追加の文が世代を確かめ、前の世代の記録を残さず、記録しなかったと返す', async (t) => {
  const db = await memoryDatabase(t);
  const store = new HistoryStore(db);
  const before = await store.epoch();
  // 最初に確かめた時点では同じ世代だった（確かめてから追加するまでの間に、運用コマンドが空にした）場合を再現する。
  let checks = 0;
  const stale = Object.assign(Object.create(store) as HistoryStore, { epoch: async () => ++checks === 1 ? before : store.epoch() });
  await store.reset();
  assert.equal(await stale.add({ source: 'intent', text: '自分のタスクを確認したい', kind: 'screen', target: 'task_board' }, before), false);
  assert.equal(checks, 2);
  assert.deepEqual(await store.recent(), []);
  assert.equal(await store.add({ source: 'shortcut', kind: 'screen', target: 'task_board' }, await store.epoch()), true);
  assert.equal((await store.recent()).length, 1);
});

test('前の世代の記録は追加しないため、上限の整理もしない（500件を超える履歴を戻した直後に届いても、戻した行を消さない）', async (t) => {
  const db = await memoryDatabase(t);
  const time = clock('2026-10-01T00:00:00.000Z');
  const store = new HistoryStore(db, { now: time.now });
  for (let index = 0; index < MAX_HISTORY + 10; index++) await store.add({ source: 'shortcut', kind: 'screen', target: 'task_board' });
  const before = await store.epoch();
  // 500件を超える履歴を持つファイルから戻した（行を写して世代を改めた）直後に、戻す前に開いた画面の記録が届く。
  await db.run(RENEW_HISTORY_EPOCH.sql);
  time.set('2026-12-16T00:00:00.000Z');
  assert.equal(await store.add({ source: 'shortcut', kind: 'screen', target: 'whiteboard' }, before), false);
  assert.equal((await store.recent(MAX_HISTORY * 2)).length, MAX_HISTORY + 10);
  // 今の世代の記録なら、追加して上限まで整理する。
  assert.equal(await store.add({ source: 'shortcut', kind: 'screen', target: 'whiteboard' }, await store.epoch()), true);
  assert.equal((await store.recent(MAX_HISTORY * 2)).length, MAX_HISTORY);
});

test('履歴と世代は同じ時点のものを返し、読む間に空に戻されたら読み直す（消す前の履歴と新しい世代を組にしない）', async (t) => {
  const store = new HistoryStore(await memoryDatabase(t));
  await store.add({ source: 'intent', text: '秘密のプロジェクトのタスク', kind: 'screen', target: 'task_board' });
  const before = await store.epoch();
  let reads = 0;
  // 1回目に履歴を読んだ直後（世代を読み直す前）に、運用コマンドが履歴を空にした場合を再現する。
  const racing = Object.assign(Object.create(store) as HistoryStore, {
    recent: async () => {
      const entries = await store.recent();
      if (++reads === 1) await store.reset();
      return entries;
    },
  });
  const { get } = await harness(t, { historyStore: racing });
  const body = await (await get('/api/history')).json() as { entries: unknown[]; epoch: string };
  assert.equal(reads, 2);
  assert.deepEqual(body.entries, []);
  assert.notEqual(body.epoch, before);
  assert.equal(body.epoch, await store.epoch());
  // 読むたびに空に戻され続けるときは、読み直しをやめて、読み込み直すよう返す。
  const restless = Object.assign(Object.create(store) as HistoryStore, {
    recent: async () => { await store.reset(); return []; },
  });
  const { get: getRestless } = await harness(t, { historyStore: restless });
  const response = await getRestless('/api/history');
  assert.equal(response.status, 409);
  assert.equal(response.headers.get('X-Error-Code'), 'history_reset');
});
