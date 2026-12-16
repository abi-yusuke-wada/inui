import { TaskStore } from '@inui/feature-tasks/store';
import { BoardStore } from '@inui/feature-whiteboard/store';
import { configuredDatabase, openAppDatabase } from './db.ts';
import { HistoryStore } from './history.ts';
import { createLogger, logLevel } from './logger.ts';

const logger = createLogger({ level: logLevel(process.env.LOG_LEVEL) });

try {
  // 未適用のマイグレーションがあれば適用してから空にする（初めてなら表もここで作る）。
  // INUI_DB_URLがあればlibSQLのサーバーの、なければこのチェックアウトのファイルの内容を空にする。
  const { db } = await openAppDatabase(configuredDatabase());
  try {
    await new TaskStore(db).reset();
    await new BoardStore(db).reset();
    await new HistoryStore(db).reset();
  } finally { await db.close(); }
  logger.info('data_reset');
} catch {
  logger.error('data_reset_failed', { error_code: 'reset_failed' });
  process.exitCode = 1;
}
