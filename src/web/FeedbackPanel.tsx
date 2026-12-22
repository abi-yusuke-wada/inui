import { useEffect, useRef, useState } from 'react';
import { Feedback, useLatestRequest } from '@inui/feature-kit/react';
import { feedbackErrorMessage, fetchJson, parseFeedbackIssue, parseFeedbackStatus } from './api.ts';
import type { FeedbackEntry, FeedbackIssue, Screen } from './api.ts';

// サーバーの上限（src/feedback.ts）と同じ。
const MAX_TITLE = 100;
const MAX_BODY = 4000;
const ENTRY_LABELS: Record<FeedbackEntry, string> = { intent: '自然言語UI', legacy: 'メニュー（旧形式）' };

/**
 * 気づいたことをGitHubのIssueとして送るパネル（ADR-0014）。
 * 閉じても部品は残し、書きかけの内容と送信中の結果を保つ（再読み込みでは消える）。
 */
export function FeedbackPanel({ open, screen, screenLabel, entry, onClose }: {
  open: boolean;
  screen: Screen | null;
  /** 表示中の画面の名前。画面を開いていなければnull。 */
  screenLabel: string | null;
  entry: FeedbackEntry;
  onClose: () => void;
}) {
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [configured, setConfigured] = useState<boolean>();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();
  const [created, setCreated] = useState<FeedbackIssue>();
  const sendingRef = useRef(false);
  const titleField = useRef<HTMLInputElement>(null);
  const statusRequest = useLatestRequest();
  const sendRequest = useLatestRequest();

  // 開いたときだけ件名欄へフォーカスを移す。設定の確認が終わったときには移さない（内容欄で入力中のことがあるため）。
  useEffect(() => {
    if (open) titleField.current?.focus();
  }, [open]);

  // 開くたびに送信先の設定を確かめ直す。トークンを設定してアプリを起動し直した後も、同じタブで書きかけを送れるようにする
  // （確かめ終わるまでは前の結果のままにし、未設定のあいだは送らない）。確かめられなければ送信の結果で案内する。
  useEffect(() => {
    if (!open) return;
    const request = statusRequest.begin();
    fetchJson('/api/feedback', { signal: request.signal })
      .then((value) => { if (request.isCurrent()) setConfigured(parseFeedbackStatus(value)); })
      .catch(() => {});
  }, [open, statusRequest]);

  async function send() {
    const trimmedTitle = title.trim();
    const trimmedBody = body.trim();
    if (!trimmedTitle || !trimmedBody || sendingRef.current) return;
    sendingRef.current = true;
    const request = sendRequest.begin();
    setSending(true);
    setError(undefined);
    setCreated(undefined);
    try {
      const issue = parseFeedbackIssue(await fetchJson('/api/feedback', {
        method: 'POST', body: { title: trimmedTitle, body: trimmedBody, screen, entry }, signal: request.signal,
      }));
      if (!request.isCurrent()) return;
      setCreated(issue);
      setTitle('');
      setBody('');
    } catch (caught) {
      if (request.isCurrent()) setError(feedbackErrorMessage(caught));
    } finally {
      sendingRef.current = false;
      if (request.isCurrent()) setSending(false);
    }
  }

  if (!open) return null;
  return <section className="feedback-panel" id="feedback-panel" aria-labelledby="feedback-panel-title"
    onKeyDown={(event) => {
      // 日本語入力の変換をEscで取り消したときは、パネルを閉じない。
      if (event.key === 'Escape' && !event.nativeEvent.isComposing) onClose();
    }}>
    <div className="chat-panel-header">
      <h2 id="feedback-panel-title">フィードバック</h2>
      <button className="chat-close" type="button" onClick={onClose}>
        <span aria-hidden="true">×</span><span className="visually-hidden">閉じる</span>
      </button>
    </div>
    <p className="feedback-note">
      気づいたことや直してほしいことを、GitHubのIssueとして送ります。リポジトリは公開されており、送った内容は誰でも見られます。業務の情報や人名は書かないでください。
    </p>
    {configured === false && <div className="feedback feedback-info" role="status">
      <p>送信先が設定されていません。INUI_FEEDBACK_TOKENを設定して、アプリを起動し直してください。</p>
    </div>}
    <form className="feedback-form" onSubmit={(event) => { event.preventDefault(); void send(); }}>
      <label htmlFor="feedback-title">件名</label>
      <input id="feedback-title" ref={titleField} maxLength={MAX_TITLE} value={title} disabled={sending}
        onChange={(event) => setTitle(event.target.value)} />
      <label htmlFor="feedback-body">内容</label>
      <textarea id="feedback-body" rows={6} maxLength={MAX_BODY} value={body} disabled={sending}
        onChange={(event) => setBody(event.target.value)} />
      <p className="feedback-note">
        一緒に送る情報：表示中の画面（{screenLabel ?? 'なし'}）、入口（{ENTRY_LABELS[entry]}）
      </p>
      <button className="button button-primary" type="submit"
        disabled={sending || configured === false || !title.trim() || !body.trim()}>
        {sending ? '送信しています…' : 'Issueを作る'}
      </button>
    </form>
    {error && <Feedback message={error} />}
    {created && <div className="feedback feedback-success" role="status">
      <p>Issue #{created.number} を作りました。</p>
      <p><a href={created.url} target="_blank" rel="noreferrer">GitHubで開く</a></p>
    </div>}
  </section>;
}
