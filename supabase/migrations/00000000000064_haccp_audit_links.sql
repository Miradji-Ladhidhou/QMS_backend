begin;

create table if not exists public.haccp_plan_audit_links (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants (id) on delete cascade,
  plan_id uuid not null references public.haccp_plans (id) on delete cascade,
  audit_id uuid not null references public.audits (id) on delete cascade,
  created_by uuid references public.users (id) on delete set null,
  created_at timestamptz not null default now(),
  unique (tenant_id, plan_id, audit_id)
);

create index if not exists idx_haccp_plan_audit_links_tenant_audit
  on public.haccp_plan_audit_links (tenant_id, audit_id);
create index if not exists idx_haccp_plan_audit_links_tenant_plan
  on public.haccp_plan_audit_links (tenant_id, plan_id);

alter table public.haccp_plan_audit_links enable row level security;
revoke all on public.haccp_plan_audit_links from anon, authenticated;
grant select, insert, delete on public.haccp_plan_audit_links to service_role;

create policy haccp_plan_audit_links_isolation on public.haccp_plan_audit_links
  for all using (tenant_id = auth_tenant_id())
  with check (tenant_id = auth_tenant_id());

commit;
