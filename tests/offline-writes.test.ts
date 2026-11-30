// クラウド同期中の書き込みが、オフラインや通信失敗のときにどうなるか (main.ts) を固定する。
// 「不具合の固定」と書いたテストは望ましい仕様ではない。直すときはテストも更新する。
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { boot, expense, KEYS, MONTH, reset, server, stored, useCloud } from './helpers/app.ts';
import { SyncQueueService as Queue } from '../src/services/syncQueue.ts';

const localExpense = expense('local-1', 'ローカルの記録', { household_id: 'local-household-1' });

beforeEach(() => {
  reset();
  useCloud();
  localStorage.setItem(KEYS.expenses, JSON.stringify([localExpense]));
  localStorage.setItem(KEYS.recurring, '[]');
  server.expenses = [expense('c1', 'クラウドの記録')];
});

const queued = () => Queue.getQueue().map((item) => item.action);
const localTitles = () => stored(KEYS.expenses).map((e: any) => e.title);
const writes = () => server.calls.filter((c) => !c.startsWith('GET'));
const template = {
  id: 'r1', title: '家賃', amount: 1000, category: 'utility', paid_by_name: '夫', split_type: 'ratio', day_of_month: 1,
};

test('offline_add_enqueues_and_saves_locally', async () => {
  const app = await boot();
  await app.setOnline(false);
  server.calls = [];
  await app.addExpense('オフライン記録');

  assert.deepEqual(server.calls, []);
  assert.deepEqual(queued(), ['create_expense']);
  assert.equal(Queue.getQueue()[0].payload.title, 'オフライン記録');
  assert.deepEqual(localTitles(), ['オフライン記録', 'ローカルの記録']);
  // 不具合の固定 (表示): 一覧がローカル保存の内容に置き換わり、クラウドの記録 c1 が消える
  assert.equal(app.shownIds().length, 2);
  assert.ok(!app.shownIds().includes('c1'));
});

test('online_event_flushes_queue', async () => {
  const app = await boot();
  await app.setOnline(false);
  await app.addExpense('オフライン記録');
  server.calls = [];
  // 復帰前にクラウド側の内容を変え、再送のあとに読み直すことを確かめる
  server.expenses = [expense('c1', 'クラウドの記録'), expense('c2', '別端末の記録')];
  server.logs = [{ id: 'log-cloud', year_month: MONTH, amount: 1, total_amount: 2 }];
  await app.setOnline(true);

  assert.deepEqual(writes(), ['POST expenses']);
  assert.deepEqual(queued(), []);
  assert.deepEqual(app.shownIds().sort(), ['c1', 'c2']);
  assert.deepEqual(app.values('data-delete-log-id'), ['log-cloud']);
});

// 追加は戻り値が null になるので、キューに入る
test('network_error_add_is_queued', async () => {
  const app = await boot();
  server.mode = 'down';
  await app.addExpense('通信失敗');
  assert.deepEqual(queuedItems(), [{
    action: 'create_expense',
    payload: {
      household_id: 'h1', title: '通信失敗', amount: 1000, category: 'food', paid_by_name: '夫',
      expense_date: `${MONTH}-15`, is_settled: false, split_type: 'ratio', tags: [],
    },
  }]);
  assert.ok(localTitles().includes('通信失敗'));
});

// 不具合の固定: 通信失敗時の削除はキューに入らず失われる。一覧は0件になり、成功の通知が出る
test('network_error_delete_is_dropped', async () => {
  const app = await boot();
  server.mode = 'down';
  await app.click('[data-delete-id="c1"]');
  assert.deepEqual(queued(), []);
  assert.deepEqual(localTitles(), ['ローカルの記録']);
  assert.deepEqual(app.shownIds(), []);
  assert.ok(app.toasts.includes('支出を削除しました'), app.toasts.join());
});

// 不具合の固定: 通信失敗時の編集はキューにもローカルにも残らず失われる。成功の通知が出る
test('network_error_edit_is_dropped', async () => {
  const app = await boot();
  server.mode = 'down';
  await app.click('[data-edit-id="c1"]');
  app.$('#input-title').value = '編集後';
  await app.submit('#form-expense');
  assert.ok(server.calls.includes('PATCH expenses'));
  assert.deepEqual(queued(), []);
  assert.deepEqual(localTitles(), ['ローカルの記録']);
  assert.deepEqual(app.shownIds(), []);
  assert.ok(app.toasts.some((t) => t.includes('更新しました')), app.toasts.join());
});

