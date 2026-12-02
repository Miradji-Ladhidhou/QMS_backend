begin;

create table if not exists public.haccp_ai_suggestion_decisions (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants (id) on delete cascade,
  plan_id uuid not null references public.haccp_plans (id) on delete cascade,
  user_id uuid not null references public.users (id) on delete cascade,
  methodology_step integer not null check (methodology_step between 1 and 12),
  generation_id uuid not null,
  suggestion_index integer not null check (suggestion_index >= 0),
  status text not null check (status in ('accepted', 'modified', 'rejected')),
  applied_text text,
  created_at timestamptz not null default now(),
  check ((status = 'rejected' and applied_text is null)
    or (status in ('accepted', 'modified') and length(btrim(applied_text)) > 0))
);

create index if not exists idx_haccp_ai_suggestion_decisions_scope
  on public.haccp_ai_suggestion_decisions
    (tenant_id, user_id, plan_id, methodology_step, generation_id, suggestion_index, created_at desc);

alter table public.haccp_ai_suggestion_decisions enable row level security;
revoke all on public.haccp_ai_suggestion_decisions from anon, authenticated;
grant select, insert on public.haccp_ai_suggestion_decisions to service_role;

drop policy if exists haccp_ai_suggestion_decisions_user_isolation on public.haccp_ai_suggestion_decisions;
create policy haccp_ai_suggestion_decisions_user_isolation on public.haccp_ai_suggestion_decisions
  for all using (tenant_id = auth_tenant_id() and user_id = auth.uid())
  with check (tenant_id = auth_tenant_id() and user_id = auth.uid());

commit;
