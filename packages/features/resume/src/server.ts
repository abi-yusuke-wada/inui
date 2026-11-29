import { Hono } from 'hono';
import { checkQuery, RequestError } from '@inui/feature-kit/server';
import type { ResumeSources } from './config.ts';
import { createGitRunner, readRepository } from './git.ts';
import type { GitRunner } from './git.ts';
import type { RepositoryStatus, ResumeResult } from './types.ts';

export { readResumeSources } from './config.ts';
export type { ResumeSources } from './config.ts';
export { createGitRunner } from './git.ts';
export type { GitRunner } from './git.ts';

interface ResumeRoutesOptions {
  sources: ResumeSources;
  git?: GitRunner;
}

/** 最近作業したリポジトリを先にする。読めなかったものは、登録した順で後ろにまとめる。 */
function byActivity(a: RepositoryStatus, b: RepositoryStatus): number {
  const time = (repository: RepositoryStatus) => repository.lastActivityAt === undefined ? -Infinity : Date.parse(repository.lastActivityAt);
  return time(b) - time(a) || 0;
}

/**
 * 作業の再開画面のために、登録したリポジトリの状況（worktreeごとのブランチ・変更・最近のコミット）を
 * 読み取って返す。リポジトリには書き込まず、外部とも通信しない。
 */
export function createResumeRoutes({ sources, git = createGitRunner() }: ResumeRoutesOptions): Hono {
  const routes = new Hono();

  routes.get('/resume', async (c) => {
    checkQuery(c, []);
    if (sources.invalid.includes('repositories')) {
      throw new RequestError(503, 'invalid_config', '連携の設定値の形式を確認してください。');
    }
    if (sources.repositories.length === 0) return c.json({ configured: false } satisfies ResumeResult);
    const repositories = await Promise.all(sources.repositories.map((repository) => readRepository(git, repository)));
    repositories.sort(byActivity);
    return c.json({ configured: true, repositories } satisfies ResumeResult);
  });

  return routes;
}
