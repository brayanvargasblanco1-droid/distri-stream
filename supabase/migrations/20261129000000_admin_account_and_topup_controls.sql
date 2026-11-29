-- Financial and account changes are callable only through the server's service role.
alter table public.orders add column if not exists updated_at timestamptz;
alter table public.profiles alter column margin set default 0;
alter table public.profiles drop constraint if exists profiles_status_check;
alter table public.profiles add constraint profiles_status_check
  check (status in ('Activo', 'Inactivo', 'Bloqueado', 'Suspendido'));

create or replace function public.distrito_review_topup(p_id uuid, p_status text, p_notes text, p_actor uuid)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  entry public.topups%rowtype;
begin
  if p_status is null or p_status not in ('Aprobada', 'Rechazada') then
    raise exception 'Estado de recarga inválido' using errcode = '22023';
  end if;
  select * into entry from public.topups where id = p_id for update;
  if not found then
    raise exception 'Recarga no encontrada' using errcode = 'P0002';
  end if;

  if entry.status = p_status then
    return jsonb_build_object('topup', to_jsonb(entry), 'changed', false);
  end if;
  if entry.status <> 'Pendiente' then
    raise exception 'La recarga ya fue revisada' using errcode = '23514';
  end if;

  if p_status = 'Aprobada' then
    update public.profiles set balance = coalesce(balance, 0) + entry.amount where id = entry.user_id;
    if not found then
      raise exception 'No se encontró el saldo de la cuenta' using errcode = 'P0002';
    end if;
  end if;

  update public.topups
    set status = p_status, notes = coalesce(p_notes, notes), updated_at = now()
    where id = p_id returning * into entry;
  insert into public.audit_log(user_id, action, table_name, record_id, details)
    values (p_actor, 'topup_update', 'topups', p_id::text,
      jsonb_build_object('status', p_status, 'amount', entry.amount, 'user_id', entry.user_id));
  return jsonb_build_object('topup', to_jsonb(entry), 'changed', true);
end;
$$;

create or replace function public.distrito_adjust_user_balance(
  p_id uuid, p_delta numeric, p_reason text, p_actor uuid, p_name text, p_role text, p_margin numeric
)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  previous numeric;
  updated numeric;
  account public.profiles%rowtype;
begin
  if p_delta is null or p_delta = 0 or nullif(btrim(p_reason), '') is null then
    raise exception 'Indica el monto y el motivo del ajuste' using errcode = '22023';
  end if;
  select balance into previous from public.profiles where id = p_id for update;
  if not found then
    raise exception 'Usuario no encontrado' using errcode = 'P0002';
  end if;
  updated := coalesce(previous, 0) + p_delta;
  if updated < 0 then
    raise exception 'El descuento supera el saldo disponible' using errcode = '23514';
  end if;
  if p_id = p_actor and p_role is not null then
    raise exception 'No puedes cambiar tu propio rol' using errcode = '23514';
  end if;
  if p_margin is not null and (p_margin < 0 or p_margin > 100) then
    raise exception 'El margen debe estar entre 0 y 100' using errcode = '22023';
  end if;
  update public.profiles set balance = updated, name = coalesce(p_name, name),
    role = coalesce(p_role, role), margin = coalesce(p_margin, margin)
    where id = p_id returning * into account;
  insert into public.balance_adjustments(user_id, amount, reason, created_by)
    values (p_id, p_delta, p_reason, p_actor);
  insert into public.audit_log(user_id, action, table_name, record_id, details)
    values (p_actor, 'balance_adjust', 'profiles', p_id::text,
      jsonb_build_object('user_id', p_id, 'delta', p_delta, 'old_balance', previous, 'new_balance', updated, 'reason', p_reason));
  return to_jsonb(account);
end;
$$;

create or replace function public.distrito_delete_unused_account(p_id uuid, p_actor uuid)
returns void
language plpgsql
set search_path = ''
as $$
begin
  if p_id = p_actor then
    raise exception 'No puedes eliminar tu propia cuenta' using errcode = '23514';
  end if;
  perform 1 from public.profiles where id = p_id for update;
  if not found then
    raise exception 'Usuario no encontrado' using errcode = 'P0002';
  end if;
  if exists(select 1 from public.orders where user_id = p_id)
     or exists(select 1 from public.topups where user_id = p_id)
     or exists(select 1 from public.reports where user_id = p_id)
     or exists(select 1 from public.balance_adjustments where user_id = p_id)
     or exists(select 1 from public.profiles where id = p_id and coalesce(balance, 0) <> 0) then
    raise exception 'Esta cuenta tiene saldo o historial. Desactívala para conservar sus registros.'
      using errcode = '23514';
  end if;
  delete from auth.users where id = p_id;
  if not found then
    raise exception 'Identidad no encontrada' using errcode = 'P0002';
  end if;
  insert into public.audit_log(user_id, action, table_name, record_id)
    values (p_actor, 'user_delete', 'profiles', p_id::text);
end;
$$;

revoke execute on function public.distrito_review_topup(uuid,text,text,uuid) from public, anon, authenticated;
revoke execute on function public.distrito_adjust_user_balance(uuid,numeric,text,uuid,text,text,numeric) from public, anon, authenticated;
revoke execute on function public.distrito_delete_unused_account(uuid,uuid) from public, anon, authenticated;
grant execute on function public.distrito_review_topup(uuid,text,text,uuid) to service_role;
grant execute on function public.distrito_adjust_user_balance(uuid,numeric,text,uuid,text,text,numeric) to service_role;
grant execute on function public.distrito_delete_unused_account(uuid,uuid) to service_role;

create or replace function public.distrito_refund_sale(p_id uuid, p_status text, p_actor uuid)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  entry public.orders%rowtype;
  refund_amount numeric;
begin
  if p_status is null or p_status not in ('Cancelado', 'Reembolsado') then
    raise exception 'Estado de venta inválido' using errcode = '22023';
  end if;
  select * into entry from public.orders where id = p_id for update;
  if not found then
    raise exception 'Venta no encontrada' using errcode = 'P0002';
  end if;
  if entry.status in ('Cancelado','Reembolsado') then
    return jsonb_build_object('order', to_jsonb(entry), 'refund', 0);
  end if;
  refund_amount := greatest(coalesce((to_jsonb(entry)->>'amount')::numeric, (to_jsonb(entry)->>'total')::numeric, 0), 0);
  if refund_amount > 0 and entry.user_id is not null then
    update public.profiles set balance = coalesce(balance,0) + refund_amount where id = entry.user_id;
    if not found then
      raise exception 'No se encontró el saldo de la cuenta' using errcode = 'P0002';
    end if;
  else
    refund_amount := 0;
  end if;
  update public.orders set status = p_status, updated_at = now() where id = p_id returning * into entry;
  insert into public.audit_log(user_id, action, table_name, record_id, details)
    values (p_actor, 'order_update', 'orders', p_id::text,
      jsonb_build_object('status',p_status,'refund',refund_amount,'user_id',entry.user_id));
  return jsonb_build_object('order',to_jsonb(entry),'refund',refund_amount);
end;
$$;

revoke execute on function public.distrito_refund_sale(uuid,text,uuid) from public, anon, authenticated;
grant execute on function public.distrito_refund_sale(uuid,text,uuid) to service_role;
