import { Hono } from 'hono';
import type { Database, Migration, Row, Statement } from '@inui/feature-kit/db';
import { checkQuery, invalidInput, isRecord, keysAre, readJson, RequestError } from '@inui/feature-kit/server';

/**
 * 保存しておく件数の上限。超えたら古いものから消す。ただし、よく使う画面を数える期間（FREQUENT_DAYS）の中の行は消さない
 * （回数が実際より少なくならないようにする。よく使うと、一時的に上限を超えて残る。ADR-0015）。
 */
export const MAX_HISTORY = 500;
/** 画面に返す直近の件数（画面の会話の履歴の上限と同じ）。 */
export const RECENT_HISTORY = 40;
/** よく使う画面を数える期間（日）。 */
export const FREQUENT_DAYS = 30;
const MAX_TEXT_LENGTH = 2000;
/** 一度に読み直す回数の上限。読む間に空に戻された・置き換えられた場合だけ読み直す。 */
const SNAPSHOT_ATTEMPTS = 3;

/**
 * 自然言語UIのやり取りの履歴（ADR-0015）。1行に、入力した文と結果（開いた画面か案内）を1組で保存する。
 * よく使うものから画面を開いた場合（source が shortcut）と、判定できなかったときの候補から画面を開いた場合（source が
 * suggestion）は、文を持たない。接続のエラー等、結果のないものは保存しない。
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
}, {
  // 履歴の世代。空に戻す・戻すたびに改め、それより前に読み込んだ画面からの記録を受け付けない。
  id: 'history/002-history-epoch',
  up: [
    `CREATE TABLE IF NOT EXISTS chat_history_epoch (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      epoch TEXT NOT NULL CHECK(length(epoch) = 32)
    ) STRICT`,
    'INSERT OR IGNORE INTO chat_history_epoch (id, epoch) VALUES (1, lower(hex(randomblob(16))))',
  ],
}, {
  // 判定できなかったときの候補から開いた画面（source: suggestion）を残せるようにする。SQLiteでは表の制約を変えられないため、
  // 同じ定義に suggestion を加えた表を作って行を写し、置き換える（migrateが1つのトランザクションで実行する）。
  id: 'history/003-suggestion-source',
  up: [
    `CREATE TABLE chat_history_next (
      id INTEGER PRIMARY KEY,
      created_at TEXT NOT NULL,
      text TEXT CHECK(text IS NULL OR length(text) BETWEEN 1 AND ${MAX_TEXT_LENGTH}),
      kind TEXT NOT NULL CHECK(kind IN ('screen', 'notice')),
      target TEXT NOT NULL,
      source TEXT NOT NULL CHECK(source IN ('intent', 'shortcut', 'suggestion')),
      CHECK((source = 'intent') = (text IS NOT NULL)),
      CHECK(source = 'intent' OR kind = 'screen')
    ) STRICT`,
    `INSERT INTO chat_history_next (id, created_at, text, kind, target, source)
      SELECT id, created_at, text, kind, target, source FROM chat_history`,
    'DROP TABLE chat_history',
    'ALTER TABLE chat_history_next RENAME TO chat_history',
  ],
}];

/**
 * 履歴の世代を改める文。履歴を空にする・置き換えるのと同じトランザクションで実行する。
 * 判定はブラウザが結果を受け取ってから記録するため、空にする前に始めた判定の結果が後から届いても、
 * 世代が違えば残さない（ADR-0015）。
 */
export const RENEW_HISTORY_EPOCH: Statement = {
  sql: 'UPDATE chat_history_epoch SET epoch = lower(hex(randomblob(16))) WHERE id = 1',
};
const EPOCH_PATTERN = /^[0-9a-f]{32}$/;

export type HistoryRecord =
  | { source: 'intent'; text: string; kind: 'screen' | 'notice'; target: string }
  | { source: 'shortcut' | 'suggestion'; kind: 'screen'; target: string };

export interface HistoryEntry {
  id: number;
  createdAt: string;
  text: string | null;
  kind: 'screen' | 'notice';
  target: string;
  source: 'intent' | 'shortcut' | 'suggestion';
}

