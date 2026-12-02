// DEV-12: households / profiles の行レベルセキュリティ検証 (PGlite 上で実行し、外部には接続しない)
// 実行: npm run test:rls
// 別の schema.sql を検証する場合: PAIRPAY_SCHEMA=<path> npm run test:rls
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { PGlite } from '@electric-sql/pglite';

const root = new URL('../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');
const schemaSql = () =>
  process.env.PAIRPAY_SCHEMA ? readFileSync(process.env.PAIRPAY_SCHEMA, 'utf8') : read('supabase/schema.sql');
const migrationSql = () => read('supabase/dev12-rls.sql');
const rollbackSql = () => read('supabase/dev12-rls-rollback.sql');
const dev28MigrationSql = () => read('supabase/dev28-settlement-log-rls.sql');
const dev28RollbackSql = () => read('supabase/dev28-settlement-log-rls-rollback.sql');

// Supabase が用意している auth スキーマ・ロール・既定権限の代わり
const SUPABASE_STUB = `
  create role anon nologin;
  create role authenticated nologin;
  create schema auth;
  create table auth.users (id uuid primary key);
  create function auth.uid() returns uuid language sql stable as
    $$ select (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid $$;
  create function auth.role() returns text language sql stable as
    $$ select nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role' $$;
  grant usage on schema auth, public to anon, authenticated;
  alter default privileges in schema public grant all on tables to anon, authenticated;
  create publication supabase_realtime;
`;

// 変更前の households / profiles ポリシー (01824f7 の schema.sql と同じ内容)
const OLD_POLICIES = `
  do $$ declare p record; begin
    for p in select tablename, policyname from pg_policies
             where schemaname = 'public' and tablename in ('households', 'profiles') loop
      execute format('drop policy %I on public.%I', p.policyname, p.tablename);
    end loop;
  end $$;
  create policy "Allow all actions on profiles for authenticated users" on public.profiles for all
    using (auth.uid() = id) with check (auth.uid() = id);
  create policy "Allow select households for members" on public.households for select
    using (id in (select household_id from public.profiles where id = auth.uid()) or auth.role() = 'authenticated');
  create policy "Allow insert households for authenticated users" on public.households for insert
    with check (auth.role() = 'authenticated');
  create policy "Allow update households for members" on public.households for update
    using (id in (select household_id from public.profiles where id = auth.uid()));
`;

const ALICE = '00000000-0000-0000-0000-00000000000a'; // 世帯Aの作成者
const BOB = '00000000-0000-0000-0000-00000000000b'; // 世帯Aのパートナー
const MALLORY = '00000000-0000-0000-0000-00000000000c'; // 別の世帯Cの所属者
const NOBODY = '00000000-0000-0000-0000-00000000000d'; // 未所属
const TABLES = ['households', 'profiles', 'expenses', 'settlement_logs', 'recurring_templates'];
const RLS_ERROR = /row-level security/;

async function freshDb(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(SUPABASE_STUB);
  await db.exec(schemaSql());
  for (const id of [ALICE, BOB, MALLORY, NOBODY]) {
    await db.query('insert into auth.users (id) values ($1)', [id]);
  }
  return db;
}

async function asSuper(db: PGlite) {
  await db.exec('reset role');
  await db.query(`select set_config('request.jwt.claims', '', false)`);
}

async function asUser(db: PGlite, id: string) {
  await asSuper(db);
  await db.query(`select set_config('request.jwt.claims', $1, false)`, [
    JSON.stringify({ sub: id, role: 'authenticated' }),
  ]);
  await db.exec('set role authenticated');
}

async function asAnon(db: PGlite) {
  await asSuper(db);
  await db.query(`select set_config('request.jwt.claims', $1, false)`, [JSON.stringify({ role: 'anon' })]);
  await db.exec('set role anon');
}

const rows = async (db: PGlite, sql: string, params: unknown[] = []) =>
  (await db.query<any>(sql, params)).rows;
const affected = async (db: PGlite, sql: string, params: unknown[] = []) =>
  (await db.query(sql, params)).affectedRows;

