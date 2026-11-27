import { apply, type Command, type Selection, type Snapshot, type Timeline, type Workspace } from './editor-state.ts';

type Batch = { key: string; body: { baseEpisodeRevisionId: string; baseTimelineRevisionId: string; commands: Command[] } };
type View = { frame: number; selection: Selection | null; zoom: number };
type History = { forward: Command[]; inverse: Command[] };
type Journal = {
  base: Snapshot; pending: Command[]; inFlight: Batch | null; view: View;
  undo: History[]; redo: History[]; blocked: string | null;
};
type Saved = { ack: string; canonicalRevision: Snapshot };
export type SaveState = { draft: Timeline; record: Journal; workspace: Workspace;
  status: 'saved' | 'pending' | 'saving' | 'retry' | 'blocked'; message: string };

class HttpFailure extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
export async function request<T>(path: string, init?: RequestInit) {
  const response = await fetch(path, { ...init, cache: 'no-store', signal: AbortSignal.timeout(14000) });
  const json = await response.json().catch(() => null);
  if (!response.ok) throw new HttpFailure(response.status, json?.message || '无法读取剪辑工作台');
  if (!json) throw new Error('时间线返回了无效响应');
  return json as T;
}

function storage() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const operation = indexedDB.open('storypilot-timeline', 1);
    operation.onupgradeneeded = () => operation.result.createObjectStore('journals');
    operation.onsuccess = () => resolve(operation.result);
    operation.onerror = () => reject(operation.error);
  });
}
function read(db: IDBDatabase, key: string) {
  return new Promise<Journal | undefined>((resolve, reject) => {
    const operation = db.transaction('journals').objectStore('journals').get(key);
    operation.onsuccess = () => resolve(operation.result);
    operation.onerror = () => reject(operation.error);
  });
}
function write(db: IDBDatabase, key: string, value: Journal) {
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction('journals', 'readwrite');
    tx.objectStore('journals').put(value, key);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('本地草稿写入中断'));
  });
}

async function claimTab() {
  let id = sessionStorage.getItem('storypilot-timeline-tab') || crypto.randomUUID();
  while (navigator.locks) {
    const name = 'storypilot-timeline-tab:' + id;
    const acquired = await new Promise<boolean>((resolve, reject) => {
      navigator.locks.request(name, { ifAvailable: true }, async lock => {
        if (!lock) { resolve(false); return; }
        resolve(true);
        // The browser releases a document's lock when it leaves the tab.
        await new Promise<void>(() => {});
      }).catch(reject);
    });
    if (acquired) break;
    id = crypto.randomUUID();
  }
  sessionStorage.setItem('storypilot-timeline-tab', id);
  return id;
}

function fresh(base: Snapshot, view: View = { frame: 0, selection: null, zoom: 1 }): Journal {
  return { base, pending: [], inFlight: null, view, undo: [], redo: [], blocked: null };
}

export class SaveQueue {
  static async open(path: string) {
    const workspace = await request<Workspace>(path);
    const [db, tab] = await Promise.all([storage(), claimTab()]);
    const key = workspace.scope + ':' + path + ':' + tab;
    const existing = await read(db, key);
    let record = fresh(workspace.snapshot, existing?.view);
    if (existing?.pending.length) record = existing;
    else if (existing?.base.timelineRevisionId === workspace.snapshot.timelineRevisionId) {
      record = { ...record, undo: existing.undo, redo: existing.redo };
    }
    const queue = new SaveQueue(path, db, key, workspace, record);
    await write(db, key, record);
    queue.schedule();
    return queue;
  }

  state: SaveState;
  onChange?: (state: SaveState) => void;
  private lane: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;

  private constructor(private path: string, private db: IDBDatabase, private key: string,
    workspace: Workspace, record: Journal) {
    this.state = this.derive(record, workspace);
    window.addEventListener('online', () => this.retry());
  }

  private derive(record: Journal, workspace = this.state.workspace): SaveState {
    let draft = record.base.timeline;
    let message = record.blocked ?? '';
    try {
      if (record.pending.length) draft = apply(draft, record.pending, workspace.catalog).draft;
    } catch {
      message ||= '本地编辑无法预览，可以保存副本或重新载入服务端版本。';
    }
    return { record, draft, workspace, status: message ? 'blocked' : record.pending.length ? 'pending' : 'saved', message };
  }

  private publish(state: SaveState) {
    this.state = state;
    this.onChange?.(state);
  }

  private enqueue<T>(work: () => Promise<T>) {
    const next = this.lane.then(work);
    this.lane = next.catch(() => {});
    return next;
  }

