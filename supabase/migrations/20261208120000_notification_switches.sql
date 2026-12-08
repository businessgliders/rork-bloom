-- Settings > Notifications: dose reminders and Live Activity switches per person, and a way for
-- one partner to change the other's notification switches.

alter table public.notification_prefs
  add column if not exists dose_reminders boolean not null default true,
  add column if not exists live_activities boolean not null default true;

-- Changes one notification switch for a co-member of the caller's pregnancy (or the caller).
-- Only these four columns can be changed this way; everything else stays owner-only under RLS.
create or replace function public.set_member_notification_prefs(p_target uuid, p_field text, p_value boolean)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_caller uuid := auth.uid();
begin
  if v_caller is null then
    raise exception 'not signed in' using errcode = '28000';
  end if;
  if p_field not in ('dose_reminders', 'live_activities', 'partner_alerts', 'daily_note') then
    raise exception 'unknown setting %', p_field using errcode = '22023';
  end if;
  if p_target <> v_caller and not exists (
    select 1
    from pregnancy_members a
    join pregnancy_members b on b.pregnancy_id = a.pregnancy_id
    where a.user_id = v_caller and b.user_id = p_target
  ) then
    raise exception 'not your partner' using errcode = '42501';
  end if;

  execute format('update notification_prefs set %I = $1, updated_at = now() where user_id = $2', p_field)
    using p_value, p_target;
  if not found then
    raise exception 'no settings yet for that person' using errcode = 'P0002';
  end if;
end;
$$;

revoke all on function public.set_member_notification_prefs(uuid, text, boolean) from public, anon;
grant execute on function public.set_member_notification_prefs(uuid, text, boolean) to authenticated;
