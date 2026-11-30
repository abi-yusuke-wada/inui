import { createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * DBサーバー（sqld）の認証（ADR-0013）。sqldは認証なしだと、どのOriginからのSQLも受け付ける（Access-Control-Allow-Origin: *）。
 * ブラウザで開いた別のサイトのページから、タスクやボードを読み書きされないよう、Ed25519の鍵でJWTを検証させる。
 * 鍵は本体のチェックアウトの .local-poc/sqld-auth/ に置き（所有者だけが読める）、sqldには公開鍵を、アプリ等には秘密鍵で作ったトークンを渡す。
 */
export const PRIVATE_KEY_FILE = 'private.pem';
export const PUBLIC_KEY_FILE = 'public.pem';

/** 鍵の組がなければ作る。あればそのまま使う（作り直すと、起動中のsqldが受け付けなくなるため）。公開鍵のパスを返す。 */
export function ensureDatabaseKeys(directory: string): string {
  const privatePath = join(directory, PRIVATE_KEY_FILE);
  const publicPath = join(directory, PUBLIC_KEY_FILE);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  if (!existsSync(privatePath)) {
    const { privateKey } = generateKeyPairSync('ed25519');
    try {
      // 既存の秘密鍵は上書きしない（wx）。同時に作られた場合は、先に作られたものを使う。
      writeFileSync(privatePath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  // 公開鍵は秘密鍵から作る。途中で止まって公開鍵だけがない場合も、秘密鍵を作り直さずに補う。
  if (!existsSync(publicPath)) {
    writeFileSync(publicPath, createPublicKey(readFileSync(privatePath)).export({ type: 'spki', format: 'pem' }), { mode: 0o600 });
  }
  return publicPath;
}

const base64url = (value: string | Buffer) => Buffer.from(value).toString('base64url');

/**
 * 秘密鍵で、DBサーバーへの接続に使うトークン（EdDSAのJWT）を作る。権限はsqldの既定（読み書き）で、期限は付けない
 * （ローカルの1人用で、鍵を作り直せば無効になる）。トークンはログ・応答に含めない。
 */
export function databaseToken(directory: string, now = new Date()): string {
  const privateKey = readFileSync(join(directory, PRIVATE_KEY_FILE));
  const header = base64url(JSON.stringify({ alg: 'EdDSA', typ: 'JWT' }));
  const payload = base64url(JSON.stringify({ iat: Math.floor(now.getTime() / 1000) }));
  const signature = sign(null, Buffer.from(`${header}.${payload}`), privateKey).toString('base64url');
  return `${header}.${payload}.${signature}`;
}

// make db-serve から使う。鍵の組がなければ作る。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [directory] = process.argv.slice(2);
  if (!directory) {
    console.error('使い方: node src/db-auth.ts <鍵の置き場所>');
    process.exitCode = 1;
  } else {
    ensureDatabaseKeys(directory);
  }
}
