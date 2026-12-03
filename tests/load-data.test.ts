// 起動時のデータ読み込み (main.ts の loadData と起動処理) の現在の挙動を固定する。
// 「不具合の固定」と書いたテストは望ましい仕様ではない。直すときはテストも更新する。
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { boot, expense, HOUSEHOLD, KEYS, MONTH, reset, server, settle, stored, useCloud } from './helpers/app.ts';
import { SupabaseService } from '../src/services/supabaseService.ts';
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

test('load_empty_cloud_lists_do_not_fall_back_to_local', async () => {
  useCloud();
  localStorage.setItem(KEYS.logs, JSON.stringify([{ id: 'local-log', year_month: MONTH, amount: 1, total_amount: 2 }]));
  localStorage.setItem(KEYS.recurring, JSON.stringify([
    { id: 'local-rec', title: '家賃', amount: 1, category: 'utility', paid_by_name: '夫', split_type: 'ratio', day_of_month: 1 },
  ]));
  const app = await boot();
  assert.deepEqual(app.values('data-delete-log-id'), []);
  assert.deepEqual(app.values('data-delete-recurring-id'), []);
});

test('load_failed_cloud_lists_fall_back_to_local', async () => {
  useCloud();
  localStorage.setItem(KEYS.logs, JSON.stringify([{ id: 'local-log', year_month: MONTH, amount: 1, total_amount: 2 }]));
  localStorage.setItem(KEYS.recurring, JSON.stringify([
    { id: 'local-rec', title: '家賃', amount: 1, category: 'utility', paid_by_name: '夫', split_type: 'ratio', day_of_month: 1 },
  ]));
  server.fail = (call) =>
    call === 'GET settlement_logs' || call === 'GET recurring_templates' ? 500 : undefined;
  const app = await boot();
  assert.deepEqual(app.values('data-delete-log-id'), ['local-log']);
  assert.deepEqual(app.values('data-delete-recurring-id'), ['local-rec']);
});

// 起動時に接続できないと、世帯を作らずローカル表示になる。
// これは認証済みの場合 (保存されたセッションが有効) の挙動。認証に失敗する場合は auth_failure_* を参照
test('load_network_down_falls_back_to_local', async () => {
  useCloud();
  seedLocal();
  server.mode = 'down';
  const app = await boot();
  assert.deepEqual(app.shownIds(), ['local-1']);
  assert.match(app.html(), /ローカル\s*</);
  assert.equal(creates(), 0);
});

// 取得の HTTP エラーでは世帯を作らず、ローカル表示になる
test('load_http_error_does_not_create_household', async () => {
  useCloud();
  seedLocal();
  server.fail = () => 500;
  const app = await boot();
  assert.equal(creates(), 0);
  assert.ok(!server.calls.includes('POST households'));
  assert.match(app.html(), /ローカル\s*</);
  assert.deepEqual(app.shownIds(), ['local-1']);
});