test('network_error_settle_is_queued', async () => {
  const app = await boot();
  server.mode = 'down';
  await app.click('#btn-settle-all');
  assert.deepEqual(queued(), ['settle_month', 'add_settlement_log']);
  assert.deepEqual(Queue.getQueue()[0].payload, { householdId: 'h1', yearMonth: MONTH });
  const { settled_at, ...rest } = Queue.getQueue()[1].payload;
  assert.match(settled_at, /^2026-11-15T/);
  assert.deepEqual(rest, {
    household_id: 'h1', year_month: MONTH, sender_name: '妻', receiver_name: '夫', amount: 500,
    total_amount: 1000, expense_count: 1, user1_name: '夫', user1_amount: 1000, user2_name: '妻', user2_amount: 0,
  });
  assert.equal(stored(KEYS.expenses)[0].is_settled, true);
  assert.equal(stored(KEYS.logs)[0].year_month, MONTH);
});

// 不具合の固定: 固定費の追加は、オフラインでも通信失敗でもキューに入らない
test('offline_recurring_is_not_queued', async () => {
  server.recurring = [template];
  const app = await boot();
  const addRecurring = async (title: string) => {
    app.$('#recurring-title').value = title;
    app.$('#recurring-amount').value = '500';
    await app.submit('#form-add-recurring');
  };

  await app.setOnline(false);
  server.calls = [];
  await addRecurring('オフライン固定費');
  assert.deepEqual(server.calls, []);

  await app.setOnline(true);
  server.mode = 'down';
  await addRecurring('通信失敗の固定費');

  assert.deepEqual(queued(), []);
  assert.deepEqual(stored(KEYS.recurring).map((t: any) => t.title), ['オフライン固定費', '通信失敗の固定費']);
});

// 不具合の固定: 固定費のオフライン削除はキューに入らないので、接続後にクラウドの分が復活する
test('offline_recurring_delete_is_not_queued', async () => {
  server.recurring = [template];
  const app = await boot();
  await app.setOnline(false);
  server.calls = [];
  await app.click('[data-delete-recurring-id="r1"]');
  assert.deepEqual(server.calls, []);
  assert.deepEqual(queued(), []);

  const restarted = await boot();
  assert.deepEqual(restarted.values('data-delete-recurring-id'), ['r1']);
});

// 不具合の固定: 精算履歴の削除は端末内だけで、クラウドに送らないので再起動で復活する
test('settlement_log_delete_is_local_only', async () => {
  server.logs = [{ id: 'log1', year_month: MONTH, amount: 1, total_amount: 2 }];
  const app = await boot();
  server.calls = [];
  await app.click('[data-delete-log-id="log1"]');
  assert.deepEqual(writes(), []);
  assert.deepEqual(queued(), []);
  assert.deepEqual(app.values('data-delete-log-id'), []);

  const restarted = await boot();
  assert.deepEqual(restarted.values('data-delete-log-id'), ['log1']);
});

// 不具合の固定: 起動時に接続できなかったあとの記録は、接続が戻ってもクラウドに送られない
test('add_after_failed_load_is_not_queued', async () => {
  server.mode = 'down';
  const app = await boot();
  server.mode = 'ok';
  server.calls = [];
  await app.addExpense('失敗後の記録');
  await app.setOnline(true);

  assert.deepEqual(server.calls, []);
  assert.deepEqual(queued(), []);
  assert.ok(localTitles().includes('失敗後の記録'));
});

// ---------------------------------------------------------------------------
// オフライン操作で積む action と payload
// ---------------------------------------------------------------------------
const queuedItems = () => Queue.getQueue().map(({ action, payload }) => ({ action, payload }));
const monthKey = { householdId: 'h1', yearMonth: MONTH };

const bootOffline = async () => {
  const app = await boot();
  await app.setOnline(false);
  server.calls = [];
  return app;
};

test('offline_edit_enqueues_update', async () => {
  const app = await bootOffline();
  await app.click('[data-edit-id="c1"]');
  app.$('#input-title').value = '編集後';
  await app.submit('#form-expense');

  assert.deepEqual(server.calls, []);
  assert.deepEqual(queuedItems(), [{
    action: 'update_expense',
    payload: {
      id: 'c1', household_id: 'h1', title: '編集後', amount: 1000, category: 'food', paid_by_name: '夫',
      expense_date: `${MONTH}-10`, is_settled: false, split_type: 'ratio', tags: [], created_at: `${MONTH}-10T00:00:00Z`,
    },
  }]);
  // 不具合の固定 (表示): 端末内に c1 がないので、編集した記録は一覧に出ない
  assert.deepEqual(localTitles(), ['ローカルの記録']);
  assert.ok(!app.shownIds().includes('c1'));
});

