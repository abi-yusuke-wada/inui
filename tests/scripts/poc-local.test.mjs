import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appSecretEnv, runLocal, serviceEnv, checkService, checkDatabase, databaseArgs, dbOptions, launchService, localJevDir, warmUpLocalJev } from '../../scripts/poc-local.mjs';
import { listenAddress } from '../../scripts/db-serve.mjs';
import { buildLocalRequest } from '../../packages/core/src/index.ts';
import { databaseId, DEFAULT_DB_PATH } from '../../src/local-config.ts';
const BUILD = 'a'.repeat(64);
// このチェックアウトのDBファイルに接続したアプリが返す識別子。
const FILE_DB = databaseId({ path: DEFAULT_DB_PATH });

const PRIVATE_DETAIL = 'test-only-private-failure';

/** 起動管理だけのfixtureであり、実HTTPやモデル分類の成功は表さない。 */
function successfulReport() {
  return {
    transport: 'test-only', summary: { matched: 19, total: 19, criterion_met: true },
    results: Array.from({ length: 19 }, (_, index) => ({ sampleID: `fixture-${index}`, matched: true })),
  };
}

/** 実プロセスを作らず、自分が起動したサービスの停止だけを数える。 */
function harness(overrides = {}) {
  const launched = [];
  const stopped = [];
  const saved = [];
  const logs = [];
  const report = successfulReport();
  const order = [];
  let probeCalls = 0;
  let warmCalls = 0;
  const options = {
    check: async () => true,
    launch: (service) => {
      launched.push(service);
      return { exited: new Promise(() => {}), stop: async () => { stopped.push(service); } };
    },
    probe: async () => { probeCalls += 1; order.push('probe'); return report; },
    // 実際の推論サーバーへは通信しない。
    warm: async () => { warmCalls += 1; order.push('warm'); },
    save: async (value) => { saved.push(value); },
    sleep: async () => assert.fail('起動確認が即時成功するケースでは待機しない'),
    log: (line) => { logs.push(line); },
    // テストを実行するシェルのINUI_DB_URL等に左右されないよう、DBサーバーの設定は既定で渡さない（必要なテストだけ上書きする）。
    installSignals: false, port: 8766, db: {},
    ...overrides,
  };
  return { options, launched, stopped, saved, logs, report, order, probeCalls: () => probeCalls, warmCalls: () => warmCalls };
}

test('両サービスが起動済みなら再利用し、19件smokeを保存して既存プロセスを停止しない', async () => {
  const checked = [];
  const h = harness({ check: async (service) => { checked.push(service); return true; } });
  assert.equal(await runLocal('smoke', h.options), 0);
  assert.deepEqual(checked, ['local-jev', 'app']);
  assert.deepEqual(h.launched, []);
  assert.deepEqual(h.stopped, []);
  assert.equal(h.probeCalls(), 1);
  assert.deepEqual(h.saved, [h.report]);
  assert.ok(h.logs.some((line) => line.includes('19/19')));
  // 起動済みの推論サーバーは、準備の判定を経ている見込みが高いため、起動を遅くしない。
  assert.equal(h.warmCalls(), 0);
});

test('不足する2サービスだけを起動し、再確認後のsmoke完了時に自分の子を両方停止する', async () => {
  const checks = new Map();
  const h = harness({ check: async (service) => {
    const count = (checks.get(service) ?? 0) + 1;
    checks.set(service, count);
    return count > 1;
  } });
  assert.equal(await runLocal('smoke', h.options), 0);
  assert.deepEqual(h.launched, ['local-jev', 'app']);
  assert.deepEqual(h.stopped, ['local-jev', 'app']);
  assert.deepEqual([...checks], [['local-jev', 2], ['app', 2]]);
  assert.deepEqual(h.saved, [h.report]);
  // 推論サーバーを起動したときは、案内と検証の前に、準備の判定を1回だけ行う。
  assert.deepEqual(h.order, ['warm', 'probe']);
  const ready = h.logs.findIndex((line) => line.includes('準備の判定が終わりました'));
  assert.ok(ready >= 0 && ready < h.logs.findIndex((line) => line.includes('自然言語UI:')));
});

