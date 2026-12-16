import { Hono } from 'hono';
import type { Database, Migration, Row } from '@inui/feature-kit/db';
import { checkQuery, invalidInput, isRecord, keysAre, readJson } from '@inui/feature-kit/server';

/** 保存しておく件数の上限。超えたら古いものから消す。 */
export const MAX_HISTORY = 500;
/** 画面に返す直近の件数（画面の会話の履歴の上限と同じ）。 */
export const RECENT_HISTORY = 40;
/** よく使う画面を数える期間（日）。 */
export const FREQUENT_DAYS = 30;
const MAX_TEXT_LENGTH = 2000;

/**
 * 自然言語UIのやり取りの履歴（ADR-0015）。1行に、入力した文と結果（開いた画面か案内）を1組で保存する。
 * よく使うものから画面を開いた場合は、文を持たない（source が shortcut）。接続のエラー等、結果のないものは保存しない。
 */
export const historyMigrations: readonly Migration[] = [{
  id: 'history/001-chat-history',
  up: [`CREATE TABLE IF NOT EXISTS chat_history (
    id INTEGER PRIMARY KEY,
    created_at TEXT NOT NULL,
    text TEXT CHECK(text IS NULL OR length(text) BETWEEN 1 AND ${MAX_TEXT_LENGTH}),
    kind TEXT NOT NULL CHECK(kind IN ('screen', 'notice')),
    target TEXT NOT NULL,
    source TEXT NOT NULL CHECK(source IN ('intent', 'shortcut')),
    CHECK((source = 'intent') = (text IS NOT NULL)),
    CHECK(source = 'intent' OR kind = 'screen')
  ) STRICT`],
}];

export type HistoryRecord =
  | { source: 'intent'; text: string; kind: 'screen' | 'notice'; target: string }
  | { source: 'shortcut'; kind: 'screen'; target: string };

export interface HistoryEntry {
  id: number;
  createdAt: string;
  text: string | null;
  kind: 'screen' | 'notice';
  target: string;
  source: 'intent' | 'shortcut';
}

export interface ScreenUsage {
  screen: string;
  /** 直近の期間に開いた回数。 */
  count: number;
}

function toEntry(row: Row): HistoryEntry {
  return {
    id: Number(row.id), createdAt: row.created_at as string, text: (row.text as string | null) ?? null,
    kind: row.kind as HistoryEntry['kind'], target: row.target as string, source: row.source as HistoryEntry['source'],
  };
}

/** やり取りの履歴を保存し、直近のものと、よく使う画面を返す。表はhistoryMigrationsで作っておく。 */
export class HistoryStore {
  private readonly db: Database;
  private readonly now: () => Date;

  constructor(db: Database, { now = () => new Date() }: { now?: () => Date } = {}) {
    this.db = db;
    this.now = now;
  }

  /** 1組を追加し、上限を超えた古いものを同じトランザクションで消す。 */
  async add(record: HistoryRecord): Promise<void> {
    await this.db.batch([
      {
        sql: 'INSERT INTO chat_history (created_at, text, kind, target, source) VALUES (?, ?, ?, ?, ?)',
        args: [this.now().toISOString(), record.source === 'intent' ? record.text : null, record.kind, record.target, record.source],
      },
      { sql: `DELETE FROM chat_history WHERE id NOT IN (SELECT id FROM chat_history ORDER BY id DESC LIMIT ${MAX_HISTORY})` },
    ]);
  }

  /** 直近のものを、古い順に返す。 */
  async recent(limit = RECENT_HISTORY): Promise<HistoryEntry[]> {
    const rows = await this.db.query(
      'SELECT id, created_at, text, kind, target, source FROM chat_history ORDER BY id DESC LIMIT ?', [limit]);
    return rows.reverse().map(toEntry);
  }

  /**
   * 渡した画面を、直近の期間に開いた回数の多い順に並べる。同じ回数なら最近開いた順、
   * 期間内に開いていない画面は渡した順で後ろに置く。
   */
  async frequent(screens: readonly string[]): Promise<ScreenUsage[]> {
    const since = new Date(this.now().getTime() - FREQUENT_DAYS * 24 * 60 * 60 * 1000).toISOString();
    const rows = await this.db.query(`SELECT target, COUNT(*) AS count, MAX(created_at) AS last_used_at FROM chat_history
      WHERE kind = 'screen' AND created_at >= ? GROUP BY target`, [since]);
    const usage = new Map(rows.map((row) => [row.target as string, { count: Number(row.count), lastUsedAt: row.last_used_at as string }]));
    return screens
      .map((screen, index) => ({ screen, index, count: usage.get(screen)?.count ?? 0, lastUsedAt: usage.get(screen)?.lastUsedAt ?? '' }))
      .sort((a, b) => b.count - a.count || b.lastUsedAt.localeCompare(a.lastUsedAt) || a.index - b.index)
      .map(({ screen, count }) => ({ screen, count }));
  }

  /** 検証をやり直す明示コマンドからのみ、履歴を空に戻す。 */
  async reset(): Promise<void> {
    await this.db.run('DELETE FROM chat_history');
  }
}

interface HistoryRoutesOptions {
  store: Pick<HistoryStore, 'add' | 'recent' | 'frequent'>;
  /** 開いてよい画面（判定の許可リストと同じもの）。 */
  screens: readonly string[];
  /** 案内の種類ごとの文。履歴の案内も、今の文で返す。 */
  notices: Readonly<Record<string, string>>;
}

/**
 * 履歴の読み取りと記録を提供する。判定（/api/intent）は保存せず、結果を表示した画面が記録する
 * （20入力の検証等、画面を通さない判定を、よく使うものに数えないため）。
 * 今の許可リストにない画面・案内（削除した機能等）の履歴は返さない。
 */
export function createHistoryRoutes({ store, screens, notices }: HistoryRoutesOptions): Hono {
  const routes = new Hono();

  routes.get('/history', async (c) => {
    checkQuery(c, []);
    const entries = (await store.recent()).flatMap((entry) => {
      if (entry.kind === 'screen') return screens.includes(entry.target) ? [entry] : [];
      const message = Object.hasOwn(notices, entry.target) ? notices[entry.target] : undefined;
      return message === undefined ? [] : [{ ...entry, message }];
    });
    return c.json({ entries });
  });

  routes.get('/history/frequent', async (c) => {
    checkQuery(c, []);
    return c.json({ screens: await store.frequent(screens) });
  });

  // 自然言語の入力と結果（source: intent）か、よく使うものから開いた画面（source: shortcut）を記録する。
  routes.post('/history', async (c) => {
    const body = await readJson(c);
    if (!isRecord(body)) invalidInput();
    if (body.source === 'shortcut' && keysAre(body, ['source', 'target']) && typeof body.target === 'string'
        && screens.includes(body.target)) {
      await store.add({ source: 'shortcut', kind: 'screen', target: body.target });
      return c.json({ recorded: true }, 201);
    }
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    const allowed = body.kind === 'screen' ? screens : body.kind === 'notice' ? Object.keys(notices) : [];
    if (body.source !== 'intent' || !keysAre(body, ['source', 'text', 'kind', 'target']) || text.length < 1
        || text.length > MAX_TEXT_LENGTH || typeof body.target !== 'string' || !allowed.includes(body.target)) invalidInput();
    await store.add({ source: 'intent', text, kind: body.kind as 'screen' | 'notice', target: body.target });
    return c.json({ recorded: true }, 201);
  });

  return routes;
}
