-- ==============================================================================
-- DEV-12 の差分 SQL (dev12-rls.sql) を戻す SQL (再実行可能)
-- 注意: 戻すと、認証済みの全員が households を読める状態と、
--       任意の世帯に自分を紐付けられる状態も元に戻ります。
-- 適用前の確認で別のポリシー（カスタムポリシーや RESTRICTIVE ポリシーなど）が
-- あった場合は、その控えから復元してください。
-- ==============================================================================
begin;

drop policy if exists "Allow select own profile" on public.profiles;
drop policy if exists "Allow all actions on profiles for authenticated users" on public.profiles;
create policy "Allow all actions on profiles for authenticated users" on public.profiles for all
  using (auth.uid() = id) with check (auth.uid() = id);

drop policy if exists "Allow select households for members" on public.households;
drop policy if exists "Allow select households for member or with join_code" on public.households;
create policy "Allow select households for members" on public.households for select
  using (id in (select household_id from public.profiles where id = auth.uid()) or auth.role() = 'authenticated');

drop policy if exists "Allow update households for members" on public.households;
create policy "Allow update households for members" on public.households for update
  using (id in (select household_id from public.profiles where id = auth.uid()));

drop policy if exists "Allow insert households for authenticated users" on public.households;
create policy "Allow insert households for authenticated users" on public.households for insert
  with check (auth.role() = 'authenticated');

commit;
