begin;

drop table if exists public.user_calendar_feeds;
alter table public.user_notification_preferences drop column if exists task_reminder_days;
alter table public.tasks drop column if exists duration_minutes;
alter table public.tasks drop column if exists start_time;

commit;