export interface ScreenUsage {
  screen: string;
  /** 直近の期間に開いた回数。 */
  count: number;
}

/** よく使う画面を数える期間の始まり（日時の文字列は、保存した形と同じISO形式で比べる）。 */
function frequentSince(now: Date): string {
  return new Date(now.getTime() - FREQUENT_DAYS * 24 * 60 * 60 * 1000).toISOString();
}

/**
 * 直近の履歴と世代を、同じ時点のものとして読む。別々に読むため、読む前後の世代を比べ、その間に空に戻された・置き換えられた
 * 場合は読み直す（消す前の履歴と新しい世代を組にして返さない）。
 */
async function readSnapshot(store: Pick<HistoryStore, 'recent' | 'epoch'>): Promise<{ entries: HistoryEntry[]; epoch: string }> {
  for (let attempt = 0; attempt < SNAPSHOT_ATTEMPTS; attempt++) {
    const epoch = await store.epoch();
    const entries = await store.recent();
    if (await store.epoch() === epoch) return { entries, epoch };
  }
  throw new RequestError(409, 'history_reset', '履歴が読み取りの途中で空に戻されました。画面を読み込み直してください。');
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

  /** 今の履歴の世代。 */
  async epoch(): Promise<string> {
    const [row] = await this.db.query('SELECT epoch FROM chat_history_epoch WHERE id = 1');
    if (typeof row?.epoch !== 'string') throw new Error('履歴の世代がありません。');
    return row.epoch;
  }

  /**
   * 1組を追加し、上限を超えた古いもの（よく使う画面を数える期間より前のもの）を同じトランザクションで消す。
   * 世代を渡したときは、今の世代と同じときだけ追加し、違えば追加せずにfalseを返す（確かめた後に空にされても、追加と整理の文が
   * 世代を確かめるため、前の世代の記録は残らず、戻した行も整理で消さない）。追加の後にも世代を確かめ直し、その間に空に戻された・
   * 置き換えられた場合もfalseを返す（batchは追加した行数を返さないため。追加した行は、空に戻す・置き換える処理で消えている）。
   */
  async add(record: HistoryRecord, epoch?: string): Promise<boolean> {
    if (epoch !== undefined && epoch !== await this.epoch()) return false;
    const now = this.now();
    const values = [now.toISOString(), record.source === 'intent' ? record.text : null, record.kind, record.target, record.source];
    const since = frequentSince(now);
    const sameEpoch = 'EXISTS (SELECT 1 FROM chat_history_epoch WHERE id = 1 AND epoch = ?)';
    const trim = `DELETE FROM chat_history WHERE id NOT IN (SELECT id FROM chat_history ORDER BY id DESC LIMIT ${MAX_HISTORY})
      AND created_at < ?`;
    await this.db.batch(epoch === undefined
      ? [
        { sql: 'INSERT INTO chat_history (created_at, text, kind, target, source) VALUES (?, ?, ?, ?, ?)', args: values },
        { sql: trim, args: [since] },
      ]
      : [
        { sql: `INSERT INTO chat_history (created_at, text, kind, target, source) SELECT ?, ?, ?, ?, ? WHERE ${sameEpoch}`, args: [...values, epoch] },
        { sql: `${trim} AND ${sameEpoch}`, args: [since, epoch] },
      ]);
    return epoch === undefined || epoch === await this.epoch();
  }

  /** 直近のものを、古い順に返す。 */
  async recent(limit = RECENT_HISTORY): Promise<HistoryEntry[]> {
    const rows = await this.db.query(
      'SELECT id, created_at, text, kind, target, source FROM chat_history ORDER BY id DESC LIMIT ?', [limit]);
    return rows.reverse().map(toEntry);
  }

  /**
   * 渡した画面を、直近の期間に開いた回数の多い順に並べる。同じ回数なら最近開いた順、
   * 期間内に開いていない画面は渡した順で後ろに置く。入力・よく使うもの・候補のどれから開いた画面も数える。
   */
  async frequent(screens: readonly string[]): Promise<ScreenUsage[]> {
    const since = frequentSince(this.now());
    const rows = await this.db.query(`SELECT target, COUNT(*) AS count, MAX(created_at) AS last_used_at FROM chat_history
      WHERE kind = 'screen' AND created_at >= ? GROUP BY target`, [since]);
    const usage = new Map(rows.map((row) => [row.target as string, { count: Number(row.count), lastUsedAt: row.last_used_at as string }]));
    return screens
      .map((screen, index) => ({ screen, index, count: usage.get(screen)?.count ?? 0, lastUsedAt: usage.get(screen)?.lastUsedAt ?? '' }))
      .sort((a, b) => b.count - a.count || b.lastUsedAt.localeCompare(a.lastUsedAt) || a.index - b.index)
      .map(({ screen, count }) => ({ screen, count }));
  }

  /** 検証をやり直す明示コマンドからのみ、履歴を空に戻す。世代も同じトランザクションで改める。 */
  async reset(): Promise<void> {
    await this.db.batch([{ sql: 'DELETE FROM chat_history' }, RENEW_HISTORY_EPOCH]);
  }
}