// 一時的な取得エラーでは新しい世帯を作らず、再試行 (再起動) で元の世帯が見える
test('load_transient_profile_error_recovers_household', async () => {
  useCloud();
  seedLocal();
  server.expenses = [expense('c1', '元の世帯の記録')];
  let failed = false;
  server.fail = (call) => {
    if (call !== 'GET profiles' || failed) return undefined;
    failed = true;
    return 500;
  };
  const first = await boot();
  assert.equal(creates(), 0, '取得エラー時は世帯を作らない');
  assert.match(first.html(), /ローカル\s*</);
  assert.deepEqual(first.shownIds(), ['local-1']);

  // 再読み込みでエラーが解消すれば、元の世帯のままクラウド同期に復帰する
  const second = await boot();
  assert.equal(creates(), 0);
  assert.match(second.html(), /クラウド同期中/);
  assert.deepEqual(second.shownIds(), ['c1']);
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

  // 認証回復後に online へ復帰するとクラウド同期に復帰し、以後の支出がクラウドへ届く
  server.authError = null;
  await app.setOnline(true);
  assert.match(app.html(), /クラウド同期中/);
  await app.addExpense('認証回復後の記録');
  assert.ok(server.calls.includes('POST expenses'));
  assert.equal(server.requests.some((r) => r.call === 'POST expenses' && r.body?.title === '認証回復後の記録'), true);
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
  assert.deepEqual(app.values('data-delete-log-id'), [], 'クラウドが0件を返したら精算履歴も空になる');

  server.logs = [{ id: 'log2', year_month: MONTH, amount: 3, total_amount: 4 }];
  await notify();
  assert.deepEqual(app.values('data-delete-log-id'), ['log2']);

  // 精算履歴と世帯の取得に失敗したら直前の値を残す
  server.household = { ...HOUSEHOLD, user1_name: '取得されない名前' };
  server.logs = [];
  server.fail = (call) => (call === 'GET households' || call === 'GET settlement_logs' ? 500 : undefined);
  await notify();
  assert.match(app.html(), /パパ/);
  assert.doesNotMatch(app.html(), /取得されない名前/);
  assert.deepEqual(app.values('data-delete-log-id'), ['log2']);
});

test('load_unaffiliated_user_creates_household', async () => {
  useCloud();
  server.profile = null;
  const app = await boot();
  assert.equal(creates(), 1);
  assert.match(app.html(), /クラウド同期中/);
});

test('load_unaffiliated_null_household_id_creates_household', async () => {
  useCloud();
  server.profile = { household_id: null, display_name: '夫' };
  const app = await boot();
  assert.equal(creates(), 1);
  assert.match(app.html(), /クラウド同期中/);
});

test('load_auth_expired_401_does_not_create_household', async () => {
  useCloud();
  seedLocal();
  server.fail = () => 401;
  const app = await boot();
  assert.equal(creates(), 0);
  assert.match(app.html(), /ローカル\s*</);
  assert.deepEqual(app.shownIds(), ['local-1']);
});

test('load_missing_household_row_does_not_create_household', async () => {
  useCloud();
  seedLocal();
  server.household = null;
  const app = await boot();
  assert.equal(creates(), 0);
  assert.match(app.html(), /ローカル\s*</);
  assert.deepEqual(app.shownIds(), ['local-1']);
});

test('connect_form_error_does_not_create_household', async () => {
  seedLocal();
  const app = await boot();
  server.fail = (call) => (call === 'GET profiles' ? 500 : undefined);
  app.$('#supabase-url').value = 'http://pairpay.invalid';
  app.$('#supabase-anon-key').value = 'test-key';
  await app.submit('#form-supabase-config');

  assert.equal(creates(), 0);
  assert.match(app.html(), /ローカル\s*</);
  assert.deepEqual(app.shownIds(), ['local-1']);
  assert.ok(app.toasts.some((t) => t.includes('エラー') || t.includes('失敗')), app.toasts.join());
});

test('offline_boot_keeps_local_expenses_and_queue', async () => {
  useCloud();
  seedLocal();
  Queue.enqueue('create_expense', { household_id: 'h1', title: '未送信' });
  server.mode = 'down';
  const app = await boot({ online: false });
  assert.equal(creates(), 0);
  assert.match(app.html(), /オフライン \(未同期1件\)/);
  assert.deepEqual(app.shownIds(), ['local-1']);
  assert.deepEqual(stored(KEYS.expenses), [localExpense]);
  assert.deepEqual(queued(), ['create_expense']);
});

