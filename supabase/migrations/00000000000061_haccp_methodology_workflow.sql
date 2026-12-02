begin;

create table if not exists public.haccp_workflow_progress (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants (id) on delete cascade,
  plan_id uuid not null references public.haccp_plans (id) on delete cascade,
  methodology_step integer not null check (methodology_step between 1 and 12),
  status text not null default 'not_started'
    check (status in ('not_started', 'in_progress', 'completed', 'validated')),
  validated_by uuid references public.users (id) on delete set null,
  validated_at timestamptz,
  updated_by uuid references public.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (plan_id, methodology_step),
  check ((status = 'validated') = (validated_at is not null))
);

create table if not exists public.haccp_workflow_overrides (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants (id) on delete cascade,
  plan_id uuid not null references public.haccp_plans (id) on delete cascade,
  methodology_step integer not null check (methodology_step between 1 and 12),
  reason text not null check (length(btrim(reason)) >= 8),
  granted_by uuid references public.users (id) on delete set null,
  created_at timestamptz not null default now()
);

create index if not exists idx_haccp_workflow_progress_tenant_plan
  on public.haccp_workflow_progress (tenant_id, plan_id);
create index if not exists idx_haccp_workflow_overrides_tenant_plan_step
  on public.haccp_workflow_overrides (tenant_id, plan_id, methodology_step, created_at desc);

alter table public.haccp_workflow_progress enable row level security;
alter table public.haccp_workflow_overrides enable row level security;

do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'haccp_workflow_progress'
      and policyname = 'haccp_workflow_progress_isolation'
  ) then
    create policy haccp_workflow_progress_isolation on public.haccp_workflow_progress
      for all using (tenant_id = auth_tenant_id())
      with check (tenant_id = auth_tenant_id());
  end if;
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'haccp_workflow_overrides'
      and policyname = 'haccp_workflow_overrides_isolation'
  ) then
    create policy haccp_workflow_overrides_isolation on public.haccp_workflow_overrides
      for all using (tenant_id = auth_tenant_id())
      with check (tenant_id = auth_tenant_id());
  end if;
end $$;

create or replace function public.haccp_invalidate_workflow_progress()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_old jsonb;
  v_new jsonb;
  v_tenant_id uuid;
  v_plan_id uuid;
  v_step integer;
  v_source_id uuid;