const createHousehold = async (db: PGlite) =>
  (await rows(db, `select * from public.create_household_and_link_profile('家', 'あ', 'い')`))[0];
const join = async (db: PGlite, code: string) =>
  (await rows(db, 'select * from public.join_household_by_code($1, $2)', [code, 'い']))[0];

const insertExpense = (db: PGlite, householdId: string) =>
  rows(
    db,
    `insert into public.expenses (household_id, title, amount, category, paid_by_name)
     values ($1, 'x', 100, 'food', 'あ') returning id`,
    [householdId]
  );
const insertLog = (db: PGlite, householdId: string) =>
  rows(
    db,
    `insert into public.settlement_logs (household_id, year_month, sender_name, receiver_name, amount)
     values ($1, '2026-11', 'い', 'あ', 50) returning id`,
    [householdId]
  );
const insertTemplate = (db: PGlite, householdId: string) =>
  rows(
    db,
    `insert into public.recurring_templates (household_id, title, amount, category, paid_by_name)
     values ($1, '家賃', 1000, 'utility', 'あ') returning id`,
    [householdId]
  );

// 世帯A (ALICE, データ入り) と 世帯C (MALLORY) を用意する
async function seed(db: PGlite) {
  await asUser(db, ALICE);
  const a = await createHousehold(db);
  await insertExpense(db, a.id);
  await insertLog(db, a.id);
  await insertTemplate(db, a.id);
  await asUser(db, MALLORY);
  const c = await createHousehold(db);
  await asSuper(db);
  return { a, c };
}

const householdOf = async (db: PGlite, userId: string) => {
  await asSuper(db);
  return (await rows(db, 'select household_id from public.profiles where id = $1', [userId]))[0]?.household_id ?? null;
};

const countVisible = async (db: PGlite, table: string, householdId: string) => {
  const column = table === 'households' ? 'id' : 'household_id';
  return (await rows(db, `select * from public.${table} where ${column} = $1`, [householdId])).length;
};

const policies = async (db: PGlite) => {
  await asSuper(db);
  return rows(
    db,
    `select tablename, policyname, cmd, permissive, roles::text as roles, qual, with_check
     from pg_policies where schemaname = 'public' order by tablename, policyname`
  );
};

const assertClosed = async (db: PGlite, householdId: string) => {
  await asUser(db, NOBODY);
  assert.equal(await countVisible(db, 'households', householdId), 0, '未所属ユーザーが他世帯を読める');
  await assert.rejects(
    db.query('insert into public.profiles (id, household_id) values ($1, $2)', [NOBODY, householdId]),
    RLS_ERROR
  );
  await asSuper(db);
};

test('rls_outsider_cannot_read', async () => {
  const db = await freshDb();
  const { a } = await seed(db);
  await asUser(db, MALLORY);
  for (const table of TABLES) {
    assert.equal(await countVisible(db, table, a.id), 0, `${table} が他世帯から読める`);
  }
});

test('rls_outsider_cannot_write', async () => {
  const db = await freshDb();
  const { a } = await seed(db);
  await asUser(db, MALLORY);
  assert.equal(await affected(db, `update public.households set name = 'x' where id = $1`, [a.id]), 0);
  assert.equal(await affected(db, 'delete from public.households where id = $1', [a.id]), 0);
  assert.equal(await affected(db, 'delete from public.profiles where id = $1', [ALICE]), 0);
  assert.equal(await affected(db, 'update public.expenses set amount = 1 where household_id = $1', [a.id]), 0);
  assert.equal(await affected(db, 'delete from public.expenses where household_id = $1', [a.id]), 0);
  assert.equal(await affected(db, 'update public.settlement_logs set amount = 1 where household_id = $1', [a.id]), 0);
  assert.equal(await affected(db, 'delete from public.settlement_logs where household_id = $1', [a.id]), 0);
  assert.equal(await affected(db, 'update public.recurring_templates set amount = 1 where household_id = $1', [a.id]), 0);
  assert.equal(await affected(db, 'delete from public.recurring_templates where household_id = $1', [a.id]), 0);
  await assert.rejects(insertExpense(db, a.id), RLS_ERROR);
  await assert.rejects(insertLog(db, a.id), RLS_ERROR);
  await assert.rejects(insertTemplate(db, a.id), RLS_ERROR);
});

