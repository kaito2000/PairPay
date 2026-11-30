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

// 不具合の固定: 送信中に積んだ項目は、処理後の保存で上書きされて消える
test('enqueue_during_flush_is_lost', async () => {
  enqueue('a');
  await Queue.processQueue(async () => {
    enqueue('b');
    return true;
  });
  assert.deepEqual(pending(), []);
});

// 不具合の固定: 排他がないので、並行して送信すると同じ項目を2回実行する
test('concurrent_flush_runs_twice', async () => {
  enqueue('a');
  const seen: string[] = [];
  const executor = async (item: any) => {
    seen.push(item.payload.id);
    await new Promise((r) => setImmediate(r));
    return true;
  };
  await Promise.all([Queue.processQueue(executor), Queue.processQueue(executor)]);
  assert.deepEqual(seen, ['a', 'a']);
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
