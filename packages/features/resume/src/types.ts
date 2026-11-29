/** 作業の再開画面に出す、登録したリポジトリの状況。リポジトリが未登録なら、未登録であることだけを返す。 */
export type ResumeResult =
  | { configured: false }
  | { configured: true; repositories: RepositoryStatus[] };

/** gitで読めなかった理由。パスや例外の本文は返さない。 */
export type GitErrorCode = 'not_found' | 'not_repository' | 'unsafe_repository' | 'git_failed' | 'timeout';

export interface RepositoryStatus {
  /** 表示名（登録したパスの最後の部分）。 */
  name: string;
  path: string;
  error?: GitErrorCode;
  /** 各worktreeのHEADのコミット日時のうち、最も新しいもの。並び順に使う。 */
  lastActivityAt?: string;
  worktrees: WorktreeStatus[];
  /** 上限を超えて表示しなかったworktreeの数。 */
  omittedWorktrees: number;
}

export interface WorktreeStatus {
  path: string;
  /** ブランチ名。detached HEADのときはない。 */
  branch?: string;
  error?: GitErrorCode;
  upstream?: { name: string; ahead: number; behind: number };
  changes: ChangeSummary;
  /** 新しい順に、最大5件。 */
  commits: CommitSummary[];
}

export interface ChangeSummary {
  staged: number;
  unstaged: number;
  untracked: number;
  conflicted: number;
  /** 変更のあるファイル（git status の2文字の状態と、リポジトリからの相対パス）。 */
  files: { status: string; path: string }[];
  /** 上限を超えて表示しなかったファイルの数。 */
  omittedFiles: number;
}

export interface CommitSummary {
  sha: string;
  committedAt: string;
  subject: string;
}
