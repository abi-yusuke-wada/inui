import { randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { databaseToken, ensureDatabaseKeys, PRIVATE_KEY_FILE } from '../src/db-auth.ts';
import { APP_NAME, appPort, appOrigin, buildId, databaseId, dbPort, dbUrl, DEFAULT_DB_PATH } from '../src/local-config.ts';
import { logLevel } from '../src/logger.ts';
import { LOCAL_MODEL, buildLocalRequest, parseLocalResponse } from '../packages/core/src/index.ts';
import { probeHttp } from './poc-probe.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

/**
 * 実NLIのvenv・モデルは本体のチェックアウトの.local-jevを使う（worktreeでも共有する。ADR-0009）。
 * gitで本体を特定できない場合は、このチェックアウトの.local-jevを使う。
 */
export function localJevDir(root = ROOT) {
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000,
    }).trim();
    if (common.startsWith('/') && common.endsWith('/.git')) return `${common.slice(0, -'.git'.length)}.local-jev`;
  } catch { /* gitを使えない環境では、このチェックアウトを使う。 */ }
  return `${root}.local-jev`;
}
const LOCAL_JEV_DIR = localJevDir();
const SERVICES = ['local-jev', 'app'];
const LABELS = { db: 'DBサーバー', 'local-jev': '推論サーバー', app: 'アプリ' };
class LocalError extends Error {}
const MAIN_NEEDS_DB_URL = '本体のチェックアウトでは、INUI_DB_URLを空にできません。アプリとapp-reset・db-backup・db-restoreが、'
  + '同じDBサーバーのデータを使うようにするためです。ファイルのDBで試す場合は、worktreeで実行してください。';
class Stopped extends Error {}

/**
 * 普段使いのデータを保存するlibSQLのサーバー（ADR-0013）。Makefileが、本体のチェックアウトでは接続先（INUI_DB_URL）と
 * データの置き場所（INUI_DB_DIR）を渡し、このスクリプトがsqldを起動する。worktreeでは置き場所を渡さないため起動せず、
 * 利用者がINUI_DB_URLを設定した場合だけ、起動済みのサーバーに接続する。
 * サーバーは認証を求めるため、鍵の置き場所（INUI_DB_KEY_DIR。本体の .local-poc/sqld-auth）も受け取る（db-auth.ts）。
 */
export function dbOptions(env = process.env) {
  const url = dbUrl(env);
  const dir = env.INUI_DB_DIR || undefined;
  const keyDir = env.INUI_DB_KEY_DIR || undefined;
  // 本体（置き場所を渡すチェックアウト）では、INUI_DB_URLを空にしてファイルのDBへ切り替えない。アプリだけがファイルを使い、
  // 運用コマンド（INUI_DB_URLの既定はDBサーバー）が普段使いのデータを空に戻す・置き換えるのを防ぐ（PR #69 のレビューの指摘）。
  if (dir !== undefined && !url) throw new LocalError(MAIN_NEEDS_DB_URL);
  if ((dir !== undefined && (!url || !isAbsolute(dir) || keyDir === undefined)) || (keyDir !== undefined && !isAbsolute(keyDir))) {
    throw new LocalError('DBサーバーの設定（INUI_DB_URL・INUI_DB_DIR・INUI_DB_KEY_DIR）を確認してください。');
  }
  return { url, dir, keyDir };
}

