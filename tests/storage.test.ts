// localStorage への保存と読み戻しの現在の挙動を固定する。
// 「不具合の固定」と書いたテストは望ましい仕様ではない。直すときはテストも更新する。
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { HOUSEHOLD, KEYS, MONTH, reset, stored } from './helpers/app.ts';
import { LocalStorageService as Storage } from '../src/services/storage.ts';

beforeEach(reset);

const input = (extra: Record<string, unknown> = {}) => ({
  household_id: 'h1', title: '米', amount: 3000, category: 'food' as const, paid_by_name: '夫',
  expense_date: `${MONTH}-10`, is_settled: false, ...extra,
});
const log = (extra: Record<string, unknown> = {}) => ({
  household_id: 'h1', year_month: MONTH, settled_at: `${MONTH}-15T00:00:00Z`, sender_name: '妻',
  receiver_name: '夫', amount: 500, total_amount: 1000, expense_count: 1, ...extra,
});
const template = {
  title: '保険', amount: 2000, category: 'other' as const, paid_by_name: '妻',
  split_type: 'equal' as const, day_of_month: 5,
};

test('storage_roundtrip', () => {
  localStorage.setItem(KEYS.expenses, '[]');
  localStorage.setItem(KEYS.recurring, '[]');

  Storage.saveHousehold(HOUSEHOLD);
  const added = Storage.addExpense(input({ tags: ['旅行'] }));
  const addedLog = Storage.addSettlementLog(log());
  const addedTemplate = Storage.addRecurringTemplate(template);

  assert.deepEqual(Storage.getHousehold(), HOUSEHOLD);
  assert.deepEqual(Storage.getExpenses(), [added]);
  assert.deepEqual(Storage.getSettlementLogs(), [addedLog]);
  assert.deepEqual(Storage.getRecurringTemplates(), [addedTemplate]);
  assert.deepEqual(stored('pairpay_expense_tags_map_v1'), { [added.id]: ['旅行'] });

  // 保存形式 (キーと中身) を固定する
  assert.deepEqual(stored(KEYS.household), HOUSEHOLD);
  assert.deepEqual(stored(KEYS.expenses), [added]);
  assert.deepEqual(stored(KEYS.logs), [addedLog]);
  assert.deepEqual(stored(KEYS.recurring), [addedTemplate]);
});

test('tags_in_title_are_hydrated_on_read', () => {
  // 角括弧をひと続きに書くと Tailwind がクラス名とみなして配信 CSS に混ざるので、分けて組み立てる
  const title = '米 ' + '[' + 'tag:旅行,#家具' + ']';
  localStorage.setItem(KEYS.expenses, JSON.stringify([{ ...input(), id: 'e1', title }]));
  const [read] = Storage.getExpenses();
  assert.equal(read.title, '米');
  assert.deepEqual(read.tags, ['旅行', '家具']);
});

test('first_run_seeds_samples', () => {
  assert.deepEqual(Storage.getExpenses().map((e) => e.id), ['sample-1', 'sample-2', 'sample-3']);
  assert.equal(stored(KEYS.expenses).length, 3);
  assert.deepEqual(Storage.getRecurringTemplates().map((t) => t.id), ['rec-1', 'rec-2']);
  assert.equal(stored(KEYS.recurring).length, 2);
  assert.equal(Storage.getHousehold().id, 'local-household-1');
  assert.equal(stored(KEYS.household).id, 'local-household-1');
  assert.deepEqual(Storage.getSettlementLogs(), []);
  assert.equal(localStorage.getItem(KEYS.logs), null);
});

test('empty_array_is_kept', () => {
  for (const key of [KEYS.expenses, KEYS.logs, KEYS.recurring]) localStorage.setItem(key, '[]');
  assert.deepEqual(Storage.getExpenses(), []);
  assert.deepEqual(Storage.getSettlementLogs(), []);
  assert.deepEqual(Storage.getRecurringTemplates(), []);
  assert.equal(localStorage.getItem(KEYS.expenses), '[]');
});

// 不具合の固定: 壊れた支出の保存値はサンプルで上書きされ、元の値が失われる
test('corrupt_expenses_overwritten_with_samples', () => {
  for (const value of ['{broken', 'null', '{}', '']) {
    localStorage.setItem(KEYS.expenses, value);
    assert.equal(Storage.getExpenses().length, 3, JSON.stringify(value));
    assert.deepEqual(stored(KEYS.expenses).map((e: any) => e.id), ['sample-1', 'sample-2', 'sample-3']);
  }
});