test('offline_delete_enqueues_delete', async () => {
  const app = await bootOffline();
  await app.click('[data-delete-id="c1"]');
  assert.deepEqual(server.calls, []);
  assert.deepEqual(queuedItems(), [{ action: 'delete_expense', payload: { id: 'c1' } }]);
});

test('offline_settle_enqueues_month_and_log', async () => {
  const app = await bootOffline();
  await app.click('#btn-settle-all');

  assert.deepEqual(server.calls, []);
  const [month, log] = queuedItems();
  assert.equal(queuedItems().length, 2);
  assert.deepEqual(month, { action: 'settle_month', payload: monthKey });
  const { settled_at, ...rest } = log.payload;
  assert.equal(log.action, 'add_settlement_log');
  assert.match(settled_at, /^2026-11-15T/);
  assert.deepEqual(rest, {
    household_id: 'h1', year_month: MONTH, sender_name: '妻', receiver_name: '夫', amount: 500,
    total_amount: 1000, expense_count: 1, user1_name: '夫', user1_amount: 1000, user2_name: '妻', user2_amount: 0,
  });
});

test('offline_unsettle_enqueues_month_and_log_delete', async () => {
  server.expenses = [expense('c1', '精算済み', { is_settled: true })];
  const app = await bootOffline();
  await app.click('#btn-settle-all');

  assert.deepEqual(server.calls, []);
  assert.deepEqual(queuedItems(), [
    { action: 'unsettle_month', payload: monthKey },
    { action: 'delete_settlement_log_by_month', payload: monthKey },
  ]);
});

const monthlyTemplates = [template, { ...template, id: 'r2', title: 'ネット', amount: 4800, split_type: 'equal' }];
const generated = (title: string, amount: number, split_type: string) => ({
  household_id: 'h1', title, amount, category: 'utility', paid_by_name: '夫',
  expense_date: `${MONTH}-01`, is_settled: false, split_type,
});

test('offline_apply_recurring_enqueues_missing_ones', async () => {
  server.recurring = monthlyTemplates;
  const app = await bootOffline();
  await app.click('#btn-apply-recurring-to-month');

  assert.deepEqual(server.calls, []);
  assert.deepEqual(queuedItems(), [
    { action: 'create_expense', payload: generated('家賃', 1000, 'ratio') },
    { action: 'create_expense', payload: generated('ネット', 4800, 'equal') },
  ]);
  assert.deepEqual(localTitles(), ['ネット', '家賃', 'ローカルの記録']);
});

test('apply_recurring_skips_existing_titles', async () => {
  server.recurring = monthlyTemplates;
  server.expenses = [expense('c1', '家賃')];
  const app = await bootOffline();
  await app.click('#btn-apply-recurring-to-month');
  assert.deepEqual(queuedItems(), [{ action: 'create_expense', payload: generated('ネット', 4800, 'equal') }]);
});

// 不具合の固定: オンライン表示で通信失敗した固定費の一括反映は、キューにも端末にも残らず失われる。成功の通知が出る
test('network_error_apply_recurring_is_dropped', async () => {
  server.recurring = monthlyTemplates;
  const app = await boot();
  server.mode = 'down';
  await app.click('#btn-apply-recurring-to-month');

  assert.ok(server.calls.includes('POST expenses'));
  assert.deepEqual(queued(), []);
  assert.deepEqual(localTitles(), ['ローカルの記録']);
  assert.ok(app.toasts.some((t) => t.includes('固定費 2件 を反映しました')), app.toasts.join());
});

// ---------------------------------------------------------------------------
// キューの再送 (main.ts の flushSyncQueue の全 case)
// ---------------------------------------------------------------------------
const row = {
  household_id: 'h9', title: '再送', amount: 700, category: 'daily', paid_by_name: '妻',
  expense_date: '2028-02-03', is_settled: false, split_type: 'equal', tags: ['旅行'],
};
const sentRow = { ...row, title: '再送 ' + '[' + 'tag:旅行' + ']' };
const february = { householdId: 'h9', yearMonth: '2028-02' };
const februaryRange = 'household_id=eq.h9&expense_date=gte.2028-02-01&expense_date=lte.2028-02-29';
const logRow = {
  household_id: 'h9', year_month: '2028-02', settled_at: '2028-02-29T00:00:00Z', sender_name: '妻',
  receiver_name: '夫', amount: 350, total_amount: 700, expense_count: 1,
  user1_name: '夫', user1_amount: 700, user2_name: '妻', user2_amount: 0,
};
const recurringRow = {
  household_id: 'h9', title: '保険', amount: 2000, category: 'other', paid_by_name: '妻', split_type: 'equal', day_of_month: 5,
};