test('rls_cannot_self_link', async () => {
  const db = await freshDb();
  const { a, c } = await seed(db);

  await asUser(db, NOBODY);
  await assert.rejects(
    db.query('insert into public.profiles (id, household_id) values ($1, $2)', [NOBODY, a.id]),
    RLS_ERROR
  );

  await asUser(db, MALLORY);
  await db.query('update public.profiles set household_id = $1 where id = $2', [a.id, MALLORY]);
  assert.equal(await householdOf(db, MALLORY), c.id, 'profiles の update で他世帯へ移れた');

  await asUser(db, MALLORY);
  await assert.rejects(
    db.query(
      `insert into public.profiles (id, household_id) values ($1, $2)
       on conflict (id) do update set household_id = excluded.household_id`,
      [MALLORY, a.id]
    ),
    RLS_ERROR
  );
  assert.equal(await householdOf(db, MALLORY), c.id);
});

test('rls_no_direct_household_insert', async () => {
  const db = await freshDb();
  await asUser(db, NOBODY);
  await assert.rejects(db.query(`insert into public.households (name) values ('x')`), RLS_ERROR);
});

test('rls_unaffiliated_can_only_use_rpc', async () => {
  const db = await freshDb();
  const { a } = await seed(db);
  await asUser(db, NOBODY);
  for (const table of TABLES) {
    assert.equal((await rows(db, `select * from public.${table}`)).length, 0, `${table} が未所属から読める`);
  }
  assert.equal(await affected(db, 'update public.settlement_logs set amount = 1 where household_id = $1', [a.id]), 0);
  const own = await createHousehold(db);
  assert.ok(own.id);
  assert.equal(await countVisible(db, 'households', own.id), 1);

  await asUser(db, BOB);
  assert.equal((await join(db, a.join_code.toLowerCase())).id, a.id);
  assert.equal(await countVisible(db, 'households', a.id), 1);
  assert.equal(await countVisible(db, 'expenses', a.id), 1);
});

test('rls_anon_denied', async () => {
  const db = await freshDb();
  const { a } = await seed(db);
  await asAnon(db);
  for (const table of TABLES) {
    assert.equal((await rows(db, `select * from public.${table}`)).length, 0, `${table} が anon から読める`);
  }
  assert.equal(await affected(db, 'update public.settlement_logs set amount = 1 where household_id = $1', [a.id]), 0);
  await assert.rejects(createHousehold(db), /認証が必要です/);
  await assert.rejects(join(db, a.join_code), /認証が必要です/);
});

test('rls_join_wrong_code', async () => {
  const db = await freshDb();
  const { c } = await seed(db);
  await asUser(db, MALLORY);
  for (const code of ['ZZZZZZ', '', '   ']) {
    const result = await join(db, code);
    assert.equal(result.id, null, `誤コード "${code}" で世帯が返った`);
  }
  assert.equal(await householdOf(db, MALLORY), c.id);
});

test('rls_third_member_allowed_with_code', async () => {
  const db = await freshDb();
  const { a } = await seed(db);
  for (const id of [BOB, NOBODY]) {
    await asUser(db, id);
    assert.equal((await join(db, a.join_code)).id, a.id);
    assert.equal(await householdOf(db, id), a.id);
  }
});

