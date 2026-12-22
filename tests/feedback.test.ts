import assert from 'node:assert/strict';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { TaskStore } from '@inui/feature-tasks/server';
import { BoardStore } from '@inui/feature-whiteboard/server';
import { createApp } from '../src/api.ts';
import { HistoryStore } from '../src/history.ts';
import { openAppDatabase } from '../src/db.ts';
import { feedbackIssueBody, readFeedbackToken } from '../src/feedback.ts';
import { createLogger } from '../src/logger.ts';

const ORIGIN = 'http://127.0.0.1:8766';
const TOKEN = 'github_pat_' + 'A'.repeat(82);
const ISSUES_API = 'https://api.github.com/repos/abi-yusuke-wada/inui/issues';
const VALID = { title: '  タスクの看板で列を移すと順番が戻る  ', body: '看板で「→」を押すと、\r\n移した列の先頭に表示されない。', screen: 'task_board', entry: 'intent' };

/** GitHubへの要求を記録し、作ったIssueの応答を返す（実際には通信しない）。 */
function fakeGitHub(reply: (init: RequestInit) => Promise<Response> | Response = () => Response.json(
  { number: 59, html_url: 'https://github.com/abi-yusuke-wada/inui/issues/59', title: 'ignored' }, { status: 201 },
)) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return reply(init ?? {});
  }) as typeof fetch;
  return { calls, fetchImpl };
}

async function harness(t: TestContext, feedback: Parameters<typeof createApp>[0]['feedback'] = {}) {
  const { db } = await openAppDatabase(':memory:');
  t.after(() => db.close());
  const records: Record<string, unknown>[] = [];
  const logger = createLogger({ level: 'debug', write: (line) => { records.push(JSON.parse(line) as Record<string, unknown>); } });
  const app = createApp({
    taskStore: new TaskStore(db), boardStore: new BoardStore(db), historyStore: new HistoryStore(db), routeIntent: async () => null, feedback, logger,
  });
  return {
    records,
    get: () => app.request(ORIGIN + '/api/feedback'),
    post: (body: unknown, headers: Record<string, string> = {}) => app.request(ORIGIN + '/api/feedback', {
      method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  };
}

test('トークンは形式の正しい値だけを読み、未設定・空・形式の誤りではIssueを作らない', () => {
  assert.deepEqual(readFeedbackToken({}), { invalid: false });
  assert.deepEqual(readFeedbackToken({ INUI_FEEDBACK_TOKEN: '' }), { invalid: false });
  assert.deepEqual(readFeedbackToken({ INUI_FEEDBACK_TOKEN: TOKEN }), { token: TOKEN, invalid: false });
  assert.deepEqual(readFeedbackToken({ INUI_FEEDBACK_TOKEN: 'ghp_' + 'a'.repeat(36) }).invalid, false);
  for (const invalid of ['short', `${TOKEN} `, `Bearer ${TOKEN}`, `${TOKEN}\n`, 'x'.repeat(256)]) {
    assert.deepEqual(readFeedbackToken({ INUI_FEEDBACK_TOKEN: invalid }), { invalid: true });
  }
  // GH_TOKEN・GITHUB_TOKENなど、別の目的のトークンは使わない。
  assert.deepEqual(readFeedbackToken({ GH_TOKEN: TOKEN, GITHUB_TOKEN: TOKEN }), { invalid: false });
});

test('送った件名・本文に、表示中の画面と入口だけを添えて、feedbackラベル付きのIssueを1件作る', async (t) => {
  const github = fakeGitHub();
  const h = await harness(t, { token: TOKEN, fetchImpl: github.fetchImpl });
  assert.deepEqual(await (await h.get()).json(), { configured: true });
  const response = await h.post(VALID);
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), { issue: { number: 59, url: 'https://github.com/abi-yusuke-wada/inui/issues/59' } });
  assert.equal(github.calls.length, 1);
  const call = github.calls[0];
  assert.ok(call);
  const { url, init } = call;
  assert.equal(url, ISSUES_API);
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.ok(init.signal instanceof AbortSignal);
  const headers = init.headers as Record<string, string>;
  assert.equal(headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(headers.Accept, 'application/vnd.github+json');
  assert.equal(headers['X-GitHub-Api-Version'], '2022-11-28');
  // 改修の仕組みが読む形（件名・本文・ラベル）を固定する。
  assert.deepEqual(JSON.parse(String(init.body)), {
    title: 'タスクの看板で列を移すと順番が戻る',
    body: [
      '看板で「→」を押すと、\n移した列の先頭に表示されない。',
      '',
      '---',
      '',
      'inuiの画面から送ったフィードバックです。',
      '',
      '- 表示中の画面: タスク',
      '- 入口: 自然言語UI',
    ].join('\n'),
    labels: ['feedback'],
  });
  assert.equal(feedbackIssueBody({ body: '本文', screen: null, entry: 'legacy' }),
    '本文\n\n---\n\ninuiの画面から送ったフィードバックです。\n\n- 表示中の画面: なし\n- 入口: メニュー（旧形式）');
});

test('トークンがなければ、入力を確かめたうえでIssueを作らずに案内する', async (t) => {
  const github = fakeGitHub();
  const h = await harness(t, { fetchImpl: github.fetchImpl });
  assert.deepEqual(await (await h.get()).json(), { configured: false });
  const response = await h.post(VALID);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('X-Error-Code'), 'feedback_unconfigured');
  assert.equal((await h.post({ ...VALID, title: '' })).status, 400);
  assert.equal(github.calls.length, 0);
});

