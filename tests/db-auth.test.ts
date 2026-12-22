import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { databaseToken, ensureDatabaseKeys, PRIVATE_KEY_FILE, PUBLIC_KEY_FILE } from '../src/db-auth.ts';

function temporaryDirectory(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'inui-db-auth-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('鍵の組は所有者だけが読める場所に作り、2回目以降は作り直さない', (t) => {
  const directory = join(temporaryDirectory(t), 'sqld-auth');
  const publicPath = ensureDatabaseKeys(directory);
  assert.equal(publicPath, join(directory, PUBLIC_KEY_FILE));
  assert.equal(statSync(directory).mode & 0o777, 0o700);
  assert.equal(statSync(join(directory, PRIVATE_KEY_FILE)).mode & 0o777, 0o600);
  const before = readFileSync(join(directory, PRIVATE_KEY_FILE));
  ensureDatabaseKeys(directory);
  assert.deepEqual(readFileSync(join(directory, PRIVATE_KEY_FILE)), before);
  // 公開鍵だけがない（作る途中で止まった）場合は、秘密鍵を作り直さずに公開鍵を補う。
  const publicKey = readFileSync(publicPath);
  unlinkSync(publicPath);
  ensureDatabaseKeys(directory);
  assert.deepEqual(readFileSync(join(directory, PRIVATE_KEY_FILE)), before);
  assert.deepEqual(readFileSync(publicPath), publicKey);
});

test('秘密鍵だけを失って作り直したときや、公開鍵が壊れているときは、公開鍵を今の秘密鍵から作り直す', (t) => {
  const directory = temporaryDirectory(t);
  const publicPath = ensureDatabaseKeys(directory);
  const oldPublicKey = readFileSync(publicPath);
  unlinkSync(join(directory, PRIVATE_KEY_FILE));
  ensureDatabaseKeys(directory);
  // 古い公開鍵のままだと、新しい秘密鍵で作ったトークンをsqldがすべて拒否する。
  assert.notDeepEqual(readFileSync(publicPath), oldPublicKey);
  const token = databaseToken(directory);
  const [header = '', payload = '', signature = ''] = token.split('.');
  assert.equal(verify(null, Buffer.from(`${header}.${payload}`), createPublicKey(readFileSync(publicPath)),
    Buffer.from(signature, 'base64url')), true);
  // 読めない公開鍵も作り直し、秘密鍵は変えない。
  const privateKey = readFileSync(join(directory, PRIVATE_KEY_FILE));
  const publicKey = readFileSync(publicPath);
  writeFileSync(publicPath, 'not a key');
  ensureDatabaseKeys(directory);
  assert.deepEqual(readFileSync(publicPath), publicKey);
  assert.deepEqual(readFileSync(join(directory, PRIVATE_KEY_FILE)), privateKey);
});

test('トークンは秘密鍵で署名したEdDSAのJWTで、公開鍵で検証でき、鍵の中身を含まない', (t) => {
  const directory = temporaryDirectory(t);
  ensureDatabaseKeys(directory);
  const token = databaseToken(directory, new Date('2026-11-30T00:00:00Z'));
  const [header = '', payload = '', signature = ''] = token.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url').toString()), { alg: 'EdDSA', typ: 'JWT' });
  assert.deepEqual(JSON.parse(Buffer.from(payload, 'base64url').toString()), { iat: Date.parse('2026-11-30T00:00:00Z') / 1000 });
  const publicKey = createPublicKey(readFileSync(join(directory, PUBLIC_KEY_FILE)));
  assert.equal(verify(null, Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, 'base64url')), true);
  // 別の鍵の組では検証できない。
  const other = temporaryDirectory(t);
  ensureDatabaseKeys(other);
  assert.equal(verify(null, Buffer.from(`${header}.${payload}`), createPublicKey(readFileSync(join(other, PUBLIC_KEY_FILE))),
    Buffer.from(signature, 'base64url')), false);
  assert.equal(token.includes('PRIVATE'), false);
});

test('鍵がなければトークンを作らない', (t) => {
  assert.throws(() => databaseToken(temporaryDirectory(t)));
});
