-- ==============================================================================
-- DEV-12: households / profiles の権限を絞る差分 SQL (運用中の DB 用・再実行可能)
-- Supabase ダッシュボードの「SQL Editor」に貼り付けて「RUN」します。
-- 戻す場合は dev12-rls-rollback.sql を実行します。
-- ==============================================================================
begin;
set local lock_timeout = '5s';

-- 世帯の作成・参加は RPC 関数だけになるため、関数が無い DB では何も変えずに中断する
do $$ begin
  if not exists (select 1 from pg_proc where oid = to_regprocedure('public.create_household_and_link_profile(text,text,text)') and prosecdef)
  or not exists (select 1 from pg_proc where oid = to_regprocedure('public.join_household_by_code(text,text)') and prosecdef)
  then raise exception 'RPC 関数がありません。先に最新の schema.sql を実行してください'; end if;
end $$;

alter table public.households enable row level security;
alter table public.profiles enable row level security;

-- 許可ポリシーは OR で効くため、名前に関係なく 2 テーブルのポリシーをすべて削除してから作り直す
do $$ declare p record; begin
  for p in select tablename, policyname from pg_policies
           where schemaname = 'public' and tablename in ('households', 'profiles') loop
    execute format('drop policy %I on public.%I', p.policyname, p.tablename);
  end loop;
end $$;

create policy "Allow select households for members" on public.households for select
  using (id in (select household_id from public.profiles where id = auth.uid()));
create policy "Allow update households for members" on public.households for update
  using (id in (select household_id from public.profiles where id = auth.uid()))
  with check (id in (select household_id from public.profiles where id = auth.uid()));
create policy "Allow select own profile" on public.profiles for select
  using (auth.uid() = id);

commit;
