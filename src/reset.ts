import { pathToFileURL } from 'node:url';
import { clearData, configuredDatabase, NEWER_DATABASE, openAppDatabase } from './db.ts';
import type { DatabaseTarget } from './db.ts';
import { createLogger, logLevel } from './logger.ts';
import type { Logger } from './logger.ts';

/**
 * 接続先のタスク・ボード・やり取りの履歴を空に戻し、結果をログに出す。空に戻せたらtrueを返す。
 * 未適用のマイグレーションがあれば適用してから空にする（初めてなら表もここで作る）。
 * より新しい版で更新されたDBは、この版が知らない表を残してしまうため扱わない（ADR-0010）。
 * 空にするトランザクションが確定した後に接続を閉じる処理で失敗しても、失敗としては返さない
 * （利用者が未適用と思ってやり直すと、その間に記録した新しい入力文も消してしまうため。ADR-0015）。
 */
export async function resetData(target: string | DatabaseTarget, logger: Logger, open = openAppDatabase): Promise<boolean> {
  let cleared = false;
  try {
    const { db } = await open(target, { refuseNewer: NEWER_DATABASE });
    // タスク・ボード・やり取りの履歴を、1つのトランザクションで空にする。
    try {
      await clearData(db);
      cleared = true;
    } finally { await db.close(); }
    logger.info('data_reset');
    return true;
  } catch (error) {
    if (cleared) {
      logger.info('data_reset');
      logger.warn('data_reset_cleanup_failed', { error_code: 'cleanup_failed' });
      return true;
    }
    if (error instanceof Error && error.message === NEWER_DATABASE) logger.error('data_reset_refused', { error_code: 'newer_database' });
    else logger.error('data_reset_failed', { error_code: 'reset_failed' });
    return false;
  }
}

// make app-reset から使う。INUI_DB_URLがあればlibSQLのサーバーの、なければこのチェックアウトのファイルの内容を空にする。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const logger = createLogger({ level: logLevel(process.env.LOG_LEVEL) });
  let reset = false;
  try {
    reset = await resetData(configuredDatabase(), logger);
  } catch {
    logger.error('data_reset_failed', { error_code: 'reset_failed' });
  }
  if (!reset) process.exitCode = 1;
}
