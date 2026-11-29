alter table public.products add column if not exists delivery_mode text not null default 'instant'
  check (delivery_mode in ('instant','supplier'));
alter table public.orders add column if not exists supplier_reference text;
alter table public.orders add column if not exists checkout_key uuid;
create unique index if not exists orders_checkout_key_unique on public.orders(user_id, checkout_key)
  where checkout_key is not null;

create or replace function public.distrito_request_supplier_order(p_buyer uuid, p_product uuid, p_key uuid)
returns jsonb language plpgsql set search_path = '' as $$
declare
  buyer public.profiles%rowtype;
  item public.products%rowtype;
  purchase public.orders%rowtype;
  cost numeric;
  price numeric;
  active_limit integer;
begin
  if p_key is null then raise exception 'Identificador de compra requerido' using errcode='22023'; end if;
  select * into buyer from public.profiles where id=p_buyer for update;
  if not found or buyer.status <> 'Activo' then
    raise exception 'Cuenta no disponible' using errcode='22023';
  end if;
  select * into purchase from public.orders where user_id=p_buyer and checkout_key=p_key;
  if found then
    if purchase.product_id is distinct from p_product then
      raise exception 'La compra ya está asociada a otro plan' using errcode='23514';
    end if;
    return jsonb_build_object('orders',jsonb_build_array(purchase),'balance',buyer.balance);
  end if;
  select * into item from public.products where id=p_product and status='Activo' and delivery_mode='supplier' for share;
  if not found then raise exception 'Plan por pedido no disponible' using errcode='P0002'; end if;

  active_limit := case when coalesce(to_jsonb(item)->>'share_type','')='personal'
    or coalesce(to_jsonb(item)->>'shared','')='false' then 1 else 2 end;
  if buyer.role='Cliente' and (select count(*) from public.orders
    where user_id=p_buyer and product_id=p_product and status not in ('Cancelado','Reembolsado')
    and (status='Pendiente' or expires_at is null or expires_at >= current_date)) >= active_limit then
    raise exception 'Ya alcanzaste el límite de pedidos activos para este plan' using errcode='23514';
  end if;
  cost := coalesce((to_jsonb(item)->>'provider_price')::numeric,(to_jsonb(item)->>'base_price')::numeric,0);
  price := case when buyer.role='Revendedor' then round(cost * (1 + least(100,greatest(0,buyer.margin))/100))
    else coalesce(nullif(item.price,0),cost) end;
  if price <= 0 then raise exception 'Este plan requiere un precio válido' using errcode='22023'; end if;
  if buyer.balance < price then raise exception 'Saldo insuficiente' using errcode='23514'; end if;

  update public.profiles set balance=balance-price where id=p_buyer returning * into buyer;
  insert into public.orders(user_id,product_id,product_name,client_name,quantity,amount,total,provider_price,status,code,checkout_key)
    values(p_buyer,p_product,item.name,buyer.name,1,price,price,cost,'Pendiente',
      'ORD-' || upper(replace(gen_random_uuid()::text,'-','')),p_key) returning * into purchase;
  return jsonb_build_object('orders',jsonb_build_array(purchase),'balance',buyer.balance,'created',true);
end;
$$;
revoke execute on function public.distrito_request_supplier_order(uuid,uuid,uuid) from public,anon,authenticated;
grant execute on function public.distrito_request_supplier_order(uuid,uuid,uuid) to service_role;
