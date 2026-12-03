begin;

alter table public.tasks
  add column start_time time,
  add column duration_minutes integer
    check (duration_minutes is null or duration_minutes between 5 and 1440);

alter table public.user_notification_preferences
  add column task_reminder_days integer not null default 3
    check (task_reminder_days in (0, 1, 3, 7, 14, 30));

create table public.user_calendar_feeds (
  user_id uuid primary key references public.users (id) on delete cascade,
  tenant_id uuid not null references public.tenants (id) on delete cascade,
  token_hash text not null unique,
  encrypted_token text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create trigger trg_user_calendar_feeds_updated_at
  before update on public.user_calendar_feeds
  for each row execute function public.set_updated_at();

create index idx_user_calendar_feeds_tenant_id on public.user_calendar_feeds (tenant_id);

alter table public.user_calendar_feeds enable row level security;

create policy user_calendar_feeds_isolation on public.user_calendar_feeds
  for all
  using (tenant_id = public.auth_tenant_id() and user_id = auth.uid())
  with check (tenant_id = public.auth_tenant_id() and user_id = auth.uid());

commit;