test('rls_member_normal_flow', async () => {
  const db = await freshDb();
  const { a } = await seed(db);
  await asUser(db, BOB);
  await join(db, a.join_code);

  assert.deepEqual(await rows(db, 'select household_id from public.profiles'), [{ household_id: a.id }]);
  assert.equal(await countVisible(db, 'households', a.id), 1);
  assert.equal(
    await affected(db, `update public.households set user1_name = 'う', ratio_user1 = 60, ratio_user2 = 40 where id = $1`, [a.id]),
    1
  );

  const [expense] = await insertExpense(db, a.id);
  assert.equal(await affected(db, 'update public.expenses set amount = 200, is_settled = true where id = $1', [expense.id]), 1);
  assert.equal(await affected(db, `update public.expenses set paid_by_name = 'う' where household_id = $1 and paid_by_name = 'あ'`, [a.id]), 2);
  assert.equal(await affected(db, 'delete from public.expenses where id = $1', [expense.id]), 1);

  const [log] = await insertLog(db, a.id);
  assert.equal(await countVisible(db, 'settlement_logs', a.id), 2);
  assert.equal(await affected(db, 'update public.settlement_logs set amount = 150 where id = $1', [log.id]), 1);
  assert.equal(await affected(db, 'update public.settlement_logs set amount = 250 where id = $1', [log.id]), 1);
  assert.equal(await countVisible(db, 'settlement_logs', a.id), 2);
  assert.equal(await affected(db, 'delete from public.settlement_logs where id = $1', [log.id]), 1);

  const [template] = await insertTemplate(db, a.id);
  assert.equal(await countVisible(db, 'recurring_templates', a.id), 2);
  assert.equal(await affected(db, 'delete from public.recurring_templates where id = $1', [template.id]), 1);

  await asUser(db, ALICE);
  assert.equal((await rows(db, 'select user1_name from public.households where id = $1', [a.id]))[0].user1_name, 'う');
});

test('rls_settlement_log_cannot_reassign_household', async () => {
  const db = await freshDb();
  const { a, c } = await seed(db);
  await asUser(db, ALICE);
  const [log] = await insertLog(db, a.id);
  await assert.rejects(
    db.query('update public.settlement_logs set household_id = $1 where id = $2', [c.id, log.id]),
    RLS_ERROR
  );
  assert.equal(
    (await rows(db, 'select household_id from public.settlement_logs where id = $1', [log.id]))[0].household_id,
    a.id
  );
});

test('rls_outsider_unfiltered_update_cannot_pull_logs', async () => {
  const db = await freshDb();
  const { a, c } = await seed(db);
  await asUser(db, MALLORY);
  await db.query('update public.settlement_logs set household_id = $1', [c.id]).catch(() => {});
  await asSuper(db);
  assert.equal((await rows(db, 'select 1 from public.settlement_logs where household_id = $1', [a.id])).length, 1);
  assert.equal((await rows(db, 'select 1 from public.settlement_logs where household_id = $1', [c.id])).length, 0);
});

test('rls_member_unfiltered_update_cannot_push_logs', async () => {
  const db = await freshDb();
  const { a, c } = await seed(db);
  await asUser(db, ALICE);
  await assert.rejects(
    db.query('update public.settlement_logs set household_id = $1', [c.id]),
    RLS_ERROR
  );
  await asSuper(db);
  assert.equal((await rows(db, 'select 1 from public.settlement_logs where household_id = $1', [a.id])).length, 1);
  assert.equal((await rows(db, 'select 1 from public.settlement_logs where household_id = $1', [c.id])).length, 0);
});

test('migration_aborts_without_rpc', async () => {
  const cases = [
    'drop function public.create_household_and_link_profile(text, text, text)',
    'drop function public.join_household_by_code(text, text)',
    'alter function public.join_household_by_code(text, text) security invoker',
  ];
  for (const breakRpc of cases) {
    const db = await freshDb();
    await db.exec(OLD_POLICIES);
    await db.exec(breakRpc);
    const before = await policies(db);
    await assert.rejects(db.exec(migrationSql()), /RPC/);
    await db.exec('rollback');
    assert.deepEqual(await policies(db), before, `中断したのにポリシーが変わった: ${breakRpc}`);
  }
});

