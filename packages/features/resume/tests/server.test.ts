import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { Hono } from 'hono';
import { RequestError } from '@inui/feature-kit/server';
import { createResumeRoutes } from '../src/server.ts';
import type { GitRunner, ResumeSources } from '../src/server.ts';
import { createRepository, temporaryDirectory } from './repository.ts';

function app(sources: ResumeSources, git?: GitRunner) {
  const root = new Hono();
  root.route('/api', createResumeRoutes({ sources, ...(git ? { git } : {}) }));
  root.onError((error, c) => error instanceof RequestError
    ? c.json({ error: { code: error.code } }, error.status)
    : c.json({ error: { code: 'internal_error' } }, 500));
  return (path = '/api/resume') => root.request('http://127.0.0.1' + path);
}

test('リポジトリが未登録なら未登録であることだけを返し、gitを呼ばない', async () => {
  const git: GitRunner = async () => { throw new Error('gitを呼んではいけない'); };
  const response = await app({ repositories: [], invalid: [] }, git)();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { configured: false });
});

test('登録の形式が誤っていれば503で案内し、クエリは受け付けない', async () => {
  const invalid = await app({ repositories: [], invalid: ['repositories'] })();
  assert.equal(invalid.status, 503);
  assert.deepEqual(await invalid.json(), { error: { code: 'invalid_config' } });
  assert.equal((await app({ repositories: [], invalid: [] })('/api/resume?repository=inui')).status, 400);
});

test('最近作業したリポジトリを先に並べ、読めなかったものは後ろにまとめる', async (t) => {
  const old = createRepository(t);
  old.commit('前の作業', { 'a.txt': 'a\n' }, '2026-11-10T09:00:00+09:00');
  const recent = createRepository(t);
  recent.commit('今日の作業', { 'a.txt': 'a\n' }, '2026-11-18T09:00:00+09:00');
  recent.git('remote', 'add', 'origin', 'git@github.com:example/inui.git');
  const missing = join(temporaryDirectory(t), 'missing');
  const sources: ResumeSources = {
    repositories: [{ name: 'missing', path: missing }, { name: 'old', path: old.dir }, { name: 'recent', path: recent.dir }],
    invalid: [],
  };
  const body = await (await app(sources)()).json();
  assert.deepEqual(Object.keys(body), ['configured', 'repositories']);
  assert.deepEqual(body.repositories.map((repository: { name: string; error?: string }) => [repository.name, repository.error]),
    [['recent', undefined], ['old', undefined], ['missing', 'not_found']]);
  assert.equal(body.repositories[0].worktrees[0].commits[0].subject, '今日の作業');
  // originがGitHubでも、GitHubの情報や引き継ぎメモは返さない。
  assert.deepEqual(Object.keys(body.repositories[0]).sort(), ['lastActivityAt', 'name', 'omittedWorktrees', 'path', 'worktrees']);
});