/** 子プロセスには実行環境だけを渡し、認証用の変数は引き継がない（例外はappSecretEnvでアプリにだけ渡すもの）。DBサーバーの接続先と鍵の置き場所は渡す。 */
export function serviceEnv(parent = process.env, port, { dbUrl: url, dbKeyDir } = {}) {
  const selectedPort = appPort(port === undefined ? parent : { INUI_POC_PORT: String(port) });
  const env = {};
  for (const key of ['PATH', 'LD_LIBRARY_PATH', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL']) {
    if (typeof parent[key] === 'string') env[key] = parent[key];
  }
  if (url) env.INUI_DB_URL = url;
  if (url && dbKeyDir) env.INUI_DB_KEY_DIR = dbKeyDir;
  return {
    ...env, NODE_ENV: 'production', INUI_POC_PORT: String(selectedPort), LOG_LEVEL: logLevel(parent.LOG_LEVEL),
    HF_HOME: `${LOCAL_JEV_DIR}/cache`, LOCAL_JEV_MODELS: `${LOCAL_JEV_DIR}/models`,
    HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', HF_HUB_DISABLE_IMPLICIT_TOKEN: '1',
    OMP_NUM_THREADS: '4', MKL_NUM_THREADS: '4', OPENBLAS_NUM_THREADS: '4',
  };
}

/** フィードバックからIssueを作るトークン（ADR-0014）。アプリの子プロセスにだけ渡し、推論サーバー・DBサーバーには渡さない。 */
export const APP_SECRET_KEYS = ['INUI_FEEDBACK_TOKEN'];

/** アプリにだけ渡す認証用の変数。空の値は渡さない（アプリはIssueを作らない）。 */
export function appSecretEnv(parent = process.env) {
  const env = {};
  for (const key of APP_SECRET_KEYS) if (typeof parent[key] === 'string' && parent[key] !== '') env[key] = parent[key];
  return env;
}

const OTHER_BUILD = 'アプリのポートでは、別のビルド（別のブランチやworktree）のアプリが起動しています。そのアプリを停止してから起動し直してください。';
const OTHER_DATABASE = 'アプリのポートでは、別のDBに接続したアプリが起動しています。そのアプリを停止してから起動し直してください。';

/**
 * 接続拒否だけを未起動とし、別のサービスや権限エラーを上書きしない。
 * アプリは手元のビルドと同じ場合だけ再利用し、別のworktreeで起動したアプリを黙って使わない。
 */
export async function checkService(service, fetchImpl = globalThis.fetch, port, expectedBuild, database = {}) {
  if (service === 'db') return checkDatabase(database.url, fetchImpl, database.token);
  const url = service === 'app' ? `${appOrigin(appPort(port === undefined ? undefined : { INUI_POC_PORT: String(port) }))}/api/health`
    : 'http://127.0.0.1:8765/healthz';
  let response;
  try { response = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(1500) }); }
  catch (error) {
    if (error?.cause?.code === 'ECONNREFUSED') return false;
    throw new LocalError(`${LABELS[service]}への接続を確認できません。ポートと実行権限を確認してください。`);
  }
  // 以前のビルドには/api/healthがないため、404は別のビルドとして案内する。
  if (service === 'app' && response.status === 404) throw new LocalError(OTHER_BUILD);
  if (!response.ok) throw new LocalError(`${LABELS[service]}の応答はHTTP ${response.status}です。既存の起動プロセスを確認してください。`);
  let body;
  try { body = await response.json(); }
  catch { throw new LocalError(`${LABELS[service]}の応答を確認できません。`); }
  const valid = service === 'app' ? body?.app === APP_NAME && typeof body?.build === 'string'
    : body?.ok === true && body?.default_model === LOCAL_MODEL;
  if (!valid) throw new LocalError(`${LABELS[service]}のポートには別の設定・サービスが起動しています。`);
  if (service === 'app') {
    let local;
    try { local = expectedBuild ?? await buildId(new URL('../dist/', import.meta.url)); }
    catch { throw new LocalError('手元のビルドを確認できません。make app-build を実行してください。'); }
    if (body.build !== local) throw new LocalError(OTHER_BUILD);
    // 同じビルドでも、別のDB（INUI_DB_URLの違い）に接続したアプリは再利用しない。接続先の値は応答に含まれず、識別子で照合する。
    if (body.db !== databaseId(database.url ? { url: database.url } : { path: DEFAULT_DB_PATH })) throw new LocalError(OTHER_DATABASE);
  }
  return true;
}

/**
 * DBサーバーが、libSQLのHTTPの問い合わせ（Hranaのpipeline）に応えるかを確かめる。接続拒否だけを未起動とし、
 * 別のサービスや権限エラーを上書きしない。問い合わせは読み取りだけ（SELECT 1）で、データは変えない。
 * トークンのない問い合わせを拒否する（認証を求める）サーバーだけを使う。認証のないサーバー（以前の版で起動したもの等）は、
 * 別のサイトのページからもSQLを受け付けてしまうため再利用しない。
 */
