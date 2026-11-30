// 起動時のデータ読み込み (main.ts の loadData と起動処理) の現在の挙動を固定する。
// 「不具合の固定」と書いたテストは望ましい仕様ではない。直すときはテストも更新する。
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { boot, expense, HOUSEHOLD, KEYS, MONTH, reset, server, settle, stored, useCloud } from './helpers/app.ts';
import { SyncQueueService as Queue } from '../src/services/syncQueue.ts';

beforeEach(reset);

const localExpense = expense('local-1', 'ローカルの記録', { household_id: 'local-household-1' });
const seedLocal = () => localStorage.setItem(KEYS.expenses, JSON.stringify([localExpense]));
const queued = () => Queue.getQueue().map((item) => item.action);
const creates = () => server.calls.filter((c) => c === 'POST rpc/create_household_and_link_profile').length;

test('load_without_config_is_local_only', async () => {
  seedLocal();
  const app = await boot();
  assert.deepEqual(app.shownIds(), ['local-1']);
  assert.deepEqual(server.calls, []);
  assert.match(app.html(), /ローカル\s*</);
});

test('load_cloud_shows_cloud_data', async () => {
  useCloud();
  seedLocal();
  server.expenses = [expense('c1', 'クラウドの記録')];
  const app = await boot();
  assert.deepEqual(app.shownIds(), ['c1']);
  assert.match(app.html(), /クラウド同期中/);
  assert.equal(creates(), 0);
  assert.deepEqual(stored(KEYS.expenses), [localExpense], 'クラウドの支出はローカルに保存しない');
});

test('load_cloud_zero_expenses', async () => {
  useCloud();
  seedLocal();
  const app = await boot();
  await app.done;
  assert.match(app.html(), /クラウド同期中/);
  assert.deepEqual(app.shownIds(), []);
  assert.deepEqual(stored(KEYS.expenses), [localExpense]);
});

test('load_empty_cloud_lists_fall_back_to_local', async () => {
  useCloud();
  localStorage.setItem(KEYS.logs, JSON.stringify([{ id: 'local-log', year_month: MONTH, amount: 1, total_amount: 2 }]));
  localStorage.setItem(KEYS.recurring, JSON.stringify([
    { id: 'local-rec', title: '家賃', amount: 1, category: 'utility', paid_by_name: '夫', split_type: 'ratio', day_of_month: 1 },
  ]));
  const app = await boot();
  assert.deepEqual(app.values('data-delete-log-id'), ['local-log']);
  assert.deepEqual(app.values('data-delete-recurring-id'), ['local-rec']);
});

// 不具合の固定: 起動時に接続できないと、世帯の作成を試みたあとローカル表示になる。
// これは認証済みの場合 (保存されたセッションが有効) の挙動。認証に失敗する場合は auth_failure_* を参照
test('load_network_down_falls_back_to_local', async () => {
  useCloud();
  seedLocal();
  server.mode = 'down';
  const app = await boot();
  assert.deepEqual(app.shownIds(), ['local-1']);
  assert.match(app.html(), /ローカル\s*</);
  assert.equal(creates(), 1);
});

// 不具合の固定: 取得の HTTP エラーを「世帯がない」とみなし、世帯の作成 (RPC と insert) を呼ぶ
test('load_http_error_attempts_household_creation', async () => {
  useCloud();
  seedLocal();
  server.fail = () => 500;
  const app = await boot();
  assert.equal(creates(), 1);
  assert.ok(server.calls.includes('POST households'));
  assert.deepEqual(app.shownIds(), ['local-1']);
});

// 不具合の固定: 一時的な取得エラーのあと作成が成功すると、新しい世帯に切り替わる
test('load_transient_profile_error_switches_household', async () => {
  useCloud();
  let failed = false;
  server.fail = (call) => {
    if (call !== 'GET profiles' || failed) return undefined;
    failed = true;
    return 500;
  };
  const app = await boot();
  assert.equal(creates(), 1, '所属世帯があるのに新規作成する');
  assert.match(app.html(), /クラウド同期中/);

  // 以後の記録は新しい世帯の ID で送られる
  await app.setOnline(false);
  await app.addExpense('切り替え後');
  assert.equal(Queue.getQueue()[0].payload.household_id, 'h-new');
});

// 不具合の固定: 支出の取得に失敗しても、0件と同じ表示になる (エラーを出さない)
test('load_expense_fetch_error_shows_empty', async () => {
  useCloud();
  seedLocal();
  server.expenses = [expense('c1', 'クラウドの記録')];
  server.fail = (call) => (call === 'GET expenses' ? 500 : undefined);
  const app = await boot();
  assert.deepEqual(app.shownIds(), []);
  assert.match(app.html(), /クラウド同期中/);
  assert.deepEqual(app.toasts, []);
});

