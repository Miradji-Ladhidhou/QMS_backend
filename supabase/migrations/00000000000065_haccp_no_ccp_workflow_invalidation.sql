begin;

create or replace function public.haccp_invalidate_no_ccp_workflow_progress()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if old.no_ccp_justification is distinct from new.no_ccp_justification then
    update public.haccp_workflow_progress
    set status = 'in_progress', validated_by = null, validated_at = null, updated_at = now()
    where tenant_id = new.tenant_id and plan_id = new.id
      and methodology_step >= 8 and status in ('completed', 'validated');
  end if;
  return new;
end;
$$;

drop trigger if exists trg_haccp_plans_invalidate_no_ccp_workflow on public.haccp_plans;
create trigger trg_haccp_plans_invalidate_no_ccp_workflow
  after update of no_ccp_justification on public.haccp_plans
  for each row execute function public.haccp_invalidate_no_ccp_workflow_progress();

commit;