test('準備の判定に失敗しても起動は続け、最初の判定が遅くなり得ることを知らせる', async () => {
  const checks = new Map();
  const h = harness({
    check: async (service) => {
      const count = (checks.get(service) ?? 0) + 1;
      checks.set(service, count);
      return service === 'app' || count > 1;
    },
    warm: async () => { throw new Error(PRIVATE_DETAIL); },
  });
  assert.equal(await runLocal('smoke', h.options), 0);
  assert.deepEqual(h.launched, ['local-jev']);
  assert.equal(h.probeCalls(), 1);
  assert.ok(h.logs.includes('推論サーバーの準備の判定に失敗しました。最初の判定に時間がかかる場合があります。'));
  assert.equal(h.logs.join('\n').includes(PRIVATE_DETAIL), false);
});

test('準備の判定はinuiと同じ形の問いを推論サーバーへ送り、応答をコアと同じ規則で検証する', async () => {
  const intents = ['markdown_view', 'task_board', 'whiteboard', 'unsupported_feature', 'unsupported_operation', 'unspecified_request'];
  const valid = {
    model: 'nli-deberta-large', usage: { input_tokens: 10, output_tokens: 1 },
    answers: { intent: { type: 'choice', choice: 'task_board', confidence: 0.7,
      probabilities: Object.fromEntries(intents.map((intent) => [intent, intent === 'task_board' ? 0.7 : 0.06])) } },
  };
  const calls = [];
  await warmUpLocalJev({ fetchImpl: async (url, init) => { calls.push({ url, init }); return Response.json(valid); } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, 'http://127.0.0.1:8765/v1/systemone');
  assert.equal(calls[0]?.init.method, 'POST');
  assert.equal(calls[0]?.init.redirect, 'error');
  assert.ok(calls[0]?.init.signal instanceof AbortSignal);
  assert.deepEqual(JSON.parse(calls[0]?.init.body), buildLocalRequest('自分のタスクを確認したい'));
  // HTTPの失敗や、契約にない応答は失敗として扱う（起動側では案内だけを出して続ける）。
  await assert.rejects(warmUpLocalJev({ fetchImpl: async () => new Response(null, { status: 503 }) }));
  await assert.rejects(warmUpLocalJev({ fetchImpl: async () => Response.json({ ...valid, Tool: 'delete' }) }));
});

test('2つ目の起動確認やprobeが失敗しても、自分の全サービスを片付けて終了1を返す', async () => {
  for (const failure of ['second-check', 'probe']) {
    const checks = new Map();
    const h = harness({
      check: async (service) => {
        const count = (checks.get(service) ?? 0) + 1;
        checks.set(service, count);
        if (failure === 'second-check' && service === 'app' && count === 2) throw new Error(PRIVATE_DETAIL);
        return count > 1;
      },
      probe: async () => { throw new Error(PRIVATE_DETAIL); },
    });
    assert.equal(await runLocal('smoke', h.options), 1);
    assert.deepEqual(h.launched, ['local-jev', 'app']);
    assert.deepEqual(h.stopped, ['local-jev', 'app']);
    assert.deepEqual(h.saved, []);
    assert.equal(h.logs.join('\n').includes(PRIVATE_DETAIL), false);
  }
});

test('子プロセスが起動確認中に終了した場合も、作成した全サービスを停止する', async () => {
  const launched = [];
  const stopped = [];
  const checks = new Map();
  const h = harness({
    check: async (service) => {
      const count = (checks.get(service) ?? 0) + 1;
      checks.set(service, count);
      if (service === 'app' && count > 1) return new Promise(() => {});
      return count > 1;
    },
    launch: (service) => {
      launched.push(service);
      return {
        exited: service === 'app' ? Promise.reject(new Error(PRIVATE_DETAIL)) : new Promise(() => {}),
        stop: async () => { stopped.push(service); },
      };
    },
  });
  assert.equal(await runLocal('smoke', h.options), 1);
  assert.deepEqual(launched, ['local-jev', 'app']);
  assert.deepEqual(stopped, ['local-jev', 'app']);
  assert.equal(h.probeCalls(), 0);
  assert.deepEqual(h.saved, []);
  assert.equal(h.logs.join('\n').includes(PRIVATE_DETAIL), false);
});

test('起動期限は偽時計で判定し、時間切れで自分の子を停止してprobeを呼ばない', async () => {
  let clock = 0;
  const waits = [];
  const h = harness({
    check: async () => false,
    now: () => clock,
    sleep: async (duration) => { waits.push(duration); clock += duration; },
    timeoutMs: 1000,
  });
  assert.equal(await runLocal('smoke', h.options), 1);
  assert.deepEqual(waits, [500, 500]);
  assert.equal(clock, 1000);
  assert.deepEqual(h.launched, ['local-jev']);
  assert.deepEqual(h.stopped, ['local-jev']);
  assert.equal(h.probeCalls(), 0);
  assert.deepEqual(h.saved, []);
  assert.ok(h.logs.some((line) => line.includes('時間切れ')));
});

test('子の環境は実行用allowlistと固定設定だけで、偽トークンやモデル変更を継承しない', () => {
  const allowed = {
    PATH: '/test-only/bin', LD_LIBRARY_PATH: '/test-only/lib', TMPDIR: '/test-only/tmpdir',
    TMP: '/test-only/tmp', TEMP: '/test-only/temp', LANG: 'ja_JP.UTF-8', LC_ALL: 'C.UTF-8',
  };
  const fake = {
    ...allowed, TYPESAFE_API_KEY: 'fake-key', HF_TOKEN: 'fake-token', INUI_GITHUB_MCP_TOKEN: 'fake-github',
    AWS_ACCESS_KEY_ID: 'fake-aws', AWS_SECRET_ACCESS_KEY: 'fake-secret', AWS_SESSION_TOKEN: 'fake-session',
    GH_TOKEN: 'fake-gh', GITHUB_TOKEN: 'fake-github', HOME: '/test-only/home',
    LOCAL_JEV_MODEL: 'nli-multilingual-minilm', HF_HOME: '/test-only/other-cache',
    LOCAL_JEV_MODELS: '/test-only/other-models', NODE_ENV: 'development', HF_HUB_OFFLINE: '0', INUI_POC_PORT: '8766', LOG_LEVEL: 'debug',
  };
  const original = structuredClone(fake);
  const env = serviceEnv(fake);
  for (const [key, value] of Object.entries(allowed)) assert.equal(env[key], value);
  assert.deepEqual(Object.keys(env).sort(), [...Object.keys(allowed), 'NODE_ENV', 'INUI_POC_PORT', 'LOG_LEVEL', 'HF_HOME', 'LOCAL_JEV_MODELS',
    'HF_HUB_OFFLINE', 'TRANSFORMERS_OFFLINE', 'HF_HUB_DISABLE_IMPLICIT_TOKEN',
    'OMP_NUM_THREADS', 'MKL_NUM_THREADS', 'OPENBLAS_NUM_THREADS'].sort());
  assert.equal(env.NODE_ENV, 'production');
  assert.equal(env.INUI_POC_PORT, '8766');
  assert.equal(serviceEnv({}).INUI_POC_PORT, '8766');
  assert.equal(env.LOG_LEVEL, 'debug');
  assert.equal(serviceEnv({}).LOG_LEVEL, 'info');
  assert.equal(env.HF_HUB_OFFLINE, '1');
  assert.equal(env.TRANSFORMERS_OFFLINE, '1');
  assert.equal(env.HF_HUB_DISABLE_IMPLICIT_TOKEN, '1');
  assert.equal(env.OMP_NUM_THREADS, '4');
  assert.equal(env.MKL_NUM_THREADS, '4');
  assert.equal(env.OPENBLAS_NUM_THREADS, '4');
  assert.equal(env.HF_HOME, `${localJevDir()}/cache`);
  assert.equal(env.LOCAL_JEV_MODELS, `${localJevDir()}/models`);
  assert.equal(Object.hasOwn(env, 'LOCAL_JEV_MODEL'), false);
  assert.deepEqual(fake, original);
});

test('実NLIのvenv・モデルは、worktreeでも本体のチェックアウトの.local-jevを使う', () => {
  const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim();
  assert.equal(localJevDir(), common.replace(/\/\.git$/, '/.local-jev'));
  // gitで本体を特定できない場所では、指定したチェックアウトの.local-jevを使う。
  const outside = fileURLToPath(new URL('file:///'));
  assert.equal(localJevDir(outside), `${outside}.local-jev`);
});

test('削除した連携（GitHub・Backlog・作業の再開画面）の変数や他の認証情報は、どの子プロセスにも渡さない', () => {
  const parent = {
    PATH: '/test-only/bin', INUI_GITHUB_TOKEN: 'fake-inui-github', INUI_REPOSITORIES: '/test-only/repo', INUI_BACKLOG_SPACE: 'example.backlog.jp',
    INUI_BACKLOG_API_KEY: 'fake-backlog', GH_TOKEN: 'fake-gh', GITHUB_TOKEN: 'fake-github', INUI_GITHUB_MCP_TOKEN: 'fake-mcp',
  };
  const env = serviceEnv(parent);
  for (const key of Object.keys(parent).filter((name) => name !== 'PATH')) assert.equal(Object.hasOwn(env, key), false);
});

test('フィードバックのトークンはアプリにだけ渡し、共通の環境（推論サーバー・DBサーバー）には渡さない', () => {
  const parent = { PATH: '/test-only/bin', INUI_FEEDBACK_TOKEN: 'fake-feedback-token', GH_TOKEN: 'fake-gh', GITHUB_TOKEN: 'fake-github' };
  assert.deepEqual(appSecretEnv(parent), { INUI_FEEDBACK_TOKEN: 'fake-feedback-token' });
  assert.equal(Object.hasOwn(serviceEnv(parent), 'INUI_FEEDBACK_TOKEN'), false);
  // 未設定・空の値は渡さず、アプリはIssueを作らない。
  assert.deepEqual(appSecretEnv({ PATH: '/test-only/bin' }), {});
  assert.deepEqual(appSecretEnv({ INUI_FEEDBACK_TOKEN: '' }), {});
});

test('子へ渡すログレベルは許可値だけにし、不正な環境値を転送しない', () => {
  for (const level of ['debug', 'info', 'warn', 'error']) {
    assert.equal(serviceEnv({ LOG_LEVEL: level }).LOG_LEVEL, level);
  }
  for (const invalid of ['', 'trace', 'DEBUG', PRIVATE_DETAIL]) {
    const env = serviceEnv({ LOG_LEVEL: invalid });
    assert.equal(env.LOG_LEVEL, 'info');
    assert.equal(JSON.stringify(env).includes(PRIVATE_DETAIL), false);
  }
});

test('health確認はappと固定NLIを識別し、接続拒否だけを未起動として扱う', async () => {
  const urls = [];
  const healthy = async (url, init) => {
    urls.push(url);
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
    return Response.json(url.includes(':8766/') ? { app: 'inui-local-poc', build: BUILD, db: FILE_DB }
      : { ok: true, default_model: 'nli-deberta-large' });
  };
  assert.equal(await checkService('app', healthy, 8766, BUILD), true);
  assert.equal(await checkService('local-jev', healthy, 8766), true);
  assert.deepEqual(urls, ['http://127.0.0.1:8766/api/health', 'http://127.0.0.1:8765/healthz']);
  for (const service of ['app', 'local-jev']) {
    assert.equal(await checkService(service, async () => {
      throw new Error(PRIVATE_DETAIL, { cause: { code: 'ECONNREFUSED' } });
    }, 8766), false);
    for (const fetchImpl of [
      async () => Response.json({}, { status: 503 }),
      async () => Response.json({ other: [], ok: true, default_model: 'other-model' }),
      async () => { throw new Error(PRIVATE_DETAIL, { cause: { code: 'EPERM' } }); },
      async () => ({ ok: true, status: 200, json: async () => { throw new Error(PRIVATE_DETAIL); } }),
    ]) {
      await assert.rejects(checkService(service, fetchImpl, 8766, BUILD), (error) => {
        assert.equal(error.message.includes(PRIVATE_DETAIL), false);
        return true;
      });
    }
  }
});

test('別のブランチやworktreeでビルドしたアプリは再利用せず、停止を案内する', async () => {
  for (const fetchImpl of [
    // 以前のビルド（/api/healthがない）は404を返す。
    async () => Response.json({ error: { code: 'not_found' } }, { status: 404 }),
    async () => Response.json({ app: 'inui-local-poc', build: 'b'.repeat(64) }),
  ]) {
    await assert.rejects(checkService('app', fetchImpl, 8766, BUILD), (error) => {
      assert.match(error.message, /別のビルド/);
      return true;
    });
  }
  // 同じポートの別サービスは、別の設定・サービスとして案内する。
  await assert.rejects(checkService('app', async () => Response.json({ other: [] }), 8766, BUILD), /別の設定・サービス/);
});

test('同じビルドでも、別のDBに接続したアプリは再利用せず、同じDBなら再利用する', async () => {
  const serverDb = databaseId({ url: 'http://127.0.0.1:8767' });
  const answer = (db) => async () => Response.json({ app: 'inui-local-poc', build: BUILD, ...(db ? { db } : {}) });
  // DBサーバーを指定したのに、ファイルに接続したアプリ（またはDBの識別子を返さない以前のビルド）が動いている。
  for (const db of [FILE_DB, undefined]) {
    await assert.rejects(checkService('app', answer(db), 8766, BUILD, { url: 'http://127.0.0.1:8767' }), /別のDBに接続したアプリ/);
  }
  // ファイルを使うのに、DBサーバーに接続したアプリが動いている。
  await assert.rejects(checkService('app', answer(serverDb), 8766, BUILD), /別のDBに接続したアプリ/);
  assert.equal(await checkService('app', answer(serverDb), 8766, BUILD, { url: 'http://127.0.0.1:8767' }), true);
  assert.equal(await checkService('app', answer(FILE_DB), 8766, BUILD), true);
  // 識別子は接続先の値を含まない。
  assert.match(serverDb, /^[0-9a-f]{64}$/);
});

test('選択した18766を起動確認・子への設定・smoke・案内URLで共有し、NLIは8765に保つ', async () => {
  const checked = [];
  const launched = [];
  const h = harness({
    port: 18766,
    check: async (service, _fetchImpl, port) => {
      checked.push([service, port]);
      return launched.some(([name]) => name === service);
    },
    launch: (service, port) => {
      launched.push([service, port]);
      return { exited: new Promise(() => {}), stop: async () => {} };
    },
    probe: async ({ port }) => { assert.equal(port, 18766); return successfulReport(); },
  });
  assert.equal(await runLocal('smoke', h.options), 0);
  assert.deepEqual(launched, [['local-jev', 18766], ['app', 18766]]);
  assert.ok(checked.every(([, port]) => port === 18766));
  assert.ok(h.logs.some((line) => line.includes('http://127.0.0.1:18766/') && line.includes(':18766/legacy')));
  assert.equal(h.logs.some((line) => line.includes(':8766/')), false);
  assert.equal(serviceEnv({}, 18766).INUI_POC_PORT, '18766');
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    return Response.json(url.includes(':18766/') ? { app: 'inui-local-poc', build: BUILD, db: FILE_DB } : { ok: true, default_model: 'nli-deberta-large' });
  };
  assert.equal(await checkService('app', fetchImpl, 18766, BUILD), true);
  assert.equal(await checkService('local-jev', fetchImpl, 18766), true);
  assert.deepEqual(urls, ['http://127.0.0.1:18766/api/health', 'http://127.0.0.1:8765/healthz']);
});

