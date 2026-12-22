import { Hono } from 'hono';
import { invalidInput, isRecord, keysAre, readJson, RequestError } from '@inui/feature-kit/server';

/*
 * 画面から送ったフィードバックを、このリポジトリのGitHub Issueにする（ADR-0014）。
 * Issueを契機にした改修はinuiの外の仕組みが担い、inuiは決まった形のIssueを作るところまでを受け持つ。
 */

/** Issueを作るリポジトリ。公開のため、送った内容は誰でも見られる。 */
export const FEEDBACK_REPOSITORY = 'abi-yusuke-wada/inui';
/** 改修の仕組みがIssueを拾う目印。inuiの画面から作るIssueにだけ付ける。 */
export const FEEDBACK_LABEL = 'feedback';
export const MAX_FEEDBACK_TITLE = 100;
export const MAX_FEEDBACK_BODY = 4000;
export const DEFAULT_FEEDBACK_TIMEOUT_MS = 10_000;
// 本文の上限（4000文字）を4バイトの文字で埋めても受け取れる大きさにする。
const MAX_REQUEST_BYTES = 32 * 1024;
const TOKEN = /^[A-Za-z0-9_]{20,255}$/;
const ISSUE_URL = new RegExp(`^https://github\\.com/${FEEDBACK_REPOSITORY}/issues/(\\d{1,10})$`);
// Issueに添える状態は、表示中の画面の種類と入口だけにする（文書の中身・タスクの件名・ボードの内容は送らない）。
const SCREEN_LABELS = { markdown_view: 'Markdown表示', task_board: 'タスク', whiteboard: 'ホワイトボード' } as const;
const ENTRY_LABELS = { intent: '自然言語UI', legacy: 'メニュー（旧形式）' } as const;
// biome-ignore lint/suspicious/noControlCharactersInRegex: 件名の改行・制御文字を拒否するため。
const TITLE_CONTROL = /[\u0000-\u001f\u007f]/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: 本文は改行・タブだけを許し、ほかの制御文字を拒否するため。
const BODY_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

type FeedbackScreen = keyof typeof SCREEN_LABELS;
type FeedbackEntry = keyof typeof ENTRY_LABELS;
export interface FeedbackInput {
  title: string;
  body: string;
  screen: FeedbackScreen | null;
  entry: FeedbackEntry;
}

/** GitHubへの要求の失敗。利用者へ返すのは固定のコードと案内文だけで、GitHubの応答本文や例外の内容は持たない。 */
const UPSTREAM_ERRORS = {
  upstream_auth: [502, 'GitHubで認証できませんでした。トークンの権限と有効期限を確認してください。'],
  upstream_unavailable: [502, 'GitHubにIssueを作れませんでした。時間をおいて再試行してください。'],
  upstream_timeout: [504, 'GitHubからの応答を確認できませんでした。Issueが作られていないかGitHubで確かめてから再試行してください。'],
  upstream_invalid: [502, 'GitHubの応答を確認できませんでした。Issueが作られていないかGitHubで確かめてください。'],
  // 要求を送った後に接続が切れた場合は、GitHubがIssueを作った後のこともあるため、時間切れと同じく確認を促す。
  upstream_unconfirmed: [502, 'GitHubとの接続が切れたため、Issueを作れたか確認できませんでした。Issueが作られていないかGitHubで確かめてから再試行してください。'],
} as const;

function upstreamError(code: keyof typeof UPSTREAM_ERRORS): RequestError {
  const [status, message] = UPSTREAM_ERRORS[code];
  return new RequestError(status, code, message);
}

/**
 * Issueを作るトークン（INUI_FEEDBACK_TOKEN）を環境変数から読む。未設定ならIssueを作らない。
 * 値はエラーやログへ含めず、形式の誤りだけを返す。
 */
export function readFeedbackToken(env: Readonly<Record<string, string | undefined>> = process.env): { token?: string; invalid: boolean } {
  const token = env.INUI_FEEDBACK_TOKEN;
  if (token === undefined || token === '') return { invalid: false };
  return TOKEN.test(token) ? { token, invalid: false } : { invalid: true };
}

