alter table public.guest_shares
  add column can_edit boolean not null default false;