test('不正なポートはサービス確認や起動の前に安全なエラーにし、子へ渡さない', async () => {
  for (const port of [0, 1023, 65536, 8766.5, '8766/raw-private-setting']) {
    const h = harness({ port, check: async () => assert.fail('不正ポートで接続しない') });
    assert.equal(await runLocal('smoke', h.options), 1);
    assert.deepEqual(h.launched, []);
    assert.deepEqual(h.saved, []);
    assert.deepEqual(h.logs, ['INUI_POC_PORTには1024〜65535の整数を指定してください。']);
    assert.throws(() => serviceEnv({ INUI_POC_PORT: String(port) }), (error) => {
      assert.equal(error.message.includes('raw-private-setting'), false);
      return true;
    });
  }
});

test('停止処理中に2回目のシグナルが届いても、リスナーを保持して自分の子を最後まで停止する', async () => {
  const baseline = Object.fromEntries(['SIGINT', 'SIGTERM', 'SIGHUP'].map((name) => [name, process.listenerCount(name)]));
  const checks = new Map();
  const duringStop = [];
  const h = harness({
    installSignals: true,
    sleep: async () => {},
    check: async (service) => {
      const count = (checks.get(service) ?? 0) + 1;
      checks.set(service, count);
      return count > 1;
    },
    launch: (service) => {
      h.launched.push(service);
      return {
        exited: new Promise(() => {}),
        stop: async () => {
          // Ctrl+Cの2回目を模す。リスナーが残っていれば既定動作（即終了）にならない。
          // テスト実行器自身のSIGINT処理を動かさないよう、このスクリプトのリスナーだけを呼ぶ。
          duringStop.push(process.listenerCount('SIGINT') - baseline.SIGINT);
          for (const listener of ownSigint()) listener('SIGINT');
          h.stopped.push(service);
        },
      };
    },
  });
  // onceの包みも含めて呼び、実際のシグナル受信と同じく1回限りの登録なら外れるようにする。
  const ownSigint = () => process.rawListeners('SIGINT').slice(baseline.SIGINT);
  const running = runLocal('dev', h.options);
  setTimeout(() => { for (const listener of ownSigint()) listener('SIGINT'); }, 10);
  assert.equal(await running, 130);
  assert.deepEqual(h.launched, ['local-jev', 'app']);
  assert.deepEqual(h.stopped, ['local-jev', 'app']);
  assert.deepEqual(duringStop, [1, 1]);
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) assert.equal(process.listenerCount(name), baseline[name]);
});