/** 許可したキーと値だけを受け付け、件名・本文の前後の空白を除く。 */
function checkedFeedback(value: unknown): FeedbackInput {
  if (!isRecord(value) || !keysAre(value, ['title', 'body', 'screen', 'entry'])
      || typeof value.title !== 'string' || typeof value.body !== 'string'
      || !(value.screen === null || (typeof value.screen === 'string' && Object.hasOwn(SCREEN_LABELS, value.screen)))
      || typeof value.entry !== 'string' || !Object.hasOwn(ENTRY_LABELS, value.entry)) invalidInput();
  const title = value.title.trim();
  const body = value.body.replace(/\r\n?/g, '\n').trim();
  if (title.length === 0 || title.length > MAX_FEEDBACK_TITLE || TITLE_CONTROL.test(title)
      || body.length === 0 || body.length > MAX_FEEDBACK_BODY || BODY_CONTROL.test(body)) invalidInput();
  return { title, body, screen: value.screen as FeedbackScreen | null, entry: value.entry as FeedbackEntry };
}

/** Issueの本文。入力した内容の後ろに、inuiの画面から送ったことと、添えてよい状態だけを書く。 */
export function feedbackIssueBody({ body, screen, entry }: Pick<FeedbackInput, 'body' | 'screen' | 'entry'>): string {
  return [
    body,
    '',
    '---',
    '',
    'inuiの画面から送ったフィードバックです。',
    '',
    `- 表示中の画面: ${screen === null ? 'なし' : SCREEN_LABELS[screen]}`,
    `- 入口: ${ENTRY_LABELS[entry]}`,
  ].join('\n');
}

/**
 * GitHubへIssueの作成を1回だけ要求する。リダイレクトに従わず、応答本文の受信まで期限を設ける。
 * 失敗はGitHubの応答本文を読まずに固定のコードへ置き換える。時間切れでもIssueが作られている場合があるため、画面でGitHubの確認を案内する。
 */
async function createIssue(
  token: string, input: FeedbackInput, fetchImpl: typeof fetch, timeoutMs: number,
): Promise<{ number: number; url: string }> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  try {
    let response: Response;
    try {
      response = await fetchImpl(`https://api.github.com/repos/${FEEDBACK_REPOSITORY}/issues`, {
        method: 'POST',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'User-Agent': 'inui-local-poc',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        body: JSON.stringify({ title: input.title, body: feedbackIssueBody(input), labels: [FEEDBACK_LABEL] }),
        redirect: 'error',
        signal: controller.signal,
      });
    } catch {
      // 接続の失敗は、要求がGitHubに届く前か後かを区別できない。Issueが作られていることがあるため、確認を促す。
      throw upstreamError(timedOut ? 'upstream_timeout' : 'upstream_unconfirmed');
    }
    if (!response.ok) {
      // 本文は読まずに接続を解放する。fine-grained tokenに対象リポジトリの権限がない場合、GitHubは404を返す。
      controller.abort();
      throw upstreamError([401, 403, 404].includes(response.status) ? 'upstream_auth' : 'upstream_unavailable');
    }
    let created: unknown;
    try {
      created = await response.json();
    } catch {
      throw upstreamError(timedOut ? 'upstream_timeout' : 'upstream_invalid');
    }
    // 画面へ返すリンクは、このリポジトリのIssueのURLで、番号が一致するものだけにする。
    const match = isRecord(created) && typeof created.html_url === 'string' ? ISSUE_URL.exec(created.html_url) : null;
    if (!isRecord(created) || !match || !Number.isSafeInteger(created.number) || Number(match[1]) !== created.number) {
      throw upstreamError('upstream_invalid');
    }
    return { number: created.number as number, url: match[0] };
  } finally {
    clearTimeout(timer);
  }
}

export interface FeedbackOptions {
  token?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/** フィードバックの送信先の確認とIssueの作成。トークンの値は応答・ログへ出さない。 */
export function createFeedbackRoutes({
  token, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_FEEDBACK_TIMEOUT_MS,
}: FeedbackOptions = {}) {
  const app = new Hono();
  // 書き始める前に、送信先が設定されているかを画面で案内できるようにする。
  app.get('/feedback', (c) => c.json({ configured: token !== undefined }));
  app.post('/feedback', async (c) => {
    const input = checkedFeedback(await readJson(c, MAX_REQUEST_BYTES));
    if (token === undefined) {
      throw new RequestError(503, 'feedback_unconfigured', 'フィードバックの送信先が設定されていません。');
    }
    return c.json({ issue: await createIssue(token, input, fetchImpl, timeoutMs) }, 201);
  });
  return app;
}