export async function checkDatabase(url, fetchImpl = globalThis.fetch, token) {
  const query = (authorization) => fetchImpl(`${url}/v2/pipeline`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(authorization ? { Authorization: `Bearer ${authorization}` } : {}) },
    body: JSON.stringify({ requests: [{ type: 'execute', stmt: { sql: 'SELECT 1' } }, { type: 'close' }] }),
    redirect: 'error', signal: AbortSignal.timeout(1500),
  });
  let response;
  try {
    const anonymous = await query();
    if (anonymous.ok) throw new LocalError('認証のないDBサーバー（以前の版で起動したもの等）が起動しています。停止してから起動し直してください。');
    if (anonymous.status !== 401) {
      throw new LocalError(`DBサーバーのポートの応答はHTTP ${anonymous.status}です。別のサービスが起動していないか確認してください。`);
    }
    if (!token) throw new LocalError('DBサーバーの鍵（INUI_DB_KEY_DIR）がないため接続できません。本体のチェックアウトで make app-dev か make db-serve を実行してください。');
    response = await query(token);
  } catch (error) {
    if (error instanceof LocalError) throw error;
    if (error?.cause?.code === 'ECONNREFUSED') return false;
    throw new LocalError('DBサーバーへの接続を確認できません。ポートと実行権限を確認してください。');
  }
  if (response.status === 401) throw new LocalError('DBサーバーの認証に失敗しました。別の鍵で起動したDBサーバーが動いていないか確認してください。');
  if (!response.ok) throw new LocalError(`DBサーバーのポートの応答はHTTP ${response.status}です。別のサービスが起動していないか確認してください。`);
  let body;
  try { body = await response.json(); }
  catch { throw new LocalError('DBサーバーの応答を確認できません。'); }
  if (!Array.isArray(body?.results) || body.results[0]?.type !== 'ok') {
    throw new LocalError('DBサーバーのポートには別のサービスが起動しています。');
  }
  return true;
}

// 準備の判定の期限。PCが混んでいると起動直後の判定に30秒以上かかった実測があるため、余裕を持たせる。
const WARM_UP_TIMEOUT_MS = 120_000;

/**
 * 推論サーバーを起動した直後の最初の判定は、2件目以降より遅い（実測で約2倍。PCが混んでいると25秒の期限を超え得る）。
 * 推論サーバー自身の準備（warm-up）は短い英語の問いだけなので、inuiと同じ形（日本語の入力と6候補）の判定を1回流しておく。
 * 応答はコアと同じ検証を通し、内容は使わない。
 */
export async function warmUpLocalJev({ fetchImpl = globalThis.fetch, signal } = {}) {
  const timeout = AbortSignal.timeout(WARM_UP_TIMEOUT_MS);
  const response = await fetchImpl('http://127.0.0.1:8765/v1/systemone', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(buildLocalRequest('自分のタスクを確認したい')),
    redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) throw new LocalError('推論サーバーの準備の判定に失敗しました。');
  parseLocalResponse(await response.json());
}

/** sqldの起動の引数。接続先のURLのポートで、loopbackだけで待ち受け、公開鍵で検証したトークンの要求だけを受け付ける。 */
export function databaseArgs(url, dir, publicKey) {
  return ['--no-welcome', '--http-listen-addr', `127.0.0.1:${dbPort(url)}`, '-d', dir, '--auth-jwt-key-file', publicKey];
}