test('DBサーバーは、本体のチェックアウト（置き場所あり）では鍵を用意して最初に起動し、アプリにだけ接続先と鍵の場所を渡す', async (t) => {
  const keyDir = join(mkdtempSync(join(tmpdir(), 'inui-poc-keys-')), 'sqld-auth');
  t.after(() => rmSync(join(keyDir, '..'), { recursive: true, force: true }));
  const database = { url: 'http://127.0.0.1:8767', dir: '/test-only/.local-poc/sqld', keyDir };
  const checked = [];
  const h = harness({
    db: database,
    check: async (service, _fetch, _port, _build, target) => {
      checked.push([service, target]);
      return h.launched.includes(service);
    },
    launch: (service, _port, db) => {
      h.launched.push(service);
      if (service === 'db') assert.deepEqual(db, database);
      return { exited: new Promise(() => {}), stop: async () => { h.stopped.push(service); } };
    },
    sleep: async () => {},
  });
  assert.equal(await runLocal('smoke', h.options), 0);
  assert.deepEqual(h.launched, ['db', 'local-jev', 'app']);
  // 起動確認には、用意した鍵で作ったトークンを使う。
  assert.equal(checked[0][0], 'db');
  assert.equal(checked[0][1].url, 'http://127.0.0.1:8767');
  assert.match(checked[0][1].token, /^[\w-]+\.[\w-]+\.[\w-]+$/);
  assert.ok(existsSync(join(keyDir, 'private.pem')) && existsSync(join(keyDir, 'public.pem')));
  // 自分が起動したサーバーは、検証の後に止める（DBのデータはsqldのディレクトリに残る）。
  assert.deepEqual(h.stopped.sort(), ['app', 'db', 'local-jev']);
  const appEnv = serviceEnv({ PATH: '/test-only/bin' }, undefined, { dbUrl: 'http://127.0.0.1:8767', dbKeyDir: keyDir });
  assert.equal(appEnv.INUI_DB_URL, 'http://127.0.0.1:8767');
  assert.equal(appEnv.INUI_DB_KEY_DIR, keyDir);
  assert.equal(Object.hasOwn(serviceEnv({ PATH: '/test-only/bin', INUI_DB_URL: 'http://127.0.0.1:8767', INUI_DB_KEY_DIR: keyDir }), 'INUI_DB_KEY_DIR'), false);
  assert.deepEqual(databaseArgs('http://127.0.0.1:8767', '/test-only/sqld', '/test-only/sqld-auth/public.pem'),
    ['--no-welcome', '--http-listen-addr', '127.0.0.1:8767', '-d', '/test-only/sqld', '--auth-jwt-key-file', '/test-only/sqld-auth/public.pem']);
  // 明示した80（URLでは空に正規化される）も、そのポートで待ち受ける。
  assert.equal(databaseArgs('http://127.0.0.1:80', '/test-only/sqld', '/test-only/sqld-auth/public.pem')[2], '127.0.0.1:80');
});