  private async persist(record: Journal, workspace = this.state.workspace) {
    const next = this.derive(record, workspace);
    await write(this.db, this.key, record);
    this.publish(next);
  }

  edit(commands: Command[], mode: 'edit' | 'undo' | 'redo' = 'edit') {
    return this.enqueue(async () => {
      const { record, draft, workspace, status } = this.state;
      if (status === 'blocked') throw new Error('先处理保存冲突，再继续编辑。');
      const entry = (mode === 'undo' ? record.undo : record.redo).at(-1);
      if (mode !== 'edit' && !entry) return;
      const forward = mode === 'undo' ? entry!.inverse : mode === 'redo' ? entry!.forward : commands;
      if (!forward.length) return;
      const { inverse } = apply(draft, forward, workspace.catalog);
      const undo = mode === 'undo' ? record.undo.slice(0, -1) : [...record.undo, { forward, inverse }].slice(-40);
      const redo = mode === 'undo' ? [...record.redo, entry!] : mode === 'redo' ? record.redo.slice(0, -1) : [];
      await this.persist({ ...record, pending: [...record.pending, ...forward], undo, redo });
      this.schedule();
    });
  }

  view(patch: Partial<View>) {
    return this.enqueue(async () => {
      const { record } = this.state;
      const next = { ...record, view: { ...record.view, ...patch } };
      await write(this.db, this.key, next);
      this.publish({ ...this.state, record: next });
    });
  }

  retry() { this.schedule(0); }

  private schedule(delay = 400) {
    clearTimeout(this.timer);
    if (!this.state.record.pending.length || this.state.status === 'blocked') return;
    this.timer = setTimeout(() => void this.flush(), delay);
  }

  private async flush() {
    if (this.running) return;
    this.running = true;
    let succeeded = false;
    try {
      const batch = await this.enqueue(async () => {
        const { record } = this.state;
        if (!record.pending.length || this.state.status === 'blocked') return null;
        const inFlight = record.inFlight ?? { key: crypto.randomUUID(), body: {
          baseEpisodeRevisionId: record.base.episodeRevisionId,
          baseTimelineRevisionId: record.base.timelineRevisionId,
          commands: record.pending.slice(0, 100)
        } };
        if (!record.inFlight) await this.persist({ ...record, inFlight });
        this.publish({ ...this.state, status: 'saving', message: '' });
        return inFlight;
      });
      if (!batch) return;
      const result = await request<Saved>(this.path, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': batch.key },
        body: JSON.stringify(batch.body)
      });
      if (result.ack !== batch.key || !result.canonicalRevision?.timeline) throw new Error('保存确认不完整');
      await this.enqueue(async () => {
        const { record } = this.state;
        await this.persist({ ...record, base: result.canonicalRevision,
          pending: record.pending.slice(batch.body.commands.length), inFlight: null, blocked: null });
      });
      succeeded = true;
    } catch (error) {
      const permanent = error instanceof HttpFailure && [401, 403, 404, 409, 413, 422].includes(error.status);
      const message = error instanceof HttpFailure ? error.message : '连接或本地存储暂时不可用，请重试保存。';
      if (permanent) {
        await this.enqueue(async () => {
          const { record } = this.state;
          try { await this.persist({ ...record, blocked: message }); }
          catch { this.publish({ ...this.state, status: 'blocked', message }); }
        });
      } else this.publish({ ...this.state, status: 'retry', message });
    } finally {
      this.running = false;
      if (succeeded) this.schedule();
    }
  }

  refresh() {
    return this.enqueue(async () => {
      if (this.running || this.state.record.pending.length) return;
      const workspace = await request<Workspace>(this.path);
      if (workspace.scope !== this.state.workspace.scope) throw new Error('账号已切换，请重新打开工作台。');
      const record = this.state.record;
      await this.persist(record.base.timelineRevisionId === workspace.snapshot.timelineRevisionId
        ? record : fresh(workspace.snapshot,record.view),workspace);
    });
  }

  reload() {
    return this.enqueue(async () => {
      if (this.running) throw new Error('请等待当前批次保存结束。');
      const workspace = await request<Workspace>(this.path);
      if (workspace.scope !== this.state.workspace.scope) throw new Error('账号已切换，请重新打开工作台。');
      await this.persist(fresh(workspace.snapshot, this.state.record.view), workspace);
    });
  }

  copy() {
    const { record } = this.state;
    return JSON.stringify({ base: record.base, commands: record.pending, inFlight: record.inFlight, view: record.view }, null, 2);
  }
}