test('syncing_connect_form_error_resets_to_local_and_unsubscribes', async () => {
  useCloud();
  seedLocal();
  const localHousehold = {
    id: 'local-household-1', name: '端末の家', join_code: 'LOCAL1',
    user1_name: '夫', user2_name: '妻', ratio_user1: 70, ratio_user2: 30, created_at: '2026-01-01T00:00:00Z',
  };
  localStorage.setItem(KEYS.household, JSON.stringify(localHousehold));
  localStorage.setItem(KEYS.logs, JSON.stringify([{ id: 'local-log', year_month: MONTH, amount: 1, total_amount: 2 }]));
  localStorage.setItem(KEYS.recurring, JSON.stringify([
    { id: 'local-rec', title: '家賃', amount: 1, category: 'utility', paid_by_name: '夫', split_type: 'ratio', day_of_month: 1 },
  ]));

  server.expenses = [expense('c1', 'クラウドの記録')];
  server.logs = [{ id: 'cloud-log', year_month: MONTH, amount: 5, total_amount: 10 }];
  const app = await boot();
  assert.match(app.html(), /クラウド同期中/);
  assert.ok(server.onChange, 'Realtime を購読している');

  Queue.enqueue('create_expense', { household_id: 'h1', title: '未送信' });
  server.fail = (call) => (call === 'GET profiles' ? 500 : undefined);
  app.$('#supabase-url').value = 'http://pairpay.invalid';
  app.$('#supabase-anon-key').value = 'test-key';
  await app.submit('#form-supabase-config');

  assert.equal(creates(), 0);
  assert.equal(server.onChange, null, 'Realtime の購読を解除する');
  assert.doesNotMatch(app.html(), /クラウド同期中/);
  assert.match(app.html(), /同期待機中 \(1件\)/);
  assert.deepEqual(app.shownIds(), ['local-1']);
  assert.deepEqual(app.values('data-delete-log-id'), ['local-log']);
  assert.deepEqual(app.values('data-delete-recurring-id'), ['local-rec']);

  // 設定保存してもローカルの世帯 (70/30・端末の家) がクラウドの世帯 h1 で上書きされない
  await app.submit('#form-settings');
  assert.equal(stored(KEYS.household).id, 'local-household-1');
  assert.equal(stored(KEYS.household).name, '端末の家');
  assert.equal(stored(KEYS.household).ratio_user1, 70);

  // 追加した支出はローカル世帯の household_id で保存され、既存キューも壊れない
  await app.addExpense('失敗後ローカル');
  const added = stored(KEYS.expenses).find((e: any) => e.title === '失敗後ローカル');
  assert.equal(added?.household_id, 'local-household-1');
  assert.deepEqual(queued(), ['create_expense']);
});

test('load_expenses_exception_resets_household_to_local', async () => {
  useCloud();
  seedLocal();
  localStorage.setItem(KEYS.household, JSON.stringify({
    id: 'local-household-1', name: '端末の家', join_code: 'LOCAL1',
    user1_name: '夫', user2_name: '妻', ratio_user1: 70, ratio_user2: 30, created_at: '2026-01-01T00:00:00Z',
  }));
  const origGetExpenses = SupabaseService.getExpenses;
  SupabaseService.getExpenses = async () => { throw new Error('expenses boom'); };
  try {
    const app = await boot();
    assert.match(app.html(), /ローカル\s*</);
    assert.deepEqual(app.shownIds(), ['local-1']);
    await app.addExpense('例外後ローカル');
    const added = stored(KEYS.expenses).find((e: any) => e.title === '例外後ローカル');
    assert.equal(added?.household_id, 'local-household-1');
  } finally {
    SupabaseService.getExpenses = origGetExpenses;
  }
});

test('load_profile_404_empty200_and_malformed_do_not_create_household', async () => {
  const cases = [
    () => new Response('', { status: 404 }),
    () => new Response('', { status: 200 }),
    () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
    () => new Response('[{}]', { status: 200, headers: { 'Content-Type': 'application/json' } }),
  ];
  for (const makeResponse of cases) {
    reset();
    useCloud();
    seedLocal();
    server.customResponse = (call) => (call === 'GET profiles' ? makeResponse() : undefined);
    const app = await boot();
    assert.equal(creates(), 0);
    assert.match(app.html(), /ローカル\s*</);
    assert.deepEqual(app.shownIds(), ['local-1']);
  }
});