test('make db-serve は、アプリ等が接続するINUI_DB_URLのポートで待ち受け（既定は8767）、接続先が空や誤りなら起動しない', () => {
  assert.equal(listenAddress({ INUI_DB_URL: 'http://127.0.0.1:8767' }), '127.0.0.1:8767');
  assert.equal(listenAddress({ INUI_DB_URL: 'http://localhost:18767/' }), '127.0.0.1:18767');
  assert.throws(() => listenAddress({ INUI_DB_URL: '' }), /^Error: INUI_DB_URLが空のため/);
  assert.throws(() => listenAddress({}), /^Error: INUI_DB_URLが空のため/);
  assert.throws(() => listenAddress({ INUI_DB_URL: 'http://example.com:8767' }), /INUI_DB_URLには/);
  assert.throws(() => listenAddress({ INUI_DB_URL: 'http://127.0.0.1:8765' }), /推論サーバー（8765）/);
});

test('sqldを起動できないとき、実行ファイルがない場合だけ開発環境に入り直すよう案内し、権限のエラーは別に案内する', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'inui-poc-sqld-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const database = { url: 'http://127.0.0.1:18767', dir: join(root, 'sqld'), keyDir: join(root, 'sqld-auth') };
  const launchWithPath = async (path) => {
    const original = process.env.PATH;
    process.env.PATH = path;
    try {
      // 起動の引数と環境は、launchServiceを呼んだ時点で決まる（spawnのエラーはその後に届く）。
      const child = launchService('db', 18766, database);
      return await child.exited.then(() => assert.fail('起動に失敗しませんでした。'), (error) => error.message);
    } finally {
      process.env.PATH = original;
    }
  };
  const empty = join(root, 'empty');
  const denied = join(root, 'denied');
  for (const directory of [empty, denied]) mkdirSync(directory);
  assert.equal(await launchWithPath(empty), 'DBサーバー（sqld）を起動できません。開発環境（nix develop）に入り直してください。');
  // 実行の権限がないsqld（ENOENT以外）は、開発環境に入り直しても直らない。
  writeFileSync(join(denied, 'sqld'), '#!/bin/sh\n');
  chmodSync(join(denied, 'sqld'), 0o600);
  assert.match(await launchWithPath(denied), /^DBサーバー（sqld）を起動できません。sqldの実行の権限と/);
});

