/** 自分のタスクの看板の列。APIで完了（done）を指定すると、完了（done）と未着手（todo）の切り替えになる。 */
export const TASK_STATUSES = ['todo', 'doing', 'done'] as const;
export type TaskStatus = typeof TASK_STATUSES[number];

/** inuiの中で自由に作るタスク。doneはstatusがdoneかどうかを表す（2026-12-16にTodo表示を外したが、APIの互換のため残す）。 */
export interface LocalTask {
  id: string;
  title: string;
  status: TaskStatus;
  done: boolean;
  createdAt: string;
}

export const MAX_TITLE_LENGTH = 200;