test('realtime_stale_reload_after_reconnect_failure_does_not_overwrite_local', async () => {
  useCloud();
  seedLocal();
  const localHousehold = {
    id: 'local-household-1', name: '端末の家', join_code: 'LOCAL1',
    user1_name: '夫', user2_name: '妻', ratio_user1: 70, ratio_user2: 30, created_at: '2026-01-01T00:00:00Z',
  };
  localStorage.setItem(KEYS.household, JSON.stringify(localHousehold));
  localStorage.setItem(KEYS.logs, JSON.stringify([{ id: 'local-log', year_month: MONTH, amount: 1, total_amount: 2 }]));
  localStorage.setItem(KEYS.recurring, JSON.stringify([
    { id: 'local-rec', title: '家賃', amount: 1, category: 'utility', paid_by_name: '夫', split_type: 'ratio', day_of_month: 1 },
  ]));

  server.expenses = [expense('c1', 'クラウドの記録')];
  server.logs = [{ id: 'cloud-log', year_month: MONTH, amount: 5, total_amount: 10 }];
  const app = await boot();
  assert.match(app.html(), /クラウド同期中/);
  assert.ok(server.onChange, 'Realtime を購読している');

  let releaseStaleFetch!: () => void;
  const staleGate = new Promise<void>((resolve) => {
    releaseStaleFetch = resolve;
  });
  const origGetHousehold = SupabaseService.getHousehold.bind(SupabaseService);
  let blockOnce = true;
  SupabaseService.getHousehold = async () => {
    const res = await origGetHousehold();
    if (blockOnce) {
      blockOnce = false;
      await staleGate;
    }
    return res;
  };

  try {
    // 同期中に Realtime 再読み込みを開始し、世帯取得で止める
    const staleReloadDone = Promise.resolve(server.onChange());
    await settle();

    // 止まっている間に接続設定を保存して失敗させ、ローカルへ戻す
    server.fail = (call) => (call === 'GET profiles' ? 500 : undefined);
    app.$('#supabase-url').value = 'http://pairpay.invalid';
    app.$('#supabase-anon-key').value = 'test-key';
    await app.submit('#form-supabase-config');
    assert.doesNotMatch(app.html(), /クラウド同期中/);

    // 止めていた Realtime の取得を解放して完了させる
    releaseStaleFetch();
    await staleReloadDone;
    await settle();

    // household・支出・固定費・精算ログがローカルのままであること
    assert.doesNotMatch(app.html(), /クラウド同期中/);
    assert.deepEqual(app.shownIds(), ['local-1']);
    assert.deepEqual(app.values('data-delete-log-id'), ['local-log']);
    assert.deepEqual(app.values('data-delete-recurring-id'), ['local-rec']);

    // 設定保存してもローカルの世帯 (70/30・端末の家) が h1 で上書きされないこと
    await app.submit('#form-settings');
    assert.equal(stored(KEYS.household).id, 'local-household-1');
    assert.equal(stored(KEYS.household).name, '端末の家');
    assert.equal(stored(KEYS.household).ratio_user1, 70);
  } finally {
    releaseStaleFetch();
    SupabaseService.getHousehold = origGetHousehold;
  }
});