test('起動スクリプトは、INUI_DB_URLのポートが推論サーバーやアプリと重なるとき、その理由を案内して起動しない', async () => {
  const original = process.env.INUI_DB_URL;
  process.env.INUI_DB_URL = 'http://127.0.0.1:8765';
  try {
    const h = harness({ db: undefined });
    assert.equal(await runLocal('smoke', h.options), 1);
    assert.deepEqual(h.launched, []);
    assert.match(h.logs.join('\n'), /INUI_DB_URLには、推論サーバー（8765）やアプリ/);
  } finally {
    if (original === undefined) delete process.env.INUI_DB_URL;
    else process.env.INUI_DB_URL = original;
  }
});

test('worktreeでは、DBサーバーの接続先がなければ確かめず、接続先だけがあれば起動せず、未起動なら案内して止まる', async () => {
  const none = harness();
  assert.equal(await runLocal('smoke', { ...none.options, db: {} }), 0);
  assert.deepEqual(none.launched, []);
  const checked = [];
  const optIn = harness({
    db: { url: 'http://127.0.0.1:8767' },
    check: async (service) => { checked.push(service); return service !== 'db'; },
  });
  assert.equal(await runLocal('smoke', optIn.options), 1);
  assert.deepEqual(checked, ['db']);
  assert.deepEqual(optIn.launched, []);
  assert.ok(optIn.logs.some((line) => line.includes('DBサーバーが起動していません')));
});