// [action, 積む payload, 送信されるはずの書き込み]
// save_recurring と delete_recurring は、今のアプリには積む箇所がない
const replays: [any, any, { call: string; query: string; body: unknown }][] = [
  ['create_expense', row, { call: 'POST expenses', query: '?select=*', body: sentRow }],
  ['update_expense', { ...row, id: 'e9', is_settled: true }, {
    call: 'PATCH expenses',
    query: '?id=eq.e9',
    body: {
      title: sentRow.title, amount: 700, category: 'daily', paid_by_name: '妻', expense_date: '2028-02-03',
      is_settled: true, split_type: 'equal', tags: ['旅行'],
    },
  }],
  ['delete_expense', { id: 'e9' }, { call: 'DELETE expenses', query: '?id=eq.e9', body: null }],
  ['settle_month', february, {
    call: 'PATCH expenses', query: `?${februaryRange}&is_settled=eq.false`, body: { is_settled: true },
  }],
  ['unsettle_month', february, {
    call: 'PATCH expenses', query: `?${februaryRange}&is_settled=eq.true`, body: { is_settled: false },
  }],
  ['add_settlement_log', logRow, { call: 'POST settlement_logs', query: '?select=*', body: logRow }],
  ['delete_settlement_log_by_month', february, {
    call: 'DELETE settlement_logs', query: '?household_id=eq.h9&year_month=eq.2028-02', body: null,
  }],
  ['save_recurring', recurringRow, { call: 'POST recurring_templates', query: '?select=*', body: recurringRow }],
  ['delete_recurring', { id: 'r9' }, { call: 'DELETE recurring_templates', query: '?id=eq.r9', body: null }],
];

const sentWrites = () => server.requests.filter((r) => !r.call.startsWith('GET'));

for (const [action, payload, expected] of replays) {
  test(`replay_${action}`, async () => {
    Queue.enqueue(action, payload);
    await boot();
    assert.deepEqual(sentWrites(), [expected]);
    assert.deepEqual(queued(), []);
  });

  test(`replay_${action}_failure_stays_queued`, async () => {
    Queue.enqueue(action, payload);
    server.fail = (call) => (call.startsWith('GET') ? undefined : 500);
    await boot();
    assert.ok(sentWrites().some((r) => r.call === expected.call));
    assert.deepEqual(queued(), [action]);
  });
}

// 不具合の固定: 知らない action は、何も送らず成功扱いでキューから消える
test('replay_unknown_action_is_discarded', async () => {
  Queue.enqueue('unknown_action' as any, {});
  await boot();
  assert.deepEqual(sentWrites(), []);
  assert.deepEqual(queued(), []);
});

// ---------------------------------------------------------------------------
// 接続中の削除、精算、精算取消の送信
// ---------------------------------------------------------------------------
const monthRange = `household_id=eq.h1&expense_date=gte.${MONTH}-01&expense_date=lte.${MONTH}-30`;

const bootConnected = async () => {
  const app = await boot();
  server.requests = [];
  return app;
};

test('online_delete_sends_delete', async () => {
  const app = await bootConnected();
  await app.click('[data-delete-id="c1"]');

  assert.deepEqual(sentWrites(), [{ call: 'DELETE expenses', query: '?id=eq.c1', body: null }]);
  assert.deepEqual(queued(), []);
});

test('online_settle_sends_month_and_log', async () => {
  const app = await bootConnected();
  await app.click('#btn-settle-all');

  const [month, log] = sentWrites();
  assert.equal(sentWrites().length, 2);
  assert.deepEqual(month, {
    call: 'PATCH expenses', query: `?${monthRange}&is_settled=eq.false`, body: { is_settled: true },
  });
  const { settled_at, ...rest } = log.body;
  assert.deepEqual({ call: log.call, query: log.query }, { call: 'POST settlement_logs', query: '?select=*' });
  assert.match(settled_at, /^2026-11-15T/);
  assert.deepEqual(rest, {
    household_id: 'h1', year_month: MONTH, sender_name: '妻', receiver_name: '夫', amount: 500,
    total_amount: 1000, expense_count: 1, user1_name: '夫', user1_amount: 1000, user2_name: '妻', user2_amount: 0,
  });
  assert.deepEqual(queued(), []);
});

