import { useCallback, useEffect, useState } from 'react';
import { ApiError, errorMessage, fetchJson } from '@inui/feature-kit/web';
import { Feedback, Loading, useLatestRequest } from '@inui/feature-kit/react';
import { parseResume } from './client.ts';
import type {
  ChangeSummary, GitErrorCode, GitHubState, Handoff, PullRequestStatus, RepositoryStatus, ResumeResult, WorktreeStatus,
} from './client.ts';

const GIT_ERRORS: Record<GitErrorCode, string> = {
  not_found: '登録したパスが見つかりません。',
  not_repository: 'gitのリポジトリではありません。',
  unsafe_repository: '所有者が違うため、gitが読み取りを断りました（safe.directory）。',
  git_failed: 'gitで読み取れませんでした。',
  timeout: 'gitの読み取りが時間内に終わりませんでした。',
};
const REVIEWS: Record<Exclude<PullRequestStatus['review'], 'none'>, string> = {
  approved: '承認済み', changes_requested: '修正の依頼', review_required: 'レビュー待ち',
};
const CHECKS: Record<Exclude<PullRequestStatus['checks'], 'none'>, string> = {
  success: 'CI成功', failure: 'CI失敗', pending: 'CI実行中', unknown: 'CI不明',
};

/** 業務APIの失敗は、設定の誤りなら設定の確認を、それ以外は再試行を案内する。 */
function loadError(error: unknown): string {
  if (error instanceof ApiError && error.code === 'invalid_config') {
    return 'リポジトリの登録（INUI_REPOSITORIES）の形式を確認してください。';
  }
  return errorMessage(error, '作業の状況の取得');
}

/** GitHubを読めなかった理由。手元のgitの状況は表示を続ける。 */
function githubNote(state: GitHubState): string | undefined {
  if (state.status === 'ok') return undefined;
  if (state.status === 'not_configured') {
    return 'GitHubとは連携していません。アプリの起動前に環境変数 INUI_GITHUB_TOKEN を設定すると、自分のPRとレビュー・CIの状態も表示できます。';
  }
  if (state.code === 'invalid_config') return 'GitHubの連携設定（INUI_GITHUB_TOKEN）の形式を確認してください。手元の作業の状況だけを表示しています。';
  if (state.code === 'upstream_auth') return 'GitHubの認証に失敗しました。トークンと権限を確認してください。手元の作業の状況だけを表示しています。';
  return 'GitHubから自分のPRを読めませんでした。手元の作業の状況だけを表示しています。再読み込みでもう一度読み取ります。';
}

