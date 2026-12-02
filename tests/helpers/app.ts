// テスト用の土台: メモリ上の localStorage、模擬サーバー (fetch の差し替え)、jsdom 上での main.ts の起動。
// 実ネットワークには出ない。アプリのコードは変更せずに読み込む。
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { JSDOM } from 'jsdom';
import { SupabaseService } from '../../src/services/supabaseService.ts';
import { clearSupabaseConfig } from '../../src/supabase.ts';

export const KEYS = {
  expenses: 'pairpay_expenses_v1',
  household: 'pairpay_household_v1',
  logs: 'pairpay_settlement_logs_v1',
  recurring: 'pairpay_recurring_templates_v1',
  queue: 'pairpay_sync_queue_v1',
  config: 'pairpay_supabase_config_v1',
};

// 日付に依存しないよう時刻を固定する (UTC でも日本時間でも 2026-11-15)
export const NOW = Date.parse('2026-11-15T12:00:00+09:00');
export const MONTH = '2026-11';

class MemoryStorage {
  private map = new Map<string, string>();
  get length() { return this.map.size; }
  key(i: number) { return [...this.map.keys()][i] ?? null; }
  getItem(k: string) { return this.map.get(k) ?? null; }
  setItem(k: string, v: string) { this.map.set(k, String(v)); }
  removeItem(k: string) { this.map.delete(k); }
  clear() { this.map.clear(); }
}

const define = (name: string, value: unknown) =>
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });

define('localStorage', new MemoryStorage());

export const stored = (key: string): any => JSON.parse(localStorage.getItem(key) ?? 'null');

// ---------------------------------------------------------------------------
// 模擬サーバー
// ---------------------------------------------------------------------------
export const HOUSEHOLD = {
  id: 'h1', name: 'クラウドの家', join_code: 'ABC123',
  user1_name: '夫', user2_name: '妻', ratio_user1: 50, ratio_user2: 50, created_at: '2026-01-01T00:00:00Z',
};

export const expense = (id: string, title: string, extra: Record<string, unknown> = {}) => ({
  id, household_id: 'h1', title, amount: 1000, category: 'food', paid_by_name: '夫',
  expense_date: `${MONTH}-10`, is_settled: false, split_type: 'ratio', tags: [],
  created_at: `${MONTH}-10T00:00:00Z`, ...extra,
});

export const server = {
  mode: 'ok' as 'ok' | 'down' | 'hang', // down: 通信失敗 / hang: 応答なし
  expenses: [] as any[],
  logs: [] as any[],
  recurring: [] as any[],
  calls: [] as string[], // 例: 'GET expenses', 'POST rpc/create_household_and_link_profile'
  /** 呼び出しごとの条件 (クエリ文字列) と送信内容 */
  requests: [] as { call: string; query: string; body: any }[],
  profile: { household_id: 'h1', display_name: '夫' } as { household_id: string | null; display_name: string } | null,
  household: HOUSEHOLD as Record<string, unknown> | null,
  /** 文字列を入れると匿名認証が失敗し、その文言がエラーになる */
  authError: null as string | null,
  /** アプリが Realtime に登録した再読み込みのコールバック */
  onChange: null as null | (() => unknown),
  /** 特定の呼び出しだけを失敗させる。status を返すとその HTTP エラーになる */
  fail: (_call: string): number | undefined => undefined,
  /** 特定の呼び出しに任意の Response を返す (または例外を投げる) */
  customResponse: null as null | ((call: string) => Response | undefined),
  /** 次に一致する 1 回の呼び出しを境界で止め、解放または失敗させるハンドルを返す */
  hold(call: string) {
    let resolve!: (res?: Response) => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<Response | undefined>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    holds.push({ call, promise, resolve, reject });
    return {
      release: (response?: Response) => resolve(response),
      fail: (err: unknown = new TypeError('fetch failed')) => reject(err),
    };
  },
};

type HoldEntry = {
  call: string;
  promise: Promise<Response | undefined>;
  resolve: (res?: Response) => void;
  reject: (err: unknown) => void;
};
let holds: HoldEntry[] = [];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

