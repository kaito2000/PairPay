// クラウド同期中の書き込みが、オフラインや通信失敗のときにどうなるか (main.ts) を固定する。
// 「不具合の固定」と書いたテストは望ましい仕様ではない。直すときはテストも更新する。
import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { boot, expense, KEYS, MONTH, reset, server, settle, stored, useCloud } from './helpers/app.ts';
import { SyncQueueService as Queue } from '../src/services/syncQueue.ts';

const localExpense = expense('local-1', 'ローカルの記録', { household_id: 'local-household-1' });
const baseFetch = globalThis.fetch;

beforeEach(() => {
  reset();
  useCloud();
  localStorage.setItem(KEYS.expenses, JSON.stringify([localExpense]));
  localStorage.setItem(KEYS.recurring, '[]');
  server.expenses = [expense('c1', 'クラウドの記録')];
});

afterEach(() => {
  globalThis.fetch = baseFetch;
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

test('network_error_delete_is_queued_and_delivered', async () => {
  for (const kind of ['通信失敗', 'HTTPエラー']) {
    reset();
    useCloud();
    localStorage.setItem(KEYS.expenses, JSON.stringify([localExpense]));
    server.expenses = [expense('c1', 'クラウドの記録')];
    const app = await boot();
    if (kind === '通信失敗') server.mode = 'down';
    else server.fail = (call) => (call === 'DELETE expenses' ? 500 : undefined);
    await app.click('[data-delete-id="c1"]');

    assert.deepEqual(queuedItems(), [{ action: 'delete_expense', payload: { id: 'c1' } }], kind);
    assert.deepEqual(localTitles(), ['ローカルの記録']);
    assert.ok(app.toasts.includes('支出を削除しました（未送信。後で同期します）'), app.toasts.join());

    server.mode = 'ok';
    server.fail = () => undefined;
    server.requests = [];
    await app.setOnline(true);
    assert.deepEqual(sentWrites(), [{ call: 'DELETE expenses', query: '?id=eq.c1', body: null }], kind);
    assert.deepEqual(queued(), []);
  }
});

test('network_error_edit_is_queued_and_delivered', async () => {
  for (const kind of ['通信失敗', 'HTTPエラー']) {
    reset();
    useCloud();
    localStorage.setItem(KEYS.expenses, JSON.stringify([localExpense]));
    server.expenses = [expense('c1', 'クラウドの記録')];
    const app = await boot();
    if (kind === '通信失敗') server.mode = 'down';
    else server.fail = (call) => (call === 'PATCH expenses' ? 500 : undefined);
    await editTitle(app, 'c1', '編集後');

    assert.deepEqual(queued(), ['update_expense'], kind);
    assert.equal(Queue.getQueue()[0].payload.title, '編集後');
    assert.ok(app.toasts.some((t) => t.includes('更新しました（未送信。後で同期します）')), app.toasts.join());

    server.mode = 'ok';
    server.fail = () => undefined;
    server.requests = [];
    await app.setOnline(true);
    assert.deepEqual(sentWrites().map((r) => [r.call, r.query, r.body.title]), [['PATCH expenses', '?id=eq.c1', '編集後']], kind);
    assert.deepEqual(queued(), []);
  }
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

const enableStatefulDeletes = () => {
  globalThis.fetch = (async (input: any, init?: any) => {
    const res = await baseFetch(input, init);
    if (res.ok && init?.method === 'DELETE') {
      const url = new URL(typeof input === 'string' ? input : (input.url ?? input.href));
      const table = url.pathname.replace('/rest/v1/', '');
      const params = url.searchParams;
      if (table === 'recurring_templates') {
        const idEq = params.get('id');
        if (idEq?.startsWith('eq.')) {
          const targetId = idEq.slice(3);
          server.recurring = server.recurring.filter((t) => t.id !== targetId);
        }
      } else if (table === 'settlement_logs') {
        const hidEq = params.get('household_id');
        const ymEq = params.get('year_month');
        if (hidEq?.startsWith('eq.') && ymEq?.startsWith('eq.')) {
          const targetHid = hidEq.slice(3);
          const targetYm = ymEq.slice(3);
          server.logs = server.logs.filter(
            (l) => !((!l.household_id || l.household_id === targetHid) && l.year_month === targetYm)
          );
        }
      }
    }
    return res;
  }) as typeof fetch;
};

// 固定費のオフライン削除はキューに入り、再接続/再起動で同期されて復活しない
test('offline_recurring_delete_is_queued_and_does_not_resurrect', async () => {
  enableStatefulDeletes();
  const r2 = { ...template, id: 'r2', title: 'ネット' };
  server.recurring = [template, r2];
  localStorage.setItem(KEYS.recurring, JSON.stringify([template, r2]));
  const app = await boot();
  await app.setOnline(false);
  server.calls = [];
  await app.click('[data-delete-recurring-id="r1"]');
  assert.deepEqual(server.calls, []);
  assert.deepEqual(queuedItems(), [{ action: 'delete_recurring', payload: { id: 'r1' } }]);
  assert.deepEqual(app.values('data-delete-recurring-id'), ['r2']);
  assert.ok(!app.$('#recurring-modal-overlay').classList.contains('hidden'));

  server.requests = [];
  const restarted = await boot();
  assert.deepEqual(sentWrites(), [{ call: 'DELETE recurring_templates', query: '?id=eq.r1', body: null }]);
  assert.deepEqual(queued(), []);
  assert.deepEqual(restarted.values('data-delete-recurring-id'), ['r2']);

  // 別のローカル保存や未設定状態があっても復活しない
  localStorage.setItem(KEYS.recurring, JSON.stringify([template, r2]));
  const restartedAgain = await boot();
  assert.deepEqual(restartedAgain.values('data-delete-recurring-id'), ['r2']);
});

// 精算履歴の削除はクラウドにも送信され、再起動で復活しない
test('online_settlement_log_delete_sends_delete_and_does_not_resurrect', async () => {
  enableStatefulDeletes();
  const otherMonthLog = { id: 'log2', household_id: 'h1', year_month: '2026-10', amount: 2, total_amount: 4 };
  server.logs = [
    { id: 'log1', household_id: 'h1', year_month: MONTH, amount: 1, total_amount: 2 },
    otherMonthLog,
  ];
  // オンライン精算時に別 ID (log-...) でローカル保存されたレコードがあっても消えること
  localStorage.setItem(KEYS.logs, JSON.stringify([
    { id: 'log-local-dup', household_id: 'h1', year_month: MONTH, amount: 1, total_amount: 2 },
    otherMonthLog,
  ]));
  const app = await boot();
  server.calls = [];
  server.requests = [];
  await app.click('[data-delete-log-id="log1"]');

  assert.deepEqual(sentWrites(), [{
    call: 'DELETE settlement_logs',
    query: `?household_id=eq.h1&year_month=eq.${MONTH}`,
    body: null,
  }]);
  assert.deepEqual(queued(), []);
  assert.deepEqual(app.values('data-delete-log-id'), ['log2']);
  assert.deepEqual(stored(KEYS.logs), [otherMonthLog]);

  // 残り1件も削除してクラウドを0件にしても再起動で復活しない
  await app.click('[data-delete-log-id="log2"]');
  assert.deepEqual(app.values('data-delete-log-id'), []);
  // ローカルに別データが残っていてもクラウド0件を優先して復活させない
  localStorage.setItem(KEYS.logs, JSON.stringify([
    { id: 'log-stale', household_id: 'h1', year_month: MONTH, amount: 1, total_amount: 2 },
  ]));
  const restarted = await boot();
  assert.deepEqual(restarted.values('data-delete-log-id'), []);
});

// 起動時に接続できなかったあとも、online 復帰で再接続し、以後の記録がクラウドに送られる
test('add_after_failed_load_reconnects_on_online', async () => {
  server.mode = 'down';
  const app = await boot();
  server.mode = 'ok';
  server.calls = [];
  await app.setOnline(true);
  await app.addExpense('回復後の記録');

  assert.ok(server.calls.includes('POST expenses'));
  assert.deepEqual(queued(), []);
  assert.ok(server.requests.some((r) => r.call === 'POST expenses' && r.body?.title === '回復後の記録'));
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
// 通信失敗時の固定費の削除はキューに入り、回復後に再送されて復活しない
test('network_error_recurring_delete_is_queued_and_delivered', async () => {
  for (const kind of ['通信失敗', 'HTTPエラー'] as const) {
    for (const recovery of ['online', 'visibility', 'restart'] as const) {
      reset();
      useCloud();
      enableStatefulDeletes();
      const r2 = { ...template, id: 'r2', title: 'ネット' };
      localStorage.setItem(KEYS.recurring, JSON.stringify(localTemplates));
      server.recurring = [template, r2];
      const app = await boot();
      if (kind === '通信失敗') server.mode = 'down';
      else server.fail = (call) => (call === 'DELETE recurring_templates' ? 500 : undefined);
      await app.click('[data-delete-recurring-id="r1"]');

      assert.deepEqual(queuedItems(), [{ action: 'delete_recurring', payload: { id: 'r1' } }], `${kind}/${recovery}`);
      assert.deepEqual(app.values('data-delete-recurring-id'), ['r2'], `${kind}/${recovery}`);
      assert.ok(app.toasts.includes('固定費を削除しました（未送信。後で同期します）'), app.toasts.join());
      assert.ok(!app.$('#recurring-modal-overlay').classList.contains('hidden'));

      server.mode = 'ok';
      server.fail = () => undefined;
      server.requests = [];
      let currentApp = app;
      if (recovery === 'online') {
        await app.setOnline(true);
      } else if (recovery === 'visibility') {
        // 入力モーダルは閉じた状態で前面復帰を検証する
        app.$('#recurring-modal-overlay').classList.add('hidden');
        await comeBack();
      } else {
        currentApp = await boot();
      }
      assert.deepEqual(sentWrites(), [{ call: 'DELETE recurring_templates', query: '?id=eq.r1', body: null }], `${kind}/${recovery}`);
      assert.deepEqual(queued(), [], `${kind}/${recovery}`);
      assert.deepEqual(currentApp.values('data-delete-recurring-id'), ['r2'], `${kind}/${recovery}`);

      const reloaded = await boot();
      assert.deepEqual(reloaded.values('data-delete-recurring-id'), ['r2'], `${kind}/${recovery}`);
    }
  }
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

// ---------------------------------------------------------------------------
// 未送信の書き込みの再送と整理 (DEV-18)
// ---------------------------------------------------------------------------
type App = Awaited<ReturnType<typeof boot>>;

const editTitle = async (app: App, id: string, title: string) => {
  await app.click(`[data-edit-id="${id}"]`);
  app.$('#input-title').value = title;
  await app.submit('#form-expense');
};

/** 画面が前面に戻った */
const comeBack = async () => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  document.dispatchEvent(new window.Event('visibilitychange'));
  await settle();
};

/** 指定した method (と送信内容) の最初の1回だけ、応答を release() まで止める */
const hold = (method: string, match = (_body: any) => true) => {
  const real = globalThis.fetch;
  let open = () => {};
  const gate = new Promise<void>((r) => (open = r));
  let held = false;
  globalThis.fetch = (async (input: any, init?: any) => {
    if (!held && init?.method === method && match(init.body ? JSON.parse(init.body) : null)) {
      held = true;
      await gate;
    }
    return real(input, init);
  }) as typeof fetch;
  return async () => {
    open();
    await settle();
    globalThis.fetch = real;
  };
};

const pendingEdit = (title: string, extra: Record<string, unknown> = {}) =>
  Queue.enqueue('update_expense', expense('c1', title, extra));
const sentSummary = () => sentWrites().map((r) => [r.call, r.query, r.body?.title ?? null]);
const localId = (title: string): string => stored(KEYS.expenses).find((e: any) => e.title === title).id;

/** オフラインで1件追加した状態 */
const bootWithUnsentCreate = async () => {
  const app = await bootOffline();
  await app.addExpense('未送信');
  server.requests = [];
  return { app, id: localId('未送信') };
};

test('queued_write_flushes_without_online_event', async () => {
  for (const trigger of ['前面復帰', '次の書き込み成功']) {
    reset();
    useCloud();
    localStorage.setItem(KEYS.expenses, JSON.stringify([localExpense]));
    server.expenses = [expense('c1', 'クラウドの記録')];
    const app = await boot();
    server.mode = 'down';
    await app.click('[data-delete-id="c1"]');
    server.mode = 'ok';
    server.requests = [];
    if (trigger === '前面復帰') await comeBack();
    else await app.addExpense('次の記録');

    assert.ok(sentWrites().some((r) => r.call === 'DELETE expenses' && r.query === '?id=eq.c1'), trigger);
    assert.deepEqual(queued(), [], trigger);
  }
});

test('resend_does_not_rerender_while_input_modal_is_open', async () => {
  const app = await boot();
  Queue.enqueue('delete_expense', { id: 'z' });
  await app.click('#btn-open-modal');
  app.$('#input-title').value = '入力途中';
  await comeBack();

  assert.deepEqual(queued(), []);
  assert.equal(app.$('#input-title').value, '入力途中');
  assert.ok(!app.$('#expense-modal-overlay').classList.contains('hidden'));
});

test('queued_delete_survives_restart', async () => {
  const app = await boot();
  server.mode = 'down';
  await app.click('[data-delete-id="c1"]');
  server.mode = 'ok';
  server.requests = [];
  await boot();

  assert.deepEqual(sentWrites(), [{ call: 'DELETE expenses', query: '?id=eq.c1', body: null }]);
  assert.deepEqual(queued(), []);
});

// 直す前から通る (再送しないことの確認)
test('refetch_failure_does_not_requeue', async () => {
  const app = await boot();
  server.fail = (call) => (call === 'GET expenses' ? 500 : undefined);
  server.requests = [];
  await app.click('[data-delete-id="c1"]');

  assert.deepEqual(sentWrites().map((r) => r.call), ['DELETE expenses']);
  assert.deepEqual(queued(), []);
});

test('newer_edit_is_not_overwritten_by_queued', async () => {
  const app = await boot();
  pendingEdit('古い編集');
  server.requests = [];
  await editTitle(app, 'c1', '新しい編集');
  await comeBack();

  assert.deepEqual(sentSummary(), [['PATCH expenses', '?id=eq.c1', '新しい編集']]);
  assert.deepEqual(queued(), []);
});

test('newer_edit_waits_for_the_older_one_being_sent', async () => {
  const app = await boot();
  pendingEdit('古い編集');
  server.requests = [];
  const release = hold('PATCH');
  await comeBack();
  await editTitle(app, 'c1', '新しい編集');
  await release();

  assert.deepEqual(sentSummary().map((r) => r[2]), ['古い編集', '新しい編集']);
  assert.deepEqual(queued(), []);
});

test('queued_edit_is_not_sent_while_newer_edit_is_in_flight', async () => {
  const app = await boot();
  pendingEdit('古い編集');
  server.requests = [];
  const release = hold('PATCH');
  await editTitle(app, 'c1', '新しい編集');
  await comeBack();
  assert.deepEqual(sentSummary(), []);
  await release();
  await comeBack();

  assert.deepEqual(sentSummary().map((r) => r[2]), ['新しい編集']);
  assert.deepEqual(queued(), []);
});

test('queued_edit_keeps_later_settlement', async () => {
  for (const [settledBefore, offline] of [[false, false], [true, false], [false, true]]) {
    reset();
    useCloud();
    localStorage.setItem(KEYS.expenses, JSON.stringify([localExpense]));
    server.expenses = [expense('c1', 'クラウドの記録', { is_settled: settledBefore })];
    const app = await boot();
    if (offline) await app.setOnline(false);
    pendingEdit('未送信の編集', { is_settled: settledBefore });
    pendingEdit('別の月', { id: 'c2', is_settled: settledBefore, expense_date: '2026-10-10' });
    // 直接の精算が成功しても、編集の再送は失敗させて残す
    server.fail = (call) => (call === 'PATCH expenses' && server.requests.at(-1)!.body.title ? 500 : undefined);
    await app.click('#btn-settle-all');

    const edits = Queue.getQueue().filter((i) => i.action === 'update_expense');
    assert.deepEqual(
      edits.map((i) => [i.payload.id, i.payload.is_settled]),
      [['c1', !settledBefore], ['c2', settledBefore]],
      `settledBefore=${settledBefore} offline=${offline}`,
    );
  }
});

test('past_month_delete_and_flush_keep_other_data', async () => {
  server.expenses = [expense('c1', '当月'), expense('old', '過去', { expense_date: '2026-10-10' })];
  const app = await boot();
  await app.click('#btn-prev-month');
  server.mode = 'down';
  await app.click('[data-delete-id="old"]');
  server.mode = 'ok';
  server.expenses = [expense('c1', '当月')];
  server.requests = [];
  await comeBack();

  assert.deepEqual(sentWrites(), [{ call: 'DELETE expenses', query: '?id=eq.old', body: null }]);
  assert.equal(app.$('#select-month-dropdown').value, '2026-10');
  assert.deepEqual(app.shownIds(), []);
  await app.click('#btn-current-month');
  assert.deepEqual(app.shownIds(), ['c1']);
});

test('queued_edit_then_delete_stays_deleted', async () => {
  const app = await boot();
  pendingEdit('未送信の編集');
  server.requests = [];
  await app.click('[data-delete-id="c1"]');
  await comeBack();

  assert.deepEqual(sentWrites().map((r) => r.call), ['DELETE expenses']);
  assert.deepEqual(queued(), []);
});

test('edit_unsent_create_sends_latest', async () => {
  const { app, id } = await bootWithUnsentCreate();
  await editTitle(app, id, '編集後');
  assert.deepEqual(queued(), ['create_expense']);
  await app.setOnline(true);

  assert.deepEqual(sentSummary(), [['POST expenses', '?select=*', '編集後']]);
  assert.deepEqual(queued(), []);
});

test('delete_unsent_create_removes_it', async () => {
  const { app, id } = await bootWithUnsentCreate();
  await app.click(`[data-delete-id="${id}"]`);
  assert.deepEqual(queued(), []);
  await app.setOnline(true);

  assert.deepEqual(sentWrites(), []);
  assert.deepEqual(localTitles(), ['ローカルの記録']);
});

test('unsent_recurring_create_can_be_deleted', async () => {
  server.recurring = [template];
  const app = await bootOffline();
  await app.click('#btn-apply-recurring-to-month');
  server.requests = [];
  await app.click(`[data-delete-id="${localId('家賃')}"]`);
  await app.setOnline(true);

  assert.deepEqual(sentWrites(), []);
  assert.deepEqual(queued(), []);
});

test('create_that_failed_online_can_be_deleted', async () => {
  const app = await boot();
  server.mode = 'down';
  await app.addExpense('通信失敗');
  server.mode = 'ok';
  server.requests = [];
  await app.click(`[data-delete-id="${localId('通信失敗')}"]`);
  await comeBack();

  assert.deepEqual(sentWrites(), []);
  assert.deepEqual(queued(), []);
});

test('delete_during_create_send_is_delivered', async () => {
  const { app, id } = await bootWithUnsentCreate();
  const release = hold('POST');
  await app.setOnline(true);
  await app.click(`[data-delete-id="${id}"]`);
  await release();

  const [create, remove] = sentWrites();
  assert.equal(sentWrites().length, 2);
  assert.equal(create.call, 'POST expenses');
  assert.equal(remove.call, 'DELETE expenses');
  assert.match(remove.query, /^\?id=eq\.server-/);
  assert.deepEqual(queued(), []);
});

test('edit_during_create_send_is_delivered', async () => {
  const { app, id } = await bootWithUnsentCreate();
  const release = hold('POST');
  await app.setOnline(true);
  await editTitle(app, id, '送信中の編集');
  await release();

  const [create, update] = sentWrites();
  assert.equal(sentWrites().length, 2);
  assert.equal(create.body.title, '未送信');
  assert.equal(update.call, 'PATCH expenses');
  assert.match(update.query, /^\?id=eq\.server-/);
  assert.equal(update.body.title, '送信中の編集');
  assert.deepEqual(queued(), []);
});

test('edit_open_while_create_is_sent_uses_server_id', async () => {
  const { app, id } = await bootWithUnsentCreate();
  server.mode = 'down';
  await app.setOnline(true);
  server.mode = 'ok';
  // 作成されたあとの取得では、サーバーの id で返り、別の端末で精算済みになっている
  server.fail = (call) => {
    if (call === 'POST expenses') {
      server.expenses = [expense(`server-${server.calls.length}`, '未送信', { is_settled: true })];
    }
    return undefined;
  };
  await app.click(`[data-edit-id="${id}"]`);
  server.requests = [];
  await comeBack();
  app.$('#input-title').value = '送信後の編集';
  await app.submit('#form-expense');

  const update = sentWrites().find((r) => r.call === 'PATCH expenses')!;
  assert.match(update.query, /^\?id=eq\.server-/);
  assert.equal(update.body.title, '送信後の編集');
  assert.equal(update.body.is_settled, true);
  assert.deepEqual(queued(), []);
});

// ---------------------------------------------------------------------------
// 同じ月の精算と取消は、最後の操作だけを送る (DEV-18)
// ---------------------------------------------------------------------------
// 別の月と別の世帯の未送信。どの経路でも消してはいけない
const unrelated = [
  ['unsettle_month', { householdId: 'h1', yearMonth: '2026-10' }],
  ['delete_settlement_log_by_month', { householdId: 'h1', yearMonth: '2026-10' }],
  ['settle_month', { householdId: 'h9', yearMonth: MONTH }],
  ['add_settlement_log', { household_id: 'h9', year_month: MONTH }],
] as const;
const enqueueUnrelated = () => unrelated.forEach(([action, payload]) => Queue.enqueue(action, { ...payload }));
const unrelatedQueued = unrelated.map(([action, payload]) => ({ action, payload }));

/** この世帯・この月への書き込み。'精算' | '取消' | 'ログ保存' | 'ログ削除' */
const monthWrites = () =>
  sentWrites()
    .filter((r) => r.query.includes('household_id=eq.h1') || r.body?.household_id === 'h1')
    .filter((r) => !r.query.includes('2026-10'))
    .map((r) => {
      if (r.call === 'PATCH expenses') return r.body.is_settled ? '精算' : '取消';
      return r.call === 'DELETE settlement_logs' ? 'ログ削除' : 'ログ保存';
    });

const directions = [
  {
    name: 'queued_unsettle_then_direct_settle_stays_settled',
    startSettled: true,
    first: ['unsettle_month', 'delete_settlement_log_by_month'],
    second: ['settle_month', 'add_settlement_log'],
    sent: ['精算', 'ログ保存'],
    oldSent: '取消',
  },
  {
    name: 'queued_settle_then_direct_unsettle_stays_unsettled',
    startSettled: false,
    first: ['settle_month', 'add_settlement_log'],
    second: ['unsettle_month', 'delete_settlement_log_by_month'],
    sent: ['取消', 'ログ削除'],
    oldSent: '精算',
  },
];
const queuePayload = (action: string) =>
  action === 'add_settlement_log' ? { household_id: 'h1', year_month: MONTH } : { ...monthKey };

/** 端末とクラウドの両方を、指定した精算状態にして起動する */
const bootMonth = async (isSettled: boolean) => {
  localStorage.setItem(KEYS.expenses, JSON.stringify([{ ...localExpense, is_settled: isSettled }]));
  server.expenses = [expense('c1', 'クラウドの記録', { is_settled: isSettled })];
  return bootConnected();
};

for (const d of directions) {
  // 1回目の精算操作が通信失敗し、回復後に逆の操作が直接成功する
  test(d.name, async () => {
    const app = await bootMonth(d.startSettled);
    server.mode = 'down';
    await app.click('#btn-settle-all');
    assert.deepEqual(queued(), d.first);
    enqueueUnrelated();
    server.mode = 'ok';
    server.requests = [];
    await app.click('#btn-settle-all');
    await comeBack();

    assert.deepEqual(monthWrites(), d.sent);
    // 別の月と別の世帯の未送信は送られる
    assert.equal(sentWrites().length, d.sent.length + unrelated.length);
    assert.deepEqual(queued(), []);
  });

  test(`${d.name}_when_both_fail`, async () => {
    const app = await bootMonth(d.startSettled);
    enqueueUnrelated();
    server.mode = 'down';
    await app.click('#btn-settle-all');
    await app.click('#btn-settle-all');

    assert.deepEqual(queuedItems().slice(0, unrelated.length), unrelatedQueued);
    assert.deepEqual(queued().slice(unrelated.length), d.second);
    server.mode = 'ok';
    server.requests = [];
    await comeBack();
    assert.deepEqual(monthWrites(), d.sent);
  });

  test(`${d.name}_while_offline`, async () => {
    const app = await bootMonth(d.startSettled);
    await app.setOnline(false);
    enqueueUnrelated();
    await app.click('#btn-settle-all');
    assert.deepEqual(queued().slice(unrelated.length), d.first);
    await app.click('#btn-settle-all');

    assert.deepEqual(queuedItems().slice(0, unrelated.length), unrelatedQueued);
    assert.deepEqual(queued().slice(unrelated.length), d.second);
    server.requests = [];
    await app.setOnline(true);
    assert.deepEqual(monthWrites(), d.sent);
  });

  // 古い操作を再送している最中に、逆の操作をする
  test(`${d.name}_while_resending`, async () => {
    // 画面には新しい操作 (逆の操作) のボタンが出る状態で起動する
    const app = await bootMonth(!d.startSettled);
    d.first.forEach((action) => Queue.enqueue(action as any, queuePayload(action)));
    server.requests = [];
    const release = hold('PATCH');
    await comeBack();
    await app.click('#btn-settle-all');
    assert.deepEqual(monthWrites(), [], '送信中の再送が終わるまで送らない');
    await release();
    await comeBack();

    assert.deepEqual(monthWrites(), [d.oldSent, ...d.sent]);
    assert.deepEqual(queued(), []);
  });
}

/** 月の精算状態だけを変える PATCH (支出の編集は title を持つ) */
const isMonthPatch = (isSettled: boolean) => (body: any) => !body.title && body.is_settled === isSettled;
const failExpenseEdit = (call: string) =>
  call === 'PATCH expenses' && server.requests.at(-1)!.body.title ? 500 : undefined;

// 応答を待つ間に再読み込みしても、未送信の編集と月の操作が同じ精算状態のまま残る
for (const d of directions) {
  for (const waiting of ['古い操作の再送', '直接の送信']) {
    test(`reload_while_waiting_keeps_month_consistent (${d.name}: ${waiting})`, async () => {
      const app = await bootMonth(d.startSettled);
      pendingEdit('未送信の編集', { is_settled: d.startSettled });
      server.mode = 'down';
      await app.click('#btn-settle-all');
      // 1回目の操作で確定した状態
      const confirmed = !d.startSettled;
      server.mode = 'ok';
      server.fail = failExpenseEdit;

      const realFetch = globalThis.fetch;
      hold('PATCH', isMonthPatch(waiting === '直接の送信' ? d.startSettled : confirmed));
      if (waiting === '古い操作の再送') await comeBack();
      await app.click('#btn-settle-all');

      const keptState = () => [queued(), Queue.getQueue()[0].payload.is_settled];
      assert.deepEqual(keptState(), [['update_expense', ...d.first], confirmed]);

      // 再読み込み: 止めた応答は返らず、送信中の状態はメモリと一緒に消える
      globalThis.fetch = realFetch;
      (Queue as any).flushing = null;
      server.fail = () => undefined;
      server.requests = [];
      await boot();

      const edit = sentWrites().find((r) => r.query === '?id=eq.c1')!;
      assert.equal(edit.body.is_settled, confirmed);
      assert.deepEqual(monthWrites(), [d.oldSent, confirmed ? 'ログ保存' : 'ログ削除']);
      assert.deepEqual(queued(), []);
    });
  }

  test(`${d.name}_keeps_old_ops_unsent_until_direct_send_succeeds`, async () => {
    const app = await bootMonth(d.startSettled);
    pendingEdit('未送信の編集', { is_settled: d.startSettled });
    server.mode = 'down';
    await app.click('#btn-settle-all');
    server.mode = 'ok';
    server.fail = failExpenseEdit;
    server.requests = [];

    const release = hold('PATCH', isMonthPatch(d.startSettled));
    await app.click('#btn-settle-all');
    await comeBack();
    assert.deepEqual(monthWrites(), [], '直接の送信中は、古い操作を再送しない');
    assert.deepEqual(queued(), ['update_expense', ...d.first]);
    await release();

    assert.deepEqual(monthWrites(), d.sent);
    assert.deepEqual(queued(), ['update_expense']);
    assert.equal(Queue.getQueue()[0].payload.is_settled, d.startSettled);
    server.requests = [];
    await boot();
    assert.deepEqual(monthWrites(), []);
  });
}

/**
 * 状態を持つ模擬サーバー: 届いた PATCH を順に適用し、c1 の is_settled の最終値を持つ。
 * hold より先 (内側) に入れる。止めた PATCH は、release されて届いた時点で適用される
 */
const trackServerSettled = (initial: boolean) => {
  const real = globalThis.fetch;
  const state = { c1: initial };
  globalThis.fetch = (async (input: any, init?: any) => {
    const res = await real(input, init);
    const table = new URL(typeof input === 'string' ? input : (input.url ?? input.href)).pathname;
    if (res.ok && init?.method === 'PATCH' && table.endsWith('/expenses')) {
      const body = JSON.parse(init.body);
      if (typeof body.is_settled === 'boolean') state.c1 = body.is_settled;
    }
    return res;
  }) as typeof fetch;
  return { state, restore: () => (globalThis.fetch = real) };
};
const isEditPatch = (body: any) => !!body?.title;

for (const d of directions) {
  // 再送中の編集の応答待ちに、直接の精算・取消を押しても、精算状態が古い値に戻らない
  test(`queued_edit_in_flight_does_not_undo_direct_settlement (${d.name})`, async () => {
    const app = await bootMonth(d.startSettled);
    pendingEdit('未送信の編集', { is_settled: d.startSettled });
    server.requests = [];
    const tracker = trackServerSettled(d.startSettled);
    try {
      const release = hold('PATCH', isEditPatch);
      await comeBack();
      await app.click('#btn-settle-all');
      assert.deepEqual(monthWrites(), [], '送信中の編集が終わるまで送らない');
      await release();
      await comeBack();

      const patches = sentWrites().filter((r) => r.call === 'PATCH expenses').map((r) => (isEditPatch(r.body) ? '編集' : r.body.is_settled ? '精算' : '取消'));
      assert.deepEqual(patches, ['編集', d.startSettled ? '取消' : '精算'], '編集 → 精算・取消の順に届く');
      assert.equal(tracker.state.c1, !d.startSettled, 'サーバーの最終状態が月の状態と一致する');
      assert.deepEqual(queued(), []);
    } finally {
      tracker.restore();
    }
  });

  // 直接の精算・取消の送信中に再送が始まっても、同じ月の未送信の編集は送らない
  test(`resend_during_direct_settle_skips_same_month_edit (${d.name})`, async () => {
    const app = await bootMonth(d.startSettled);
    pendingEdit('未送信の編集', { is_settled: d.startSettled });
    enqueueUnrelated();
    server.requests = [];
    const tracker = trackServerSettled(d.startSettled);
    try {
      const release = hold('PATCH', isMonthPatch(!d.startSettled));
      await app.click('#btn-settle-all');
      await comeBack();
      assert.deepEqual(sentWrites().filter((r) => isEditPatch(r.body) && r.query === '?id=eq.c1'), [], '同じ月の編集は送らない');
      assert.ok(queued().includes('update_expense'), '未送信の編集はキューに残る');
      await release();
      await comeBack();

      const edit = sentWrites().filter((r) => isEditPatch(r.body) && r.query === '?id=eq.c1');
      assert.equal(edit.length, 1);
      assert.equal(edit[0].body.is_settled, !d.startSettled, '成功後に整えた値で送られる');
      assert.equal(tracker.state.c1, !d.startSettled);
      assert.deepEqual(queued(), []);
    } finally {
      tracker.restore();
    }
  });
}

// 直す前から通る (再送を待つ間に月を切り替えても、押した月だけを精算することの確認)
test('month_change_while_waiting_does_not_move_the_settlement', async () => {
  const app = await bootMonth(false);
  Queue.enqueue('unsettle_month', { ...monthKey });
  server.requests = [];
  const release = hold('PATCH');
  await comeBack();
  await app.click('#btn-settle-all');
  await app.click('#btn-prev-month');
  await release();

  const settle = sentWrites().find((r) => r.body?.is_settled === true)!;
  assert.equal(settle.query, `?${monthRange}&is_settled=eq.false`);
});

// ---------------------------------------------------------------------------
// DEV-28: 精算ログ保存・削除の失敗時のキュー積みと、同じ月の操作の整合性
// ---------------------------------------------------------------------------
test('online_settle_queues_log_when_log_save_fails', async () => {
  const app = await bootMonth(false);
  server.fail = (call) => (call === 'POST settlement_logs' ? 500 : undefined);
  server.requests = [];

  await app.click('#btn-settle-all');
  assert.deepEqual(queued(), ['add_settlement_log']);
  assert.deepEqual(monthWrites().slice(0, 2), ['精算', 'ログ保存']);

  // 回復後にキューから再送され、キューが空になる
  server.fail = () => undefined;
  server.requests = [];
  await comeBack();
  assert.deepEqual(monthWrites(), ['ログ保存']);
  assert.deepEqual(queued(), []);
});

test('online_unsettle_queues_log_delete_when_log_delete_fails', async () => {
  const app = await bootMonth(true);
  server.fail = (call) => (call === 'DELETE settlement_logs' ? 500 : undefined);
  server.requests = [];

  await app.click('#btn-settle-all');
  assert.deepEqual(queued(), ['delete_settlement_log_by_month']);
  assert.deepEqual(monthWrites().slice(0, 2), ['取消', 'ログ削除']);

  // 回復後にキューから再送され、キューが空になる
  server.fail = () => undefined;
  server.requests = [];
  await comeBack();
  assert.deepEqual(monthWrites(), ['ログ削除']);
  assert.deepEqual(queued(), []);
});

test('repro_m1_stale_log_save_after_realtime_unsettle', async () => {
  const app = await bootMonth(false);
  const release = hold('POST', (b) => b?.year_month === MONTH);
  server.fail = (call) => (call === 'POST settlement_logs' ? 500 : undefined);

  // 1. 精算を押す（PATCH expenses は通り、POST settlement_logs だけ止まる）
  await app.click('#btn-settle-all');

  // 2. Realtime 通知で画面が取消ボタンに変わり、取消を実行する
  server.expenses = [expense('c1', '精算済み', { is_settled: true })];
  server.onChange?.();
  await settle();
  server.requests = [];
  await app.click('#btn-settle-all');
  assert.deepEqual(monthWrites(), ['取消', 'ログ削除']);

  // 3. 止めていた古い精算の POST が 500 で失敗しても、キューに積まれず再送もされない
  await release();
  assert.deepEqual(queued(), []);
  server.fail = () => undefined;
  server.requests = [];
  await comeBack();
  assert.deepEqual(monthWrites(), []);
});

test('repro_m1_stale_log_save_does_not_overwrite_failed_unsettle_log_delete', async () => {
  const app = await bootMonth(false);
  const release = hold('POST', (b) => b?.year_month === MONTH);
  server.fail = (call) => (call === 'POST settlement_logs' ? 500 : undefined);

  await app.click('#btn-settle-all');

  // Realtime 通知後に取消を押し、今度はログ削除も 500 で失敗してキューに積まれる
  server.expenses = [expense('c1', '精算済み', { is_settled: true })];
  server.onChange?.();
  await settle();
  server.fail = (call) => (call === 'POST settlement_logs' || call === 'DELETE settlement_logs' ? 500 : undefined);
  await app.click('#btn-settle-all');
  assert.deepEqual(queued(), ['delete_settlement_log_by_month']);

  // 止めていた古い精算の POST が 500 で失敗しても、新しい delete_settlement_log_by_month を上書きしない
  await release();
  assert.deepEqual(queued(), ['delete_settlement_log_by_month']);
});

test('unsent_create_in_settled_month_is_sent_as_settled', async () => {
  const app = await bootOffline();
  await app.addExpense('未送信の支出');
  assert.deepEqual(queued(), ['create_expense']);

  await app.click('#btn-settle-all');
  server.requests = [];
  await app.setOnline(true);

  const post = server.requests.find((r) => r.call === 'POST expenses');
  assert.ok(post, 'POST expenses が送られている');
  assert.equal(post.body.is_settled, true);
});

test('unsent_create_in_online_settled_month_is_sent_as_settled', async () => {
  const app = await bootOffline();
  await app.addExpense('再送失敗後の支出');
  assert.deepEqual(queued(), ['create_expense']);

  server.fail = (call) => (call === 'POST expenses' ? 500 : undefined);
  await app.setOnline(true);
  assert.deepEqual(queued(), ['create_expense']);

  await app.click('#btn-settle-all');
  server.fail = () => undefined;
  server.requests = [];
  await app.setOnline(true);

  const post = server.requests.find((r) => r.call === 'POST expenses');
  assert.ok(post, 'POST expenses が送られている');
  assert.equal(post.body.is_settled, true);
});

test('unsent_create_settled_then_unsettled_is_sent_as_unsettled', async () => {
  const app = await bootOffline();
  await app.addExpense('精算後に取消する支出');

  await app.click('#btn-settle-all');
  await app.click('#btn-settle-all');
  server.requests = [];
  await app.setOnline(true);

  const post = server.requests.find((r) => r.call === 'POST expenses');
  assert.ok(post, 'POST expenses が送られている');
  assert.equal(post.body.is_settled, false);
});

test('visibility_resend_keeps_settlement_history_modal_open', async () => {
  const app = await bootOffline();
  await app.addExpense('履歴モーダル中の記録');
  assert.deepEqual(queued(), ['create_expense']);

  server.fail = () => 500;
  await app.setOnline(true);
  assert.deepEqual(queued(), ['create_expense']);

  app.$('#settlement-history-modal-overlay').classList.remove('hidden');
  server.fail = () => undefined;
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  document.dispatchEvent(new window.Event('visibilitychange'));
  await settle();

  assert.deepEqual(queued(), []);
  assert.equal(app.$('#settlement-history-modal-overlay').classList.contains('hidden'), false);
});

// ---------------------------------------------------------------------------
// DEV-29: 固定費と精算履歴の削除同期漏れ・復活防止
// ---------------------------------------------------------------------------
test('online_recurring_delete_sends_delete_and_keeps_other_cloud_items', async () => {
  enableStatefulDeletes();
  const r2 = { ...template, id: 'r2', title: 'ネット' };
  server.recurring = [template, r2];
  localStorage.setItem(KEYS.recurring, JSON.stringify([{ ...template, id: 'local-only', title: 'ローカル固定費' }]));
  const app = await boot();
  server.requests = [];

  await app.click('[data-delete-recurring-id="r1"]');
  assert.deepEqual(sentWrites(), [{ call: 'DELETE recurring_templates', query: '?id=eq.r1', body: null }]);
  assert.deepEqual(queued(), []);
  assert.deepEqual(app.values('data-delete-recurring-id'), ['r2']);
  assert.ok(!app.$('#recurring-modal-overlay').classList.contains('hidden'));

  // 最後の1件も削除してクラウドを0件にする
  await app.click('[data-delete-recurring-id="r2"]');
  assert.deepEqual(app.values('data-delete-recurring-id'), []);

  // localStorage が未設定でデフォルトサンプルが生成され得る状態でも、クラウド0件のまま復活しない
  localStorage.removeItem(KEYS.recurring);
  const restarted = await boot();
  assert.deepEqual(restarted.values('data-delete-recurring-id'), []);
});

test('recurring_delete_refetch_failure_does_not_requeue', async () => {
  enableStatefulDeletes();
  const r2 = { ...template, id: 'r2', title: 'ネット' };
  server.recurring = [template, r2];
  const app = await boot();
  server.fail = (call) => (call === 'GET recurring_templates' ? 500 : undefined);
  server.requests = [];

  await app.click('[data-delete-recurring-id="r1"]');
  assert.deepEqual(sentWrites(), [{ call: 'DELETE recurring_templates', query: '?id=eq.r1', body: null }]);
  assert.deepEqual(queued(), []);
  assert.deepEqual(app.values('data-delete-recurring-id'), ['r2']);
});

test('recurring_delete_queued_flushes_on_visibility_and_next_write', async () => {
  for (const trigger of ['前面復帰', '次の書き込み成功'] as const) {
    reset();
    useCloud();
    enableStatefulDeletes();
    server.recurring = [template];
    const app = await boot();
    server.mode = 'down';
    await app.click('[data-delete-recurring-id="r1"]');
    assert.deepEqual(queued(), ['delete_recurring'], trigger);

    server.mode = 'ok';
    server.requests = [];
    if (trigger === '前面復帰') {
      app.$('#recurring-modal-overlay').classList.add('hidden');
      await comeBack();
    } else {
      await app.addExpense('次の記録');
    }

    assert.ok(sentWrites().some((r) => r.call === 'DELETE recurring_templates' && r.query === '?id=eq.r1'), trigger);
    assert.deepEqual(queued(), [], trigger);

    const reloaded = await boot();
    assert.deepEqual(reloaded.values('data-delete-recurring-id'), [], trigger);
  }
});

test('recurring_delete_concurrent_direct_and_resend_does_not_double_send', async () => {
  // 1. 未送信の delete_recurring がある状態で直接削除に成功したら、重複キューを外す
  enableStatefulDeletes();
  server.recurring = [template];
  const app = await boot();
  Queue.enqueue('delete_recurring', { id: 'r1' });
  server.requests = [];
  await app.click('[data-delete-recurring-id="r1"]');
  await comeBack();
  assert.deepEqual(sentWrites(), [{ call: 'DELETE recurring_templates', query: '?id=eq.r1', body: null }]);
  assert.deepEqual(queued(), []);

  // 2. 直接削除の通信中に前面復帰しても二重送信しない
  reset();
  useCloud();
  enableStatefulDeletes();
  server.recurring = [template];
  const app2 = await boot();
  Queue.enqueue('delete_recurring', { id: 'r1' });
  server.requests = [];
  const release = hold('DELETE');
  await app2.click('[data-delete-recurring-id="r1"]');
  await comeBack();
  assert.deepEqual(sentWrites(), []);
  await release();
  await comeBack();
  assert.deepEqual(sentWrites(), [{ call: 'DELETE recurring_templates', query: '?id=eq.r1', body: null }]);
  assert.deepEqual(queued(), []);
});

test('offline_settlement_log_delete_is_queued_and_does_not_resurrect', async () => {
  enableStatefulDeletes();
  const otherMonthLog = { id: 'log2', household_id: 'h1', year_month: '2026-10', amount: 2, total_amount: 4 };
  server.logs = [
    { id: 'log1', household_id: 'h1', year_month: MONTH, amount: 1, total_amount: 2 },
    otherMonthLog,
  ];
  const app = await boot();
  await app.setOnline(false);
  server.calls = [];
  await app.click('[data-delete-log-id="log1"]');

  assert.deepEqual(server.calls, []);
  assert.deepEqual(queuedItems(), [{
    action: 'delete_settlement_log_by_month',
    payload: { householdId: 'h1', yearMonth: MONTH },
  }]);
  assert.deepEqual(app.values('data-delete-log-id'), ['log2']);

  server.requests = [];
  const restarted = await boot();
  assert.deepEqual(sentWrites(), [{
    call: 'DELETE settlement_logs',
    query: `?household_id=eq.h1&year_month=eq.${MONTH}`,
    body: null,
  }]);
  assert.deepEqual(queued(), []);
  assert.deepEqual(restarted.values('data-delete-log-id'), ['log2']);

  const restartedAgain = await boot();
  assert.deepEqual(restartedAgain.values('data-delete-log-id'), ['log2']);
});

test('network_error_settlement_log_delete_is_queued_and_delivered', async () => {
  for (const kind of ['通信失敗', 'HTTPエラー'] as const) {
    for (const recovery of ['online', 'visibility', 'restart'] as const) {
      reset();
      useCloud();
      enableStatefulDeletes();
      const otherMonthLog = { id: 'log2', household_id: 'h1', year_month: '2026-10', amount: 2, total_amount: 4 };
      server.logs = [
        { id: 'log1', household_id: 'h1', year_month: MONTH, amount: 1, total_amount: 2 },
        otherMonthLog,
      ];
      const app = await boot();
      if (kind === '通信失敗') server.mode = 'down';
      else server.fail = (call) => (call === 'DELETE settlement_logs' ? 500 : undefined);
      await app.click('[data-delete-log-id="log1"]');

      assert.deepEqual(queuedItems(), [{
        action: 'delete_settlement_log_by_month',
        payload: { householdId: 'h1', yearMonth: MONTH },
      }], `${kind}/${recovery}`);
      assert.deepEqual(app.values('data-delete-log-id'), ['log2'], `${kind}/${recovery}`);
      assert.ok(app.toasts.includes('精算履歴を削除しました（未送信。後で同期します）'), app.toasts.join());

      server.mode = 'ok';
      server.fail = () => undefined;
      server.requests = [];
      let currentApp = app;
      if (recovery === 'online') {
        await app.setOnline(true);
      } else if (recovery === 'visibility') {
        app.$('#settlement-history-modal-overlay').classList.add('hidden');
        await comeBack();
      } else {
        currentApp = await boot();
      }
      assert.deepEqual(sentWrites(), [{
        call: 'DELETE settlement_logs',
        query: `?household_id=eq.h1&year_month=eq.${MONTH}`,
        body: null,
      }], `${kind}/${recovery}`);
      assert.deepEqual(queued(), [], `${kind}/${recovery}`);
      assert.deepEqual(currentApp.values('data-delete-log-id'), ['log2'], `${kind}/${recovery}`);

      const reloaded = await boot();
      assert.deepEqual(reloaded.values('data-delete-log-id'), ['log2'], `${kind}/${recovery}`);
    }
  }
});

test('settlement_log_delete_refetch_failure_does_not_requeue', async () => {
  enableStatefulDeletes();
  const otherMonthLog = { id: 'log2', household_id: 'h1', year_month: '2026-10', amount: 2, total_amount: 4 };
  server.logs = [
    { id: 'log1', household_id: 'h1', year_month: MONTH, amount: 1, total_amount: 2 },
    otherMonthLog,
  ];
  const app = await boot();
  server.fail = (call) => (call === 'GET settlement_logs' ? 500 : undefined);
  server.requests = [];

  await app.click('[data-delete-log-id="log1"]');
  assert.deepEqual(sentWrites(), [{
    call: 'DELETE settlement_logs',
    query: `?household_id=eq.h1&year_month=eq.${MONTH}`,
    body: null,
  }]);
  assert.deepEqual(queued(), []);
  assert.deepEqual(app.values('data-delete-log-id'), ['log2']);
});

test('settlement_log_delete_preserves_pending_settle_month_and_replaces_add_log', async () => {
  // 1. オフライン精算後に精算履歴を削除しても、settle_month は残し add_settlement_log だけ置き換える
  enableStatefulDeletes();
  server.expenses = [expense('c1', 'クラウドの記録')];
  const app = await bootOffline();
  await app.click('#btn-settle-all');
  assert.deepEqual(queued(), ['settle_month', 'add_settlement_log']);
  const logId = app.values('data-delete-log-id')[0]!;
  await app.click(`[data-delete-log-id="${logId}"]`);
  assert.deepEqual(queued(), ['settle_month', 'delete_settlement_log_by_month']);

  // 2. オンライン復帰前に直接の精算履歴削除が成功しても、settle_month を消さずに add_settlement_log だけ外す
  reset();
  useCloud();
  enableStatefulDeletes();
  server.expenses = [expense('c1', 'クラウドの記録')];
  server.logs = [{ id: 'log1', household_id: 'h1', year_month: MONTH, amount: 500, total_amount: 1000 }];
  const app2 = await boot();
  Queue.enqueue('settle_month', monthKey);
  Queue.enqueue('add_settlement_log', { household_id: 'h1', year_month: MONTH });
  server.requests = [];

  // 先に直接の削除だけ行う（送信中の whenIdle は別テストで確認するため、ここでは先にオンライン状態を作る）
  await app2.click('[data-delete-log-id="log1"]');
  assert.ok(sentWrites().some((r) => r.call === 'DELETE settlement_logs'));
  assert.ok(!queued().includes('add_settlement_log'));
  assert.deepEqual(queued(), []); // resendPending が settle_month も再送する
});

test('settlement_log_delete_preserves_pending_settle_month_when_direct_delete_runs_while_queued', async () => {
  // settle_month が失敗して残った状態で直接の精算履歴削除が成功しても、settle_month はキューに残る
  enableStatefulDeletes();
  server.expenses = [expense('c1', 'クラウドの記録')];
  server.logs = [{ id: 'log1', household_id: 'h1', year_month: MONTH, amount: 500, total_amount: 1000 }];
  const app = await boot();
  Queue.enqueue('settle_month', monthKey);
  Queue.enqueue('add_settlement_log', { household_id: 'h1', year_month: MONTH });
  server.fail = (call) => (call === 'PATCH expenses' ? 500 : undefined);
  server.requests = [];

  await app.click('[data-delete-log-id="log1"]');
  assert.deepEqual(queued(), ['settle_month']);
  assert.ok(sentWrites().some((r) => r.call === 'DELETE settlement_logs'));
});

test('settlement_log_delete_stays_hidden_on_realtime_while_delete_pending', async () => {
  enableStatefulDeletes();
  server.logs = [{ id: 'log1', household_id: 'h1', year_month: MONTH, amount: 1, total_amount: 2 }];
  const app = await boot();
  server.fail = (call) => (call === 'DELETE settlement_logs' ? 500 : undefined);
  await app.click('[data-delete-log-id="log1"]');
  assert.deepEqual(queued(), ['delete_settlement_log_by_month']);
  assert.deepEqual(app.values('data-delete-log-id'), []);

  // サーバー上にはまだ log1 が残っている状態で Realtime 通知が来ても復活させない
  server.onChange?.();
  await settle();
  assert.deepEqual(app.values('data-delete-log-id'), []);

  // 再起動で再送失敗したまま読み直しても復活させない
  const restarted = await boot();
  assert.deepEqual(queued(), ['delete_settlement_log_by_month']);
  assert.deepEqual(restarted.values('data-delete-log-id'), []);
});

test('stale_settle_log_failure_after_log_delete_does_not_overwrite_delete', async () => {
  enableStatefulDeletes();
  server.expenses = [expense('c1', 'クラウドの記録')];
  const app = await boot();
  const release = hold('POST', (b) => b?.year_month === MONTH);
  server.fail = (call) => (call === 'POST settlement_logs' ? 500 : undefined);

  // 1. 精算を押す（PATCH expenses は通り、POST settlement_logs だけ止まる）
  await app.click('#btn-settle-all');

  // 2. サーバーに同月ログがある状態からの削除を 500 で失敗させ、delete_settlement_log_by_month を積む
  server.logs = [{ id: 'log1', household_id: 'h1', year_month: MONTH, amount: 500, total_amount: 1000 }];
  server.onChange?.();
  await settle();
  server.fail = (call) => (call === 'POST settlement_logs' || call === 'DELETE settlement_logs' ? 500 : undefined);
  await app.click('[data-delete-log-id="log1"]');
  assert.deepEqual(queued(), ['delete_settlement_log_by_month']);

  // 3. 止めていた古い精算の POST が 500 で失敗しても、delete_settlement_log_by_month を上書きしない
  await release();
  assert.deepEqual(queued(), ['delete_settlement_log_by_month']);
});

test('adding_recurring_online_keeps_pending_deleted_recurring_hidden', async () => {
  enableStatefulDeletes();
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const res = await real(input, init);
    if (res.ok && init?.method === 'POST') {
      const url = new URL(typeof input === 'string' ? input : (input.url ?? input.href));
      if (url.pathname.replace('/rest/v1/', '') === 'recurring_templates') {
        const created = await res.clone().json();
        server.recurring.push(created);
      }
    }
    return res;
  }) as typeof fetch;

  const r2 = { ...template, id: 'r2', title: 'ネット' };
  server.recurring = [template, r2];
  const app = await boot();

  // 1. 固定費削除が 500 で失敗し、delete_recurring がキューに残る
  server.fail = (call) => (call === 'DELETE recurring_templates' ? 500 : undefined);
  await app.click('[data-delete-recurring-id="r1"]');
  assert.deepEqual(queued(), ['delete_recurring']);
  assert.deepEqual(app.values('data-delete-recurring-id'), ['r2']);

  // 2. 別の固定費をオンラインで追加しても、再取得時に削除済みの r1 が復活しない
  app.$('#recurring-title').value = '保険';
  app.$('#recurring-amount').value = '2000';
  await app.submit('#form-add-recurring');
  const idsAfterAdd = app.values('data-delete-recurring-id');
  assert.equal(idsAfterAdd.length, 2);
  assert.ok(!idsAfterAdd.includes('r1'), `r1 が復活した: ${idsAfterAdd.join(',')}`);
  assert.equal(idsAfterAdd[0], 'r2');

  // 3. 追加後の再取得 (GET recurring_templates) が失敗しても、一覧を維持しつつ r1 を復活させない
  server.fail = (call) =>
    call === 'DELETE recurring_templates' || call === 'GET recurring_templates' ? 500 : undefined;
  app.$('#recurring-title').value = 'ジム';
  app.$('#recurring-amount').value = '8000';
  await app.submit('#form-add-recurring');
  const idsAfterSecondAdd = app.values('data-delete-recurring-id');
  assert.equal(idsAfterSecondAdd.length, 3);
  assert.ok(!idsAfterSecondAdd.includes('r1'));
  assert.equal(idsAfterSecondAdd[0], 'r2');
});

test('deleting_local_only_recurring_id_does_not_send_or_queue', async () => {
  const addRecurring = async (app: App, title: string) => {
    app.$('#recurring-title').value = title;
    app.$('#recurring-amount').value = '1500';
    await app.submit('#form-add-recurring');
  };

  // (a) オフラインで追加した端末内 id (rec-...) をオフライン削除してもキューに積まない
  const app1 = await bootOffline();
  await addRecurring(app1, 'オフライン固定費');
  const offlineId = stored(KEYS.recurring)[0].id as string;
  assert.match(offlineId, /^rec-/);
  await app1.click(`[data-delete-recurring-id="${offlineId}"]`);
  assert.deepEqual(server.calls, []);
  assert.deepEqual(queued(), []);
  assert.deepEqual(app1.values('data-delete-recurring-id'), []);
  assert.deepEqual(stored(KEYS.recurring), []);

  // (b) オフライン追加後にオンライン復帰して削除しても DELETE を送らずキューも積まない
  reset();
  useCloud();
  server.recurring = [template];
  const app2 = await boot();
  await app2.setOnline(false);
  await addRecurring(app2, '未同期ローカル固定費');
  const localRecId = stored(KEYS.recurring).find((t: any) => t.title === '未同期ローカル固定費').id as string;
  await app2.setOnline(true);
  server.requests = [];
  app2.toasts.length = 0;
  await app2.click(`[data-delete-recurring-id="${localRecId}"]`);
  assert.deepEqual(sentWrites(), []);
  assert.deepEqual(queued(), []);
  assert.ok(!app2.toasts.some((t) => t.includes('未送信')), app2.toasts.join());

  // (c) GET recurring_templates 失敗でローカルサンプル (rec-1, rec-2) へフォールバック中の削除
  reset();
  useCloud();
  localStorage.removeItem(KEYS.recurring);
  server.fail = (call) => (call === 'GET recurring_templates' ? 500 : undefined);
  const app3 = await boot();
  assert.deepEqual(app3.values('data-delete-recurring-id'), ['rec-1', 'rec-2']);
  server.fail = () => undefined;
  server.requests = [];
  await app3.click('[data-delete-recurring-id="rec-1"]');
  assert.deepEqual(sentWrites(), []);
  assert.deepEqual(queued(), []);
  assert.deepEqual(app3.values('data-delete-recurring-id'), ['rec-2']);

  // (d) キューに既存の rec-... 削除が残っていても再送時・起動時に送信せず破棄する
  reset();
  useCloud();
  Queue.enqueue('delete_recurring', { id: 'rec-stale' });
  const app4 = await boot();
  assert.ok(!server.calls.includes('DELETE recurring_templates'));
  assert.deepEqual(queued(), []);
  assert.ok(!app4.toasts.some((t) => t.includes('クラウド同期しました')), app4.toasts.join());

  // (e) PostgreSQL の uuid 構文エラー (22P02) が返った場合は永久再送せずキューから外す
  reset();
  useCloud();
  Queue.enqueue('delete_recurring', { id: 'legacy-non-uuid' });
  server.customResponse = (call) =>
    call === 'DELETE recurring_templates'
      ? new Response(JSON.stringify({ code: '22P02', message: 'invalid input syntax for type uuid' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        })
      : undefined;
  await boot();
  assert.ok(server.calls.includes('DELETE recurring_templates'));
  assert.deepEqual(queued(), []);
});

test('deleting_local_only_settlement_log_does_not_send_or_queue', async () => {
  // (a) GET settlement_logs 失敗でローカル履歴へフォールバック中の削除 (オンライン・オフライン両方)
  localStorage.setItem(
    KEYS.logs,
    JSON.stringify([
      { id: 'log-local-1', household_id: 'local-household-1', year_month: MONTH, amount: 100, total_amount: 200 },
      { id: 'local-log-legacy', year_month: '2026-10', amount: 50, total_amount: 100 },
    ])
  );
  server.fail = (call) => (call === 'GET settlement_logs' ? 500 : undefined);
  const app = await boot();
  assert.deepEqual(app.values('data-delete-log-id'), ['log-local-1', 'local-log-legacy']);

  server.fail = () => undefined;
  server.requests = [];
  await app.click('[data-delete-log-id="log-local-1"]');
  assert.deepEqual(sentWrites(), []);
  assert.deepEqual(queued(), []);
  assert.deepEqual(app.values('data-delete-log-id'), ['local-log-legacy']);

  await app.setOnline(false);
  await app.click('[data-delete-log-id="local-log-legacy"]');
  assert.deepEqual(sentWrites(), []);
  assert.deepEqual(queued(), []);
  assert.deepEqual(app.values('data-delete-log-id'), []);
  assert.deepEqual(stored(KEYS.logs), []);

  // (b) キューに既存の local-household-... ログ削除が残っていても送信せず破棄する
  reset();
  useCloud();
  Queue.enqueue('delete_settlement_log_by_month', { householdId: 'local-household-1', yearMonth: MONTH });
  const app2 = await boot();
  assert.ok(!server.calls.includes('DELETE settlement_logs'));
  assert.deepEqual(queued(), []);
  assert.ok(!app2.toasts.some((t) => t.includes('クラウド同期しました')), app2.toasts.join());

  // (c) PostgreSQL の uuid 構文エラー (22P02) が返った場合は永久再送せずキューから外す
  reset();
  useCloud();
  Queue.enqueue('delete_settlement_log_by_month', { householdId: 'legacy-non-uuid', yearMonth: MONTH });
  server.customResponse = (call) =>
    call === 'DELETE settlement_logs'
      ? new Response(JSON.stringify({ code: '22P02', message: 'invalid input syntax for type uuid' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        })
      : undefined;
  await boot();
  assert.ok(server.calls.includes('DELETE settlement_logs'));
  assert.deepEqual(queued(), []);
});