test('DBサーバーの設定は、接続先と絶対パスの置き場所・鍵の置き場所の組み合わせだけを受け付け、本体では接続先を空にできない', () => {
  const none = { url: undefined, dir: undefined, keyDir: undefined };
  assert.deepEqual(dbOptions({}), none);
  assert.deepEqual(dbOptions({ INUI_DB_URL: '', INUI_DB_DIR: '', INUI_DB_KEY_DIR: '' }), none);
  assert.deepEqual(dbOptions({ INUI_DB_URL: 'http://127.0.0.1:8767', INUI_DB_DIR: '/root/inui/.local-poc/sqld', INUI_DB_KEY_DIR: '/root/inui/.local-poc/sqld-auth' }),
    { url: 'http://127.0.0.1:8767', dir: '/root/inui/.local-poc/sqld', keyDir: '/root/inui/.local-poc/sqld-auth' });
  // worktreeでは置き場所を渡さず、鍵の置き場所（本体のもの）だけを渡す。
  assert.deepEqual(dbOptions({ INUI_DB_URL: 'http://127.0.0.1:8767', INUI_DB_KEY_DIR: '/root/inui/.local-poc/sqld-auth' }),
    { url: 'http://127.0.0.1:8767', dir: undefined, keyDir: '/root/inui/.local-poc/sqld-auth' });
  // 本体（置き場所あり）では、INUI_DB_URLを空にしてファイルへ切り替えない（運用コマンドと別のデータを使ってしまうため）。
  for (const env of [
    { INUI_DB_DIR: '/root/inui/.local-poc/sqld', INUI_DB_KEY_DIR: '/root/inui/.local-poc/sqld-auth' },
    { INUI_DB_URL: '', INUI_DB_DIR: '/root/inui/.local-poc/sqld', INUI_DB_KEY_DIR: '/root/inui/.local-poc/sqld-auth' },
  ]) {
    assert.throws(() => dbOptions(env), /^Error: 本体のチェックアウトでは、INUI_DB_URLを空にできません。/, JSON.stringify(env));
  }
  for (const env of [
    { INUI_DB_URL: 'http://127.0.0.1:8767', INUI_DB_DIR: 'relative/sqld', INUI_DB_KEY_DIR: '/root/inui/.local-poc/sqld-auth' },
    { INUI_DB_URL: 'http://127.0.0.1:8767', INUI_DB_DIR: '/root/inui/.local-poc/sqld' },
    { INUI_DB_URL: 'http://127.0.0.1:8767', INUI_DB_KEY_DIR: 'relative/sqld-auth' },
  ]) {
    assert.throws(() => dbOptions(env), /INUI_DB_URL・INUI_DB_DIR・INUI_DB_KEY_DIR/, JSON.stringify(env));
  }
  assert.throws(() => dbOptions({ INUI_DB_URL: 'http://example.com:8767' }), /INUI_DB_URLには/);
});

