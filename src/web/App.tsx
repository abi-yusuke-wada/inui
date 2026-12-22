import { Component, lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Feedback, Loading, useLatestRequest } from '@inui/feature-kit/react';
import { errorMessage, fetchJson, parseDecision, parseFrequent, parseHistory, SCREENS } from './api.ts';
import type { HistoryItem, Notice, Screen, ScreenSource, ScreenUsage } from './api.ts';
import { FeedbackPanel } from './FeedbackPanel.tsx';

// 業務画面は機能パッケージから必要になったときだけ読み込み、入口の画面へ依存を持ち込まない。
const MarkdownViewer = lazy(() => import('@inui/feature-markdown/web'));
const TaskBoard = lazy(() => import('@inui/feature-tasks/web'));
const Whiteboard = lazy(() => import('@inui/feature-whiteboard/web'));

const SCREEN_LABELS: Record<Screen, string> = {
  markdown_view: 'Markdown表示',
  task_board: 'タスク',
  whiteboard: 'ホワイトボード',
};
const SOURCE_NOTES: Record<ScreenSource, string> = {
  intent: '',
  shortcut: '（よく使うものから）',
  suggestion: '（候補から）',
};
const NOTICE_TITLES: Record<Notice, string> = {
  unsupported_feature: 'この機能はまだ利用できません',
  unsupported_operation: 'この操作には対応していません',
  clarify: 'もう少し詳しく教えてください',
};
const NOTICE_MESSAGES: Record<Notice, string> = {
  unsupported_feature: 'Markdownの表示・タスクの確認・ホワイトボードをご利用いただけます。',
  unsupported_operation: 'PRのマージ、Issue・PRの作成やクローズ、予定の登録・削除は、この画面では行えません。',
  clarify: '文書・タスク・ホワイトボードのどれを扱いたいか、用件を添えて入力してください。',
};
// 判定できなかったとき（曖昧・対象外の機能）は、案内の下に開ける画面を候補として並べる（ADR-0015）。
// 1語の入力や英語・つづり違いはこの2つに分類されやすい。対象外の操作は、画面を開いても行えないため並べない。
const SUGGESTED_NOTICES: readonly Notice[] = ['clarify', 'unsupported_feature'];
type MenuItem = readonly [Screen | 'unsupported_feature', string];
const MENU: Record<'documents' | 'work', { label: string; items: readonly MenuItem[] }> = {
  documents: { label: '文書', items: [['markdown_view', 'Markdown表示'], ['whiteboard', 'ホワイトボード'], ['unsupported_feature', '文書検索']] },
  work: { label: '仕事', items: [['task_board', 'タスク'], ['unsupported_feature', '会議室予約']] },
};
// 会話の履歴は、画面の中では直近のやり取りだけを持ち、古いものから捨てる。以前のやり取りはDBから読み込む（ADR-0015）。
// やり取りは、入力と結果の組（よく使うもの・候補から開いた場合は結果だけ）で数え、DBから読み込む件数（40組）とそろえる。
const MAX_EXCHANGES = 40;
// この幅以下では、チャットを右側に並べず、右下のボタンから開くパネルにする（CSSのメディアクエリと同じ値）。
const NARROW = '(max-width: 960px)';
function isNarrow(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia(NARROW).matches;
}

/** 画面の読み込みに失敗しても、入力欄やメニューは残して案内する。 */
class ScreenBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  override render() {
    return this.state.failed
      ? <Feedback message="画面を読み込めませんでした。ページを再読み込みしてお試しください。" />
      : this.props.children;
  }
}
type View =
  | { kind: 'empty' }
  | { kind: 'notice'; intent: Notice; message: string }
  | { kind: 'screen'; screen: Screen; instance: number };
type ChatEntry =
  | { id: number; from: 'user'; text: string }
  | { id: number; from: 'inui'; kind: 'screen'; screen: Screen; source: ScreenSource }
  | { id: number; from: 'inui'; kind: 'notice'; intent: Notice; message: string }
  | { id: number; from: 'inui'; kind: 'error'; message: string; retry: string };