test('online_unsettle_sends_month_and_log_delete', async () => {
  server.expenses = [expense('c1', '精算済み', { is_settled: true })];
  const app = await bootConnected();
  await app.click('#btn-settle-all');

  assert.deepEqual(sentWrites(), [
    { call: 'PATCH expenses', query: `?${monthRange}&is_settled=eq.true`, body: { is_settled: false } },
    { call: 'DELETE settlement_logs', query: `?household_id=eq.h1&year_month=eq.${MONTH}`, body: null },
  ]);
  assert.deepEqual(queued(), []);
});

// ---------------------------------------------------------------------------
// 通信失敗した精算取消の積み込みと、端末内の状態
// ---------------------------------------------------------------------------
const settledLocal = { ...localExpense, is_settled: true };
const monthLog = { id: 'log-now', year_month: MONTH, amount: 500, total_amount: 1000 };
const otherLog = { id: 'log-old', year_month: '2026-10', amount: 1, total_amount: 2 };

test('network_error_unsettle_is_queued', async () => {
  localStorage.setItem(KEYS.expenses, JSON.stringify([settledLocal]));
  localStorage.setItem(KEYS.logs, JSON.stringify([monthLog, otherLog]));
  server.expenses = [expense('c1', '精算済み', { is_settled: true })];
  const app = await boot();
  server.mode = 'down';
  await app.click('#btn-settle-all');

  assert.deepEqual(queuedItems(), [
    { action: 'unsettle_month', payload: monthKey },
    { action: 'delete_settlement_log_by_month', payload: monthKey },
  ]);
  assert.deepEqual(stored(KEYS.expenses).map((e: any) => [e.id, e.is_settled]), [['local-1', false]]);
  assert.deepEqual(stored(KEYS.logs), [otherLog]);
});

// ---------------------------------------------------------------------------
// ローカルモード (接続設定なし) の端末保存。オフラインの端末保存も main.ts の同じ分岐を通る
// ---------------------------------------------------------------------------
const mine = (id: string, extra: Record<string, unknown> = {}) =>
  expense(id, id, { household_id: 'local-household-1', ...extra });
const otherMonth = (extra: Record<string, unknown> = {}) => mine('old', { expense_date: '2026-10-10', ...extra });

const bootLocal = async (expenses: unknown[], logs: unknown[] = [], recurring: unknown[] = []) => {
  reset(); // beforeEach で入れた接続設定を消す
  localStorage.setItem(KEYS.expenses, JSON.stringify(expenses));
  localStorage.setItem(KEYS.logs, JSON.stringify(logs));
  localStorage.setItem(KEYS.recurring, JSON.stringify(recurring));
  return boot();
};
const settledFlags = () => stored(KEYS.expenses).map((e: any) => [e.id, e.is_settled]);
const assertNothingSent = () => {
  assert.deepEqual(server.calls, []);
  assert.deepEqual(queued(), []);
};

test('local_edit_is_saved', async () => {
  const app = await bootLocal([mine('a'), mine('b')]);
  await app.click('[data-edit-id="a"]');
  app.$('#input-title').value = '編集後';
  await app.submit('#form-expense');

  assert.deepEqual(stored(KEYS.expenses), [{ ...mine('a'), title: '編集後' }, mine('b')]);
  assertNothingSent();
});

test('local_delete_is_saved', async () => {
  const app = await bootLocal([mine('a'), mine('b')]);
  await app.click('[data-delete-id="a"]');

  assert.deepEqual(stored(KEYS.expenses), [mine('b')]);
  assertNothingSent();
});

test('local_settle_is_saved', async () => {
  const app = await bootLocal([mine('a'), otherMonth()], [otherLog]);
  await app.click('#btn-settle-all');

  assert.deepEqual(settledFlags(), [['a', true], ['old', false]]);
  assert.deepEqual(
    stored(KEYS.logs).map((l: any) => [l.year_month, l.amount, l.total_amount]),
    [[MONTH, 500, 1000], ['2026-10', 1, 2]],
  );
  assertNothingSent();
});