/** PIDは自分が生成した子だけ保持し、そのプロセス群だけを終了する。 */
export function launchService(service, port, db = {}) {
  let command;
  let args;
  if (service === 'db') {
    // 業務データを置くため、所有者だけが開けるディレクトリにする（sqldは中身を作る）。
    mkdirSync(db.dir, { recursive: true, mode: 0o700 });
    command = 'sqld';
    args = databaseArgs(db.url, db.dir, ensureDatabaseKeys(db.keyDir));
  } else {
    command = service === 'app' ? process.execPath : `${LOCAL_JEV_DIR}/venv/bin/local-jev`;
    args = service === 'app' ? [`${ROOT}dist/server.js`]
      : ['serve', '--model', LOCAL_MODEL, '--host', '127.0.0.1', '--port', '8765'];
  }
  const grouped = process.platform !== 'win32';
  const env = service === 'app'
    ? { ...serviceEnv(process.env, port, { dbUrl: db.url, dbKeyDir: db.keyDir }), ...appSecretEnv(process.env) }
    : serviceEnv(process.env, port);
  const child = spawn(command, args, { cwd: ROOT, env, stdio: 'inherit', detached: grouped });
  let stopping = false;
  let closed = false;
  let onClose;
  const close = new Promise((resolve) => { onClose = resolve; });
  const exited = new Promise((_, reject) => {
    child.once('error', (error) => {
      closed = true; onClose();
      if (!stopping) reject(new LocalError(service !== 'db' ? `${LABELS[service]}を起動できません。依存の導入とモデルの準備を確認してください。`
        // 開発環境に入り直せば直るのは、実行ファイルが見つからない場合だけ。権限のエラー等は、そのまま確かめてもらう。
        : error?.code === 'ENOENT' ? 'DBサーバー（sqld）を起動できません。開発環境（nix develop）に入り直してください。'
        : 'DBサーバー（sqld）を起動できません。sqldの実行の権限と、データの置き場所（.local-poc/sqld）の権限を確認してください。'));
    });
    child.once('close', () => {
      closed = true; onClose();
      if (!stopping) reject(new LocalError(`${LABELS[service]}が終了しました。直前の起動ログを確認してください。`));
    });
  });
  // 起動確認へ到達する前のearly exitも、未処理のrejectにしない。
  void exited.catch(() => {});
  function signal(name) {
    if (closed || !child.pid) return;
    try { grouped ? process.kill(-child.pid, name) : child.kill(name); }
    catch (error) { if (error?.code !== 'ESRCH') throw new LocalError(`${LABELS[service]}を停止できませんでした。`); }
  }
  return {
    exited,
    async stop() {
      stopping = true;
      signal('SIGTERM');
      let timer;
      await Promise.race([close, new Promise((resolve) => { timer = setTimeout(resolve, 4000); })]);
      clearTimeout(timer);
      if (!closed) { signal('SIGKILL'); await close; }
    },
  };
}