test('DBサーバーの確認は、トークンのない問い合わせを拒否し、トークンのある問い合わせに応えるときだけ起動済みとする', async () => {
  const URL = 'http://127.0.0.1:8767';
  const OK = { baton: null, results: [{ type: 'ok', response: { type: 'execute' } }, { type: 'ok' }] };
  /** 認証を求めるsqldのふり。トークンが一致した問い合わせだけに応える。 */
  const authenticated = (requests) => async (url, init) => {
    requests.push([url, init.method, init.headers.Authorization, JSON.parse(init.body)]);
    return init.headers.Authorization === 'Bearer test-only-token' ? Response.json(OK) : new Response('', { status: 401 });
  };
  const requests = [];
  assert.equal(await checkDatabase(URL, authenticated(requests), 'test-only-token'), true);
  assert.deepEqual(requests.map(([url, method, authorization]) => [url, method, authorization]),
    [[`${URL}/v2/pipeline`, 'POST', undefined], [`${URL}/v2/pipeline`, 'POST', 'Bearer test-only-token']]);
  assert.equal(requests[1][3].requests[0].stmt.sql, 'SELECT 1');
  // 認証のないサーバー（以前の版で起動したもの等）は、別のサイトからもSQLを受け付けるため再利用しない。
  await assert.rejects(checkDatabase(URL, async () => Response.json(OK), 'test-only-token'), /認証のないDBサーバー/);
  // 別の鍵で起動したサーバーや、鍵がない場合は案内する。
  await assert.rejects(checkDatabase(URL, authenticated([]), 'other-token'), /認証に失敗しました/);
  await assert.rejects(checkDatabase(URL, authenticated([])), /鍵（INUI_DB_KEY_DIR）がない/);
  const refused = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  assert.equal(await checkDatabase(URL, async () => { throw refused; }, 'test-only-token'), false);
  await assert.rejects(checkDatabase(URL, async (_url, init) => init.headers.Authorization
    ? Response.json({ app: 'other' }) : new Response('', { status: 401 }), 'test-only-token'), /別のサービス/);
  await assert.rejects(checkDatabase(URL, async () => new Response('', { status: 404 }), 'test-only-token'), /HTTP 404/);
  await assert.rejects(checkDatabase(URL, async () => { throw new Error(PRIVATE_DETAIL); }, 'test-only-token'),
    (error) => error.message.includes('DBサーバーへの接続を確認できません') && !error.message.includes(PRIVATE_DETAIL));
});