test('realtime_stale_reload_from_previous_generation_does_not_overwrite_after_reconnect_success', async () => {
  useCloud();
  server.expenses = [expense('c1', '古い記録')];
  server.logs = [{ id: 'old-log', year_month: MONTH, amount: 1, total_amount: 2 }];
  const app = await boot();
  assert.ok(server.onChange, 'Realtime を購読している');

  let releaseStaleFetch!: () => void;
  const staleGate = new Promise<void>((resolve) => {
    releaseStaleFetch = resolve;
  });
  const origGetHousehold = SupabaseService.getHousehold.bind(SupabaseService);
  let blockOnce = true;
  SupabaseService.getHousehold = async () => {
    const res = await origGetHousehold();
    if (blockOnce) {
      blockOnce = false;
      await staleGate;
    }
    return res;
  };

  try {
    // 旧世代の Realtime 再読み込みを開始して世帯取得で止める（この時点では h1 が返る）
    const staleReloadDone = Promise.resolve(server.onChange());
    await settle();

    // 失敗を挟んでから新しい世帯 h2 で再接続を成功させる
    server.fail = (call) => (call === 'GET profiles' ? 500 : undefined);
    app.$('#supabase-url').value = 'http://pairpay.invalid';
    app.$('#supabase-anon-key').value = 'test-key';
    await app.submit('#form-supabase-config');
    assert.doesNotMatch(app.html(), /クラウド同期中/);

    server.fail = () => undefined;
    server.profile = { household_id: 'h2', display_name: '新夫' };
    server.household = {
      ...HOUSEHOLD,
      id: 'h2',
      name: '新しい家',
      user1_name: '新夫',
      ratio_user1: 60,
      ratio_user2: 40,
    };
    server.expenses = [expense('c2', '新しい記録', { household_id: 'h2' })];
    server.logs = [{ id: 'new-log', year_month: MONTH, amount: 9, total_amount: 18 }];
    await app.submit('#form-supabase-config');
    assert.match(app.html(), /クラウド同期中/);
    assert.match(app.html(), /新夫/);

    // 旧世代の遅れた Realtime 結果を解放しても、新しい世帯・支出・精算ログが上書きされないこと
    releaseStaleFetch();
    await staleReloadDone;
    await settle();

    assert.match(app.html(), /新夫/);
    assert.doesNotMatch(app.html(), />夫</);
    assert.deepEqual(app.shownIds(), ['c2']);
    assert.deepEqual(app.values('data-delete-log-id'), ['new-log']);
  } finally {
    releaseStaleFetch();
    SupabaseService.getHousehold = origGetHousehold;
  }
});

const seedLocalFull = () => {
  seedLocal();
  localStorage.setItem(KEYS.household, JSON.stringify({
    id: 'local-household-1', name: '端末の家', join_code: 'LOCAL1',
    user1_name: '夫', user2_name: '妻', ratio_user1: 70, ratio_user2: 30, created_at: '2026-01-01T00:00:00Z',
  }));
  localStorage.setItem(KEYS.logs, JSON.stringify([{ id: 'local-log', year_month: MONTH, amount: 1, total_amount: 2 }]));
  localStorage.setItem(KEYS.recurring, JSON.stringify([
    { id: 'local-rec', title: '家賃', amount: 1, category: 'utility', paid_by_name: '夫', split_type: 'ratio', day_of_month: 1 },
  ]));
};

test('load_double_submit_old_success_after_new_failure_stays_local', async () => {
  for (const pauseAt of ['GET expenses', 'GET settlement_logs', 'GET recurring_templates'] as const) {
    reset();
    seedLocalFull();
    server.expenses = [expense('c1', 'クラウドの記録')];
    server.logs = [{ id: 'cloud-log', year_month: MONTH, amount: 5, total_amount: 10 }];
    server.recurring = [{ id: 'cloud-rec', title: '水道', amount: 2000, category: 'utility', paid_by_name: '夫', split_type: 'ratio', day_of_month: 5 }];

    const app = await boot();
    app.$('#supabase-url').value = 'http://pairpay.invalid';
    app.$('#supabase-anon-key').value = 'test-key';

    const held = server.hold(pauseAt);
    await app.submit('#form-supabase-config');
    assert.ok(server.calls.includes(pauseAt), `${pauseAt} で停止している`);
    assert.equal(app.$('#form-supabase-config button[type="submit"]').disabled, true, '処理中は保存ボタンを無効にする');

    // 新しい送信を 500 で失敗させ、ローカルへ戻す
    server.fail = (call) => (call === 'GET profiles' ? 500 : undefined);
    await app.submit('#form-supabase-config');
    assert.equal(app.$('#form-supabase-config button[type="submit"]').disabled, false);
    assert.doesNotMatch(app.html(), /クラウド同期中/);

    app.$('#form-supabase-config').setAttribute('data-test-marker', 'keep');
    const toastsBefore = app.toasts.length;

    // 止めていた古い送信を成功で解放しても、状態・画面・トーストに触れないこと
    server.fail = () => undefined;
    held.release();
    await settle();

    assert.equal(app.toasts.length, toastsBefore, `${pauseAt}: 古い結果ではトーストを出さない`);
    assert.equal(app.$('#form-supabase-config').getAttribute('data-test-marker'), 'keep', `${pauseAt}: 古い結果では再描画しない`);
    assert.doesNotMatch(app.html(), /クラウド同期中/);
    assert.equal(server.onChange, null);
    assert.deepEqual(app.shownIds(), ['local-1']);
    assert.deepEqual(app.values('data-delete-log-id'), ['local-log']);
    assert.deepEqual(app.values('data-delete-recurring-id'), ['local-rec']);

    // オフライン支出追加で同期キューに local-household-1 が積まれないこと
    await app.setOnline(false);
    await app.addExpense('混在防止');
    const added = stored(KEYS.expenses).find((e: any) => e.title === '混在防止');
    assert.equal(added?.household_id, 'local-household-1');
    assert.deepEqual(queued(), []);

    // 設定保存でもローカル世帯 (70/30・端末の家) が維持されること
    await app.submit('#form-settings');
    assert.equal(stored(KEYS.household).id, 'local-household-1');
    assert.equal(stored(KEYS.household).ratio_user1, 70);
  }
});

