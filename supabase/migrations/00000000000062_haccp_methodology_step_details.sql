begin;

alter table public.haccp_plans
  add column if not exists team_members jsonb,
  add column if not exists product_composition text,
  add column if not exists product_packaging text,
  add column if not exists product_shelf_life text,
  add column if not exists product_storage_conditions text,
  add column if not exists flow_diagram_confirmed_at date,
  add column if not exists flow_diagram_confirmation_participants text,
  add column if not exists flow_diagram_deviations text;

create or replace function public.haccp_invalidate_methodology_detail_changes()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_step integer;
begin
  if old.team_members is distinct from new.team_members then v_step := 1; end if;
  if (old.product_composition is distinct from new.product_composition
    or old.product_packaging is distinct from new.product_packaging
    or old.product_shelf_life is distinct from new.product_shelf_life
    or old.product_storage_conditions is distinct from new.product_storage_conditions)
    and (v_step is null or v_step > 2) then v_step := 2; end if;
  if (old.flow_diagram_confirmed_at is distinct from new.flow_diagram_confirmed_at
    or old.flow_diagram_confirmation_participants is distinct from new.flow_diagram_confirmation_participants
    or old.flow_diagram_deviations is distinct from new.flow_diagram_deviations)
    and (v_step is null or v_step > 5) then v_step := 5; end if;

  if v_step is not null then
    update public.haccp_workflow_progress
    set status = 'in_progress', validated_by = null, validated_at = null, updated_at = now()
    where tenant_id = new.tenant_id and plan_id = new.id
      and methodology_step >= v_step and status in ('completed', 'validated');
  end if;
  return new;
end;
$$;

drop trigger if exists trg_haccp_plans_invalidate_methodology_details on public.haccp_plans;
create trigger trg_haccp_plans_invalidate_methodology_details
  after update on public.haccp_plans
  for each row execute function public.haccp_invalidate_methodology_detail_changes();

commit;