// 不具合の固定: 壊れた世帯と固定費の保存値は、既定値で上書きされる
test('corrupt_household_and_recurring_overwritten', () => {
  localStorage.setItem(KEYS.household, '{broken');
  localStorage.setItem(KEYS.recurring, '{broken');
  assert.equal(Storage.getHousehold().id, 'local-household-1');
  assert.equal(Storage.getRecurringTemplates().length, 2);
  assert.equal(stored(KEYS.household).id, 'local-household-1');
  assert.equal(stored(KEYS.recurring).length, 2);
});

test('corrupt_logs_return_empty', () => {
  for (const value of ['{broken', 'null', '{}']) {
    localStorage.setItem(KEYS.logs, value);
    assert.deepEqual(Storage.getSettlementLogs(), [], value);
    assert.equal(localStorage.getItem(KEYS.logs), value, '保存値は残る');
  }
});

// 不具合の固定: JSON として正しければ、形が違っていてもそのまま返す
test('wrong_shape_is_returned_as_is', () => {
  for (const [value, expected] of [['null', null], ['{}', {}]] as const) {
    localStorage.setItem(KEYS.household, value);
    localStorage.setItem(KEYS.recurring, value);
    assert.deepEqual(Storage.getHousehold(), expected);
    assert.deepEqual(Storage.getRecurringTemplates(), expected);
    assert.equal(localStorage.getItem(KEYS.household), value);
  }
});

test('settlement_logs_deduped_by_month', () => {
  localStorage.setItem(KEYS.logs, JSON.stringify([
    { ...log(), id: 'new' },
    { ...log(), id: 'old' },
    { ...log({ year_month: '2026-10' }), id: 'oct' },
  ]));
  assert.deepEqual(Storage.getSettlementLogs().map((l) => l.id), ['new', 'oct'], '読み出しは先頭の1件を残す');

  const updated = Storage.addSettlementLog(log({ amount: 900 }));
  assert.equal(updated.id, 'new', '同じ月の追加は更新になる');
  assert.deepEqual(stored(KEYS.logs).map((l: any) => [l.id, l.amount]), [['new', 900], ['oct', 500]]);
});

test('update_delete_and_settle_persist', () => {
  localStorage.setItem(KEYS.expenses, '[]');
  const a = Storage.addExpense(input());
  const b = Storage.addExpense(input({ title: '前月', expense_date: '2026-10-10' }));
  assert.deepEqual(stored(KEYS.expenses).map((e: any) => e.id), [b.id, a.id], '新しいものが先頭');

  Storage.updateExpense({ ...a, amount: 1 });
  Storage.settleMonth(MONTH);
  assert.deepEqual(stored(KEYS.expenses).map((e: any) => [e.amount, e.is_settled]), [[3000, false], [1, true]]);
  Storage.unsettleMonth(MONTH);
  assert.equal(stored(KEYS.expenses)[1].is_settled, false);
  Storage.deleteExpense(a.id);
  assert.deepEqual(stored(KEYS.expenses).map((e: any) => e.id), [b.id]);
});

test('rename_payer_persists', () => {
  localStorage.setItem(KEYS.expenses, JSON.stringify([
    { ...input(), id: 'e1' },
    { ...input({ paid_by_name: '妻' }), id: 'e2' },
  ]));
  Storage.renamePayer('夫', 'パパ');
  assert.deepEqual(stored(KEYS.expenses).map((e: any) => [e.id, e.paid_by_name]), [['e1', 'パパ'], ['e2', '妻']]);
});

test('delete_settlement_log_and_template_persist', () => {
  localStorage.setItem(KEYS.logs, JSON.stringify([
    { ...log(), id: 'l1' },
    { ...log({ year_month: '2026-10' }), id: 'l2' },
  ]));
  localStorage.setItem(KEYS.recurring, JSON.stringify([{ ...template, id: 't1' }, { ...template, id: 't2' }]));

  Storage.deleteSettlementLog('l1');
  assert.deepEqual(stored(KEYS.logs).map((l: any) => l.id), ['l2']);
  Storage.deleteRecurringTemplate('t1');
  assert.deepEqual(stored(KEYS.recurring).map((t: any) => t.id), ['t2']);
});

test('reset_all_removes_stored_data', () => {
  const keys = [KEYS.expenses, KEYS.household, KEYS.logs, KEYS.recurring];
  for (const key of keys) localStorage.setItem(key, '[]');
  Storage.resetAll();
  assert.deepEqual(keys.map((key) => localStorage.getItem(key)), [null, null, null, null]);
});