test('load_double_submit_old_failure_after_new_success_preserves_new_connection', async () => {
  const cases = [
    {
      pauseAt: 'GET expenses' as const,
      failHeld: (held: ReturnType<typeof server.hold>) => held.fail(new TypeError('fetch failed')),
    },
    {
      pauseAt: 'GET households' as const,
      failHeld: (held: ReturnType<typeof server.hold>) =>
        held.release(new Response(JSON.stringify({ message: 'boom' }), { status: 500, headers: { 'Content-Type': 'application/json' } })),
    },
  ];

  for (const { pauseAt, failHeld } of cases) {
    reset();
    seedLocalFull();
    const app = await boot();
    app.$('#supabase-url').value = 'http://pairpay.invalid';
    app.$('#supabase-anon-key').value = 'test-key';

    const held = server.hold(pauseAt);
    await app.submit('#form-supabase-config');
    assert.ok(server.calls.includes(pauseAt), `${pauseAt} で停止している`);
    assert.equal(app.$('#form-supabase-config button[type="submit"]').disabled, true);

    // 新しい接続を h2 で成功させる
    server.profile = { household_id: 'h2', display_name: '新夫' };
    server.household = {
      ...HOUSEHOLD,
      id: 'h2',
      name: '新しい家',
      user1_name: '新夫',
      ratio_user1: 60,
      ratio_user2: 40,
    };
    server.expenses = [expense('c2', '新しい記録', { household_id: 'h2' })];
    server.logs = [{ id: 'new-log', year_month: MONTH, amount: 9, total_amount: 18 }];
    await app.submit('#form-supabase-config');
    assert.match(app.html(), /クラウド同期中/);
    assert.match(app.html(), /新夫/);

    app.$('#form-supabase-config').setAttribute('data-test-marker', 'keep');
    const toastsBefore = app.toasts.length;
    const onChangeBefore = server.onChange;

    // 古い送信が後から失敗しても、新しい接続・Realtime・表示を壊さないこと
    failHeld(held);
    await settle();

    assert.equal(app.toasts.length, toastsBefore, `${pauseAt}: 古い失敗ではトーストを出さない`);
    assert.equal(app.$('#form-supabase-config').getAttribute('data-test-marker'), 'keep', `${pauseAt}: 古い失敗では再描画しない`);
    assert.match(app.html(), /クラウド同期中/);
    assert.match(app.html(), /新夫/);
    assert.deepEqual(app.shownIds(), ['c2']);
    assert.deepEqual(app.values('data-delete-log-id'), ['new-log']);
    assert.equal(server.onChange, onChangeBefore);
  }
});

