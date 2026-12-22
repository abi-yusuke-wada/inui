import { pathToFileURL } from 'node:url';
import { ensureDatabaseKeys } from '../src/db-auth.ts';
import { dbPort, dbUrl } from '../src/local-config.ts';

/*
 * make db-serve の準備（ADR-0013）。鍵の組がなければ作り、sqldの待ち受けのアドレスを標準出力へ返す。
 * sqldはMakefileが前面で起動する（Ctrl+Cで止められるよう、このスクリプトの子にはしない）。
 */

const EMPTY_URL = 'INUI_DB_URLが空のため、DBサーバーを起動しません。INUI_DB_URLを外すか、接続先を指定してください。';

/**
 * sqldの待ち受けのアドレス。アプリ等が接続するINUI_DB_URLのポートで、loopbackだけで待ち受ける
 * （make app-dev がsqldを起動するとき（scripts/poc-local.mjs の databaseArgs）と同じ。既定は8767）。
 */
export function listenAddress(env = process.env) {
  const url = dbUrl(env);
  if (!url) throw new Error(EMPTY_URL);
  return `127.0.0.1:${dbPort(url)}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [keyDirectory] = process.argv.slice(2);
  try {
    if (!keyDirectory) throw new Error('使い方: node scripts/db-serve.mjs <鍵の置き場所>');
    const address = listenAddress();
    ensureDatabaseKeys(keyDirectory);
    console.log(address);
  } catch (error) {
    // 接続先の値や例外の本文は表示しない。
    console.error(error instanceof Error && /^(INUI_DB_URL|使い方)/.test(error.message) ? error.message
      : 'DBサーバーの鍵を用意できません。.local-poc/sqld-auth の権限を確認してください。');
    process.exitCode = 1;
  }
}