/** 日時は利用者の端末の時刻で、年を省いて表示する。 */
function formatTime(value: string): string {
  const time = new Date(value);
  return Number.isNaN(time.getTime()) ? value
    : time.toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** 登録したリポジトリの中のworktreeは、リポジトリからの相対パスで示す。 */
function worktreeLabel(repository: RepositoryStatus, path: string): string {
  if (path === repository.path) return '本体';
  return path.startsWith(repository.path + '/') ? path.slice(repository.path.length + 1) : path;
}

export default function ResumeView() {
  const [result, setResult] = useState<ResumeResult>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const requests = useLatestRequest();

  const load = useCallback(async () => {
    const request = requests.begin();
    setLoading(true);
    setError('');
    try {
      const data = parseResume(await fetchJson('/api/resume', { signal: request.signal }));
      if (request.isCurrent()) setResult(data);
    } catch (failure) {
      if (request.isCurrent()) setError(loadError(failure));
    } finally {
      if (request.isCurrent()) setLoading(false);
    }
  }, [requests]);
  useEffect(() => { void load(); }, [load]);

  const note = result?.configured ? githubNote(result.github) : undefined;
  return <div className="panel resume-panel">
    <div className="panel-heading"><p className="eyebrow">RESUME</p><h2>作業の再開</h2>
      <p>登録したリポジトリごとに、引き継ぎメモ、自分のPR、手元の作業の状況を、最近作業した順に並べます。読み取るだけで、リポジトリにもGitHubにも書き込みません。</p></div>
    {result?.configured && <button className="text-button" type="button" disabled={loading} onClick={() => { void load(); }}>再読み込み</button>}
    {loading && <Loading message="リポジトリの状況を読み込んでいます…" />}
    {error && <Feedback message={error} onRetry={() => { void load(); }} />}
    {result && !result.configured && <div className="empty-state" role="status">
      <p>読むリポジトリが登録されていません。</p>
      <span>アプリの起動前に、環境変数 INUI_REPOSITORIES にリポジトリの絶対パスをカンマ区切りで設定すると表示できます。</span>
    </div>}
    {note && <p className="resume-note" role="status">{note}</p>}
    {result?.configured && result.repositories.map((repository) =>
      <Repository key={repository.path} repository={repository} />)}
  </div>;
}

function Repository({ repository }: { repository: RepositoryStatus }) {
  return <section className="resume-repository" aria-label={'リポジトリ ' + repository.name}>
    <header className="resume-repository-heading">
      <h3>{repository.name}</h3>
      <span className="resume-path">{repository.path}</span>
      {repository.lastActivityAt && <span className="resume-time">最終作業 {formatTime(repository.lastActivityAt)}</span>}
    </header>
    {repository.error
      ? <p className="resume-error">{GIT_ERRORS[repository.error]}</p>
      : <>
        <HandoffNote repository={repository} handoff={repository.handoff} />
        {repository.pullRequests && <PullRequests pulls={repository.pullRequests} omitted={repository.omittedPullRequests ?? 0} />}
        <Worktrees repository={repository} />
      </>}
  </section>;
}

/** 引き継ぎメモは、Markdownとして解釈せず、書かれた文字のまま表示する。 */
function HandoffNote({ repository, handoff }: { repository: RepositoryStatus; handoff: Handoff | undefined }) {
  return <section className="resume-block" aria-label="引き継ぎメモ">
    <h4>引き継ぎメモ</h4>
    {!handoff
      ? <p className="resume-meta">引き継ぎメモ（docs/HANDOFF.md）はありません。</p>
      : <>
        <p className="resume-meta">
          {handoff.path}・{handoff.branch ?? worktreeLabel(repository, handoff.worktreePath)}・{handoff.uncommitted ? '未コミット' : 'コミット済み'}・{formatTime(handoff.updatedAt)}
        </p>
        <pre className="resume-handoff">{handoff.markdown}</pre>
        {handoff.truncated && <p className="resume-meta">長いため、先頭の64KBだけを表示しています。</p>}
      </>}
  </section>;
}

function PullRequests({ pulls, omitted }: { pulls: PullRequestStatus[]; omitted: number }) {
  return <section className="resume-block" aria-label="自分のPR">
    <h4>自分のPR<span className="resume-count">{pulls.length + omitted}</span></h4>
    {pulls.length === 0 && <p className="resume-meta">未完了の自分のPRはありません。</p>}
    {pulls.length > 0 && <ul className="resume-list">
      {pulls.map((pull) => <li key={pull.number} className="resume-item">
        <a href={pull.url} target="_blank" rel="noopener noreferrer">
          <span className="resume-key">#{pull.number}</span>
          <span>{pull.title}</span>
        </a>
        <p className="resume-tags">
          {pull.draft && <span className="status-pill">下書き</span>}
          {pull.review !== 'none' && <span className={'status-pill' + (pull.review === 'changes_requested' ? ' resume-alert' : '')}>{REVIEWS[pull.review]}</span>}
          {pull.checks !== 'none' && <span className={'status-pill' + (pull.checks === 'failure' ? ' resume-alert' : '')}>{CHECKS[pull.checks]}</span>}
          <span>{pull.branch}</span>
        </p>
      </li>)}
    </ul>}
    {omitted > 0 && <p className="resume-meta">ほかに{omitted}件のPRがあります（更新が新しい20件まで表示）。GitHubで確認してください。</p>}
  </section>;
}

function Worktrees({ repository }: { repository: RepositoryStatus }) {
  return <section className="resume-block" aria-label="worktree">
    <h4>worktree<span className="resume-count">{repository.worktrees.length + repository.omittedWorktrees}</span></h4>
    <ul className="resume-list">
      {repository.worktrees.map((worktree) => <li key={worktree.path} className="resume-item">
        <p className="resume-branch">
          <strong>{worktree.branch ?? '（ブランチなし）'}</strong>
          {worktree.upstream && <span className="resume-upstream">
            <span aria-hidden="true">↑{worktree.upstream.ahead} ↓{worktree.upstream.behind}</span>
            <span className="visually-hidden">{worktree.upstream.name}より{worktree.upstream.ahead}件進み、{worktree.upstream.behind}件遅れ</span>
          </span>}
          <span className="resume-path">{worktreeLabel(repository, worktree.path)}</span>
        </p>
        {worktree.error ? <p className="resume-error">{GIT_ERRORS[worktree.error]}</p> : <WorktreeDetail worktree={worktree} />}
      </li>)}
    </ul>
    {repository.omittedWorktrees > 0 && <p className="resume-meta">ほかに{repository.omittedWorktrees}個のworktreeがあります（8個まで表示）。</p>}
  </section>;
}

/** 変更の件数は、0でないものだけを並べる。 */
function changeText(changes: ChangeSummary): string {
  const parts = ([['ステージ済み', changes.staged], ['未ステージ', changes.unstaged], ['未追跡', changes.untracked], ['競合', changes.conflicted]] as const)
    .filter(([, count]) => count > 0).map(([label, count]) => `${label}${count}`);
  return parts.length === 0 ? '変更なし' : '変更: ' + parts.join('・');
}

function WorktreeDetail({ worktree }: { worktree: WorktreeStatus }) {
  const { changes, commits } = worktree;
  return <>
    <p className="resume-meta">{changeText(changes)}</p>
    {changes.files.length > 0 && <ul className="resume-files" aria-label="変更のあるファイル">
      {changes.files.map((file) => <li key={file.status + file.path}><code>{file.status}</code> {file.path}</li>)}
    </ul>}
    {changes.omittedFiles > 0 && <p className="resume-meta">ほかに{changes.omittedFiles}件のファイルに変更があります。</p>}
    {commits.length > 0 && <ol className="resume-commits" aria-label="最近のコミット">
      {commits.map((commit) => <li key={commit.sha}>
        <code>{commit.sha.slice(0, 7)}</code> <time dateTime={commit.committedAt}>{formatTime(commit.committedAt)}</time> {commit.subject}
      </li>)}
    </ol>}
  </>;
}
