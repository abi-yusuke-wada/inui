import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, statSync } from 'node:fs';
import { link, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openLocalDatabase } from '@inui/feature-kit/db';
import type { Database } from '@inui/feature-kit/db';
import { configuredDatabase, copyData, DATA_TABLES, NEWER_DATABASE, openAppDatabase } from './db.ts';
import type { DatabaseTarget } from './db.ts';

/** バックアップの置き場所（Gitの管理対象外）。 */
export const BACKUP_DIRECTORY = fileURLToPath(new URL('../.local-poc/backups/', import.meta.url));

/** 実行した日時（UTC）を、ファイル名に使える形にする。 */
function stamp(date: Date): string {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

const SAME_NAME = '同じ名前のバックアップがあります。少し待ってから実行し直してください。';
const NEWER_BACKUP = '指定したバックアップのファイルは、より新しい版のinuiで書き出されています。その版（新しいチェックアウト）で戻してください。';
const CLOSE_AFTER_COMMIT = '置き換えは済みました。接続を閉じる処理に失敗しましたが、もう一度実行する必要はありません。';

/** 書き出し・置き換えが済んだ後の後片付け。 */
export interface CleanupOptions {
  /** 済んだ後の後片付けに失敗したときの案内を受け取る（失敗としては返さない）。CLIは結果の後に表示する。 */
  warn?: (message: string) => void;
  /** 一時ファイル・一時ディレクトリを消す（テストで、消せなかった場合を再現するために差し替える）。 */
  remove?: (path: string) => Promise<void>;
}

const removePath = (path: string) => rm(path, { recursive: true, force: true });

/**
 * 接続先の業務データを、新しいSQLiteファイルへ書き出す（表はマイグレーションで作る）。
 * 書き出したファイルは、そのままローカルのDBとしても開ける。
 * 書き終わるまでは一時的な名前で作り、写し終えて閉じた後に正式な名前へ公開する。途中で失敗したときは、
 * 書きかけのファイル（表だけで行のないもの）をバックアップとして残さない（戻すとデータを消してしまうため）。
 * 公開はリンクで行い、同じ名前のファイルがあれば（同じ秒に始めた別のバックアップを含む）上書きせずに失敗する。
 * より新しい版で更新されたDBは、この版が知らない表を写せないため扱わない。
 */
export async function writeBackup(target: DatabaseTarget, directory = BACKUP_DIRECTORY, now = new Date(),
  { warn = () => {}, remove = removePath }: CleanupOptions = {}) {
  const path = resolve(directory, `app-${stamp(now)}.sqlite`);
  if (existsSync(path)) throw new Error(SAME_NAME);
  const temporary = resolve(directory, `.app-${stamp(now)}-${process.pid}-${randomUUID()}.sqlite.tmp`);
  // 公開した後は正式な名前だけを残し、失敗したときは書きかけのファイルを消す。消せなかったときは失敗とせず
  // （公開した後なら、バックアップは書き出せている）、入力した文を含むことがある一時ファイルの場所を案内する
  // （後でDBを空に戻しても消えないため）。
  const removeTemporary = async () => {
    try {
      await remove(temporary);
    } catch {
      warn(`一時ファイルを消せませんでした。入力した文を含むことがあるため、手で消してください: ${temporary}`);
    }
  };
  let counts: Awaited<ReturnType<typeof copyData>>;
  try {
    const { db: source } = await openAppDatabase(target, { refuseNewer: NEWER_DATABASE });
    try {
      const { db: backup } = await openAppDatabase(temporary);
      try {
        counts = await copyData(source, backup);
      } finally { await backup.close(); }
    } finally { await source.close(); }
    try {
      await link(temporary, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(SAME_NAME);
      throw error;
    }
  } catch (error) {
    await removeTemporary();
    throw error;
  }
  await removeTemporary();
  return { path, counts };
}

const NOT_BACKUP = '指定したバックアップのファイルに、タスクとボードの表がありません。正しいファイルか確認してください。';
const OTHER_SHAPE = '指定したバックアップのファイルの表の形が、タスクとボードの表と違います。正しいファイルか確認してください。';

/**
 * 戻すかどうかを決める表。どのバックアップにも、タスクかボードの表はある（やり取りの履歴の表は、ない以前の版がある）。
 * 履歴の表だけのファイルは受け付けない（タスクとボードを空の表で補って写し、接続先のタスクとボードを消してしまうため）。
 */
const REQUIRED_TABLES = ['local_tasks', 'whiteboards'] as const satisfies readonly (typeof DATA_TABLES)[number][];

/**
 * タスクとボードの表（REQUIRED_TABLES）が1つもないファイルは、バックアップとして扱わない。0バイトのファイルや別のSQLiteのDBも
 * SQLiteでは開けるため、マイグレーションで表を補ってから写すと、接続先を空にしてしまう。
 * 表が一部だけの以前の版のファイルは受け付ける（ない表は、マイグレーションで空の表になる）。
 */
async function checkDataTables(path: string) {
  const db = openLocalDatabase(path);
  try {
    const tables = await db.query(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${REQUIRED_TABLES.map(() => '?').join(', ')})`, [...REQUIRED_TABLES]);
    if (tables.length === 0) throw new Error(NOT_BACKUP);
  } finally { await db.close(); }
}

/** 表の列の形（列名・型・NOT NULL・既定値・主キー）を、列名の順に並べた文字列にする。 */
async function tableShape(db: Database, table: string): Promise<string> {
  const columns = await db.query('SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info(?) ORDER BY name', [table]);
  return columns.map((column) => [column.name, column.type, column.notnull, column.dflt_value, column.pk].join('|')).join('\n');
}

/**
 * マイグレーションを適用した複製の業務データの表が、今の版で作る表と同じ形かを確かめる。同じ名前で形の違う表
 * （別のアプリのDB等）は、マイグレーション（CREATE TABLE IF NOT EXISTS）では変わらず、行が0件だと接続先を空にしてしまう。
 */
async function checkTableShapes(backup: Database) {
  const { db: reference } = await openAppDatabase(':memory:');
  try {
    for (const table of DATA_TABLES) {
      if (await tableShape(backup, table) !== await tableShape(reference, table)) throw new Error(OTHER_SHAPE);
    }
  } finally { await reference.close(); }
}

/**
 * バックアップのファイルの業務データで、接続先の業務データを置き換える。バックアップのファイルは変更しない。
 * 古い形のファイル（看板の列がない以前の版の app.sqlite 等）も今の表の形にそろえてから写すため、
 * 所有者だけが開ける一時ディレクトリへ複製し、業務データの表があることを確かめてから、複製にマイグレーションを適用し、
 * 表の形が今の版と同じことを確かめてから読む。確かめ終わるまで、接続先は開かない。
 * より新しい版で書き出したファイルや、より新しい版で更新された接続先は、この版が知らない表を扱えないため断る。
 * 置き換えのトランザクションが確定した後は、後片付け（接続を閉じる・一時ディレクトリを消す）に失敗しても失敗として返さず、
 * 済んだことを案内する（利用者が未適用と思ってやり直すと、その間に記録した新しい入力文も消してしまうため）。
 */
export async function restoreBackup(file: string, target: DatabaseTarget, { warn = () => {}, remove = removePath }: CleanupOptions = {}) {
  if (!existsSync(file) || !statSync(file).isFile()) throw new Error('指定したバックアップのファイルが見つかりません。');
  const directory = mkdtempSync(join(tmpdir(), 'inui-restore-'));
  // 置き換えのトランザクションが確定したか。
  let committed = false;
  // 接続を閉じる。確定した後に閉じられなかったときは、失敗として返さずに案内する（案内は1回だけ）。
  let closeWarned = false;
  const close = async (db: Database) => {
    try {
      await db.close();
    } catch (error) {
      if (!committed) throw error;
      if (!closeWarned) warn(CLOSE_AFTER_COMMIT);
      closeWarned = true;
    }
  };
  try {
    const copy = join(directory, 'backup.sqlite');
    copyFileSync(file, copy);
    await checkDataTables(copy);
    const { db: backup } = await openAppDatabase(copy, { refuseNewer: NEWER_BACKUP });
    try {
      await checkTableShapes(backup);
      const { db } = await openAppDatabase(target, { refuseNewer: NEWER_DATABASE });
      try {
        const counts = await copyData(backup, db);
        committed = true;
        return counts;
      } finally { await close(db); }
    } finally { await close(backup); }
  } finally {
    // 一時ディレクトリ（バックアップの複製。入力した文を含む）を消せなかったときは、失敗とせずに場所を案内する。
    try {
      await remove(directory);
    } catch {
      warn(`${committed ? '置き換えは済みました。' : ''}一時ディレクトリ（バックアップの複製。入力した文を含む）を消せなかったため、手で消してください: ${directory}`);
    }
  }
}

/** 件数を、利用者向けの文にする。 */
function describe(counts: Record<string, number>): string {
  return `自分のタスク${counts.local_tasks ?? 0}件、ボード${counts.whiteboards ?? 0}枚、やり取りの履歴${counts.chat_history ?? 0}件`;
}

// make db-backup・make db-restore から使う。接続先の値や例外の本文は表示しない。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, file] = process.argv.slice(2);
  // 済んだ後の後片付けの失敗は、結果の後に表示する（終了コードは成功のまま）。
  const warnings: string[] = [];
  const cleanup: CleanupOptions = { warn: (message) => { warnings.push(message); } };
  try {
    const target = configuredDatabase();
    const where = 'url' in target ? 'DBサーバー' : 'このチェックアウトのDBファイル';
    if (mode === '--backup' && file === undefined) {
      const { path, counts } = await writeBackup(target, undefined, undefined, cleanup);
      console.log(`${where}の内容（${describe(counts)}）を書き出しました: ${path}`);
    } else if (mode === '--restore' && file) {
      const counts = await restoreBackup(resolve(file), target, cleanup);
      console.log(`${where}の内容を、バックアップの内容（${describe(counts)}）に置き換えました。`);
    } else {
      console.error('使い方: make db-backup または make db-restore FILE=<バックアップのファイル>');
      process.exitCode = 1;
    }
  } catch (error) {
    const known = error instanceof Error && /^(同じ名前の|指定したバックアップ|INUI_DB_URLには|写す元のデータが|このDBは)/.test(error.message);
    console.error(known ? (error as Error).message
      : 'バックアップ・戻す処理を完了できませんでした。DBサーバーが起動しているか、ファイルが正しいかを確認してください。');
    process.exitCode = 1;
  }
  for (const warning of warnings) console.error(warning);
}
