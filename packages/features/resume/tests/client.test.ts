import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiError } from '@inui/feature-kit/web';
import { parseResume } from '../src/client.ts';
import type { ResumeResult } from '../src/client.ts';

/** 業務APIが返しうる項目をひととおり含む応答と、崩すための各部分。 */
function sample() {
  const changes = { staged: 1, unstaged: 0, untracked: 1, conflicted: 0, files: [{ status: 'M ', path: 'src/a.ts' }], omittedFiles: 0 };
  const upstream = { name: 'origin/feat/resume', ahead: 1, behind: 0 };
  const commit = { sha: 'a'.repeat(40), committedAt: '2026-11-29T12:00:00Z', subject: 'feat: 画面' };
  const repository = {
    name: 'inui', path: '/work/inui', lastActivityAt: '2026-11-29T12:00:00Z',
    worktrees: [{ path: '/work/inui', branch: 'feat/resume', upstream, changes, commits: [commit] }, {
      path: '/work/inui/.worktrees/old', error: 'not_found',
      changes: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0, files: [], omittedFiles: 0 }, commits: [],
    }],
    omittedWorktrees: 0,
  };
  const gone = { name: 'gone', path: '/work/gone', error: 'not_found', worktrees: [], omittedWorktrees: 0 };
  const body = { configured: true, repositories: [repository, gone] };
  return { body, repository, gone, changes, upstream, commit };
}

test('未登録と、項目のそろった応答を受け付ける', () => {
  assert.deepEqual(parseResume({ configured: false }), { configured: false });
  assert.deepEqual(parseResume(sample().body), sample().body as ResumeResult);
});

const corruptions: [string, (parts: ReturnType<typeof sample>) => void][] = [
  ['configuredがない', ({ body }) => { Reflect.deleteProperty(body, 'configured'); }],
  ['リポジトリが配列でない', ({ body }) => { Reflect.set(body, 'repositories', {}); }],
  ['gitのエラーコードが未知', ({ gone }) => { gone.error = 'EACCES /home/user'; }],
  ['worktreeの件数が負', ({ repository }) => { repository.omittedWorktrees = -1; }],
  ['変更の件数が小数', ({ changes }) => { changes.staged = 1.5; }],
  ['ファイルのパスが文字列でない', ({ changes }) => { Reflect.set(changes.files[0] as object, 'path', 1); }],
  ['先行の件数が文字列', ({ upstream }) => { Reflect.set(upstream, 'ahead', '1'); }],
  ['コミットの件名がない', ({ commit }) => { Reflect.deleteProperty(commit, 'subject'); }],
];

for (const [name, corrupt] of corruptions) {
  test(`形の崩れた応答を拒否する: ${name}`, () => {
    const parts = sample();
    corrupt(parts);
    assert.throws(() => parseResume(parts.body), (error: unknown) => error instanceof ApiError && error.kind === 'invalid');
  });
}

test('オブジェクトでない応答を拒否する', () => {
  for (const value of [null, [], 'configured', 1]) {
    assert.throws(() => parseResume(value), ApiError);
  }
});
