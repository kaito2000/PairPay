-- ==============================================================================
-- DEV-28 の差分 SQL (dev28-settlement-log-rls.sql) を戻す SQL (再実行可能)
-- ==============================================================================
begin;

drop policy if exists "Users can update settlement logs in same household" on public.settlement_logs;

commit;
