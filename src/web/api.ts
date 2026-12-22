import { ApiError, errorMessage as kitErrorMessage, isRecord } from '@inui/feature-kit/web';

export { ApiError, LatestRequest, fetchJson } from '@inui/feature-kit/web';

/** 業務画面と共通の案内に、判定（画面の表示）だけの入力エラーの案内を加える。 */
export function errorMessage(error: unknown, action: string): string {
  // 判定の入力エラーには、推論サーバーでの切り詰めも含まれるため、短くしての再試行を案内する。
  if (error instanceof ApiError && error.status === 400 && action === '画面の表示') {
    return '入力が長すぎるか、内容を判定できませんでした。入力を短くして、もう一度お試しください。';
  }
  return kitErrorMessage(error, action);
}

export type Screen = 'markdown_view' | 'task_board' | 'whiteboard';
export type Notice = 'unsupported_feature' | 'unsupported_operation' | 'clarify';
export type Decision =
  | { kind: 'screen'; intent: Screen; ui: Screen }
  | { kind: 'notice'; intent: Notice; message: string };

export const SCREENS: readonly Screen[] = ['markdown_view', 'task_board', 'whiteboard'];
const NOTICES: readonly Notice[] = ['unsupported_feature', 'unsupported_operation', 'clarify'];

/** 許可した画面だけを開く。画面への引数（人名など）は受け取らない。 */
export function parseDecision(value: unknown): Decision {
  if (!isRecord(value)) throw new ApiError('invalid');
  if (value.kind === 'screen' && SCREENS.includes(value.intent as Screen) && value.ui === value.intent
      && Object.keys(value).length === 3) {
    const screen = value.intent as Screen;
    return { kind: 'screen', intent: screen, ui: screen };
  }
  if (value.kind === 'notice' && NOTICES.includes(value.intent as Notice) && typeof value.message === 'string') {
    return { kind: 'notice', intent: value.intent as Notice, message: value.message };
  }
  throw new ApiError('invalid');
}

/** 画面を開いたきっかけ。自然言語の入力、よく使うもの、判定できなかったときの候補。 */
export type ScreenSource = 'intent' | 'shortcut' | 'suggestion';
const SCREEN_SOURCES: readonly ScreenSource[] = ['intent', 'shortcut', 'suggestion'];
export type HistoryResult =
  | { kind: 'screen'; screen: Screen; source: ScreenSource }
  | { kind: 'notice'; intent: Notice; message: string };
/** 以前のやり取りの1組。よく使うもの・候補から開いた画面は、入力した文を持たない。 */
export interface HistoryItem {
  text: string | null;
  result: HistoryResult;
}

/**
 * 以前のやり取りと、履歴の世代（ADR-0015）。許可した画面・案内だけを受け付け、1件でも形が違えば全体を受け付けない。
 * 世代は、記録するときにそのまま付けて送る（空に戻された後は、前の世代の記録をサーバーが受け付けない）。
 */
export function parseHistory(value: unknown): { items: HistoryItem[]; epoch: string } {
  const entries = isRecord(value) && Object.keys(value).length === 2 ? value.entries : undefined;
  const epoch = isRecord(value) ? value.epoch : undefined;
  if (!Array.isArray(entries) || typeof epoch !== 'string' || !/^[0-9a-f]{32}$/.test(epoch)) throw new ApiError('invalid');
  const items = entries.map((entry): HistoryItem => {
    if (!isRecord(entry)) throw new ApiError('invalid');
    const { kind, target, source } = entry;
    const text = typeof entry.text === 'string' ? entry.text : entry.text === null ? null : undefined;
    if (text === undefined || !SCREEN_SOURCES.includes(source as ScreenSource) || (source === 'intent') !== (text !== null)) {
      throw new ApiError('invalid');
    }
    if (kind === 'screen' && SCREENS.includes(target as Screen)) {
      return { text, result: { kind: 'screen', screen: target as Screen, source: source as ScreenSource } };
    }
    if (kind === 'notice' && source === 'intent' && NOTICES.includes(target as Notice) && typeof entry.message === 'string') {
      return { text, result: { kind: 'notice', intent: target as Notice, message: entry.message } };
    }
    throw new ApiError('invalid');
  });
  return { items, epoch };
}

/** よく使う画面と、直近の期間に開いた回数。回数を読めなかったときはnull。 */
export interface ScreenUsage {
  screen: Screen;
  count: number | null;
}

/** よく使う画面の順。許可した画面だけを、重ならずに受け付ける。 */
export function parseFrequent(value: unknown): ScreenUsage[] {
  const screens = isRecord(value) && Object.keys(value).length === 1 ? value.screens : undefined;
  if (!Array.isArray(screens)) throw new ApiError('invalid');
  const parsed = screens.map((item): ScreenUsage => {
    if (!isRecord(item) || Object.keys(item).length !== 2 || !SCREENS.includes(item.screen as Screen)
        || !Number.isSafeInteger(item.count) || (item.count as number) < 0) throw new ApiError('invalid');
    return { screen: item.screen as Screen, count: item.count as number };
  });
  if (new Set(parsed.map((item) => item.screen)).size !== parsed.length) throw new ApiError('invalid');
  return parsed;
}

/** フィードバックから作ったIssue。リンクは、このリポジトリのIssueのURLだけを受け付ける。 */
export interface FeedbackIssue {
  number: number;
  url: string;
}
export type FeedbackEntry = 'intent' | 'legacy';
const FEEDBACK_ISSUE_URL = /^https:\/\/github\.com\/abi-yusuke-wada\/inui\/issues\/(\d{1,10})$/;

/** 送信先（トークン）が設定されているかだけを受け取る。 */
export function parseFeedbackStatus(value: unknown): boolean {
  if (!isRecord(value) || typeof value.configured !== 'boolean' || Object.keys(value).length !== 1) throw new ApiError('invalid');
  return value.configured;
}

export function parseFeedbackIssue(value: unknown): FeedbackIssue {
  const issue = isRecord(value) ? value.issue : undefined;
  const match = isRecord(issue) && typeof issue.url === 'string' ? FEEDBACK_ISSUE_URL.exec(issue.url) : null;
  if (!isRecord(issue) || !match || !Number.isSafeInteger(issue.number) || Number(match[1]) !== issue.number) {
    throw new ApiError('invalid');
  }
  return { number: issue.number as number, url: match[0] };
}

/** フィードバックの送信の失敗を、入力を残したまま再試行できるように案内する。 */
export function feedbackErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'feedback_unconfigured') {
      return '送信先が設定されていません。INUI_FEEDBACK_TOKENを設定して、アプリを起動し直してください。';
    }
    if (error.code === 'upstream_auth') {
      return 'GitHubで認証できませんでした。トークンの権限（このリポジトリのIssueの書き込み）と有効期限を確認してください。';
    }
    // 時間切れ・接続が切れた場合や応答を確かめられなかった場合は、Issueが作られていることがあるため、二重に作らないよう確認を促す
    // （ブラウザとアプリの接続が切れた場合も、アプリがIssueを作った後のことがある）。
    if (error.kind === 'timeout' || error.kind === 'network' || error.kind === 'invalid' || error.status === 504
      || error.code === 'upstream_invalid' || error.code === 'upstream_unconfirmed') {
      return 'Issueを作れたか確認できませんでした。GitHubでIssueが作られていないか確かめてから、もう一度お試しください。';
    }
    if (error.status === 400) return '件名と内容を確認して、もう一度お試しください。';
  }
  return kitErrorMessage(error, 'Issueの作成');
}