test('migration_removes_stray_policies', async () => {
  const db = await freshDb();
  const { a } = await seed(db);
  await db.exec(OLD_POLICIES);
  await db.exec(`
    create policy "debug households" on public.households for select using (true);
    create policy "debug profiles" on public.profiles for insert with check (true);
  `);
  await db.exec(migrationSql());
  assert.deepEqual(
    (await policies(db)).filter((p) => p.policyname.startsWith('debug')),
    []
  );
  await assertClosed(db, a.id);
});

test('migration_idempotent', async () => {
  const db = await freshDb();
  const { a } = await seed(db);
  await db.exec(OLD_POLICIES);
  await db.exec(migrationSql());
  const once = await policies(db);
  await db.exec(migrationSql());
  assert.deepEqual(await policies(db), once);
  assert.deepEqual(
    once.filter((p) => ['households', 'profiles'].includes(p.tablename)).map((p) => `${p.tablename}:${p.cmd}`),
    ['households:SELECT', 'households:UPDATE', 'profiles:SELECT']
  );
  await assertClosed(db, a.id);
});

test('schema_rerun_idempotent', async () => {
  const db = await freshDb();
  const { a } = await seed(db);
  const first = await policies(db);
  await db.exec(schemaSql());
  assert.deepEqual(await policies(db), first);

  // 旧ポリシーの DB に schema.sql を再実行しても、差分 SQL と同じ状態になる
  await db.exec(OLD_POLICIES);
  await db.exec(schemaSql());
  assert.deepEqual(await policies(db), first);
  await db.exec(migrationSql());
  assert.deepEqual(await policies(db), first);
  await assertClosed(db, a.id);
});

test('rollback_restores', async () => {
  const db = await freshDb();
  const { a } = await seed(db);
  await db.exec(OLD_POLICIES);
  const old = await policies(db);
  await db.exec(migrationSql());
  await db.exec(rollbackSql());
  await db.exec(rollbackSql()); // 再実行しても成功する

  // ポリシー名と条件が変更前と一致する
  assert.deepEqual(await policies(db), old);

  await asUser(db, NOBODY);
  assert.equal(await countVisible(db, 'households', a.id), 1);

  // 戻した後にもう一度適用できる
  await asSuper(db);
  await db.exec(migrationSql());
  await assertClosed(db, a.id);
});

test('dev28_migration_and_rollback', async () => {
  const db = await freshDb();
  const { a, c } = await seed(db);

  // 変更前（UPDATE ポリシー無し）の状態を作る
  await db.exec(dev28RollbackSql());
  const beforePolicies = await policies(db);
  const beforeLogs = await rows(db, 'select id, household_id, year_month, amount from public.settlement_logs order by id');
  assert.equal(beforeLogs.length, 1);

  await asUser(db, ALICE);
  assert.equal(await affected(db, 'update public.settlement_logs set amount = 99 where id = $1', [beforeLogs[0].id]), 0);

  // 差分 SQL 適用（再実行しても安全、既存行は壊れない）
  await asSuper(db);
  await db.exec(dev28MigrationSql());
  await db.exec(dev28MigrationSql());
  assert.deepEqual(
    await rows(db, 'select id, household_id, year_month, amount from public.settlement_logs order by id'),
    beforeLogs
  );

  await asUser(db, ALICE);
  assert.equal(await affected(db, 'update public.settlement_logs set amount = 99 where id = $1', [beforeLogs[0].id]), 1);
  await assert.rejects(
    db.query('update public.settlement_logs set household_id = $1 where id = $2', [c.id, beforeLogs[0].id]),
    RLS_ERROR
  );
  await assert.rejects(
    db.query('update public.settlement_logs set household_id = $1', [c.id]),
    RLS_ERROR
  );
  await asUser(db, MALLORY);
  assert.equal(await affected(db, 'update public.settlement_logs set amount = 1 where household_id = $1', [a.id]), 0);
  await db.query('update public.settlement_logs set household_id = $1', [c.id]).catch(() => {});
  await asSuper(db);
  assert.equal((await rows(db, 'select 1 from public.settlement_logs where household_id = $1', [a.id])).length, 1);
  assert.equal((await rows(db, 'select 1 from public.settlement_logs where household_id = $1', [c.id])).length, 0);

  // ロールバック（再実行しても安全、既存行を保持しつつ元に戻る）
  await asSuper(db);
  await db.exec(dev28RollbackSql());
  await db.exec(dev28RollbackSql());
  assert.deepEqual(await policies(db), beforePolicies);
  const afterRollbackLogs = await rows(db, 'select id, household_id, year_month, amount from public.settlement_logs order by id');
  assert.equal(afterRollbackLogs.length, 1);
  assert.equal(afterRollbackLogs[0].amount, 99);

  // ロールバック後に再適用できる
  await db.exec(dev28MigrationSql());
  await asUser(db, ALICE);
  assert.equal(await affected(db, 'update public.settlement_logs set amount = 120 where id = $1', [beforeLogs[0].id]), 1);
});