interface HistoryRoutesOptions {
  store: Pick<HistoryStore, 'add' | 'recent' | 'frequent' | 'epoch'>;
  /** 開いてよい画面（判定の許可リストと同じもの）。 */
  screens: readonly string[];
  /** 案内の種類ごとの文。履歴の案内も、今の文で返す。 */
  notices: Readonly<Record<string, string>>;
}

/**
 * 履歴の読み取りと記録を提供する。判定（/api/intent）は保存せず、結果を表示した画面が記録する
 * （20入力の検証等、画面を通さない判定を、よく使うものに数えないため）。
 * 今の許可リストにない画面・案内（削除した機能等）の履歴は返さない。
 * 読み取りは履歴とあわせて世代を返し、記録はその世代を付けたものだけを受け付ける（空に戻した後に届いた、前の世代の記録は409）。
 */
export function createHistoryRoutes({ store, screens, notices }: HistoryRoutesOptions): Hono {
  const routes = new Hono();

  routes.get('/history', async (c) => {
    checkQuery(c, []);
    const snapshot = await readSnapshot(store);
    const entries = snapshot.entries.flatMap((entry) => {
      if (entry.kind === 'screen') return screens.includes(entry.target) ? [entry] : [];
      const message = Object.hasOwn(notices, entry.target) ? notices[entry.target] : undefined;
      return message === undefined ? [] : [{ ...entry, message }];
    });
    return c.json({ entries, epoch: snapshot.epoch });
  });

  routes.get('/history/frequent', async (c) => {
    checkQuery(c, []);
    return c.json({ screens: await store.frequent(screens) });
  });

  // 自然言語の入力と結果（source: intent）か、よく使うもの・判定できなかったときの候補から開いた画面（source: shortcut・suggestion）を、
  // 読み込んだときの世代を付けて記録する。
  routes.post('/history', async (c) => {
    const body = await readJson(c);
    if (!isRecord(body) || typeof body.epoch !== 'string' || !EPOCH_PATTERN.test(body.epoch)) invalidInput();
    let record: HistoryRecord;
    if ((body.source === 'shortcut' || body.source === 'suggestion') && keysAre(body, ['source', 'target', 'epoch'])
        && typeof body.target === 'string' && screens.includes(body.target)) {
      record = { source: body.source, kind: 'screen', target: body.target };
    } else {
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      const allowed = body.kind === 'screen' ? screens : body.kind === 'notice' ? Object.keys(notices) : [];
      // NUL文字（U+0000）を含む文は断る（SQLiteのlengthはNULの手前までを数えるため、表の制約に反して500になる）。
      if (body.source !== 'intent' || !keysAre(body, ['source', 'text', 'kind', 'target', 'epoch']) || text.length < 1
          || text.length > MAX_TEXT_LENGTH || text.includes('\u0000') || typeof body.target !== 'string' || !allowed.includes(body.target)) invalidInput();
      record = { source: 'intent', text, kind: body.kind as 'screen' | 'notice', target: body.target };
    }
    if (!await store.add(record, body.epoch)) {
      throw new RequestError(409, 'history_reset', '履歴が空に戻されたため、記録しませんでした。画面を読み込み直してください。');
    }
    return c.json({ recorded: true }, 201);
  });

  return routes;
}
