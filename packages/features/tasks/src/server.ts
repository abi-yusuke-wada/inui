import { Hono } from 'hono';
import { checkQuery, invalidInput, isRecord, keysAre, readJson, RequestError } from '@inui/feature-kit/server';
import type { TaskStore } from './store.ts';
import { MAX_TITLE_LENGTH, TASK_STATUSES } from './types.ts';
import type { LocalTask } from './types.ts';

export { TaskStore, taskMigrations } from './store.ts';

const TASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface TaskRoutesOptions {
  store: Pick<TaskStore, 'list' | 'add' | 'setDone' | 'setStatus' | 'remove'>;
}

function taskId(value: string): string {
  if (!TASK_ID.test(value)) invalidInput();
  return value;
}

function notFound(): never {
  throw new RequestError(404, 'task_not_found', '指定したタスクは見つかりませんでした。');
}

/** 自由に作るタスクの保存を提供する。外部のサービスとは通信しない。 */
export function createTaskRoutes({ store }: TaskRoutesOptions): Hono {
  const routes = new Hono();

  routes.get('/tasks/local', async (c) => {
    checkQuery(c, []);
    return c.json({ tasks: await store.list() });
  });

  routes.post('/tasks/local', async (c) => {
    const body = await readJson(c);
    if (!isRecord(body) || !keysAre(body, ['title']) || typeof body.title !== 'string') invalidInput();
    const title = body.title.trim();
    if (title.length < 1 || title.length > MAX_TITLE_LENGTH) invalidInput();
    return c.json({ task: await store.add(title) }, 201);
  });

  routes.patch('/tasks/local/:id', async (c) => {
    const id = taskId(c.req.param('id'));
    const body = await readJson(c);
    // 完了（done）か列（status）の、どちらか1つだけを受け付ける。画面（看板）は列だけを送る。
    if (!isRecord(body) || Object.keys(body).length !== 1) invalidInput();
    let task: LocalTask | undefined;
    if (typeof body.done === 'boolean') task = await store.setDone(id, body.done);
    else if (typeof body.status === 'string' && (TASK_STATUSES as readonly string[]).includes(body.status)) {
      task = await store.setStatus(id, body.status as typeof TASK_STATUSES[number]);
    } else invalidInput();
    if (!task) notFound();
    return c.json({ task });
  });

  routes.delete('/tasks/local/:id', async (c) => {
    if (!(await store.remove(taskId(c.req.param('id'))))) notFound();
    return c.json({ deleted: true });
  });

  return routes;
}
