import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import type { Root } from 'react-dom/client';
import type { LocalTask } from '@inui/feature-tasks/client';

/** APIだけをモックするDOM操作テスト。実ブラウザやNLIの精度測定ではない。 */
test('PoCの利用経路をJSDOMで操作する（実ブラウザではない）', { concurrency: false }, async (suite) => {
  const dom = new JSDOM('<!doctype html><html lang="ja"><body></body></html>', {
    url: 'http://localhost/', pretendToBeVisual: true,
  });
  const replacements: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    HTMLSelectElement: dom.window.HTMLSelectElement,
    Node: dom.window.Node,
    Element: dom.window.Element,
    DocumentFragment: dom.window.DocumentFragment,
    HTMLTemplateElement: dom.window.HTMLTemplateElement,
    NodeFilter: dom.window.NodeFilter,
    NamedNodeMap: dom.window.NamedNodeMap,
    HTMLFormElement: dom.window.HTMLFormElement,
    DOMParser: dom.window.DOMParser,
    File: dom.window.File,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: globalThis.fetch,
  };
  const descriptors = new Map(Object.keys(replacements).map((key) =>
    [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const));
  let activeRoot: Root | undefined;
  let act: typeof import('react')['act'] | undefined;
  try {
    for (const [key, value] of Object.entries(replacements)) {
      Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    }
    // ReactDOMのDOM対応判定は、上記のグローバルを設定した後で初期化する。
    const react = await import('react');
    act = react.act;
    const { createRoot } = await import('react-dom/client');
    const { App } = await import('../../src/web/App.tsx');
    const document = dom.window.document;
    const response = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    const visibleText = (element: Element) => {
      const copy = element.cloneNode(true) as Element;
      copy.querySelectorAll('[aria-hidden="true"]').forEach((node) => { node.remove(); });
      return (copy.textContent ?? '').replace(/\s+/g, ' ').trim();
    };
    const button = (name: string) => {
      const result = [...document.querySelectorAll('button')].find((node) => visibleText(node) === name);
      assert.ok(result, 'ボタンが見つかりません: ' + name);
      return result;
    };
    const field = (name: string) => {
      const label = [...document.querySelectorAll('label')].find((node) => visibleText(node).startsWith(name));
      assert.ok(label, 'ラベルが見つかりません: ' + name);
      const result = label.htmlFor ? document.getElementById(label.htmlFor) : label.querySelector('input');
      assert.ok(result instanceof dom.window.HTMLInputElement
        || result instanceof dom.window.HTMLTextAreaElement || result instanceof dom.window.HTMLSelectElement);
      return result;
    };
    const change = async (name: string, value: string) => {
      const control = field(name);
      const prototype = control instanceof dom.window.HTMLTextAreaElement ? dom.window.HTMLTextAreaElement.prototype
        : control instanceof dom.window.HTMLSelectElement ? dom.window.HTMLSelectElement.prototype : dom.window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
      assert.ok(setter);
      await react.act(async () => {
        setter.call(control, value);
        control.dispatchEvent(new dom.window.Event(control instanceof dom.window.HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
      });
    };
    const click = async (name: string) => {
      const target = button(name);
      assert.equal(target.disabled, false, 'ボタンが無効です: ' + name);
      await react.act(async () => target.click());
    };
    const heading = (name: string) => [...document.querySelectorAll('h1,h2,h3,h4')].some((node) => visibleText(node) === name);
    const waitFor = async (condition: () => boolean, message: string) => {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (condition()) return;
        await react.act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
      }
      assert.ok(condition(), message + '\n表示: ' + document.body.textContent);
    };
    // 自然言語UIが読み込む履歴のAPI（ADR-0015）。テストごとに、以前のやり取り・よく使う画面の順を変えられる。
    const HISTORY_EPOCH = '0123456789abcdef'.repeat(2);
    interface HistoryFixture {
      entries?: unknown[];
      /** 履歴の世代。nullなら、履歴を読み込めない（サーバーが失敗を返す）。 */
      epoch?: string | null;
      /** よく使う画面の順。関数なら、読み込むたびに呼ぶ。 */
      screens?: { screen: string; count: number }[] | (() => { screen: string; count: number }[]);
      /** 画面が記録したやり取り（送った本文）。 */
      recorded?: unknown[];
      /** 履歴の読み込みの応答を、このPromiseが解決するまで返さない。 */
      loading?: Promise<void>;
      /** 記録ごとに呼び、返したPromiseが解決するまで記録の応答を返さない。 */
      saving?: (body: unknown) => Promise<void> | undefined;
      /** よく使う画面を読み込んだ回数。 */
      frequentReads?: number;
    }
    const withApp = async (pathname: string, fetchImpl: typeof fetch, work: () => Promise<void>, history: HistoryFixture = {}) => {
      dom.window.history.replaceState(null, '', pathname);
      const withHistory: typeof fetch = async (input, options) => {
        const url = new URL(String(input), 'http://localhost');
        if (url.pathname === '/api/history' && options?.method === 'POST') {
          const body: unknown = JSON.parse(String(options.body));
          history.recorded?.push(body);
          await history.saving?.(body);
          return response({ recorded: true }, 201);
        }
        if (url.pathname === '/api/history') {
          await history.loading;
          if (history.epoch === null) return response({ error: { code: 'internal_error' } }, 500);
          return response({ entries: history.entries ?? [], epoch: history.epoch ?? HISTORY_EPOCH });
        }
        if (url.pathname === '/api/history/frequent') {
          history.frequentReads = (history.frequentReads ?? 0) + 1;
          const screens = typeof history.screens === 'function' ? history.screens() : history.screens;
          return response({ screens: screens ?? ['markdown_view', 'task_board', 'whiteboard'].map((screen) => ({ screen, count: 0 })) });
        }
        return fetchImpl(input, options);
      };
      Object.defineProperty(globalThis, 'fetch', { configurable: true, writable: true, value: withHistory });
      const container = document.createElement('div');
      document.body.replaceChildren(container);
      activeRoot = createRoot(container);
      try {
        await react.act(async () => activeRoot?.render(react.createElement(App)));
        await work();
      } finally {
        await react.act(async () => activeRoot?.unmount());
        activeRoot = undefined;
        container.remove();
      }
    };

    await suite.test('自然文からタスク画面を開き、追加を1回だけ送って一覧を読み直し、GitHub等の連携先は読まない', async () => {
      const tasks: LocalTask[] = [];
      let addCalls = 0;
      let resolveAdd: ((value: Response) => void) | undefined;
      const fetchImpl: typeof fetch = async (input, options) => {
        const url = new URL(String(input), 'http://localhost');
        if (url.pathname === '/api/intent') {
          assert.equal(options?.method, 'POST');
          return response({ kind: 'screen', intent: 'task_board', ui: 'task_board' });
        }
        if (url.pathname === '/api/tasks/local' && options?.method === 'POST') {
          addCalls++;
          const { title } = JSON.parse(String(options.body)) as { title: string };
          const task: LocalTask = { id: '00000000-0000-4000-8000-00000000000' + addCalls, title, status: 'todo', done: false, createdAt: '2026-11-16T00:00:00.000Z' };
          return await new Promise<Response>((resolve) => {
            resolveAdd = (value) => { tasks.push(task); resolve(value); };
          }).then(() => response({ task }, 201));
        }
        if (url.pathname === '/api/tasks/local') return response({ tasks });
        if (url.pathname.startsWith('/api/tasks/local/') && options?.method === 'PATCH') {
          const task = tasks.find((item) => url.pathname.endsWith(item.id));
          assert.ok(task);
          task.status = (JSON.parse(String(options.body)) as { status: LocalTask['status'] }).status;
          task.done = task.status === 'done';
          return response({ task });
        }
        throw new Error('想定外のAPI: ' + url.pathname);
      };
      await withApp('/', fetchImpl, async () => {
        assert.equal(document.querySelector('nav[aria-label="業務メニュー"]'), null);
        await change('したいこと', 'やることをメモしておきたい');
        await click('画面を開く');
        await waitFor(() => heading('自分のタスク') && document.body.textContent?.includes('タスクはまだありません') === true,
          'タスク画面が開きませんでした。');
        // GitHub・Backlogの欄は出さない（連携は削除した）。
        assert.equal(document.body.textContent?.includes('GitHub'), false);
        assert.equal(document.body.textContent?.includes('Backlog'), false);
        await change('追加するタスク', 'ADRの下書きを書く');
        const form = field('追加するタスク').closest('form');
        assert.ok(form);
        await react.act(async () => {
          form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
          form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
        });
        assert.equal(addCalls, 1);
        assert.ok(resolveAdd);
        await react.act(async () => resolveAdd?.(new Response()));
        await waitFor(() => document.body.textContent?.includes('ADRの下書きを書く') === true && field('追加するタスク').value === '',
          '追加したタスクが表示されませんでした。');
        // 表示の切り替えはなく、追加したタスクは看板のTo doの列に並ぶ。完了は列を移して行う。
        assert.equal([...document.querySelectorAll('button')].some((node) => visibleText(node) === 'Todo'), false);
        const column = (label: string) => document.querySelector(`section[aria-label^="${label}（"]`);
        assert.match(column('To do')?.textContent ?? '', /ADRの下書きを書く/);
        for (const label of ['Doing', 'Done']) {
          const move = [...document.querySelectorAll('button')].find((node) => node.getAttribute('aria-label') === `「ADRの下書きを書く」を${label}へ移動`);
          assert.ok(move);
          await react.act(async () => move.click());
          await waitFor(() => /ADRの下書きを書く/.test(column(label)?.textContent ?? ''), `${label}の列へ移せませんでした。`);
        }
        assert.equal(addCalls, 1);
      });
    });

    await suite.test('タスクを看板で表示し、移動ボタンとドラッグで列を移す', async () => {
      const tasks: LocalTask[] = [
        { id: '00000000-0000-4000-8000-0000000000a1', title: '設計を書く', status: 'todo', done: false, createdAt: '2026-11-16T00:00:00.000Z' },
        { id: '00000000-0000-4000-8000-0000000000a2', title: 'レビューする', status: 'doing', done: false, createdAt: '2026-11-16T00:00:01.000Z' },
      ];
      const patches: unknown[] = [];
      const fetchImpl: typeof fetch = async (input, options) => {
        const url = new URL(String(input), 'http://localhost');
        if (url.pathname === '/api/tasks/local') return response({ tasks });
        if (url.pathname.startsWith('/api/tasks/local/') && options?.method === 'PATCH') {
          const body = JSON.parse(String(options.body)) as { status: LocalTask['status'] };
          patches.push(body);
          const task = tasks.find((item) => url.pathname.endsWith(item.id));
          assert.ok(task);
          task.status = body.status;
          task.done = body.status === 'done';
          return response({ task });
        }
        throw new Error('想定外のAPI: ' + url.pathname);
      };
      const column = (label: string) => document.querySelector(`section[aria-label^="${label}（"]`);
      await withApp('/legacy', fetchImpl, async () => {
        await click('仕事');
        await click('タスク');
        await waitFor(() => document.body.textContent?.includes('設計を書く') === true, 'タスクを表示しませんでした。');
        assert.match(column('To do')?.textContent ?? '', /設計を書く/);
        assert.match(column('Doing')?.textContent ?? '', /レビューする/);
        const move = [...document.querySelectorAll('button')].find((node) => node.getAttribute('aria-label') === '「設計を書く」をDoingへ移動');
        assert.ok(move);
        await react.act(async () => move.click());
        await waitFor(() => /設計を書く/.test(column('Doing')?.textContent ?? ''), '移動ボタンで列を移せませんでした。');
        // ドラッグ＆ドロップは、JSDOMにDataTransferがないため、データを持つdropイベントで再現する。
        const card = [...(column('Doing')?.querySelectorAll('li') ?? [])].find((node) => node.textContent?.includes('レビューする'));
        const done = column('Done');
        assert.ok(card && done);
        assert.equal(card.getAttribute('draggable'), 'true');
        const dataTransfer = { data: '', setData(_type: string, value: string) { this.data = value; }, getData() { return this.data; } };
        await react.act(async () => {
          const start = new dom.window.Event('dragstart', { bubbles: true });
          Object.defineProperty(start, 'dataTransfer', { value: dataTransfer });
          card.dispatchEvent(start);
          const drop = new dom.window.Event('drop', { bubbles: true, cancelable: true });
          Object.defineProperty(drop, 'dataTransfer', { value: dataTransfer });
          done.dispatchEvent(drop);
        });
        await waitFor(() => /レビューする/.test(column('Done')?.textContent ?? ''), 'ドラッグで列を移せませんでした。');
        assert.deepEqual(patches, [{ status: 'doing' }, { status: 'done' }]);
      });
    });

    await suite.test('旧形式のメニューからMarkdown表示を開き、選んだファイルを送信せずに無害化して表示する', async () => {
      const requests: string[] = [];
      const fetchImpl: typeof fetch = async (input) => {
        requests.push(String(input));
        throw new Error('Markdown表示ではAPIを呼びません');
      };
      await withApp('/legacy', fetchImpl, async () => {
        await click('文書');
        await click('Markdown表示');
        await waitFor(() => heading('Markdownを読む'), 'Markdown表示が開きませんでした。');
        const input = document.querySelector<HTMLInputElement>('input[type="file"]');
        assert.ok(input);
        const select = async (file: File) => {
          Object.defineProperty(input, 'files', { configurable: true, value: [file] });
          await react.act(async () => { input.dispatchEvent(new dom.window.Event('change', { bubbles: true })); });
        };
        await select(new dom.window.File(['plain'], 'memo.txt', { type: 'text/plain' }));
        await waitFor(() => document.body.textContent?.includes('Markdownファイル（.md・.markdown）を選んでください') === true,
          '拡張子の誤りを案内しませんでした。');
        const source = '# 設計の記録\n\n## 背景\n\n<script>window.injected = true</script>\n\n| 案 | 費用 |\n| --- | --- |\n| A | なし |\n';
        await select(new dom.window.File([source], 'adr.md', { type: 'text/markdown' }));
        await waitFor(() => document.querySelector('article h1')?.textContent === '設計の記録', 'Markdownが表示されませんでした。');
        const toc = document.querySelector('nav[aria-label="目次"]');
        assert.deepEqual([...(toc?.querySelectorAll('a') ?? [])].map((link) => [link.textContent, link.getAttribute('href')]),
          [['設計の記録', '#md-h-1'], ['背景', '#md-h-2']]);
        assert.equal(document.querySelector('article script'), null);
        assert.equal(document.querySelectorAll('article td').length, 2);
        assert.match(document.body.textContent ?? '', /表示中: adr\.md/);
        assert.equal(document.querySelector('.markdown-layout-single'), null);
        // 見出しのない文書は目次を出さず、本文を1列で表示する。
        await select(new dom.window.File(['見出しのないメモです。\n'], 'memo.md', { type: 'text/markdown' }));
        await waitFor(() => /表示中: memo\.md/.test(document.body.textContent ?? ''), '見出しのない文書が表示されませんでした。');
        assert.equal(document.querySelector('nav[aria-label="目次"]'), null);
        assert.ok(document.querySelector('.markdown-layout.markdown-layout-single'));
        // 本文が同じ文書を読み込み直しても、前の文書の図を残さないよう記事を作り直す。
        const before = document.querySelector('article');
        await select(new dom.window.File(['見出しのないメモです。\n'], 'memo-copy.md', { type: 'text/markdown' }));
        await waitFor(() => /表示中: memo-copy\.md/.test(document.body.textContent ?? ''), '同じ本文の文書が表示されませんでした。');
        assert.ok(document.querySelector('article'));
        assert.notEqual(document.querySelector('article'), before);
        assert.deepEqual(requests, []);
      });
    });

    await suite.test('旧形式のメニューからホワイトボードを開き、作成・描画・保存を1件ずつ行う（Excalidrawはスタブ）', async () => {
      const boards: { id: string; name: string; updatedAt: string }[] = [];
      const saved: unknown[] = [];
      const fetchImpl: typeof fetch = async (input, options) => {
        const url = new URL(String(input), 'http://localhost');
        if (url.pathname === '/api/whiteboards' && options?.method === 'POST') {
          const { name } = JSON.parse(String(options.body)) as { name: string };
          const board = { id: '00000000-0000-4000-8000-0000000000b1', name, updatedAt: '2026-11-17T00:00:00.000Z' };
          boards.push(board);
          return response({ board }, 201);
        }
        if (url.pathname === '/api/whiteboards') return response({ boards });
        if (url.pathname === '/api/whiteboards/00000000-0000-4000-8000-0000000000b1') {
          const board = boards[0];
          assert.ok(board);
          if (options?.method === 'PATCH') {
            saved.push(JSON.parse(String(options.body)));
            return response({ board });
          }
          return response({ board: { ...board, scene: { elements: [], files: {}, appState: {} } } });
        }
        throw new Error('想定外のAPI: ' + url.pathname);
      };
      await withApp('/legacy', fetchImpl, async () => {
        await click('文書');
        await click('ホワイトボード');
        await waitFor(() => heading('ホワイトボード') && document.body.textContent?.includes('ボードはまだありません') === true,
          'ホワイトボードが開きませんでした。');
        // JSDOMはCSSを読み込まないため、ExcalidrawのCSSの読み込み完了を再現する。
        const link = document.querySelector<HTMLLinkElement>('link[href="/excalidraw/index.css"]');
        assert.ok(link);
        assert.equal(window.EXCALIDRAW_ASSET_PATH, '/excalidraw/');
        await react.act(async () => { link.dispatchEvent(new dom.window.Event('load')); });
        await change('新しいボードの名前', '設計のラフ');
        await click('作成');
        await waitFor(() => document.querySelector('[data-testid="excalidraw-stub"]') !== null, 'ボードが開きませんでした。');
        assert.match(document.body.textContent ?? '', /保存済み/);
        // 開いた直後からドラッグで描けるよう、ペンが選ばれている。
        assert.equal(window.inuiTestActiveTool, 'freedraw');
        await react.act(async () => { window.dispatchEvent(new dom.window.Event('inui-test-draw')); });
        await waitFor(() => document.body.textContent?.includes('未保存の変更があります') === true, '未保存の変更を表示しませんでした。');
        assert.deepEqual(saved, []);
        // 未保存の変更があるときは、画面を閉じる前に確認し、キャンセルすれば残す。
        const confirms: string[] = [];
        dom.window.confirm = (message?: string) => { confirms.push(String(message)); return false; };
        await click('← メニューに戻る');
        assert.equal(confirms.length, 1);
        assert.match(confirms[0] ?? '', /保存していない変更があります/);
        assert.ok(document.querySelector('[data-testid="excalidraw-stub"]'));
        await click('保存');
        await waitFor(() => document.body.textContent?.includes('保存しました') === true, '保存できませんでした。');
        assert.equal(saved.length, 1);
        const body = saved[0] as unknown as { name: string; scene: { elements: { type: string }[]; appState: unknown } };
        assert.equal(body.name, '設計のラフ');
        assert.deepEqual(body.scene.elements.map((element) => element.type), ['freedraw']);
        assert.deepEqual(body.scene.appState, { viewBackgroundColor: '#ffffff' });
        assert.match(document.body.textContent ?? '', /保存済み/);
        // 保存した後は確認なしでメニューへ戻れる。
        await click('← メニューに戻る');
        assert.equal(confirms.length, 1);
        await waitFor(() => button('文書') !== undefined, 'メニューへ戻れませんでした。');
      });
    });

    await suite.test('ホワイトボードの未保存は背景色と名前も含めて判定し、表示の変更では消さず、読み込み中の変更は確認し直す', async () => {
      const ids = { a: '00000000-0000-4000-8000-0000000000a1', b: '00000000-0000-4000-8000-0000000000a2' };
      const boards = [
        { id: ids.a, name: 'ボードA', updatedAt: '2026-11-18T00:00:00.000Z' },
        { id: ids.b, name: 'ボードB', updatedAt: '2026-11-17T00:00:00.000Z' },
      ];
      const saved: { name: string; scene: { appState: unknown } }[] = [];
      const pendingB: ((value: Response) => void)[] = [];
      const fetchImpl: typeof fetch = async (input, options) => {
        const url = new URL(String(input), 'http://localhost');
        if (url.pathname === '/api/whiteboards') return response({ boards });
        const board = boards.find((item) => url.pathname === '/api/whiteboards/' + item.id);
        if (!board) throw new Error('想定外のAPI: ' + url.pathname);
        if (options?.method === 'PATCH') {
          saved.push(JSON.parse(String(options.body)));
          return response({ board });
        }
        const body = { board: { ...board, scene: { elements: [], files: {}, appState: {} } } };
        if (board.id === ids.b) return await new Promise<Response>((resolve) => { pendingB.push(resolve); }).then(() => response(body));
        return response(body);
      };
      const answers: boolean[] = [];
      const confirms: string[] = [];
      dom.window.confirm = (message?: string) => { confirms.push(String(message)); return answers.shift() ?? false; };
      const state = () => document.querySelector('.whiteboard-state')?.textContent;
      const emit = (name: string) => react.act(async () => { window.dispatchEvent(new dom.window.Event(name)); });
      await withApp('/legacy', fetchImpl, async () => {
        await click('文書');
        await click('ホワイトボード');
        await waitFor(() => document.querySelector('link[href="/excalidraw/index.css"]') !== null && button('ボードA') !== undefined,
          'ボードの一覧が表示されませんでした。');
        await react.act(async () => { document.querySelector('link[href="/excalidraw/index.css"]')?.dispatchEvent(new dom.window.Event('load')); });
        await click('ボードA');
        await waitFor(() => state() === '保存済み', 'ボードAが開きませんでした。');
        // 開いているボードは選び直せない（選び直すと保存に使う参照が失われるため）。
        assert.equal(button('ボードA').disabled, true);
        // 背景色だけの変更も未保存として扱い、保存する。
        await emit('inui-test-background');
        assert.equal(state(), '未保存の変更があります');
        await click('保存');
        await waitFor(() => state() === '保存済み', '保存できませんでした。');
        assert.deepEqual(saved.at(-1)?.scene.appState, { viewBackgroundColor: '#fff3bf' });
        // 名前の変更は、ズーム等の表示の変更が通知されても未保存のまま残す。
        await change('ボードの名前', 'ボードA（改）');
        assert.equal(state(), '未保存の変更があります');
        await emit('inui-test-view');
        assert.equal(state(), '未保存の変更があります');
        await click('保存');
        await waitFor(() => state() === '保存済み', '名前を保存できませんでした。');
        assert.equal(saved.at(-1)?.name, 'ボードA（改）');
        await emit('inui-test-view');
        assert.equal(state(), '保存済み');
        // 読み込みを待つ間に描いた変更は、確認し直して、取りやめれば今のボードに残す。
        await click('ボードB');
        assert.equal(confirms.length, 0);
        await emit('inui-test-draw');
        await react.act(async () => pendingB.shift()?.(new Response()));
        await waitFor(() => confirms.length === 1, '読み込み中の変更を確認しませんでした。');
        assert.match(confirms[0] ?? '', /読み込みの間に変更がありました/);
        assert.equal(state(), '未保存の変更があります');
        assert.equal(button('ボードA').disabled, true);
        // 開く前の確認で破棄を選べば、読み込み中に変更がない限り切り替える。
        answers.push(true);
        await click('ボードB');
        await react.act(async () => pendingB.shift()?.(new Response()));
        await waitFor(() => button('ボードB').disabled, 'ボードBへ切り替えませんでした。');
        assert.equal(confirms.length, 2);
        assert.match(confirms[1] ?? '', /保存していない変更があります/);
        assert.equal(state(), '保存済み');
      });
    });

    await suite.test('ホワイトボードの作成・保存・削除を待つ間に別のボードへ切り替わっても、表示中のボードの変更を失わない', async () => {
      const ids = { a: '00000000-0000-4000-8000-0000000000c1', b: '00000000-0000-4000-8000-0000000000c2', c: '00000000-0000-4000-8000-0000000000c3' };
      let boards = [
        { id: ids.a, name: 'ボードA', updatedAt: '2026-11-18T00:00:00.000Z' },
        { id: ids.b, name: 'ボードB', updatedAt: '2026-11-17T00:00:00.000Z' },
      ];
      const pending: Record<string, ((value: Response) => void) | undefined> = {};
      const wait = (key: string, body: () => unknown) =>
        new Promise<Response>((resolve) => { pending[key] = resolve; }).then(() => response(body()));
      const fetchImpl: typeof fetch = async (input, options) => {
        const url = new URL(String(input), 'http://localhost');
        if (url.pathname === '/api/whiteboards' && options?.method === 'POST') {
          return wait('create', () => {
            const board = { id: ids.c, name: 'ボードC', updatedAt: '2026-11-18T01:00:00.000Z' };
            boards = [board, ...boards];
            return { board };
          });
        }
        if (url.pathname === '/api/whiteboards') return response({ boards });
        const id = url.pathname.replace('/api/whiteboards/', '');
        if (options?.method === 'DELETE') return wait('delete', () => { boards = boards.filter((item) => item.id !== id); return { deleted: true }; });
        const board = boards.find((item) => item.id === id);
        if (!board) throw new Error('想定外のAPI: ' + url.pathname);
        const body = () => ({ board: { ...board, scene: { elements: [], files: {}, appState: {} } } });
        return id === ids.b ? wait('b', body) : response(body());
      };
      const answers: boolean[] = [];
      const confirms: string[] = [];
      dom.window.confirm = (message?: string) => { confirms.push(String(message)); return answers.shift() ?? false; };
      const state = () => document.querySelector('.whiteboard-state')?.textContent;
      const release = (key: string) => react.act(async () => { pending[key]?.(new Response()); delete pending[key]; });
      await withApp('/legacy', fetchImpl, async () => {
        await click('文書');
        await click('ホワイトボード');
        await waitFor(() => document.querySelector('link[href="/excalidraw/index.css"]') !== null && button('ボードA') !== undefined,
          'ボードの一覧が表示されませんでした。');
        await react.act(async () => { document.querySelector('link[href="/excalidraw/index.css"]')?.dispatchEvent(new dom.window.Event('load')); });
        await click('ボードA');
        await waitFor(() => state() === '保存済み', 'ボードAが開きませんでした。');
        // ボードBの読み込み中は保存できない（完了がBの保存状態を書き換えないように）。
        await click('ボードB');
        assert.equal(button('保存').disabled, true);
        // 読み込み中にボードAを削除しても、先に開いたボードBは閉じない。
        answers.push(true);
        await react.act(async () => button('削除').click());
        await release('b');
        await waitFor(() => button('ボードB').disabled, 'ボードBへ切り替えませんでした。');
        await release('delete');
        await waitFor(() => !document.body.textContent?.includes('ボードA'), 'ボードAが一覧から消えませんでした。');
        assert.ok(document.querySelector('[data-testid="excalidraw-stub"]'));
        assert.equal(state(), '保存済み');
        // 作成を待つ間にボードBへ描いた変更は、新しいボードへ切り替える前に確認し直す。
        await change('新しいボードの名前', 'ボードC');
        await click('作成');
        await react.act(async () => { window.dispatchEvent(new dom.window.Event('inui-test-draw')); });
        await release('create');
        await waitFor(() => confirms.length === 2, '作成中の変更を確認しませんでした。');
        assert.match(confirms[1] ?? '', /読み込みの間に変更がありました/);
        assert.equal(button('ボードB').disabled, true);
        assert.equal(state(), '未保存の変更があります');
      });
    });

    await suite.test('読み込み中のボードを削除したら、そのボードの読み込みを取りやめて開かない', async () => {
      const ids = { a: '00000000-0000-4000-8000-0000000000d1', b: '00000000-0000-4000-8000-0000000000d2' };
      let boards = [
        { id: ids.a, name: 'ボードA', updatedAt: '2026-11-18T00:00:00.000Z' },
        { id: ids.b, name: 'ボードB', updatedAt: '2026-11-17T00:00:00.000Z' },
      ];
      let releaseB: (() => void) | undefined;
      const fetchImpl: typeof fetch = async (input, options) => {
        const url = new URL(String(input), 'http://localhost');
        if (url.pathname === '/api/whiteboards') return response({ boards });
        const id = url.pathname.replace('/api/whiteboards/', '');
        if (options?.method === 'DELETE') {
          boards = boards.filter((item) => item.id !== id);
          return response({ deleted: true });
        }
        const board = { id, name: id === ids.a ? 'ボードA' : 'ボードB', updatedAt: '2026-11-18T00:00:00.000Z',
          scene: { elements: [], files: {}, appState: {} } };
        if (id === ids.b) await new Promise<void>((resolve) => { releaseB = resolve; });
        return response({ board });
      };
      dom.window.confirm = () => true;
      const state = () => document.querySelector('.whiteboard-state')?.textContent;
      await withApp('/legacy', fetchImpl, async () => {
        await click('文書');
        await click('ホワイトボード');
        await waitFor(() => document.querySelector('link[href="/excalidraw/index.css"]') !== null && button('ボードB') !== undefined,
          'ボードの一覧が表示されませんでした。');
        await react.act(async () => { document.querySelector('link[href="/excalidraw/index.css"]')?.dispatchEvent(new dom.window.Event('load')); });
        await click('ボードA');
        await waitFor(() => state() === '保存済み', 'ボードAが開きませんでした。');
        await click('ボードB');
        assert.match(document.body.textContent ?? '', /ボードを開いています/);
        const removeB = [...document.querySelectorAll('button')].find((node) => node.getAttribute('aria-label') === '「ボードB」を削除');
        assert.ok(removeB);
        await react.act(async () => removeB.click());
        await waitFor(() => !document.body.textContent?.includes('ボードB'), 'ボードBが一覧から消えませんでした。');
        assert.doesNotMatch(document.body.textContent ?? '', /ボードを開いています/);
        // 削除の後に読み込みの応答が届いても、削除したボードは開かない。
        await react.act(async () => { releaseB?.(); });
        await react.act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
        assert.equal(button('ボードA').disabled, true);
        assert.equal(state(), '保存済み');
      });
    });

    await suite.test('右側のチャットで以前のやり取りを続け、トップのよく使うものから画面を開き、送り直すと前の画面を消す', async () => {
      const pending: ((value: Response) => void)[] = [];
      let calls = 0;
      const fetchImpl: typeof fetch = async (input) => {
        const url = new URL(String(input), 'http://localhost');
        if (url.pathname === '/api/tasks/local') return response({ tasks: [] });
        if (url.pathname !== '/api/intent') throw new Error('想定外のAPI: ' + url.pathname);
        calls++;
        if (calls === 1) return response({ kind: 'notice', intent: 'clarify', message: '目的を特定できませんでした。' });
        return await new Promise<Response>((resolve) => { pending.push(resolve); });
      };
      const history: HistoryFixture = {
        entries: [
          { id: 1, createdAt: '2026-12-15T00:00:00.000Z', text: '自分のタスクを確認したい', kind: 'screen', target: 'task_board', source: 'intent' },
          { id: 2, createdAt: '2026-12-15T00:01:00.000Z', text: null, kind: 'screen', target: 'whiteboard', source: 'shortcut' },
        ],
        screens: [{ screen: 'whiteboard', count: 3 }, { screen: 'task_board', count: 1 }, { screen: 'markdown_view', count: 0 }],
        recorded: [],
      };
      const toggle = () => document.querySelector<HTMLButtonElement>('.chat-toggle');
      const entries = () => [...document.querySelectorAll('.chat-entry')].map(visibleText);
      const shortcuts = () => [...document.querySelectorAll('.shortcut')].map(visibleText);
      const shortcut = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('.shortcut')]
        .find((node) => node.querySelector('.shortcut-label')?.textContent === label);
      await withApp('/', fetchImpl, async () => {
        // 入力欄の上に見出しや説明、ページの下にフッターは出さない。見出しは読み上げ用だけ。
        assert.equal(heading('自然言語入力'), true);
        assert.equal(document.querySelector('h1')?.classList.contains('visually-hidden'), true);
        assert.equal(document.body.textContent?.includes('YOUR INTENT'), false);
        assert.equal(document.body.textContent?.includes('したいことから、画面へ'), false);
        // 入力欄の下に、入力の方法の説明（キーボードでも、音声入力でも）は出さない。
        assert.equal(document.body.textContent?.includes('音声入力でも'), false);
        assert.equal(document.querySelector('footer'), null);
        // ヘルプは置かない（トップのよく使うものが入口の例を兼ねる）。
        assert.equal([...document.querySelectorAll('button')].some((node) => visibleText(node) === 'ヘルプ'), false);
        // チャットは右側に開いた状態で始め、以前のやり取りを読み込む。
        assert.ok(document.querySelector('aside#intent-panel'));
        assert.equal(toggle()?.getAttribute('aria-expanded'), 'true');
        await waitFor(() => entries().length === 3, '以前のやり取りを読み込みませんでした。');
        assert.deepEqual(entries(), ['あなた：自分のタスクを確認したい', '「タスク」を開きました。', '「ホワイトボード」を開きました（よく使うものから）。']);
        // トップには、よく使う画面を開いた回数の順に出す。
        await waitFor(() => shortcuts().length === 3, 'よく使うものを表示しませんでした。');
        assert.equal(heading('よく使うもの'), true);
        assert.deepEqual(shortcuts(), ['ホワイトボード直近30日で3回', 'タスク直近30日で1回', 'Markdown表示まだ使っていません']);
        // よく使うものからは、判定を通さずに画面を開き、開いたことを記録する。
        const task = shortcut('タスク');
        assert.ok(task);
        await react.act(async () => task.click());
        await waitFor(() => heading('自分のタスク'), 'よく使うものからタスク画面を開きませんでした。');
        // 読み込んだときの世代を付けて記録する（空に戻された後に届いた記録を、サーバーが受け付けないため）。
        assert.deepEqual(history.recorded, [{ source: 'shortcut', target: 'task_board', epoch: HISTORY_EPOCH }]);
        assert.equal(calls, 0);
        assert.equal(heading('よく使うもの'), false);
        assert.equal(entries().at(-1), '「タスク」を開きました（よく使うものから）。');
        // 業務画面を開いても、広い画面ではチャットを右側に出したままにする。
        assert.ok(document.getElementById('intent-text'));
        // 送信は小さなアイコンのボタンで、見える文字は出さず、名前（画面を開く）は読み上げ用に持つ。
        const submit = document.querySelector<HTMLButtonElement>('.intent-submit');
        assert.ok(submit?.querySelector('svg[aria-hidden="true"]'));
        assert.equal(submit?.querySelector('.visually-hidden')?.textContent, '画面を開く');
        assert.equal(submit?.disabled, true, '入力が空のあいだは送れない');
        await change('したいこと', '開いて');
        await click('画面を開く');
        await waitFor(() => heading('もう少し詳しく教えてください'), '曖昧な入力の案内を表示しませんでした。');
        assert.equal(field('したいこと').value, '', '送信した文は入力欄から消して履歴に残す');
        // 送信した時点で前の業務画面を消し、案内だけが返ったらトップのよく使うものへ戻る。
        assert.equal(heading('自分のタスク'), false);
        await waitFor(() => heading('よく使うもの'), 'トップに戻りませんでした。');
        await change('したいこと', '自分のタスクを確認したい');
        await click('画面を開く');
        // 結果を待つあいだは、よく使うものを出さず、前のやり取りは履歴として残す。
        assert.equal(heading('よく使うもの'), false);
        assert.ok(document.querySelector('.workspace-empty'));
        assert.equal(heading('もう少し詳しく教えてください'), true);
        await react.act(async () => pending.shift()?.(response({ kind: 'screen', intent: 'task_board', ui: 'task_board' })));
        await waitFor(() => heading('自分のタスク'), 'タスク画面を表示しませんでした。');
        assert.equal(document.activeElement, document.querySelector('.result-region'));
        assert.deepEqual(entries().slice(3), ['「タスク」を開きました（よく使うものから）。',
          'あなた：開いて', 'もう少し詳しく教えてください目的を特定できませんでした。',
          'あなた：自分のタスクを確認したい', '「タスク」を開きました。']);
        // 失敗したときは、同じ文をもう一度送れる。
        await change('したいこと', 'READMEを読みたい');
        await click('画面を開く');
        await react.act(async () => pending.shift()?.(response({ error: { code: 'unavailable' } }, 503)));
        await waitFor(() => document.querySelector('.chat-error') !== null, '失敗を表示しませんでした。');
        await click('もう一度試す');
        assert.equal(entries().filter((entry) => entry === 'あなた：READMEを読みたい').length, 2);
        await react.act(async () => pending.shift()?.(response({ kind: 'screen', intent: 'markdown_view', ui: 'markdown_view' })));
        await waitFor(() => heading('Markdownを読む'), '再試行でMarkdown表示を開きませんでした。');
        assert.equal(calls, 4);
        // 表示した結果だけを記録し、失敗した送信は記録しない。
        assert.deepEqual(history.recorded, [
          { source: 'shortcut', target: 'task_board' },
          { source: 'intent', text: '開いて', kind: 'notice', target: 'clarify' },
          { source: 'intent', text: '自分のタスクを確認したい', kind: 'screen', target: 'task_board' },
          { source: 'intent', text: 'READMEを読みたい', kind: 'screen', target: 'markdown_view' },
        ].map((body) => ({ ...body, epoch: HISTORY_EPOCH })));
        // 広い画面では、Escでは畳まず、「×」で畳んで右下のボタンへ戻り、ボタンで開き直すと入力欄へ移る。
        await react.act(async () => document.getElementById('intent-text')?.dispatchEvent(
          new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
        assert.ok(document.getElementById('intent-text'));
        await click('チャットを畳む');
        assert.equal(document.querySelector('aside#intent-panel'), null);
        assert.equal(toggle()?.getAttribute('aria-expanded'), 'false');
        assert.equal(document.activeElement, toggle());
        assert.equal(heading('Markdownを読む'), true);
        await click('チャットを開く');
        assert.equal(document.activeElement?.id, 'intent-text');
        assert.equal(entries().length, 12, '畳んで開き直しても、やり取りは残す');
      }, history);
    });

    await suite.test('判定できなかったとき（曖昧・対象外の機能）は、案内の下に画面の候補をよく使うものの順で出し、押すと開いて候補からと記録する', async () => {
      const replies = [
        { kind: 'notice', intent: 'unsupported_feature', message: 'この機能には対応していません。' },
        { kind: 'notice', intent: 'unsupported_operation', message: 'この操作には対応していません。' },
        { kind: 'notice', intent: 'clarify', message: '目的を特定できませんでした。' },
      ];
      let calls = 0;
      const fetchImpl: typeof fetch = async (input) => {
        const url = new URL(String(input), 'http://localhost');
        if (url.pathname === '/api/tasks/local') return response({ tasks: [] });
        if (url.pathname !== '/api/intent') throw new Error('想定外のAPI: ' + url.pathname);
        return response(replies[calls++]);
      };
      const history: HistoryFixture = {
        entries: [{ id: 1, createdAt: '2026-12-16T00:00:00.000Z', text: null, kind: 'screen', target: 'markdown_view', source: 'suggestion' }],
        screens: [{ screen: 'whiteboard', count: 2 }, { screen: 'markdown_view', count: 1 }, { screen: 'task_board', count: 0 }],
        recorded: [],
      };
      const entries = () => [...document.querySelectorAll('.chat-entry')].map(visibleText);
      const groups = () => [...document.querySelectorAll('.chat-suggestions')];
      const candidates = () => [...document.querySelectorAll<HTMLButtonElement>('.chat-suggestions button')];
      await withApp('/', fetchImpl, async () => {
        // 以前に候補から開いた画面は、候補から開いたと分かるように読み込む。
        await waitFor(() => entries().length === 1, '以前のやり取りを読み込みませんでした。');
        assert.deepEqual(entries(), ['「Markdown表示」を開きました（候補から）。']);
        await waitFor(() => document.querySelectorAll('.shortcut').length === 3, 'よく使うものを表示しませんでした。');
        await change('したいこと', 'ボード');
        await click('画面を開く');
        await waitFor(() => heading('この機能はまだ利用できません'), '対象外の機能の案内を表示しませんでした。');
        assert.equal(groups().length, 1);
        // 候補はまとまり（fieldset）にし、説明の文（legend）をまとまりの名前にする。
        assert.equal(groups()[0]?.tagName, 'FIELDSET');
        assert.equal(groups()[0]?.querySelector('legend')?.textContent, '次の画面から選ぶこともできます。');
        assert.deepEqual(candidates().map(visibleText), ['ホワイトボード', 'Markdown表示', 'タスク']);
        // 対象外の操作は、画面を開いても行えないため候補を出さない。前の案内の候補も消す（最後のやり取りにだけ出す）。
        await change('したいこと', 'PRをマージして');
        await click('画面を開く');
        await waitFor(() => heading('この操作には対応していません'), '対象外の操作の案内を表示しませんでした。');
        assert.equal(groups().length, 0);
        await change('したいこと', 'board');
        await click('画面を開く');
        await waitFor(() => heading('もう少し詳しく教えてください'), '曖昧な入力の案内を表示しませんでした。');
        assert.equal(groups().length, 1);
        const task = candidates().find((node) => visibleText(node) === 'タスク');
        assert.ok(task);
        await react.act(async () => task.click());
        await waitFor(() => heading('自分のタスク'), '候補からタスク画面を開きませんでした。');
        // 候補から開くときは判定を通さず、開いたことを候補からとして記録する。開いた後は候補を消す。
        assert.equal(calls, 3);
        assert.equal(entries().at(-1), '「タスク」を開きました（候補から）。');
        assert.equal(groups().length, 0);
        assert.deepEqual(history.recorded, [
          { source: 'intent', text: 'ボード', kind: 'notice', target: 'unsupported_feature' },
          { source: 'intent', text: 'PRをマージして', kind: 'notice', target: 'unsupported_operation' },
          { source: 'intent', text: 'board', kind: 'notice', target: 'clarify' },
          { source: 'suggestion', target: 'task_board' },
        ].map((body) => ({ ...body, epoch: HISTORY_EPOCH })));
      }, history);
    });

    await suite.test('チャットの履歴は、やり取りの組（入力と結果）で40組まで出し、上限に達した後も新しい結果へスクロールする', async () => {
      // 40組（よく使うものから開いた1組と、入力と案内の39組。吹き出し79個）を読み込む。以前は吹き出しの数で40に切り詰めていた。
      const history: HistoryFixture = {
        entries: [
          { id: 1, createdAt: '2026-12-16T00:00:00.000Z', text: null, kind: 'screen', target: 'whiteboard', source: 'shortcut' },
          ...Array.from({ length: 39 }, (_, index) => ({
            id: index + 2, createdAt: '2026-12-16T00:00:00.000Z', text: `入力${index}`, kind: 'notice', target: 'clarify', source: 'intent',
            message: '目的を特定できませんでした。',
          })),
        ],
        recorded: [],
      };
      const fetchImpl: typeof fetch = async (input) => {
        const url = new URL(String(input), 'http://localhost');
        if (url.pathname === '/api/tasks/local') return response({ tasks: [] });
        throw new Error('想定外のAPI: ' + url.pathname);
      };
      const entries = () => [...document.querySelectorAll('.chat-entry')].map(visibleText);
      await withApp('/', fetchImpl, async () => {
        await waitFor(() => entries().length === 79, '40組を読み込みませんでした。');
        assert.equal(entries()[0], '「ホワイトボード」を開きました（よく使うものから）。');
        await waitFor(() => document.querySelectorAll('.shortcut').length === 3, 'よく使うものを表示しませんでした。');
        // 上限に達した後は吹き出しの数が変わらないため、末尾の吹き出しが変わったらスクロールする（JSDOMは配置を計算しないため、代入を見る）。
        const log = document.querySelector('.chat-log');
        assert.ok(log);
        const scrolled: number[] = [];
        Object.defineProperty(log, 'scrollHeight', { configurable: true, get: () => 1234 });
        Object.defineProperty(log, 'scrollTop', { configurable: true, get: () => 0, set: (value: number) => { scrolled.push(value); } });
        const task = [...document.querySelectorAll<HTMLButtonElement>('.shortcut')].find((node) => node.textContent?.includes('タスク'));
        assert.ok(task);
        await react.act(async () => task.click());
        await waitFor(() => heading('自分のタスク'), 'よく使うものからタスク画面を開きませんでした。');
        // 最も古い組（よく使うものから開いた結果の1つ）を捨て、新しい結果（1つ）を加える。吹き出しの数は変わらない。
        assert.equal(entries().length, 79);
        assert.equal(entries()[0], 'あなた：入力0');
        assert.equal(entries().at(-1), '「タスク」を開きました（よく使うものから）。');
        assert.deepEqual(scrolled.slice(-1), [1234]);
      }, history);
    });

    await suite.test('最初の履歴の読み込みが終わるまで判定を送らず、送った時点の世代で記録し、同じやり取りを重ねて出さない', async () => {
      let releaseHistory: (() => void) | undefined;
      let intents = 0;
      const history: HistoryFixture = {
        entries: [{ id: 1, createdAt: '2026-12-16T00:00:00.000Z', text: null, kind: 'screen', target: 'whiteboard', source: 'shortcut' }],
        recorded: [],
        loading: new Promise<void>((resolve) => { releaseHistory = resolve; }),
      };
      const fetchImpl: typeof fetch = async (input) => {
        const url = new URL(String(input), 'http://localhost');
        if (url.pathname === '/api/tasks/local') return response({ tasks: [] });
        if (url.pathname !== '/api/intent') throw new Error('想定外のAPI: ' + url.pathname);
        intents++;
        return response({ kind: 'screen', intent: 'task_board', ui: 'task_board' });
      };
      const entries = () => [...document.querySelectorAll('.chat-entry')].map(visibleText);
      await withApp('/', fetchImpl, async () => {
        await change('したいこと', '自分のタスクを確認したい');
        await click('画面を開く');
        // 読み込みの途中では判定を送らず、記録もしない（読み込んだ履歴に、この画面の記録が重なるのを防ぐ）。
        await react.act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
        assert.equal(intents, 0);
        assert.deepEqual(history.recorded, []);
        assert.ok(document.querySelector('.workspace-empty'));
        await react.act(async () => releaseHistory?.());
        await waitFor(() => heading('自分のタスク'), '読み込みの後に判定を送りませんでした。');
        assert.equal(intents, 1);
        await waitFor(() => (history.recorded?.length ?? 0) === 1, '判定の結果を記録しませんでした。');
        assert.deepEqual(history.recorded, [{ source: 'intent', text: '自分のタスクを確認したい', kind: 'screen', target: 'task_board', epoch: HISTORY_EPOCH }]);
        assert.deepEqual(entries(), ['「ホワイトボード」を開きました（よく使うものから）。', 'あなた：自分のタスクを確認したい', '「タスク」を開きました。']);
      }, history);
    });

    await suite.test('記録は呼んだ順に1つずつ送り（案内の記録の後に候補の記録）、画面を開いた記録を保存できたら、よく使うものの回数を読み直す', async () => {
      const waiting: (() => void)[] = [];
      let taskCount = 0;
      const history: HistoryFixture = {
        recorded: [],
        screens: () => [{ screen: 'task_board', count: taskCount }, { screen: 'markdown_view', count: 0 }, { screen: 'whiteboard', count: 0 }],
        // 記録の保存を、テストが進めるまで待たせる。
        saving: () => new Promise<void>((resolve) => { waiting.push(resolve); }),
      };
      const fetchImpl: typeof fetch = async (input) => {
        const url = new URL(String(input), 'http://localhost');
        if (url.pathname === '/api/tasks/local') return response({ tasks: [] });
        if (url.pathname !== '/api/intent') throw new Error('想定外のAPI: ' + url.pathname);
        return response({ kind: 'notice', intent: 'clarify', message: '目的を特定できませんでした。' });
      };
      const shortcutTexts = () => [...document.querySelectorAll('.shortcut')].map(visibleText);
      const release = async () => {
        await waitFor(() => waiting.length > 0, '記録を送りませんでした。');
        await react.act(async () => waiting.shift()?.());
      };
      await withApp('/', fetchImpl, async () => {
        await waitFor(() => shortcutTexts().length === 3, 'よく使うものを表示しませんでした。');
        assert.equal(shortcutTexts()[0], 'タスクまだ使っていません');
        await change('したいこと', 'board');
        await click('画面を開く');
        await waitFor(() => heading('もう少し詳しく教えてください'), '曖昧な入力の案内を表示しませんでした。');
        await waitFor(() => waiting.length === 1, '案内を記録しませんでした。');
        // 案内の記録が保存される前に候補を押しても、候補の記録は案内の記録の後に送る。
        const task = [...document.querySelectorAll<HTMLButtonElement>('.chat-suggestions button')].find((node) => visibleText(node) === 'タスク');
        assert.ok(task);
        await react.act(async () => task.click());
        await waitFor(() => heading('自分のタスク'), '候補からタスク画面を開きませんでした。');
        await react.act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
        assert.equal(history.recorded?.length, 1);
        await release();
        await waitFor(() => history.recorded?.length === 2, '候補の記録を送りませんでした。');
        assert.deepEqual(history.recorded, [
          { source: 'intent', text: 'board', kind: 'notice', target: 'clarify' },
          { source: 'suggestion', target: 'task_board' },
        ].map((body) => ({ ...body, epoch: HISTORY_EPOCH })));
        // 候補の記録の保存を待つ間に、案内だけが返ってトップへ戻ると、保存前の回数を読む。
        await change('したいこと', '開いて');
        await click('画面を開く');
        await waitFor(() => heading('よく使うもの'), 'トップに戻りませんでした。');
        await waitFor(() => shortcutTexts()[0] === 'タスクまだ使っていません', '保存前の回数を表示しませんでした。');
        const readsBefore = history.frequentReads ?? 0;
        // 保存できたら、トップのよく使うものの回数を読み直す。
        taskCount = 1;
        await release();
        await waitFor(() => shortcutTexts()[0] === 'タスク直近30日で1回', '保存した後に回数を読み直しませんでした。');
        assert.equal(history.frequentReads, readsBefore + 1);
        // 案内の記録は回数に入らないため、保存しても読み直さない。
        await release();
        await react.act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
        assert.equal(history.frequentReads, readsBefore + 1);
      }, history);
    });

    await suite.test('狭い画面ではチャットを右下のボタンから開き、画面を開いたら閉じ、変換を取り消すEscでは閉じない。履歴を読み込めなければ記録しない', async () => {
      const fetchImpl: typeof fetch = async (input) => {
        const url = new URL(String(input), 'http://localhost');
        if (url.pathname === '/api/tasks/local') return response({ tasks: [] });
        if (url.pathname === '/api/intent') return response({ kind: 'screen', intent: 'task_board', ui: 'task_board' });
        throw new Error('想定外のAPI: ' + url.pathname);
      };
      const toggle = () => document.querySelector<HTMLButtonElement>('.chat-toggle');
      Object.defineProperty(dom.window, 'matchMedia', {
        configurable: true, writable: true, value: (query: string) => ({ matches: query === '(max-width: 960px)', media: query }),
      });
      // 履歴を読み込めないときは、世代が分からないため記録しない（画面は使える）。
      const history: HistoryFixture = { epoch: null, recorded: [] };
      try {
        await withApp('/', fetchImpl, async () => {
          // 最初は閉じておき、トップのよく使うものを見せる。
          assert.equal(document.querySelector('aside#intent-panel'), null);
          assert.equal(toggle()?.getAttribute('aria-expanded'), 'false');
          await waitFor(() => heading('よく使うもの'), 'よく使うものを表示しませんでした。');
          await click('チャットを開く');
          assert.equal(document.activeElement?.id, 'intent-text');
          await change('したいこと', '自分のタスクを確認したい');
          await click('画面を開く');
          await waitFor(() => heading('自分のタスク'), 'タスク画面を表示しませんでした。');
          assert.equal(document.querySelector('aside#intent-panel'), null, '画面を開いたらパネルを閉じる');
          await click('チャットを開く');
          const pressEscape = (isComposing: boolean) => react.act(async () => document.getElementById('intent-text')?.dispatchEvent(
            new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, isComposing })));
          await pressEscape(true);
          assert.ok(document.getElementById('intent-text'));
          await pressEscape(false);
          assert.equal(document.getElementById('intent-text'), null);
          assert.equal(document.activeElement, toggle());
          assert.deepEqual(history.recorded, []);
        }, history);
      } finally {
        Reflect.deleteProperty(dom.window, 'matchMedia');
      }
    });

    await suite.test('ヘッダーのフィードバックから件名と内容を1回だけ送り、作ったIssueへのリンクを出す（添えるのは画面と入口だけ）', async () => {
      const posted: unknown[] = [];
      let resolvePost: (() => void) | undefined;
      const fetchImpl: typeof fetch = async (input, options) => {
        const url = new URL(String(input), 'http://localhost');
        if (url.pathname === '/api/tasks/local') return response({ tasks: [] });
        if (url.pathname === '/api/feedback' && options?.method === 'POST') {
          posted.push(JSON.parse(String(options.body)));
          await new Promise<void>((resolve) => { resolvePost = resolve; });
          return response({ issue: { number: 59, url: 'https://github.com/abi-yusuke-wada/inui/issues/59' } }, 201);
        }
        if (url.pathname === '/api/feedback') return response({ configured: true });
        throw new Error('想定外のAPI: ' + url.pathname);
      };
      await withApp('/legacy', fetchImpl, async () => {
        await click('仕事');
        await click('タスク');
        await waitFor(() => heading('自分のタスク'), 'タスク画面が開きませんでした。');
        await click('フィードバック');
        await waitFor(() => heading('フィードバック'), 'フィードバックのパネルが開きませんでした。');
        assert.equal(document.activeElement, field('件名'));
        assert.match(document.body.textContent ?? '', /送った内容は誰でも見られます/);
        assert.match(document.body.textContent ?? '', /表示中の画面（タスク）、入口（メニュー（旧形式））/);
        assert.equal(button('Issueを作る').disabled, true);
        await change('件名', ' 列の移動が遅い ');
        await change('内容', '看板で列を移すと、表示が変わるまで時間がかかる。');
        const form = field('件名').closest('form');
        assert.ok(form);
        await react.act(async () => {
          form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
          form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
        });
        await waitFor(() => resolvePost !== undefined, 'フィードバックを送りませんでした。');
        assert.equal(button('送信しています…').disabled, true);
        await react.act(async () => resolvePost?.());
        await waitFor(() => document.body.textContent?.includes('Issue #59 を作りました。') === true, '作ったIssueを案内しませんでした。');
        assert.deepEqual(posted, [
          { title: '列の移動が遅い', body: '看板で列を移すと、表示が変わるまで時間がかかる。', screen: 'task_board', entry: 'legacy' },
        ]);
        const link = [...document.querySelectorAll('a')].find((node) => visibleText(node) === 'GitHubで開く');
        assert.equal(link?.getAttribute('href'), 'https://github.com/abi-yusuke-wada/inui/issues/59');
        assert.equal(link?.getAttribute('rel'), 'noreferrer');
        assert.equal(field('件名').value, '');
        assert.equal(field('内容').value, '');
        // Escで閉じ、フォーカスをヘッダーのボタンへ戻す。
        await react.act(async () => {
          field('件名').dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });
        assert.equal(heading('フィードバック'), false);
        assert.equal(document.activeElement, button('フィードバック'));
      });
    });

    await suite.test('送信先が未設定なら書く前に案内し、設定した後は開き直すと同じタブで書きかけを送れ、GitHubの失敗では入力を残して再試行できる', async () => {
      let configured = false;
      let statusChecks = 0;
      let posts = 0;
      const fetchImpl: typeof fetch = async (input, options) => {
        const url = new URL(String(input), 'http://localhost');
        if (url.pathname === '/api/feedback' && options?.method === 'POST') {
          posts++;
          return new Response(JSON.stringify({ error: { code: 'upstream_auth', message: 'test-only' } }), {
            status: 502, headers: { 'Content-Type': 'application/json', 'X-Error-Code': 'upstream_auth' },
          });
        }
        if (url.pathname === '/api/feedback') {
          statusChecks++;
          return response({ configured });
        }
        throw new Error('想定外のAPI: ' + url.pathname);
      };
      await withApp('/', fetchImpl, async () => {
        await click('フィードバック');
        await waitFor(() => document.body.textContent?.includes('送信先が設定されていません。') === true, '未設定を案内しませんでした。');
        assert.match(document.body.textContent ?? '', /表示中の画面（なし）、入口（自然言語UI）/);
        await change('件名', 'ボードの保存');
        await change('内容', '保存ボタンが見つけにくい。');
        assert.equal(button('Issueを作る').disabled, true);
        await click('閉じる');
        // トークンを設定してアプリを起動し直した後、同じタブ（再マウントなし）でパネルを開き直す。
        configured = true;
        await click('フィードバック');
        await waitFor(() => statusChecks === 2, '開き直したときに送信先の設定を確かめ直しませんでした。');
        await waitFor(() => !document.body.textContent?.includes('送信先が設定されていません。'), '設定した後も未設定の案内が残りました。');
        assert.equal(field('件名').value, 'ボードの保存');
        assert.equal(field('内容').value, '保存ボタンが見つけにくい。');
        await click('Issueを作る');
        await waitFor(() => document.body.textContent?.includes('GitHubで認証できませんでした。') === true, '失敗を案内しませんでした。');
        assert.equal(field('件名').value, 'ボードの保存');
        assert.equal(field('内容').value, '保存ボタンが見つけにくい。');
        await click('閉じる');
        assert.equal(heading('フィードバック'), false);
        await click('フィードバック');
        assert.equal(field('件名').value, 'ボードの保存');
        await click('Issueを作る');
        await waitFor(() => posts === 2, 'もう一度送れませんでした。');
      });
    });

    await suite.test('送信先の設定を確かめる間に内容欄へ移ったフォーカスは、確かめ終わっても件名欄へ戻さない', async () => {
      let resolveStatus: (() => void) | undefined;
      const fetchImpl: typeof fetch = async (input) => {
        const url = new URL(String(input), 'http://localhost');
        if (url.pathname === '/api/feedback') {
          await new Promise<void>((resolve) => { resolveStatus = resolve; });
          return response({ configured: false });
        }
        throw new Error('想定外のAPI: ' + url.pathname);
      };
      await withApp('/', fetchImpl, async () => {
        await click('フィードバック');
        assert.equal(document.activeElement, field('件名'));
        await waitFor(() => resolveStatus !== undefined, '送信先の設定を確かめませんでした。');
        const body = field('内容');
        await react.act(async () => body.focus());
        await change('内容', '入力中');
        await react.act(async () => resolveStatus?.());
        // 確かめ終わったこと（未設定の案内）を待ってから、フォーカスの位置を見る。
        await waitFor(() => document.body.textContent?.includes('送信先が設定されていません。') === true, '確かめた結果を表示しませんでした。');
        // 要素どうしをassert.equalで比べると、失敗したときにJSDOMの要素を文字列にしようとして止まるため、真偽値で比べる。
        assert.ok(document.activeElement === body, '確かめ終わったときに、フォーカスが内容欄から移りました。');
        assert.equal(field('内容').value, '入力中');
      });
    });

    await suite.test('旧形式のメニューで対象外の機能を選ぶと、NLIを呼ばずに案内する', async () => {
      let calls = 0;
      await withApp('/legacy', async () => { calls++; throw new Error('呼びません'); }, async () => {
        await click('仕事');
        // 予定比較は廃止したため、仕事の分類はタスクと対象外の会議室予約だけにする。
        assert.deepEqual([...document.querySelectorAll('nav[aria-label="業務メニュー"] button')].map(visibleText),
          ['← 分類に戻る', 'タスク', '会議室予約']);
        await click('会議室予約');
        await waitFor(() => heading('この機能はまだ利用できません'), '対象外の機能を案内しませんでした。');
        await click('メニューへ戻る');
        assert.ok(button('文書'));
        assert.equal(calls, 0);
      });
    });
  } finally {
    try {
      if (activeRoot && act) await act(async () => activeRoot?.unmount());
    } finally {
      dom.window.close();
      for (const [key, descriptor] of descriptors) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    }
  }
});