// 不具合の固定: 読み込みに時間制限がなく、応答がない間は画面が空のまま
test('load_hanging_fetch_renders_nothing', async () => {
  useCloud();
  seedLocal();
  server.mode = 'hang';
  const app = await boot({ expect: 'hang' });
  let finished = false;
  app.done.then(() => (finished = true));
  for (let i = 0; i < 100; i++) await new Promise((r) => setImmediate(r));
  assert.equal(finished, false);
  assert.equal(app.html(), '');
});

// 不具合の固定: 世帯の保存値が null だと起動で例外になり、画面は空
test('null_household_breaks_boot', async () => {
  localStorage.setItem(KEYS.household, 'null');
  const app = await boot({ expect: 'error' });
  await assert.rejects(app.done, TypeError);
  assert.equal(app.html(), '');
});

test('restart_keeps_queue_and_local_records', async () => {
  useCloud();
  localStorage.setItem(KEYS.expenses, '[]');
  const first = await boot();
  await first.setOnline(false);
  await first.addExpense('再起動の前');
  assert.deepEqual(queued(), ['create_expense']);

  server.mode = 'down';
  const second = await boot();
  assert.deepEqual(queued(), ['create_expense']);
  assert.match(second.html(), /再起動の前/);
});

test('boot_flushes_queue', async () => {
  useCloud();
  Queue.enqueue('delete_expense', { id: 'z' });
  const app = await boot();
  assert.ok(server.calls.includes('DELETE expenses'));
  assert.deepEqual(queued(), []);
  assert.ok(app.toasts.some((t) => t.includes('1件')), app.toasts.join());
});

// 不具合の固定 (表示): 起動時の再送に失敗すると項目は残るが、未送信の記録は一覧に出ない
test('boot_flush_failure_keeps_queue', async () => {
  useCloud();
  localStorage.setItem(KEYS.expenses, '[]');
  const first = await boot();
  await first.setOnline(false);
  await first.addExpense('未送信');

  server.expenses = [expense('c1', 'クラウドの記録')];
  server.fail = (call) => (call === 'POST expenses' ? 500 : undefined);
  const second = await boot();
  assert.ok(server.calls.includes('POST expenses'));
  assert.deepEqual(queued(), ['create_expense']);
  assert.deepEqual(second.shownIds(), ['c1']);
  assert.doesNotMatch(second.html(), /未送信/);
  assert.match(second.html(), /同期待機中 \(1件\)/);
});

test('auth_failure_boot_shows_local_without_requests', async () => {
  useCloud();
  seedLocal();
  server.authError = '認証できません';
  const app = await boot();

  assert.deepEqual(server.calls, [], '通信も世帯の作成もしない');
  assert.equal(server.onChange, null, 'Realtime を購読しない');
  assert.deepEqual(app.shownIds(), ['local-1']);
  assert.match(app.html(), /ローカル\s*</);

  // 不具合の固定: このあとの記録は、認証できるようになってもキューに入らない
  server.authError = null;
  await app.addExpense('認証失敗後の記録');
  await app.setOnline(true);
  assert.deepEqual(queued(), []);
  assert.deepEqual(server.calls, []);
  assert.equal(stored(KEYS.expenses)[0].title, '認証失敗後の記録');
});

test('auth_failure_on_connect_reports_auth_error', async () => {
  seedLocal();
  const app = await boot();
  server.authError = '認証できません';
  app.$('#supabase-url').value = 'http://pairpay.invalid';
  app.$('#supabase-anon-key').value = 'test-key';
  await app.submit('#form-supabase-config');

  assert.equal(app.toasts.at(-1), '認証できません');
  assert.deepEqual(server.calls, []);
  assert.deepEqual(app.shownIds(), ['local-1']);
});

test('realtime_change_reloads_expenses_household_and_logs', async () => {
  useCloud();
  server.expenses = [expense('c1', '変更前')];
  server.logs = [{ id: 'log1', year_month: MONTH, amount: 1, total_amount: 2 }];
  const app = await boot();
  const notify = async () => {
    assert.ok(server.onChange, 'Realtime を購読していない');
    const done = server.onChange();
    await settle();
    await done;
  };

  server.expenses = [expense('c2', '変更後')];
  server.household = { ...HOUSEHOLD, user1_name: 'パパ' };
  server.logs = [];
  await notify();
  assert.deepEqual(app.shownIds(), ['c2']);
  assert.match(app.html(), /パパ/);
  assert.deepEqual(app.values('data-delete-log-id'), ['log1'], '精算履歴が0件なら直前の値を残す');

  server.logs = [{ id: 'log2', year_month: MONTH, amount: 3, total_amount: 4 }];
  await notify();
  assert.deepEqual(app.values('data-delete-log-id'), ['log2']);

  // 世帯の取得に失敗したら直前の世帯を残す
  server.household = { ...HOUSEHOLD, user1_name: '取得されない名前' };
  server.fail = (call) => (call === 'GET households' ? 500 : undefined);
  await notify();
  assert.match(app.html(), /パパ/);
  assert.doesNotMatch(app.html(), /取得されない名前/);
});
