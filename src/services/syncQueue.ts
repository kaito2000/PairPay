import { Expense, SyncQueueAction, SyncQueueItem } from '../types.ts';

const STORAGE_KEY_SYNC_QUEUE = 'pairpay_sync_queue_v1';

const MONTH_LOG_ACTIONS: SyncQueueAction[] = ['add_settlement_log', 'delete_settlement_log_by_month'];
// 月の操作は2系統 (支出の精算状態 / 精算ログ)。同じ世帯・同じ月では、系統ごとに後の操作だけを残す
const MONTH_OP_GROUPS: SyncQueueAction[][] = [
  ['settle_month', 'unsettle_month'],
  MONTH_LOG_ACTIONS,
];

const isMonthOpOf = (item: SyncQueueItem, actions: SyncQueueAction[], householdId: string, yearMonth: string) =>
  actions.includes(item.action) &&
  (item.payload.householdId ?? item.payload.household_id) === householdId &&
  (item.payload.yearMonth ?? item.payload.year_month) === yearMonth;

export class SyncQueueService {
  private static flushing: Promise<unknown> | null = null;

  /**
   * 現在のキューを取得
   */
  static getQueue(): SyncQueueItem[] {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_SYNC_QUEUE);
      if (raw) {
        return JSON.parse(raw);
      }
    } catch (e) {
      console.error('Failed to load sync queue', e);
    }
    return [];
  }

  /**
   * キューを保存
   */
  private static saveQueue(queue: SyncQueueItem[]): void {
    localStorage.setItem(STORAGE_KEY_SYNC_QUEUE, JSON.stringify(queue));
  }

  /**
   * アクションをキューに追加
   */
  static enqueue(action: SyncQueueAction, payload: any): SyncQueueItem {
    let queue = this.getQueue();
    // 同じ支出の古い未送信の編集は、後の編集 (全項目を送る) や削除で不要になる
    if (action === 'update_expense' || action === 'delete_expense') {
      queue = queue.filter((i) => !(i.action === 'update_expense' && i.payload.id === payload.id));
    }
    if (action === 'delete_recurring') {
      queue = queue.filter((i) => !(i.action === 'delete_recurring' && i.payload.id === payload.id));
    }
    const group = MONTH_OP_GROUPS.find((g) => g.includes(action));
    if (group) {
      const householdId = payload.householdId ?? payload.household_id;
      const yearMonth = payload.yearMonth ?? payload.year_month;
      queue = queue.filter((i) => !isMonthOpOf(i, group, householdId, yearMonth));
    }
    const item: SyncQueueItem = {
      id: 'sq-' + Date.now() + '-' + Math.random().toString(36).substring(2, 7),
      action,
      payload,
      timestamp: Date.now(),
    };
    queue.push(item);
    this.saveQueue(queue);
    return item;
  }

  /**
   * 保留中のアイテム数を取得
   */
  static getPendingCount(): number {
    return this.getQueue().length;
  }

  /**
   * 指定したアイテムをキューから削除
   */
  static dequeue(id: string): void {
    const queue = this.getQueue().filter((item) => item.id !== id);
    this.saveQueue(queue);
  }

  /**
   * キューを全クリア
   */
  static clear(): void {
    localStorage.removeItem(STORAGE_KEY_SYNC_QUEUE);
  }

  static find(id: string): SyncQueueItem | undefined {
    return this.getQueue().find((item) => item.id === id);
  }

  /** 指定した支出の、未送信の編集の項目 id */
  static pendingUpdateIds(expenseId: string): string[] {
    return this.getQueue()
      .filter((i) => i.action === 'update_expense' && i.payload.id === expenseId)
      .map((i) => i.id);
  }

  static hasPendingWrite(expenseId: string): boolean {
    return this.getQueue().some(
      (i) => (i.action === 'update_expense' || i.action === 'delete_expense') && i.payload.id === expenseId
    );
  }

  /** 未送信の追加に、端末内の支出 id を対応付ける */
  static setLocalId(id: string, localId: string): void {
    this.saveQueue(this.getQueue().map((i) => (i.id === id ? { ...i, localId } : i)));
  }

  /** 追加が未送信なら、送る内容を編集後の値にして true を返す */
  static updateUnsentCreate(localId: string, expense: Expense): boolean {
    const queue = this.getQueue();
    const item = queue.find((i) => i.action === 'create_expense' && i.localId === localId);
    if (!item) return false;
    const { title, amount, category, paid_by_name, expense_date, split_type, tags } = expense;
    item.payload = { ...item.payload, title, amount, category, paid_by_name, expense_date, split_type, tags };
    this.saveQueue(queue);
    return true;
  }

  /** 追加が未送信なら、取り除いて true を返す */
  static removeUnsentCreate(localId: string): boolean {
    const item = this.getQueue().find((i) => i.action === 'create_expense' && i.localId === localId);
    if (!item) return false;
    this.dequeue(item.id);
    return true;
  }

  /** 精算・取消の後で、未送信の追加・編集が精算状態を戻さないようにする */
  static setPendingSettled(householdId: string, yearMonth: string, isSettled: boolean): void {
    const queue = this.getQueue();
    const targets = queue.filter(
      (i) =>
        (i.action === 'update_expense' || i.action === 'create_expense') &&
        i.payload.household_id === householdId &&
        String(i.payload.expense_date).startsWith(yearMonth)
    );
    if (targets.length === 0) return;
    targets.forEach((i) => (i.payload = { ...i.payload, is_settled: isSettled }));
    this.saveQueue(queue);
  }

  /** 指定した月の、未送信の精算・取消 (精算ログを含む) の項目 id */
  static monthOpIds(householdId: string, yearMonth: string): string[] {
    return this.getQueue()
      .filter((i) => isMonthOpOf(i, MONTH_OP_GROUPS.flat(), householdId, yearMonth))
      .map((i) => i.id);
  }

  /** 指定した月の、未送信の精算ログ操作 (追加・削除) の項目 id */
  static monthLogOpIds(householdId: string, yearMonth: string): string[] {
    return this.getQueue()
      .filter((i) => isMonthOpOf(i, MONTH_LOG_ACTIONS, householdId, yearMonth))
      .map((i) => i.id);
  }

  /** 指定した世帯の、未送信の精算履歴削除が積まれている年月集合 */
  static pendingDeletedLogMonths(householdId: string): Set<string> {
    return new Set(
      this.getQueue()
        .filter(
          (i) =>
            i.action === 'delete_settlement_log_by_month' &&
            (i.payload.householdId ?? i.payload.household_id) === householdId
        )
        .map((i) => String(i.payload.yearMonth ?? i.payload.year_month))
    );
  }

  /** 指定した固定費テンプレート id の、未送信の削除の項目 id */
  static pendingRecurringDeleteIds(templateId: string): string[] {
    return this.getQueue()
      .filter((i) => i.action === 'delete_recurring' && i.payload.id === templateId)
      .map((i) => i.id);
  }

  /** 未送信の削除が積まれている固定費テンプレート id の集合 */
  static pendingRecurringDeleteIdSet(): Set<string> {
    return new Set(
      this.getQueue()
        .filter((i) => i.action === 'delete_recurring' && typeof i.payload?.id === 'string')
        .map((i) => i.payload.id as string)
    );
  }

  /** 指定した月 (支出日が年月で始まる) の、未送信の編集の項目 id */
  static pendingMonthUpdateIds(householdId: string, yearMonth: string): string[] {
    return this.getQueue()
      .filter(
        (i) =>
          i.action === 'update_expense' &&
          i.payload.household_id === householdId &&
          String(i.payload.expense_date).startsWith(yearMonth)
      )
      .map((i) => i.id);
  }

  /** 送信中の処理があれば、終わるまで待つ */
  static async whenIdle(): Promise<void> {
    await this.flushing?.catch(() => {});
  }

  /**
   * キュー内のアイテムを順番に処理し、成功したものを都度削除
   * 送信中に呼ばれた場合は何もしない (同じ項目を二重に送らない)
   */
  static async processQueue(
    executor: (item: SyncQueueItem) => Promise<boolean>
  ): Promise<{ processed: number; succeeded: number; failed: number }> {
    if (this.flushing) return { processed: 0, succeeded: 0, failed: 0 };
    const run = this.runQueue(executor);
    this.flushing = run;
    try {
      return await run;
    } finally {
      this.flushing = null;
    }
  }

  private static async runQueue(
    executor: (item: SyncQueueItem) => Promise<boolean>
  ): Promise<{ processed: number; succeeded: number; failed: number }> {
    const queue = this.getQueue();
    if (queue.length === 0) {
      return { processed: 0, succeeded: 0, failed: 0 };
    }

    let succeeded = 0;
    let failed = 0;

    for (const { id } of queue) {
      // 送信中に取り除かれたり書き換えられたりするので、送る直前に読み直す
      const item = this.find(id);
      if (!item) continue;
      try {
        const ok = await executor(item);
        if (ok) {
          this.dequeue(item.id);
          succeeded++;
        } else {
          failed++;
        }
      } catch (e) {
        console.warn('[SyncQueue] Processing item failed', item, e);
        failed++;
      }
    }

    return { processed: queue.length, succeeded, failed };
  }
}