// 共用体の型ごとにidを除く（Omitを共用体へ直接使うと、共通の項目しか残らない）。
type WithoutId<Entry> = Entry extends unknown ? Omit<Entry, 'id'> : never;
type NewEntry = WithoutId<ChatEntry>;

/** 吹き出しを、やり取りの組で数えて直近のものだけ残す。組は結果（inuiの吹き出し）で数え、結果を待っている入力は数えない。 */
function keepRecent(entries: ChatEntry[]): ChatEntry[] {
  let replies = 0;
  for (let index = entries.length - 1; index >= 0; index--) {
    if (entries[index]?.from === 'inui' && ++replies > MAX_EXCHANGES) return entries.slice(index + 1);
  }
  return entries;
}

/** DBに残っていた1組を、会話の吹き出し（入力と結果）にする。 */
function historyEntries({ text, result }: HistoryItem): NewEntry[] {
  const reply: NewEntry = result.kind === 'screen'
    ? { from: 'inui', kind: 'screen', screen: result.screen, source: result.source }
    : { from: 'inui', kind: 'notice', intent: result.intent, message: result.message };
  return text === null ? [reply] : [{ from: 'user', text }, reply];
}

/** 吹き出しの形をしたアイコン。意味はボタンの文言で伝える。 */
function ChatIcon() {
  return <svg aria-hidden="true" width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v8a2.5 2.5 0 0 1-2.5 2.5H10l-4.5 4v-4h0A1.5 1.5 0 0 1 4 14.5z" />
    <path d="M8.5 8.5h7M8.5 11.5h4.5" />
  </svg>;
}

