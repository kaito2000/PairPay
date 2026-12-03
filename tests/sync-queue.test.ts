// 同期キューの現在の挙動を固定する。
// 「不具合の固定」と書いたテストは望ましい仕様ではない。直すときはテストも更新する。
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { KEYS, reset, stored } from './helpers/app.ts';
import { SyncQueueService as Queue } from '../src/services/syncQueue.ts';

beforeEach(reset);

const enqueue = (...ids: string[]) => ids.forEach((id) => Queue.enqueue('delete_expense', { id }));
const pending = () => Queue.getQueue().map((item) => item.payload.id);

test('empty_queue_is_noop', async () => {
  const result = await Queue.processQueue(async () => assert.fail('executor が呼ばれた'));
  assert.deepEqual(result, { processed: 0, succeeded: 0, failed: 0 });
  assert.equal(localStorage.getItem(KEYS.queue), null);
});

test('queue_survives_reload_from_storage', () => {
  Queue.enqueue('create_expense', { title: 'a' });
  const [item] = stored(KEYS.queue);
  assert.equal(item.action, 'create_expense');
  assert.deepEqual(item.payload, { title: 'a' });
  assert.match(item.id, /^sq-/);
  assert.equal(Queue.getPendingCount(), 1);
});

test('failed_items_remain_in_order', async () => {
  enqueue('a', 'b', 'c');
  // false と例外の両方を失敗として扱う。再送回数の上限はない
  for (let attempt = 0; attempt < 5; attempt++) {
    const result = await Queue.processQueue(async (item) => {
      if (item.payload.id === 'b') throw new Error('boom');
      return false;
    });
    assert.deepEqual(result, { processed: 3, succeeded: 0, failed: 3 });
    assert.deepEqual(pending(), ['a', 'b', 'c']);
  }
});

test('partial_success_keeps_failures', async () => {
  enqueue('a', 'b', 'c');
  const seen: string[] = [];
  const result = await Queue.processQueue(async (item) => {
    seen.push(item.payload.id);
    return item.payload.id !== 'b';
  });
  assert.deepEqual(seen, ['a', 'b', 'c'], '失敗しても後続を処理する');
  assert.deepEqual(result, { processed: 3, succeeded: 2, failed: 1 });
  assert.deepEqual(pending(), ['b']);
});

test('enqueue_during_flush_is_kept', async () => {
  enqueue('a');
  await Queue.processQueue(async () => {
    enqueue('b');
    return true;
  });
  assert.deepEqual(pending(), ['b']);
});

test('succeeded_items_removed_one_by_one', async () => {
  enqueue('a', 'b', 'c');
  // 各項目の送信時点で保存されている内容 = そこで強制終了した場合に残るもの
  const atSend: string[][] = [];
  await Queue.processQueue(async () => {
    atSend.push(pending());
    return true;
  });
  assert.deepEqual(atSend, [['a', 'b', 'c'], ['b', 'c'], ['c']]);
});

test('concurrent_flush_runs_once', async () => {
  enqueue('a');
  const seen: string[] = [];
  const executor = async (item: any) => {
    seen.push(item.payload.id);
    await new Promise((r) => setImmediate(r));
    return true;
  };
  await Promise.all([Queue.processQueue(executor), Queue.processQueue(executor)]);
  assert.deepEqual(seen, ['a']);

  // 終わったあとは、また送信できる
  enqueue('b');
  await Queue.processQueue(executor);
  assert.deepEqual(seen, ['a', 'b']);
});

test('newer_write_replaces_pending_update_of_same_expense', () => {
  const update = (id: string, title: string) => Queue.enqueue('update_expense', { id, title });
  const summary = () => Queue.getQueue().map((i) => [i.action, i.payload.id, i.payload.title ?? null]);
  update('a', 'v1');
  update('b', 'v1');
  update('a', 'v2');
  assert.deepEqual(summary(), [['update_expense', 'b', 'v1'], ['update_expense', 'a', 'v2']]);
  enqueue('a');
  assert.deepEqual(summary(), [['update_expense', 'b', 'v1'], ['delete_expense', 'a', null]]);
});

test('corrupt_queue_reads_empty', () => {
  localStorage.setItem(KEYS.queue, '{broken');
  assert.deepEqual(Queue.getQueue(), []);
  assert.equal(Queue.getPendingCount(), 0);
  assert.equal(localStorage.getItem(KEYS.queue), '{broken', '読むだけでは書き換えない');
  // 不具合の固定: 次の追加で、壊れた保存値は上書きされて失われる
  enqueue('a');
  assert.deepEqual(pending(), ['a']);
});

// 不具合の固定: JSON として正しくても配列でないと例外になる
test('wrong_shape_queue_throws', async () => {
  for (const value of ['{}', 'null']) {
    localStorage.setItem(KEYS.queue, value);
    assert.throws(() => enqueue('a'), TypeError, value);
    await assert.rejects(Queue.processQueue(async () => true), TypeError, value);
    assert.equal(localStorage.getItem(KEYS.queue), value);
  }
});

test('duplicate_delete_recurring_is_deduplicated', () => {
  Queue.enqueue('delete_recurring', { id: 'r1' });
  Queue.enqueue('delete_recurring', { id: 'r2' });
  Queue.enqueue('delete_recurring', { id: 'r1' });
  assert.deepEqual(
    Queue.getQueue().map((i) => [i.action, i.payload.id]),
    [['delete_recurring', 'r2'], ['delete_recurring', 'r1']]
  );
});

test('monthLogOpIds_only_matches_log_actions', () => {
  Queue.enqueue('settle_month', { householdId: 'h1', yearMonth: '2026-11' });
  Queue.enqueue('add_settlement_log', { household_id: 'h1', year_month: '2026-11' });
  Queue.enqueue('unsettle_month', { householdId: 'h1', yearMonth: '2026-10' });
  Queue.enqueue('delete_settlement_log_by_month', { householdId: 'h1', yearMonth: '2026-10' });
  Queue.enqueue('add_settlement_log', { household_id: 'h2', year_month: '2026-11' });

  const h1NovIds = (Queue as any).monthLogOpIds('h1', '2026-11');
  const h1OctIds = (Queue as any).monthLogOpIds('h1', '2026-10');
  assert.deepEqual(
    h1NovIds.map((id: string) => Queue.find(id)?.action),
    ['add_settlement_log']
  );
  assert.deepEqual(
    h1OctIds.map((id: string) => Queue.find(id)?.action),
    ['delete_settlement_log_by_month']
  );
});
