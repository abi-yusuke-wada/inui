import { ApiError, isRecord } from '@inui/feature-kit/web';
import type {
  ChangeSummary, CommitSummary, GitErrorCode, GitHubState, Handoff, PullRequestStatus, RepositoryStatus, ResumeResult,
  UpstreamErrorCode, WorktreeStatus,
} from './types.ts';

export type {
  ChangeSummary, CommitSummary, GitErrorCode, GitHubState, Handoff, PullRequestStatus, RepositoryStatus, ResumeResult,
  WorktreeStatus,
} from './types.ts';

// 型の候補と同じ値だけを受け付ける。型の候補を増やした・減らしたときは、ここを直さないと型検査で失敗する。
const keysOf = <T extends string>(record: Record<T, true>) => Object.keys(record) as T[];
const GIT_ERRORS = keysOf<GitErrorCode>({ not_found: true, not_repository: true, unsafe_repository: true, git_failed: true, timeout: true });
const GITHUB_ERRORS = keysOf<'invalid_config' | UpstreamErrorCode>({
  invalid_config: true, upstream_auth: true, upstream_unavailable: true, upstream_timeout: true, upstream_invalid: true,
});
const REVIEWS = keysOf<PullRequestStatus['review']>({ approved: true, changes_requested: true, review_required: true, none: true });
const CHECKS = keysOf<PullRequestStatus['checks']>({ success: true, failure: true, pending: true, none: true, unknown: true });
const GITHUB_URL = /^https:\/\/github\.com\//;

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isString = (value: unknown): value is string => typeof value === 'string';
const optional = <T>(value: unknown, check: (item: unknown) => item is T): boolean => value === undefined || check(value);
const isOneOf = <T extends string>(values: readonly T[]) => (value: unknown): value is T => (values as readonly unknown[]).includes(value);
const isGitError = isOneOf(GIT_ERRORS);

const isGitHubState = (value: unknown): value is GitHubState => isRecord(value) && (
  value.status === 'not_configured' || value.status === 'ok'
  || (value.status === 'error' && isOneOf(GITHUB_ERRORS)(value.code)));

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

const isHandoff = (value: unknown): value is Handoff => isRecord(value)
  && isString(value.worktreePath) && optional(value.branch, isString) && isString(value.path) && isString(value.updatedAt)
  && typeof value.uncommitted === 'boolean' && isString(value.markdown) && typeof value.truncated === 'boolean';

const isPullRequest = (value: unknown): value is PullRequestStatus => isRecord(value)
  && Number.isSafeInteger(value.number) && (value.number as number) > 0 && isString(value.title)
  && isString(value.url) && GITHUB_URL.test(value.url) && isString(value.branch) && typeof value.draft === 'boolean'
  && isOneOf(REVIEWS)(value.review) && isOneOf(CHECKS)(value.checks) && isString(value.updatedAt);

const isRepository = (value: unknown): value is RepositoryStatus => isRecord(value)
  && isString(value.name) && isString(value.path) && optional(value.error, isGitError)
  && optional(value.lastActivityAt, isString)
  && optional(value.github, (github): github is RepositoryStatus['github'] => isRecord(github)
    && isString(github.owner) && isString(github.name))
  && Array.isArray(value.worktrees) && value.worktrees.every(isWorktree) && isCount(value.omittedWorktrees)
  && optional(value.handoff, isHandoff)
  && optional(value.pullRequests, (pulls): pulls is PullRequestStatus[] => Array.isArray(pulls) && pulls.every(isPullRequest))
  && optional(value.omittedPullRequests, isCount);

/** 作業の再開画面の応答を検証する。PRのリンクは github.com の https だけを受け付ける。 */
export function parseResume(value: unknown): ResumeResult {
  if (!isRecord(value)) throw new ApiError('invalid');
  if (value.configured === false) return { configured: false };
  if (value.configured !== true || !isGitHubState(value.github)
    || !Array.isArray(value.repositories) || !value.repositories.every(isRepository)) throw new ApiError('invalid');
  return { configured: true, github: value.github, repositories: value.repositories };
}