async function saveReport(report) {
  await mkdir(`${ROOT}.local-poc`, { recursive: true });
  const path = `${ROOT}.local-poc/http-verification.json`;
  // 同時に実行した検証どうしで一時ファイルを共有しないよう、実行ごとに別の名前にする。
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(report)}\n`);
  await rename(temporary, path);
}

/** 起動済みは再利用し、不足分の起動・検証・自分の子の片付けをまとめる。 */
export async function runLocal(mode, {
  check = checkService, launch = launchService, probe = probeHttp, save = saveReport, warm = warmUpLocalJev,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now, log = console.error, timeoutMs = 180_000, installSignals = true, port, db,
} = {}) {
  if (!['dev', 'smoke'].includes(mode)) { log('使い方: make app-dev または make app-smoke'); return 1; }
  let database;
  try { database = db ?? dbOptions(process.env); }
  catch (error) {
    // 接続先の誤り（形式・ポートの競合）は、dbUrlの案内をそのまま出す（値は含まない）。
    log(error instanceof LocalError || /^INUI_DB_URLには/.test(error?.message ?? '') ? error.message : 'INUI_DB_URLの形式を確認してください。');
    return 1;
  }
  // DBサーバーの接続先があれば、最初に確かめる。置き場所があるとき（本体のチェックアウト）だけ起動する。
  const services = database.url ? ['db', ...SERVICES] : SERVICES;
  // 起動確認に使うトークン。本体では鍵の組がなければ作る（sqldの起動にも使う）。
  let token;
  try {
    if (database.url && database.dir) ensureDatabaseKeys(database.keyDir);
    if (database.url && database.keyDir && existsSync(join(database.keyDir, PRIVATE_KEY_FILE))) token = databaseToken(database.keyDir);
  } catch { log('DBサーバーの鍵を用意できません。.local-poc/sqld-auth の権限を確認してください。'); return 1; }
  const target = { url: database.url, token };
  let selectedPort;
  try { selectedPort = appPort(port === undefined ? undefined : { INUI_POC_PORT: String(port) }); }
  catch { log('INUI_POC_PORTには1024〜65535の整数を指定してください。'); return 1; }
  const owned = [];
  const launched = new Set();
  const shutdown = new AbortController();
  let stopped;
  const stopRequested = new Promise((_, reject) => { stopped = () => { shutdown.abort(); reject(new Stopped()); }; });
  void stopRequested.catch(() => {});
  const race = (operation) => Promise.race([operation, stopRequested, ...owned.map((child) => child.exited)]);
  // ターミナルを閉じたとき（SIGHUP）も、起動した子プロセスを片付ける。
  const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  // 停止処理中にCtrl+Cが再度届いても既定動作で即終了しないよう、finallyで解除するまで保持する。
  // stoppedは何度呼んでも安全（abortは冪等で、2回目以降のrejectは無視される）。
  if (installSignals) for (const name of SIGNALS) process.on(name, stopped);
  let code = 0;
  try {
    for (const service of services) {
      if (await race(check(service, globalThis.fetch, selectedPort, undefined, target))) { log(`${LABELS[service]}: 起動済みを利用します。`); continue; }
      if (service === 'db' && !database.dir) {
        throw new LocalError('DBサーバーが起動していません。本体のチェックアウトで make app-dev か make db-serve を実行してください。');
      }
      log(`${LABELS[service]}を起動します。`);
      owned.push(launch(service, selectedPort, database));
      launched.add(service);
      const started = now();
      let lastMessage = started;
      while (!(await race(check(service, globalThis.fetch, selectedPort, undefined, target)))) {
        if (now() - started >= timeoutMs) throw new LocalError(`${LABELS[service]}の起動待ちが時間切れになりました。`);
        if (now() - lastMessage >= 5000) { log(`${LABELS[service]}の起動を待っています…`); lastMessage = now(); }
        await race(sleep(500));
      }
      log(`${LABELS[service]}: 起動しました。`);
    }
    // 推論サーバーを起動した場合だけ、案内の前に準備の判定を1回行う（再利用時は判定を経ている見込みが高く、起動を遅くしない）。
    // 失敗しても起動は続け、最初の判定が遅くなり得ることだけを知らせる。停止の要求や子の終了は、通常どおり扱う。
    if (launched.has('local-jev')) {
      log('推論サーバーの準備として、判定を1回行います（起動直後の最初の判定は時間がかかるため）。');
      const started = now();
      const warmed = await race(warm({ signal: shutdown.signal }).then(() => true, () => false));
      log(warmed ? `推論サーバー: 準備の判定が終わりました（${Math.round((now() - started) / 1000)}秒）。`
        : '推論サーバーの準備の判定に失敗しました。最初の判定に時間がかかる場合があります。');
    }
    const origin = appOrigin(selectedPort);
    log(`自然言語UI: ${origin}/  比較用UI: ${origin}/legacy`);
    if (mode === 'smoke') {
      const report = await race(probe({ port: selectedPort, fetchImpl: (url, init) => fetch(url, {
        ...init, signal: init?.signal ? AbortSignal.any([init.signal, shutdown.signal]) : shutdown.signal,
      }) }));
      await save(report);
      // 保存中に停止を要求された場合は、成功の終了コードを返さない。
      if (shutdown.signal.aborted) throw new Stopped();
      code = report.summary.criterion_met ? 0 : 1;
      log(`HTTP確認: ${report.summary.matched}/${report.summary.total}件一致`);
      for (const row of report.results.filter((result) => !result.matched)) {
        log(`${row.sampleID}: ${row.http_status ? `HTTP ${row.http_status}` : row.error ?? `期待=${row.expected}, 実際=${row.actual}`}`);
      }
    } else if (owned.length) {
      log('このターミナルを開いたまま利用してください。終了はCtrl+Cです。');
      await race(new Promise(() => {}));
    }
  } catch (error) {
    code = error instanceof Stopped ? 130 : 1;
    if (!(error instanceof Stopped)) log(error instanceof LocalError ? error.message : 'ローカルPoCの起動・検証を完了できませんでした。');
  } finally {
    shutdown.abort();
    const cleanup = await Promise.allSettled(owned.map((child) => child.stop()));
    if (cleanup.some((result) => result.status === 'rejected')) { log('起動したプロセスの一部を停止できませんでした。'); code = 1; }
    else if (mode === 'smoke' && owned.length) log('検証用に起動したサーバーを停止しました。画面を使うときは make app-dev を実行してください。');
    if (installSignals) for (const name of SIGNALS) process.removeListener(name, stopped);
  }
  return code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  process.exitCode = await runLocal(args.length === 1 && args[0] === '--smoke' ? 'smoke'
    : args.length === 1 && args[0] === '--dev' ? 'dev' : 'invalid');
}
