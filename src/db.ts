import { migrate, openLocalDatabase, openRemoteDatabase } from '@inui/feature-kit/db';
import type { Database, Migration, Statement } from '@inui/feature-kit/db';
import { taskMigrations } from '@inui/feature-tasks/store';
import { boardMigrations } from '@inui/feature-whiteboard/store';
import { HistoryStore, historyMigrations, RENEW_HISTORY_EPOCH } from './history.ts';
import { databaseToken } from './db-auth.ts';
import { dbUrl, DEFAULT_DB_PATH } from './local-config.ts';

/**
 * 業務機能の表のマイグレーション。機能の中の順序は保ち、機能の間で表を参照し合わない。
 * 機能を外すときは、ここから外す（作られた表とデータは残る）。
 */
export const MIGRATIONS: readonly Migration[] = [...taskMigrations, ...boardMigrations, ...historyMigrations];

/**
 * 外した機能のマイグレーションのid。機能を外すときは、MIGRATIONSから外したidをここに足す（適用の記録はDBに残るため）。
 * 運用コマンドは、MIGRATIONSにもここにもないidの記録があるDB（より新しい版で更新されたもの）を扱わない（ADR-0010・ADR-0015）。
 * 今までに外したマイグレーションはない。
 */
export const RETIRED_MIGRATIONS: readonly string[] = [];

/** 運用コマンドが、より新しい版で更新されたDBを断るときの案内。 */
export const NEWER_DATABASE = 'このDBは、より新しい版のinuiで更新されています。そのDBを更新した版（新しいチェックアウト）で実行してください。';

/**
 * 業務データの表。バックアップと戻すときに、この表の行だけを写す。
 * マイグレーションの記録は写さず、写す先で適用する。表を足したときは、ここにも足す。
 * やり取りの履歴（chat_history）も含める。履歴の表がない以前の版のバックアップから戻すと、履歴は空になる。
 */
export const DATA_TABLES = ['local_tasks', 'whiteboards', 'chat_history'] as const;

/** 接続先。ローカルのSQLiteファイルか、libSQLのサーバー（ADR-0013。認証のトークンを付ける）。 */
export type DatabaseTarget = { path: string } | { url: string; authToken?: string };

/**
 * INUI_DB_URLがあればlibSQLのサーバーへ、なければこのチェックアウトのSQLiteファイルへ接続する。
 * サーバーへは、INUI_DB_KEY_DIRの秘密鍵で作ったトークンを付ける（DBサーバーは認証を求める。db-auth.ts）。
 */
export function configuredDatabase(env: Readonly<Record<string, string | undefined>> = process.env): DatabaseTarget {
  const url = dbUrl(env);
  if (!url) return { path: DEFAULT_DB_PATH };
  const keys = env.INUI_DB_KEY_DIR;
  return keys ? { url, authToken: databaseToken(keys) } : { url };
}

/**
 * 接続し、未適用のマイグレーションを適用する。適用したidもあわせて返す。文字列はSQLiteファイルのパス。
 * refuseNewerを渡したとき（運用コマンド）は、この版が知らないマイグレーションの記録があれば、適用する前にその案内で断る
 * （以前の版が、新しい表を扱わずに空に戻す・書き出す・置き換えるのを防ぐ）。アプリの起動では断らない。
 */
export async function openAppDatabase(target: string | DatabaseTarget, { refuseNewer }: { refuseNewer?: string } = {})
  : Promise<{ db: Database; applied: string[] }> {
  const resolved = typeof target === 'string' ? { path: target } : target;
  const db = 'url' in resolved
    ? openRemoteDatabase(resolved.url, resolved.authToken ? { authToken: resolved.authToken } : {})
    : openLocalDatabase(resolved.path);
  try {
    if (refuseNewer !== undefined && (await unknownMigrations(db)).length > 0) throw new Error(refuseNewer);
    return { db, applied: await migrate(db, MIGRATIONS) };
  } catch (error) {
    await db.close();
    throw error;
  }
}

/** DBにある、この版が知らない（MIGRATIONSにもRETIRED_MIGRATIONSにもない）マイグレーションの記録のid。 */
export async function unknownMigrations(db: Database): Promise<string[]> {
  const tables = await db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'");
  if (tables.length === 0) return [];
  const known = new Set<string>([...MIGRATIONS.map((migration) => migration.id), ...RETIRED_MIGRATIONS]);
  return (await db.query('SELECT id FROM schema_migrations ORDER BY id')).map((row) => String(row.id)).filter((id) => !known.has(id));
}

/**
 * 業務データ（DATA_TABLESの行）をすべて空にし、履歴の世代を改める（make app-reset）。1つのトランザクションで行い、
 * 途中で失敗したら元のままにする（タスクとボードだけが消え、入力した文が残る状態を作らない。ADR-0015）。
 */
export async function clearData(db: Database): Promise<void> {
  await db.batch([...DATA_TABLES.map((table) => ({ sql: `DELETE FROM ${table}` })), RENEW_HISTORY_EPOCH]);
}

export const CHANGED_WHILE_READING = '写す元のデータが、読み取りの途中で空に戻されたか置き換えられました。もう一度実行してください。';

/** 列名を識別子として引用する（列名は自分のDBの表から読んだもの）。 */
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

/**
 * 業務データ（DATA_TABLESの行）を、写し先の内容と置き換える。削除と追加は1つのトランザクションで行い、
 * 途中で失敗したら写し先を元のままにする。表ごとに写した行数を返す。
 * 写し先の履歴の世代も同じトランザクションで改め、置き換える前に開いた画面からの記録を受け付けない（ADR-0015）。
 * 写す元は表ごとに読むため、読む前と後で写す元の世代を比べ、その間に空に戻された・置き換えられた場合は写さずに失敗する
 * （空に戻す前のタスク・ボードと、空に戻した後の履歴を1つのバックアップにしない）。
 */
export async function copyData(from: Database, to: Database): Promise<Record<(typeof DATA_TABLES)[number], number>> {
  const statements: Statement[] = DATA_TABLES.map((table) => ({ sql: `DELETE FROM ${table}` }));
  const counts = {} as Record<(typeof DATA_TABLES)[number], number>;
  const epoch = await new HistoryStore(from).epoch();
  for (const table of DATA_TABLES) {
    const rows = await from.query(`SELECT * FROM ${table}`);
    counts[table] = rows.length;
    for (const row of rows) {
      const columns = Object.keys(row);
      statements.push({
        sql: `INSERT INTO ${table} (${columns.map(quote).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
        args: columns.map((column) => row[column] ?? null),
      });
    }
  }
  if (await new HistoryStore(from).epoch() !== epoch) throw new Error(CHANGED_WHILE_READING);
  statements.push(RENEW_HISTORY_EPOCH);
  await to.batch(statements);
  return counts;
}
