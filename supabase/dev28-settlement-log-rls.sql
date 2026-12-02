-- ==============================================================================
-- DEV-28: settlement_logs の UPDATE ポリシーを追加する差分 SQL (運用中の DB 用・再実行可能)
-- Supabase ダッシュボードの「SQL Editor」に貼り付けて「RUN」します。
-- 戻す場合は dev28-settlement-log-rls-rollback.sql を実行します。
-- ==============================================================================
begin;

alter table public.settlement_logs enable row level security;

drop policy if exists "Users can update settlement logs in same household" on public.settlement_logs;
create policy "Users can update settlement logs in same household"
on public.settlement_logs for update
using (
  household_id in (select household_id from public.profiles where id = auth.uid())
)
with check (
  household_id in (select household_id from public.profiles where id = auth.uid())
);

commit;
