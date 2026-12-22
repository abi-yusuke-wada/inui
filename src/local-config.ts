import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

/** `/api/health`で返すアプリの名前。同じポートの別サービスと区別する。 */
export const APP_NAME = 'inui-local-poc';

/**
 * 配信するビルドの識別子。起動スクリプトが、別のブランチやworktreeでビルドしたアプリを再利用しないように照合する。
 * チェックアウトごとに保存先（`.local-poc/app.sqlite`）が違うため、ビルドの場所も含める。
 * サーバーが実行時に読み込むコア（`@inui/core`、サーバーには同梱しない）の出力も含め、コアだけの変更でも識別子を変える。
 */
export async function buildId(distDirectory: URL, coreEntry = new URL(import.meta.resolve('@inui/core'))): Promise<string> {
  const hash = createHash('sha256');
  hash.update(fileURLToPath(distDirectory));
  for (const file of [new URL('server.js', distDirectory), new URL('public/app.js', distDirectory),
    new URL('public/app.css', distDirectory), coreEntry]) {
    hash.update(await readFile(file));
  }
  return hash.digest('hex');
}

/**
 * ローカルPoCのデータ（タスク・ボード）を保存するSQLiteファイル。Gitの管理対象外。
 * INUI_DB_URLでlibSQLのサーバーを指定した場合は使わない（ADR-0013）。
 */
export const DEFAULT_DB_PATH = fileURLToPath(new URL('../.local-poc/app.sqlite', import.meta.url));
export const DEFAULT_APP_PORT = 8766;
/** 内部推論サーバー（local-jev）が使うため、アプリには割り当てない。 */
export const RESERVED_NLI_PORT = 8765;
/** 普段使いのデータを保存するlibSQLのサーバー（sqld）が使うため、アプリには割り当てない（ADR-0013）。 */
export const RESERVED_DB_PORT = 8767;
const PORT_ERROR = 'INUI_POC_PORTは1024〜65535の整数（推論サーバーの8765・DBサーバーの8767を除く）で指定してください。';
const DB_URL_ERROR = 'INUI_DB_URLには http://127.0.0.1:<ポート> か http://localhost:<ポート> を指定してください。';
const DB_PORT_CONFLICT = 'INUI_DB_URLには、推論サーバー（8765）やアプリ（INUI_POC_PORT。既定は8766）と違うポートを指定してください。';
// 元の入力に書かれたポート。URLはhttpの既定のポート（80）を空にするため、明示したかどうかは元の入力で確かめる。
const EXPLICIT_PORT = /^[^:/?#]+:\/\/[^/?#]*:(\d+)(?:[/?#]|$)/;

function checkedPort(port: number): number {
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === RESERVED_NLI_PORT || port === RESERVED_DB_PORT) {
    throw new Error(PORT_ERROR);
  }
  return port;
}

/**
 * 接続先のDBの識別子。`/api/health`で返し、起動スクリプトが別のDBに接続したアプリを再利用しないよう照合する。
 * 接続先の値（URL・パス）そのものは応答に含めない。
 */
export function databaseId(target: { url: string } | { path: string }): string {
  return createHash('sha256').update('url' in target ? `url:${target.url}` : `file:${target.path}`).digest('hex');
}

/**
 * 接続するlibSQLのサーバー（INUI_DB_URL）。未設定か空ならローカルのSQLiteファイルを使う。
 * 今はローカルのサーバーだけを想定し、loopbackのhttpでポートを明示したものだけを受け付ける（明示した80も受け付ける）。
 * 推論サーバー（8765）とアプリのポートは、別のプロセスに問い合わせてしまうため拒否する。値はエラーへ含めない。
 */
export function dbUrl(env: Readonly<Record<string, string | undefined>> = process.env): string | undefined {
  const raw = env.INUI_DB_URL;
  if (raw === undefined || raw === '') return undefined;
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error(DB_URL_ERROR); }
  const explicit = EXPLICIT_PORT.exec(raw)?.[1];
  const port = url.port || (explicit === undefined ? '' : String(Number(explicit)));
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname) || port === ''
      || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error(DB_URL_ERROR);
  }
  // DBサーバーの8767は、アプリには割り当てないポートのため受け付ける（appPortの除外規則はそのまま使わない）。
  if (Number(port) === RESERVED_NLI_PORT || Number(port) === configuredAppPort(env)) throw new Error(DB_PORT_CONFLICT);
  return `http://${url.hostname}:${port}`;
}

/** dbUrlが返した接続先のポート（make db-serve と make app-dev は、sqldをこのポートで待ち受けさせる）。 */
export function dbPort(url: string): number {
  const port = /:(\d+)$/.exec(url)?.[1];
  if (port === undefined) throw new Error(DB_URL_ERROR);
  return Number(port);
}

/** アプリのポート。INUI_POC_PORTの誤りは、ここでは問わない（アプリや起動スクリプトが案内する）。 */
function configuredAppPort(env: Readonly<Record<string, string | undefined>>): number | undefined {
  try { return appPort(env); } catch { return undefined; }
}

/** ローカル検証用のポートだけを変更可能にし、入力値をエラーへ含めない。 */
export function appPort(env: Readonly<Record<string, string | undefined>> = process.env): number {
  const raw = env.INUI_POC_PORT;
  if (raw === undefined) return DEFAULT_APP_PORT;
  if (!/^[1-9][0-9]{3,4}$/.test(raw)) throw new Error(PORT_ERROR);
  return checkedPort(Number(raw));
}

/** 接続先のホストは環境変数で変更せず、IPv4 loopbackに固定する。 */
export function appOrigin(port = appPort()): string {
  return `http://127.0.0.1:${checkedPort(port)}`;
}