test('空・長すぎる・制御文字を含む入力、許可外の画面・入口・キー、JSON以外は拒否してIssueを作らない', async (t) => {
  const github = fakeGitHub();
  const h = await harness(t, { token: TOKEN, fetchImpl: github.fetchImpl });
  const invalid: unknown[] = [
    { ...VALID, title: '   ' }, { ...VALID, title: 'あ'.repeat(101) }, { ...VALID, title: '件名\n改行' }, { ...VALID, title: 1 },
    { ...VALID, body: '\n\n' }, { ...VALID, body: 'あ'.repeat(4001) }, { ...VALID, body: '本文\u0000' }, { ...VALID, body: '本文\u001b[31m' },
    { ...VALID, screen: 'schedule_compare' }, { ...VALID, screen: 'toString' }, { ...VALID, entry: 'api' },
    { ...VALID, labels: ['bug'] }, { title: VALID.title, body: VALID.body, entry: VALID.entry }, [VALID], null,
  ];
  for (const body of invalid) {
    const response = await h.post(body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(response.headers.get('X-Error-Code'), 'invalid_input');
  }
  assert.equal((await h.post(VALID, { 'Content-Type': 'text/plain' })).status, 415);
  // 上限ちょうどの件名・本文と、タブ・改行を含む本文は受け付ける。
  assert.equal((await h.post({ ...VALID, title: 'あ'.repeat(100), body: `${'あ'.repeat(3990)}\n\t末尾` })).status, 201);
  assert.equal(github.calls.length, 1);
});

test('別のOriginやOriginのない送信は拒否し、外部のページからIssueを作らせない', async (t) => {
  const github = fakeGitHub();
  const h = await harness(t, { token: TOKEN, fetchImpl: github.fetchImpl });
  for (const origin of ['https://example.com', 'http://localhost:8766', 'null']) {
    const response = await h.post(VALID, { Origin: origin });
    assert.equal(response.status, 403, origin);
    assert.equal(response.headers.get('X-Error-Code'), 'invalid_origin');
  }
  const withoutOrigin = await h.post(VALID, { Origin: '' });
  assert.equal(withoutOrigin.status, 403);
  assert.equal(github.calls.length, 0);
});

test('GitHubの失敗は本文を読まずに固定のコードへ分け、トークン・入力・GitHubの応答をログや応答へ出さない', async (t) => {
  const secret = 'test-only-github-error-detail';
  const cases: [string, () => Promise<Response> | Response, number, string][] = [
    ['401', () => new Response(secret, { status: 401 }), 502, 'upstream_auth'],
    ['403', () => new Response(secret, { status: 403 }), 502, 'upstream_auth'],
    ['404', () => new Response(secret, { status: 404 }), 502, 'upstream_auth'],
    ['422', () => new Response(secret, { status: 422 }), 502, 'upstream_unavailable'],
    ['500', () => new Response(secret, { status: 500 }), 502, 'upstream_unavailable'],
    // 接続の失敗は、GitHubがIssueを作った後に切れたことがあるため、結果が分からないものとして確認を促す。
    ['network', () => { throw new Error(secret); }, 502, 'upstream_unconfirmed'],
    ['not json', () => new Response(secret, { status: 201 }), 502, 'upstream_invalid'],
    ['other repo', () => Response.json({ number: 1, html_url: 'https://github.com/example/inui/issues/1' }, { status: 201 }), 502, 'upstream_invalid'],
    ['number mismatch', () => Response.json({ number: 2, html_url: 'https://github.com/abi-yusuke-wada/inui/issues/1' }, { status: 201 }), 502, 'upstream_invalid'],
    ['pull request', () => Response.json({ number: 1, html_url: 'https://github.com/abi-yusuke-wada/inui/pull/1' }, { status: 201 }), 502, 'upstream_invalid'],
  ];
  for (const [name, reply, status, code] of cases) {
    const github = fakeGitHub(reply);
    const h = await harness(t, { token: TOKEN, fetchImpl: github.fetchImpl });
    const response = await h.post(VALID);
    assert.equal(response.status, status, name);
    assert.equal(response.headers.get('X-Error-Code'), code, name);
    const text = await response.text();
    for (const record of [text, JSON.stringify(h.records)]) {
      for (const hidden of [secret, TOKEN, 'タスクの看板', '移した列']) assert.equal(record.includes(hidden), false, `${name}: ${hidden}`);
    }
    assert.equal(h.records.at(-1)?.route, '/api/feedback');
    assert.equal(h.records.at(-1)?.error_code, code);
  }
});

test('GitHubの応答が期限内に届かなければ要求を打ち切り、Issueの確認を促す504を返す', async (t) => {
  let aborted = false;
  const github = fakeGitHub((init) => new Promise<Response>((_, reject) => {
    init.signal?.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); }, { once: true });
  }));
  const h = await harness(t, { token: TOKEN, fetchImpl: github.fetchImpl, timeoutMs: 20 });
  const response = await h.post(VALID);
  assert.equal(response.status, 504);
  assert.equal(response.headers.get('X-Error-Code'), 'upstream_timeout');
  assert.equal(aborted, true);
});
