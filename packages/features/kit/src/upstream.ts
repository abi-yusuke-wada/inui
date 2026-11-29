/**
 * 業務機能が連携先（GitHub等）を読むときの共通の部品。
 * 要求の組み立てと応答の検証は、各機能に置く。ここには、どの連携先でも同じ送信の方針とエラーの種類だけを置く。
 */

export type UpstreamErrorCode = 'upstream_auth' | 'upstream_unavailable' | 'upstream_timeout' | 'upstream_invalid';

/** 連携先の失敗。URL・応答本文・例外の内容は保持しない。 */
export class UpstreamError extends Error {
  readonly code: UpstreamErrorCode;
  constructor(code: UpstreamErrorCode) {
    super(code);
    this.name = 'UpstreamError';
    this.code = code;
  }
}

export interface UpstreamOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface UpstreamRequest {
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
}

export const DEFAULT_UPSTREAM_TIMEOUT_MS = 10_000;

/**
 * 連携先へ要求を1回だけ送り、応答のJSONを返す。リダイレクトに従わず、本文の受信まで期限を設ける。
 * 失敗は固定のコードへ置き換え、HTTPの状態が成功でなければ本文を読まずに接続を解放する。
 */
export async function requestJson(
  url: string,
  { method, headers, body }: UpstreamRequest,
  { fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_UPSTREAM_TIMEOUT_MS }: UpstreamOptions = {},
): Promise<unknown> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  try {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method, headers, redirect: 'error', signal: controller.signal, ...(body === undefined ? {} : { body }),
      });
    } catch {
      throw new UpstreamError(timedOut ? 'upstream_timeout' : 'upstream_unavailable');
    }
    if (!response.ok) {
      // 本文は読まずに接続を解放する。
      controller.abort();
      throw new UpstreamError(response.status === 401 || response.status === 403 ? 'upstream_auth' : 'upstream_unavailable');
    }
    try {
      return await response.json();
    } catch {
      throw new UpstreamError(timedOut ? 'upstream_timeout' : 'upstream_invalid');
    }
  } finally {
    clearTimeout(timer);
  }
}

// 時刻は 00:00:00〜23:59:59 だけを形式で受け付ける。
const timestamp = /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/** ISO 8601形式の、実在する日時かを確かめる（値の変換はしない）。 */
export function isTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 40) return false;
  const match = timestamp.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  // Date.parse は2月30日などを翌月へ繰り上げて受け付けるため、月の日数とうるう年を年月日で確かめる。
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    && Number.isFinite(Date.parse(value));
}

/** 表示する文字列の長さを制限し、制御文字を含むものは受け付けない。 */
export function isText(value: unknown, max = 500): value is string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: 連携先の文字列に含まれる制御文字を拒否するため。
  return typeof value === 'string' && value.length >= 1 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
}