export function App() {
  const legacy = window.location.pathname.replace(/\/$/, '') === '/legacy';
  const [text, setText] = useState('');
  const [view, setView] = useState<View>({ kind: 'empty' });
  const [routing, setRouting] = useState(false);
  const [entries, setEntries] = useState<ChatEntry[]>([]);
  const [category, setCategory] = useState<keyof typeof MENU | null>(null);
  // チャットは右側に置き、畳める。狭い画面では右下のボタンから開くパネルにし、最初は閉じておく。
  const [sidebarOpen, setSidebarOpen] = useState(() => !isNarrow());
  // よく使う画面（ADR-0015）。読み込むまではnull。読み込めなければ、回数なしで決まった順に出す。
  const [usage, setUsage] = useState<ScreenUsage[] | null>(null);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  // チャットを開閉する操作の後に、入力欄か右下のボタンへフォーカスを移す（描画した後でないと移せないため）。
  const focusAfterToggle = useRef<'input' | 'toggle' | null>(null);
  const feedbackToggle = useRef<HTMLButtonElement>(null);
  const resultRegion = useRef<HTMLElement>(null);
  const instance = useRef(0);
  const entryId = useRef(0);
  // 読み込んだ履歴の世代。記録に付けて送る（読み込めていなければ記録しない）。
  const historyEpoch = useRef<string | null>(null);
  // 最初の履歴の読み込みが終わる（失敗を含む）まで、判定の送信とよく使うものの読み込みを待つ。読み込みより前に記録すると、
  // 読み込んだ履歴に同じやり取りが重なり、判定を送った時点の世代も決まらないため（ADR-0015）。読み込みには
  // fetchJsonの時間の上限（30秒）があるため、待ち続けることはない（時間切れなら、読み込めなかったときと同じく記録しない）。
  const historyLoaded = useRef<Promise<void>>(Promise.resolve());
  // 記録は呼んだ順に1つずつ送る（案内の記録より先に、その下の候補から開いた記録が保存されないようにする）。
  const recordQueue = useRef<Promise<void>>(Promise.resolve());
  // 画面を開いた記録を保存できた回数。保存できたら、よく使うものの回数を読み直す。
  const [savedScreens, setSavedScreens] = useState(0);
  const routeRequest = useLatestRequest();
  // 開いている画面に未保存の変更があるか（ホワイトボード）。画面を消す前に確認する。
  const unsaved = useRef(false);
  const reportUnsaved = useCallback((value: boolean) => { unsaved.current = value; }, []);
  // 業務画面を開いていないとき（自然言語UIのトップ）は、左側によく使うものを出す。
  const atTop = !legacy && view.kind === 'empty' && !routing;

  function confirmLeave(): boolean {
    if (!unsaved.current) return true;
    if (!window.confirm('保存していない変更があります。破棄して続けますか？')) return false;
    unsaved.current = false;
    return true;
  }

  useEffect(() => {
    if (view.kind !== 'empty') resultRegion.current?.focus();
  }, [view]);

  useEffect(() => {
    const target = focusAfterToggle.current;
    focusAfterToggle.current = null;
    if (target === 'input' && sidebarOpen) input.current?.focus();
    if (target === 'toggle' && !sidebarOpen) toggle.current?.focus();
  }, [sidebarOpen]);

  // 以前のやり取りを読み込み、この画面で増えたものの前に置く。読み込めなくても入力はできる。
  useEffect(() => {
    if (legacy) return;
    const controller = new AbortController();
    historyLoaded.current = (async () => {
      try {
        const history = parseHistory(await fetchJson('/api/history', { signal: controller.signal }));
        historyEpoch.current = history.epoch;
        const restored = history.items.flatMap(historyEntries).map((entry) => ({ ...entry, id: ++entryId.current }) as ChatEntry);
        setEntries((current) => keepRecent([...restored, ...current]));
      } catch { /* 履歴がなくても使える。 */ }
    })();
    return () => controller.abort();
  }, [legacy]);

  // トップに戻るたびと、画面を開いた記録を保存できたたびに、よく使う画面の順を読み直す（最初の履歴の読み込みの後に読む）。
  // biome-ignore lint/correctness/useExhaustiveDependencies: 記録を保存できたたびに読み直すため、保存できた回数を依存に含める。
  useEffect(() => {
    if (!atTop) return;
    const controller = new AbortController();
    void (async () => {
      try {
        await historyLoaded.current;
        setUsage(parseFrequent(await fetchJson('/api/history/frequent', { signal: controller.signal })));
      } catch {
        if (!controller.signal.aborted) setUsage((current) => current ?? SCREENS.map((screen) => ({ screen, count: null })));
      }
    })();
    return () => controller.abort();
  }, [atTop, savedScreens]);

  // チャットを開いたときと、やり取りが増えた・入れ替わったときは、新しいものが見えるよう履歴を最後までスクロールする
  // （吹き出しが上限に達した後は数が変わらないため、末尾の吹き出しも見る）。
  const logState = entries.length === 0 && !routing ? null : `${entries.length}:${entries.at(-1)?.id}:${routing}`;
  useEffect(() => {
    if (log.current && sidebarOpen && logState !== null) log.current.scrollTop = log.current.scrollHeight;
  }, [logState, sidebarOpen]);

  /**
   * やり取りをDBの履歴に、渡した世代（判定を送った時点・画面を開いた時点のもの）を付けて残す（ADR-0015）。世代がなければ
   * （履歴を読み込めていなければ）記録しない。呼んだ順に1つずつ送り、失敗しても次へ進む。残せなくても画面は使えるため、
   * 失敗は案内しない。その後に履歴が空に戻された場合（409）も案内せず、読み込み直すまで記録しない。
   */
  function record(epoch: string | null, body: { source: 'intent'; text: string; kind: 'screen' | 'notice'; target: string }
    | { source: 'shortcut' | 'suggestion'; target: Screen }) {
    if (epoch === null) return;
    recordQueue.current = recordQueue.current.then(async () => {
      try {
        await fetchJson('/api/history', { method: 'POST', body: { ...body, epoch } });
        // 案内は回数に入らないため、画面を開いた記録だけで読み直す。
        if (body.source !== 'intent' || body.kind === 'screen') setSavedScreens((count) => count + 1);
      } catch { /* 履歴がなくても使える。 */ }
    });
  }

  function addEntry(entry: NewEntry) {
    setEntries((current) => keepRecent([...current, { ...entry, id: ++entryId.current } as ChatEntry]));
  }

  function showScreen(screen: Screen) {
    routeRequest.cancel();
    setRouting(false);
    setView({ kind: 'screen', screen, instance: ++instance.current });
  }

  function showNotice(intent: Notice) {
    routeRequest.cancel();
    setRouting(false);
    setView({ kind: 'notice', intent, message: NOTICE_MESSAGES[intent] });
  }

  async function route(submitted: string) {
    if (!submitted || submitted.length > 2000 || routing || !confirmLeave()) return;
    const request = routeRequest.begin();
    addEntry({ from: 'user', text: submitted });
    setText('');
    setRouting(true);
    // 前に表示した画面は、新しい入力の結果と取り違えないよう、送信した時点で消す。
    setView({ kind: 'empty' });
    try {
      // 最初の履歴の読み込みを待ってから送り、送った時点の世代で記録する（送った後に空に戻されたら、記録は残らない）。
      await historyLoaded.current;
      if (!request.isCurrent()) return;
      const epoch = historyEpoch.current;
      const decision = parseDecision(await fetchJson('/api/intent', {
        method: 'POST', body: { text: submitted }, signal: request.signal,
      }));
      if (!request.isCurrent()) return;
      // 判定のAPIは保存しないため、結果を表示する画面が記録する（画面を通さない検証の判定を数えないため）。
      record(epoch, { source: 'intent', text: submitted, kind: decision.kind, target: decision.intent });
      if (decision.kind === 'screen') {
        addEntry({ from: 'inui', kind: 'screen', screen: decision.ui, source: 'intent' });
        showScreen(decision.ui);
        // 狭い画面では、パネルを閉じて業務画面を見せる。
        if (isNarrow()) setSidebarOpen(false);
      } else {
        addEntry({ from: 'inui', kind: 'notice', intent: decision.intent, message: decision.message });
      }
    } catch (error) {
      if (request.isCurrent()) addEntry({ from: 'inui', kind: 'error', message: errorMessage(error, '画面の表示'), retry: submitted });
    } finally {
      if (request.isCurrent()) setRouting(false);
    }
  }

  /** よく使うもの、または判定できなかったときの候補から画面を開く。記録に失敗しても画面は開く。 */
  function openScreenFrom(source: 'shortcut' | 'suggestion', screen: Screen) {
    if (routing || !confirmLeave()) return;
    addEntry({ from: 'inui', kind: 'screen', screen, source });
    showScreen(screen);
    if (isNarrow()) setSidebarOpen(false);
    record(historyEpoch.current, { source, target: screen });
  }

  function openSidebar() {
    focusAfterToggle.current = 'input';
    setSidebarOpen(true);
  }

  function closeSidebar() {
    focusAfterToggle.current = 'toggle';
    setSidebarOpen(false);
  }

  function closeFeedback() {
    setFeedbackOpen(false);
    feedbackToggle.current?.focus();
  }

  function resetMenu() {
    if (!confirmLeave()) return;
    routeRequest.cancel();
    setView({ kind: 'empty' });
    setCategory(null);
  }

  const lastEntry = entries.at(-1);
  // 候補は「よく使うもの」と同じ順に並べる（読み込めていない画面は既定の順で後ろに置く）。
  const suggestions = [...new Set([...(usage ?? []).map((item) => item.screen), ...SCREENS])];
  const conversation = <>
    {entries.length > 0 && <div className="chat-log" ref={log} role="log" aria-label="これまでのやり取り">
      <ol>
        {entries.map((entry) => <li key={entry.id} className={'chat-entry chat-' + entry.from}>
          {entry.from === 'user' && <p><span className="visually-hidden">あなた：</span>{entry.text}</p>}
          {entry.from === 'inui' && entry.kind === 'screen' && <p>
            「{SCREEN_LABELS[entry.screen]}」を開きました{SOURCE_NOTES[entry.source]}。
          </p>}
          {entry.from === 'inui' && entry.kind === 'notice' && <>
            <h3>{NOTICE_TITLES[entry.intent]}</h3>
            <p>{entry.message}</p>
            {entry === lastEntry && !routing && SUGGESTED_NOTICES.includes(entry.intent)
              && <fieldset className="chat-suggestions">
                <legend>次の画面から選ぶこともできます。</legend>
                <div className="chat-suggestion-list">
                  {suggestions.map((screen) => <button key={screen} className="button button-subtle" type="button"
                    onClick={() => openScreenFrom('suggestion', screen)}>{SCREEN_LABELS[screen]}</button>)}
                </div>
              </fieldset>}
          </>}
          {entry.from === 'inui' && entry.kind === 'error' && <div className="chat-error">
            <p>{entry.message}</p>
            {entry === lastEntry && !routing && <button className="button button-subtle" type="button"
              onClick={() => { void route(entry.retry); }}>もう一度試す</button>}
          </div>}
        </li>)}
        {routing && <li className="chat-entry chat-inui"><Loading message="入力を確認しています…" /></li>}
      </ol>
    </div>}
    <form className="intent-form" onSubmit={(event) => { event.preventDefault(); void route(text.trim()); }}>
      <label className="visually-hidden" htmlFor="intent-text">したいこと</label>
      <textarea id="intent-text" ref={input} rows={2} maxLength={2000} value={text}
        placeholder="例：自分のタスクを確認したい" onChange={(event) => setText(event.target.value)} />
      {/* 送信は小さなアイコンのボタンにし、名前（画面を開く）は読み上げ用に持たせる。 */}
      <button className="intent-submit" type="submit" disabled={!text.trim() || routing} title={routing ? '確認しています…' : '画面を開く'}>
        <span className="visually-hidden">{routing ? '確認しています…' : '画面を開く'}</span>
        <svg aria-hidden="true" viewBox="0 0 20 20" width="16" height="16" focusable="false">
          <path d="M10 16V4M4.5 9.5 10 4l5.5 5.5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
    </form>
  </>;

  const full = legacy ? view.kind === 'screen' : true;
  const screenName = view.kind === 'screen' ? view.screen : undefined;
  return <div className={'app-shell' + (full ? ' app-shell-full' : '') + (legacy ? '' : ' app-shell-chat' + (sidebarOpen ? ' sidebar-open' : ''))}>
    <a className="skip-link" href="#main-content">本文へ移動</a>
    <header className="site-header">
      <a className="wordmark" href="/" aria-label="inui ホーム">inui<span className="wordmark-dot">.</span></a>
      {legacy && <span className="header-caption">メニューから探す</span>}
      {legacy && view.kind === 'screen' && <button className="header-link" type="button" onClick={resetMenu}>← メニューに戻る</button>}
      {/* 自然言語UIには、ヘルプを置かない（トップのよく使うものが入口の例を兼ねる。ADR-0015）。 */}
      {legacy && <a className={'header-link' + (view.kind === 'screen' ? ' header-link-next' : '')} href="/">自然言語入力へ</a>}
      {/* 気づいたことは、どの画面からでもIssueとして送れる（ADR-0014）。 */}
      <button ref={feedbackToggle} className="header-link header-link-next" type="button" aria-expanded={feedbackOpen}
        aria-controls="feedback-panel" onClick={() => { if (feedbackOpen) closeFeedback(); else setFeedbackOpen(true); }}>
        フィードバック
      </button>
    </header>
    <FeedbackPanel open={feedbackOpen} screen={view.kind === 'screen' ? view.screen : null}
      screenLabel={view.kind === 'screen' ? SCREEN_LABELS[view.screen] : null} entry={legacy ? 'legacy' : 'intent'}
      onClose={closeFeedback} />

    <div className="workspace">
      <main id="main-content">
        {/* 入力欄の上には見出しや説明を出さない。見出しは読み上げ用にだけ置く。 */}
        {!legacy && <h1 className="visually-hidden">自然言語入力</h1>}
        {atTop && <section className="shortcuts" aria-labelledby="shortcuts-title">
          <h2 id="shortcuts-title">よく使うもの</h2>
          {usage === null ? <Loading message="読み込んでいます…" /> : <ul className="shortcut-list">
            {usage.map(({ screen, count }) => <li key={screen}>
              <button type="button" className="shortcut" onClick={() => openScreenFrom('shortcut', screen)}>
                <span className="shortcut-label">{SCREEN_LABELS[screen]}</span>
                {count !== null && <span className="shortcut-count">{count > 0 ? `直近30日で${count}回` : 'まだ使っていません'}</span>}
              </button>
            </li>)}
          </ul>}
        </section>}
        {!legacy && routing && view.kind === 'empty' && <div className="workspace-empty">
          <p>入力を確認しています…</p>
        </div>}

        {legacy && view.kind !== 'screen' && <section className="legacy-intro">
          <p className="eyebrow">MENU</p>
          <h1>メニューから探す</h1>
          <p className="intro-copy">分類を選び、使う画面を開きます。</p>
          {view.kind !== 'empty' && <button className="text-button" type="button" onClick={resetMenu}>← メニューに戻る</button>}
          {view.kind === 'empty' && <nav className="legacy-menu" aria-label="業務メニュー">
            {category === null
              ? (Object.keys(MENU) as (keyof typeof MENU)[]).map((key) =>
                <button type="button" key={key} onClick={() => setCategory(key)}>{MENU[key].label}<span aria-hidden="true">→</span></button>)
              : <>
                <button className="menu-back" type="button" onClick={() => setCategory(null)}>← 分類に戻る</button>
                {MENU[category].items.map(([target, label]) =>
                  <button type="button" key={label} onClick={() => target === 'unsupported_feature'
                    ? showNotice('unsupported_feature') : showScreen(target)}>
                    {label}<span aria-hidden="true">→</span>
                  </button>)}
              </>}
          </nav>}
        </section>}
        {legacy && view.kind === 'screen' && <h1 className="visually-hidden">メニューから探す</h1>}

        <section ref={resultRegion} className={'result-region' + (view.kind === 'screen' ? ' screen-full' : '')} tabIndex={-1}
          aria-label="用件に応じた画面" data-screen={screenName}>
          {legacy && view.kind === 'notice' && <div className="panel notice-panel">
            <span className="notice-symbol" aria-hidden="true">i</span>
            <h2>{NOTICE_TITLES[view.intent]}</h2>
            <p>{view.message}</p>
            <button type="button" className="button button-subtle" onClick={resetMenu}>メニューへ戻る</button>
          </div>}
          {view.kind === 'screen' && <ScreenBoundary key={view.instance}>
            <Suspense fallback={<Loading message="画面を読み込んでいます…" />}>
              {view.screen === 'markdown_view' && <MarkdownViewer />}
              {view.screen === 'task_board' && <TaskBoard />}
              {view.screen === 'whiteboard' && <Whiteboard onUnsavedChange={reportUnsaved} />}
            </Suspense>
          </ScreenBoundary>}
        </section>
      </main>

      {!legacy && sidebarOpen && <aside className="chat-sidebar" id="intent-panel" aria-labelledby="intent-panel-title"
        data-screen={screenName} onKeyDown={(event) => {
          // 右下から開くパネル（狭い画面）だけEscで閉じる。日本語入力の変換をEscで取り消したときは閉じない。
          if (event.key === 'Escape' && !event.nativeEvent.isComposing && isNarrow()) closeSidebar();
        }}>
        <div className="chat-panel-header">
          <h2 id="intent-panel-title">チャット</h2>
          <button className="chat-close" type="button" onClick={closeSidebar}>
            <span aria-hidden="true">×</span><span className="visually-hidden">チャットを畳む</span>
          </button>
        </div>
        {conversation}
      </aside>}
    </div>

    {/* 畳んだチャットを開くボタン。狭い画面では、開いたパネルを閉じるボタンも兼ねる。 */}
    {!legacy && <button ref={toggle} className="chat-toggle" type="button" aria-expanded={sidebarOpen} aria-controls="intent-panel"
      data-screen={screenName} onClick={() => { if (sidebarOpen) closeSidebar(); else openSidebar(); }}>
      <ChatIcon /><span className="visually-hidden">{sidebarOpen ? 'チャットを閉じる' : 'チャットを開く'}</span>
    </button>}
  </div>;
}
