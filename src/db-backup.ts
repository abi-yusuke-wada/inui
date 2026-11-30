import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openLocalDatabase } from '@inui/feature-kit/db';
import { configuredDatabase, copyData, openAppDatabase } from './db.ts';
import type { DatabaseTarget } from './db.ts';

/** バックアップの置き場所（Gitの管理対象外）。 */
export const BACKUP_DIRECTORY = fileURLToPath(new URL('../.local-poc/backups/', import.meta.url));

/** 実行した日時（UTC）を、ファイル名に使える形にする。 */
function stamp(date: Date): string {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

/**
 * 接続先の業務データを、新しいSQLiteファイルへ書き出す（表はマイグレーションで作る）。
 * 書き出したファイルは、そのままローカルのDBとしても開ける。同じ名前のファイルがあれば上書きしない。
 */
export async function writeBackup(target: DatabaseTarget, directory = BACKUP_DIRECTORY, now = new Date()) {
  const path = resolve(directory, `app-${stamp(now)}.sqlite`);
  if (existsSync(path)) throw new Error('同じ名前のバックアップがあります。少し待ってから実行し直してください。');
  const { db: source } = await openAppDatabase(target);
  try {
    const { db: backup } = await openAppDatabase(path);
    try {
      return { path, counts: await copyData(source, backup) };
    } finally { await backup.close(); }
  } finally { await source.close(); }
}

/** バックアップのファイルの業務データで、接続先の業務データを置き換える。バックアップのファイルは変更しない。 */
export async function restoreBackup(file: string, target: DatabaseTarget) {
  if (!existsSync(file) || !statSync(file).isFile()) throw new Error('指定したバックアップのファイルが見つかりません。');
  const backup = openLocalDatabase(file);
  try {
    const { db } = await openAppDatabase(target);
    try {
      return await copyData(backup, db);
    } finally { await db.close(); }
  } finally { await backup.close(); }
}

/** 件数を、利用者向けの文にする。 */
function describe(counts: Record<string, number>): string {
  return `自分のタスク${counts.local_tasks ?? 0}件、ボード${counts.whiteboards ?? 0}枚`;
}

// make db-backup・make db-restore から使う。接続先の値や例外の本文は表示しない。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, file] = process.argv.slice(2);
  try {
    const target = configuredDatabase();
    const where = 'url' in target ? 'DBサーバー' : 'このチェックアウトのDBファイル';
    if (mode === '--backup' && file === undefined) {
      const { path, counts } = await writeBackup(target);
      console.log(`${where}の内容（${describe(counts)}）を書き出しました: ${path}`);
    } else if (mode === '--restore' && file) {
      const counts = await restoreBackup(resolve(file), target);
      console.log(`${where}の内容を、バックアップの内容（${describe(counts)}）に置き換えました。`);
    } else {
      console.error('使い方: make db-backup または make db-restore FILE=<バックアップのファイル>');
      process.exitCode = 1;
    }
  } catch (error) {
    const known = error instanceof Error && /^(同じ名前の|指定したバックアップ|INUI_DB_URLには)/.test(error.message);
    console.error(known ? (error as Error).message
      : 'バックアップ・戻す処理を完了できませんでした。DBサーバーが起動しているか、ファイルが正しいかを確認してください。');
    process.exitCode = 1;
  }
}
