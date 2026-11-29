import { ApiError, isRecord } from '@inui/feature-kit/web';
import type { ChangeSummary, CommitSummary, GitErrorCode, RepositoryStatus, ResumeResult, WorktreeStatus } from './types.ts';

export type { ChangeSummary, CommitSummary, GitErrorCode, RepositoryStatus, ResumeResult, WorktreeStatus } from './types.ts';

// 型の候補と同じ値だけを受け付ける。型の候補を増やした・減らしたときは、ここを直さないと型検査で失敗する。
const GIT_ERRORS = Object.keys({
  not_found: true, not_repository: true, unsafe_repository: true, git_failed: true, timeout: true,
} satisfies Record<GitErrorCode, true>);

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isString = (value: unknown): value is string => typeof value === 'string';
const optional = <T>(value: unknown, check: (item: unknown) => item is T): boolean => value === undefined || check(value);
const isGitError = (value: unknown): value is GitErrorCode => GIT_ERRORS.includes(value as string);

const isChanges = (value: unknown): value is ChangeSummary => isRecord(value)
  && isCount(value.staged) && isCount(value.unstaged) && isCount(value.untracked) && isCount(value.conflicted)
  && isCount(value.omittedFiles) && Array.isArray(value.files)
  && value.files.every((file) => isRecord(file) && isString(file.status) && isString(file.path));

const isCommit = (value: unknown): value is CommitSummary => isRecord(value)
  && isString(value.sha) && isString(value.committedAt) && isString(value.subject);

const isWorktree = (value: unknown): value is WorktreeStatus => isRecord(value)
  && isString(value.path) && optional(value.branch, isString) && optional(value.error, isGitError)
  && optional(value.upstream, (upstream): upstream is WorktreeStatus['upstream'] => isRecord(upstream)
    && isString(upstream.name) && isCount(upstream.ahead) && isCount(upstream.behind))
  && isChanges(value.changes) && Array.isArray(value.commits) && value.commits.every(isCommit);

const isRepository = (value: unknown): value is RepositoryStatus => isRecord(value)
  && isString(value.name) && isString(value.path) && optional(value.error, isGitError)
  && optional(value.lastActivityAt, isString)
  && Array.isArray(value.worktrees) && value.worktrees.every(isWorktree) && isCount(value.omittedWorktrees);

/** 作業の再開画面の応答を検証する。 */
export function parseResume(value: unknown): ResumeResult {
  if (!isRecord(value)) throw new ApiError('invalid');
  if (value.configured === false) return { configured: false };
  if (value.configured !== true || !Array.isArray(value.repositories) || !value.repositories.every(isRepository)) {
    throw new ApiError('invalid');
  }
  return { configured: true, repositories: value.repositories };
}