test('load_double_submit_stale_call_does_not_create_household', async () => {
  seedLocal();
  server.profile = null;
  const app = await boot();
  app.$('#supabase-url').value = 'http://pairpay.invalid';
  app.$('#supabase-anon-key').value = 'test-key';

  const held = server.hold('GET profiles');
  await app.submit('#form-supabase-config');
  assert.ok(server.calls.includes('GET profiles'));

  server.fail = (call) => (call === 'GET profiles' ? 500 : undefined);
  await app.submit('#form-supabase-config');
  assert.doesNotMatch(app.html(), /クラウド同期中/);

  server.fail = () => undefined;
  held.release();
  await settle();

  assert.equal(creates(), 0, '古い呼び出しは世帯を作成しない');
  assert.doesNotMatch(app.html(), /クラウド同期中/);
});

test('boot_failure_recovers_on_online_and_sends_expenses', async () => {
  useCloud();
  seedLocal();
  Queue.enqueue('delete_expense', { id: 'z' });
  server.mode = 'down';
  const app = await boot();

  assert.match(app.html(), /同期待機中 \(1件\)/);
  assert.deepEqual(app.shownIds(), ['local-1']);
  assert.deepEqual(queued(), ['delete_expense']);

  server.mode = 'ok';
  await app.setOnline(true);

  assert.match(app.html(), /クラウド同期中/);
  assert.ok(server.calls.includes('DELETE expenses'));
  assert.deepEqual(queued(), []);

  await app.addExpense('回復後の記録');
  assert.ok(server.calls.includes('POST expenses'));
  assert.equal(server.requests.some((r) => r.call === 'POST expenses' && r.body?.title === '回復後の記録'), true);
});

test('boot_failure_recovers_on_visibility_visible_and_sends_expenses', async () => {
  useCloud();
  seedLocal();
  server.fail = () => 500;
  const app = await boot();

  assert.match(app.html(), /ローカル\s*</);
  assert.deepEqual(app.shownIds(), ['local-1']);

  server.fail = () => undefined;
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  document.dispatchEvent(new window.Event('visibilitychange'));
  await settle();

  assert.match(app.html(), /クラウド同期中/);
  await app.addExpense('前面復帰後の記録');
  assert.ok(server.calls.includes('POST expenses'));
  assert.equal(server.requests.some((r) => r.call === 'POST expenses' && r.body?.title === '前面復帰後の記録'), true);
});

test('boot_failure_visibility_keeps_open_input_modal', async () => {
  useCloud();
  seedLocal();
  server.fail = () => 500;
  const app = await boot();

  assert.match(app.html(), /ローカル\s*</);
  app.$('#expense-modal-overlay').classList.remove('hidden');
  app.$('#input-title').value = '入力中の内容';

  server.fail = () => undefined;
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  document.dispatchEvent(new window.Event('visibilitychange'));
  await settle();

  assert.equal(app.$('#expense-modal-overlay').classList.contains('hidden'), false);
  assert.equal(app.$('#input-title').value, '入力中の内容');
  await app.addExpense('モーダル経由の記録');
  assert.ok(server.calls.includes('POST expenses'));
  assert.equal(server.requests.some((r) => r.call === 'POST expenses' && r.body?.title === 'モーダル経由の記録'), true);
});

test('manual_connect_failure_does_not_auto_retry', async () => {
  seedLocal();
  const app = await boot();
  server.fail = (call) => (call === 'GET profiles' ? 500 : undefined);
  app.$('#supabase-url').value = 'http://pairpay.invalid';
  app.$('#supabase-anon-key').value = 'test-key';
  await app.submit('#form-supabase-config');

  assert.doesNotMatch(app.html(), /クラウド同期中/);
  const callsAfterManualFailure = server.calls.length;

  server.fail = () => undefined;
  await app.setOnline(true);
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  document.dispatchEvent(new window.Event('visibilitychange'));
  await settle();

  assert.equal(server.calls.length, callsAfterManualFailure);
  assert.doesNotMatch(app.html(), /クラウド同期中/);
});