define('fetch', async (input: any, init?: any) => {
  const url = new URL(typeof input === 'string' ? input : (input.url ?? input.href));
  assert.equal(url.host, 'pairpay.invalid', `テストが想定外の接続先へ通信しようとした: ${url.host}`);
  const method: string = init?.method ?? 'GET';
  const table = url.pathname.replace('/rest/v1/', '');
  const call = `${method} ${table}`;
  server.calls.push(call);
  const body = init?.body ? JSON.parse(init.body) : null;
  server.requests.push({ call, query: decodeURIComponent(url.search), body });

  if (server.mode === 'down') throw new TypeError('fetch failed');
  if (server.mode === 'hang') return new Promise<Response>(() => {});
  const holdIdx = holds.findIndex((h) => h.call === call);
  if (holdIdx !== -1) {
    const [entry] = holds.splice(holdIdx, 1);
    const heldResponse = await entry.promise;
    if (heldResponse) return heldResponse;
  }
  const custom = server.customResponse?.(call);
  if (custom) return custom;
  const status = server.fail(call);
  if (status) return json({ message: 'boom' }, status);

  if (table === 'rpc/create_household_and_link_profile') return json({ ...HOUSEHOLD, id: 'h-new', name: body.p_name });
  if (method === 'GET') {
    if (table === 'profiles') return json(server.profile ? [server.profile] : []);
    if (table === 'households') {
      if (!server.household) return json({ code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' }, 406);
      return json(server.household);
    }
    if (table === 'expenses') return json(server.expenses);
    if (table === 'settlement_logs') return json(server.logs);
    if (table === 'recurring_templates') return json(server.recurring);
  }
  if (method === 'POST') return json({ id: `server-${server.calls.length}`, ...body }, 201);
  return new Response(null, { status: 204 });
});

define('WebSocket', class { constructor() { throw new Error('テストでは WebSocket を使わない'); } });

// supabase-js はブラウザだと判断すると BroadcastChannel を開き、テストのプロセスが終了しなくなる
define('BroadcastChannel', undefined);

// 匿名認証と Realtime は通信の形が違うので差し替える
SupabaseService.ensureAuth = async () =>
  server.authError ? { userId: null, errorMsg: server.authError } : { userId: 'u1', errorMsg: null };
SupabaseService.subscribeToChanges = (onChanged) => {
  server.onChange = onChanged;
};
SupabaseService.unsubscribe = () => {
  server.onChange = null;
};

export const useCloud = () =>
  localStorage.setItem(KEYS.config, JSON.stringify({ url: 'http://pairpay.invalid', anonKey: 'test-key' }));

// アプリが出す警告は期待どおりの失敗なので、テスト出力には出さない
console.log = console.warn = console.error = () => {};

/** 各テストの前に呼ぶ: 保存値、模擬サーバー、時計を初期化する */
export function reset() {
  mock.timers.reset();
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
  for (const h of holds) h.resolve();
  holds = [];
  localStorage.clear();
  clearSupabaseConfig();
  Object.assign(server, {
    mode: 'ok', expenses: [], logs: [], recurring: [], calls: [], requests: [],
    profile: { household_id: 'h1', display_name: '夫' }, household: HOUSEHOLD,
    authError: null, onChange: null, fail: () => undefined, customResponse: null,
  });
}

/** 非同期処理を進める。supabase-js の再試行待ち (合計約7秒) は時計を進めて飛ばす */
export async function settle() {
  const flush = async () => {
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  };
  for (let i = 0; i < 40; i++) {
    await flush();
    mock.timers.tick(500);
  }
  await flush();
}

// ---------------------------------------------------------------------------
// アプリの起動 (呼ぶたびに main.ts を読み直す。localStorage は残るので「再起動」になる)
// ---------------------------------------------------------------------------
let bootCount = 0;

/**
 * 起動処理が例外を投げる、または終わらない場合は、テストを失敗にする。
 * それを確かめるテストだけ expect で 'error' か 'hang' を指定する
 */
export async function boot({ online = true, expect = 'ok' as 'ok' | 'error' | 'hang' } = {}) {
  const { window } = new JSDOM('<!doctype html><div id="app"></div><div id="toast-container"></div>', {
    url: 'http://pairpay.test/',
  });
  const { document } = window;
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: online });
  for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'SVGElement', 'Event']) {
    define(name, name === 'window' ? window : (window as any)[name]);
  }
  define('confirm', () => true);

  // トーストは時間で消えるので、出た時点の文言を記録する
  const toasts: string[] = [];
  new window.MutationObserver((records) => {
    for (const r of records) r.addedNodes.forEach((n) => toasts.push(n.textContent ?? ''));
  }).observe(document.getElementById('toast-container')!, { childList: true });

  // 起動処理の Promise を受け取れるように、DOMContentLoaded のハンドラを直接呼ぶ
  let init: () => Promise<void> = async () => assert.fail('DOMContentLoaded が登録されていない');
  const addEventListener = document.addEventListener.bind(document);
  document.addEventListener = ((type: string, handler: any, options?: any) => {
    if (type === 'DOMContentLoaded') init = handler;
    else addEventListener(type, handler, options);
  }) as any;

  await import(new URL(`../../src/main.ts?boot=${++bootCount}`, import.meta.url).href);

  const done = init();
  let state: 'ok' | 'error' | 'hang' = 'hang';
  let failure: unknown;
  done.then(
    () => (state = 'ok'),
    (e) => {
      state = 'error';
      failure = e;
    }
  );
  await settle();
  if (state === 'error' && expect !== 'error') throw failure;
  assert.equal(state, expect, '起動処理の結果が想定と違う');

  const $ = (selector: string) => {
    const el = document.querySelector(selector) as any;
    assert.ok(el, `要素がない: ${selector}`);
    return el;
  };
  const values = (attr: string) =>
    [...document.querySelectorAll(`[${attr}]`)].map((el) => el.getAttribute(attr));
  const click = async (selector: string) => {
    $(selector).click();
    await settle();
  };
  const submit = async (selector: string) => {
    $(selector).dispatchEvent(new window.Event('submit', { cancelable: true }));
    await settle();
  };

  return {
    done,
    toasts,
    $,
    click,
    submit,
    html: () => document.getElementById('app')!.innerHTML,
    /** 画面の支出一覧に出ている支出の id */
    shownIds: () => values('data-delete-id'),
    values,
    async setOnline(value: boolean) {
      window.dispatchEvent(new window.Event(value ? 'online' : 'offline'));
      await settle();
    },
    async addExpense(title: string, amount = 1000) {
      $('#input-amount').value = String(amount);
      $('#input-title').value = title;
      $('#input-date').value = `${MONTH}-15`;
      await submit('#form-expense');
    },
  };
}