// ---------------------------------------------------------------------------
// クライアント (supabaseService.joinHouseholdByCode)。通信は fetch を差し替えて模擬する
// ---------------------------------------------------------------------------
async function loadService(rpcResponse: () => Response) {
  // Vite を使わずに src の TypeScript を読み込むためのローダー
  const typescript = import.meta.resolve('typescript');
  const loader = `
    import ts from ${JSON.stringify(typescript)};
    import { readFileSync } from 'node:fs';
    export async function load(url, context, nextLoad) {
      if (!url.includes('/src/') || !url.endsWith('.ts')) return nextLoad(url, context);
      const out = ts.transpileModule(readFileSync(new URL(url), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      }).outputText;
      return { format: 'module', shortCircuit: true, source: 'import.meta.env = {};\\n' + out };
    }
  `;
  register(`data:text/javascript,${encodeURIComponent(loader)}`);

  const storage = new Map<string, string>([
    ['pairpay_supabase_config_v1', JSON.stringify({ url: 'http://pairpay.invalid', anonKey: 'test-key' })],
  ]);
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, v),
      removeItem: (k: string) => void storage.delete(k),
    },
  });

  const calls: string[] = [];
  globalThis.fetch = async (input: any, init?: any) => {
    const url = new URL(typeof input === 'string' ? input : (input.url ?? input.href));
    calls.push(`${init?.method ?? 'GET'} ${url.pathname}`);
    if (url.pathname === '/rest/v1/rpc/join_household_by_code') return rpcResponse();
    return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const { SupabaseService } = await import(new URL('src/services/supabaseService.ts', root).href);
  SupabaseService.ensureAuth = async () => ({ userId: NOBODY, errorMsg: null });
  const { getSupabaseClient } = await import(new URL('src/supabase.ts', root).href);
  await getSupabaseClient().auth.stopAutoRefresh();
  return { SupabaseService, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

let rpcResponse: () => Response = () => json(null);
let service: Awaited<ReturnType<typeof loadService>> | null = null;
const client = async () => (service ??= await loadService(() => rpcResponse()));

test('client_join_null_object', async () => {
  const { SupabaseService, calls } = await client();

  // 該当なしのとき、全項目 null のオブジェクトが返る場合と null が返る場合
  const nullObject = { id: null, name: null, join_code: null, user1_name: null, user2_name: null };
  for (const body of [nullObject, null]) {
    calls.length = 0;
    rpcResponse = () => json(body);
    assert.equal(await SupabaseService.joinHouseholdByCode('ZZZZZZ'), null);
    assert.ok(!calls.some((c) => c.includes('/profiles')), 'profiles に書き込んだ');
  }

  rpcResponse = () => json({ id: 'h1', name: '家' });
  assert.equal((await SupabaseService.joinHouseholdByCode('ABC123'))?.id, 'h1');
});

test('client_join_rpc_error', async () => {
  const { SupabaseService, calls } = await client();
  calls.length = 0;
  rpcResponse = () => json({ message: 'boom' }, 500);
  assert.equal(await SupabaseService.joinHouseholdByCode('ABC123'), null);
  assert.ok(!calls.some((c) => c.includes('/profiles')), 'profiles に書き込んだ');
});