begin
  v_old := case when tg_op = 'INSERT' then null else to_jsonb(old) end;
  v_new := case when tg_op = 'DELETE' then null else to_jsonb(new) end;
  v_tenant_id := coalesce((v_new ->> 'tenant_id')::uuid, (v_old ->> 'tenant_id')::uuid);
  v_step := 1;

  if tg_table_name = 'haccp_plans' then
    v_plan_id := coalesce((v_new ->> 'id')::uuid, (v_old ->> 'id')::uuid);
    if tg_op = 'UPDATE' then
      if v_old -> 'team' is distinct from v_new -> 'team' then v_step := 1;
      elsif v_old -> 'product_description' is distinct from v_new -> 'product_description'
        or v_old -> 'product_characteristics' is distinct from v_new -> 'product_characteristics' then v_step := 2;
      elsif v_old -> 'intended_use' is distinct from v_new -> 'intended_use'
        or v_old -> 'consumer_groups' is distinct from v_new -> 'consumer_groups' then v_step := 3;
      elsif v_old -> 'flow_diagram_reference' is distinct from v_new -> 'flow_diagram_reference' then v_step := 4;
      elsif v_old -> 'flow_diagram_verification' is distinct from v_new -> 'flow_diagram_verification' then v_step := 5;
      elsif v_old -> 'prerequisites' is distinct from v_new -> 'prerequisites' then v_step := 6;
      elsif v_old -> 'validation_review_notes' is distinct from v_new -> 'validation_review_notes'
        or v_old -> 'verification_review_notes' is distinct from v_new -> 'verification_review_notes' then v_step := 11;
      elsif v_old -> 'review_date' is distinct from v_new -> 'review_date'
        or v_old -> 'last_reviewed_at' is distinct from v_new -> 'last_reviewed_at'
        or v_old -> 'last_reviewed_by' is distinct from v_new -> 'last_reviewed_by' then v_step := 11;
      else
        return new;
      end if;
    end if;
  elsif tg_table_name = 'haccp_process_steps' then
    v_plan_id := coalesce((v_new ->> 'plan_id')::uuid, (v_old ->> 'plan_id')::uuid);
    v_step := 4;
  elsif tg_table_name = 'haccp_hazards' then
    v_source_id := coalesce((v_new ->> 'step_id')::uuid, (v_old ->> 'step_id')::uuid);
    select plan_id into v_plan_id from public.haccp_process_steps
      where id = v_source_id and tenant_id = v_tenant_id;
    v_step := 6;
    if tg_op = 'UPDATE'
      and (v_old -> 'control_type' is distinct from v_new -> 'control_type'
        or v_old -> 'decision_justification' is distinct from v_new -> 'decision_justification') then
      v_step := 7;
    end if;
  elsif tg_table_name = 'haccp_ccps' then
    v_source_id := coalesce((v_new ->> 'hazard_id')::uuid, (v_old ->> 'hazard_id')::uuid);
    select s.plan_id into v_plan_id
      from public.haccp_hazards h
      join public.haccp_process_steps s on s.id = h.step_id and s.tenant_id = h.tenant_id
      where h.id = v_source_id and h.tenant_id = v_tenant_id;
    v_step := 7;
    if tg_op = 'UPDATE' then
      if v_old -> 'critical_limits' is distinct from v_new -> 'critical_limits'
        or v_old -> 'limit_min' is distinct from v_new -> 'limit_min'
        or v_old -> 'limit_max' is distinct from v_new -> 'limit_max'
        or v_old -> 'limit_unit' is distinct from v_new -> 'limit_unit' then v_step := 8;
      elsif v_old -> 'monitoring_procedure' is distinct from v_new -> 'monitoring_procedure'
        or v_old -> 'monitoring_frequency' is distinct from v_new -> 'monitoring_frequency'
        or v_old -> 'monitoring_responsible' is distinct from v_new -> 'monitoring_responsible' then v_step := 9;
      elsif v_old -> 'corrective_action_procedure' is distinct from v_new -> 'corrective_action_procedure' then v_step := 10;
      elsif v_old -> 'verification_procedure' is distinct from v_new -> 'verification_procedure'
        or v_old -> 'verification_frequency' is distinct from v_new -> 'verification_frequency' then v_step := 11;
    end if;
    end if;
  elsif tg_table_name = 'haccp_monitoring_logs' then
    if tg_op = 'INSERT' and (v_new ->> 'within_limits')::boolean then return new; end if;
    if tg_op = 'DELETE' and (v_old ->> 'within_limits')::boolean then return old; end if;
    v_source_id := coalesce((v_new ->> 'ccp_id')::uuid, (v_old ->> 'ccp_id')::uuid);
    select s.plan_id into v_plan_id
      from public.haccp_ccps c
      join public.haccp_hazards h on h.id = c.hazard_id and h.tenant_id = c.tenant_id
      join public.haccp_process_steps s on s.id = h.step_id and s.tenant_id = h.tenant_id
      where c.id = v_source_id and c.tenant_id = v_tenant_id;
    v_step := 10;
  end if;

  if v_plan_id is not null then
    update public.haccp_workflow_progress
    set status = 'in_progress', validated_by = null, validated_at = null, updated_at = now()
    where tenant_id = v_tenant_id and plan_id = v_plan_id
      and methodology_step >= v_step and status in ('completed', 'validated');
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;

do $$
declare
  v_table text;
  v_trigger text;
begin
  foreach v_table in array array['haccp_plans', 'haccp_process_steps', 'haccp_hazards', 'haccp_ccps', 'haccp_monitoring_logs'] loop
    v_trigger := 'trg_' || v_table || '_invalidate_workflow';
    if not exists (
      select 1 from pg_trigger where tgname = v_trigger and not tgisinternal
    ) then
      execute format(
        'create trigger %I after insert or update or delete on public.%I for each row execute function public.haccp_invalidate_workflow_progress()',
        v_trigger, v_table
      );
    end if;
  end loop;
end $$;

commit;

notify pgrst, 'reload schema';