test('local_unsettle_is_saved', async () => {
  const app = await bootLocal(
    [mine('a', { is_settled: true }), otherMonth({ is_settled: true })],
    [monthLog, otherLog],
  );
  await app.click('#btn-settle-all');

  assert.deepEqual(settledFlags(), [['a', false], ['old', true]]);
  assert.deepEqual(stored(KEYS.logs), [otherLog]);
  assertNothingSent();
});

const localTemplates = [template, { ...template, id: 'r2', title: 'ネット' }];

test('local_recurring_delete_is_saved', async () => {
  const app = await bootLocal([], [], localTemplates);
  await app.click('[data-delete-recurring-id="r1"]');

  assert.deepEqual(stored(KEYS.recurring), [localTemplates[1]]);
  assertNothingSent();
});

test('local_settlement_log_delete_is_saved', async () => {
  const app = await bootLocal([], [monthLog, otherLog]);
  await app.click('[data-delete-log-id="log-now"]');

  assert.deepEqual(stored(KEYS.logs), [otherLog]);
  assertNothingSent();
});

test('local_settings_are_saved', async () => {
  const app = await bootLocal([mine('a'), mine('b', { paid_by_name: '妻' })]);
  app.$('#settings-user1-name').value = 'パパ';
  app.$('#settings-user2-name').value = 'ママ';
  app.$('#settings-ratio-slider').value = '60';
  await app.submit('#form-settings');

  assert.deepEqual(stored(KEYS.expenses).map((e: any) => [e.id, e.paid_by_name]), [['a', 'パパ'], ['b', 'ママ']]);
  const { id, user1_name, user2_name, ratio_user1, ratio_user2 } = stored(KEYS.household);
  assert.deepEqual(
    { id, user1_name, user2_name, ratio_user1, ratio_user2 },
    { id: 'local-household-1', user1_name: 'パパ', user2_name: 'ママ', ratio_user1: 60, ratio_user2: 40 },
  );
  assertNothingSent();
});

test('local_reset_restores_samples', async () => {
  const app = await bootLocal([mine('a')], [otherLog], localTemplates);
  localStorage.setItem(KEYS.household, JSON.stringify({ ...stored(KEYS.household), name: '変更後の家' }));
  await app.click('#btn-reset-data');

  assert.deepEqual(stored(KEYS.expenses).map((e: any) => e.id), ['sample-1', 'sample-2', 'sample-3']);
  assert.equal(stored(KEYS.household).name, '我が家');
  // 現在の挙動: 精算履歴と固定費は消すだけで、この時点では書き直さない
  assert.equal(localStorage.getItem(KEYS.logs), null);
  assert.equal(localStorage.getItem(KEYS.recurring), null);
  assertNothingSent();
});

// ---------------------------------------------------------------------------
// 接続中の削除、精算、精算取消のあとの端末保存
// ---------------------------------------------------------------------------
// 不具合の固定: 通信失敗時の固定費の削除はキューに入らず、端末からだけ消える。成功の通知が出る
test('network_error_recurring_delete_is_not_queued', async () => {
  localStorage.setItem(KEYS.recurring, JSON.stringify(localTemplates));
  server.recurring = [template];
  const app = await boot();
  server.mode = 'down';
  await app.click('[data-delete-recurring-id="r1"]');

  assert.ok(server.calls.includes('DELETE recurring_templates'));
  assert.deepEqual(queued(), []);
  assert.deepEqual(stored(KEYS.recurring), [localTemplates[1]]);
  assert.ok(app.toasts.includes('固定費を削除しました'), app.toasts.join());
});

test('online_settle_saves_locally', async () => {
  localStorage.setItem(KEYS.logs, JSON.stringify([otherLog]));
  const app = await boot();
  await app.click('#btn-settle-all');

  assert.deepEqual(settledFlags(), [['local-1', true]]);
  assert.deepEqual(
    stored(KEYS.logs).map((l: any) => [l.year_month, l.amount, l.total_amount]),
    [[MONTH, 500, 1000], ['2026-10', 1, 2]],
  );
  assert.deepEqual(queued(), []);
});

test('online_unsettle_saves_locally', async () => {
  localStorage.setItem(KEYS.expenses, JSON.stringify([settledLocal]));
  localStorage.setItem(KEYS.logs, JSON.stringify([monthLog, otherLog]));
  server.expenses = [expense('c1', '精算済み', { is_settled: true })];
  const app = await boot();
  await app.click('#btn-settle-all');

  assert.deepEqual(settledFlags(), [['local-1', false]]);
  assert.deepEqual(stored(KEYS.logs), [otherLog]);
  assert.deepEqual(queued(), []);
});
