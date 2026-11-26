begin;

-- 1. Extend public.products with historical_low target_type and learning_days.
do $$
declare c record;
begin
  for c in
    select conname from pg_constraint
    where conrelid = 'public.products'::regclass and contype = 'c'
      and pg_get_constraintdef(oid) like '%target_type%'
  loop
    execute format('alter table public.products drop constraint %I', c.conname);
  end loop;
end $$;

alter table public.products
  add constraint products_target_type_check
    check (target_type in ('price', 'percent', 'historical_low')),
  add column if not exists learning_days integer not null default 14
    check (learning_days in (7, 14, 30, 60));

-- 2. Extend public.product_groups with historical_low target_type, nullable target_value, and learning_days.
do $$
declare c record;
begin
  for c in
    select conname from pg_constraint
    where conrelid = 'public.product_groups'::regclass and contype = 'c'
      and (pg_get_constraintdef(oid) like '%target_type%' or pg_get_constraintdef(oid) like '%target_value%')
  loop
    execute format('alter table public.product_groups drop constraint %I', c.conname);
  end loop;
end $$;

alter table public.product_groups
  alter column target_value drop not null,
  add column if not exists learning_days integer not null default 14
    check (learning_days in (7, 14, 30, 60)),
  add constraint product_groups_target_type_check
    check (target_type in ('price', 'percent', 'historical_low')),
  add constraint product_groups_target_value_check
    check (
      (target_type = 'historical_low' and (target_value is null or target_value >= 0))
      or (target_type = 'price' and target_value is not null and target_value >= 0)
      or (target_type = 'percent' and target_value is not null and target_value > 0 and target_value <= 100)
    );

-- 3. Historical calculation helpers (all-time valid price_checks matching currency).
create or replace function public.product_historical(p public.products)
returns jsonb language sql stable security definer set search_path = '' as $$
  with stats as (
    select
      count(*)::integer as valid_checks,
      coalesce(greatest(0, floor(extract(epoch from (statement_timestamp() - min(c.checked_at))) / 86400))::integer, 0) as days_elapsed,
      min(c.price) as historical_min,
      (percentile_cont(0.5) within group (order by c.price))::numeric as raw_median
    from public.price_checks c
    where c.product_id = p.id
      and c.ok
      and c.price is not null
      and c.currency = p.currency
  )
  select jsonb_build_object(
    'learning_days', p.learning_days,
    'valid_checks', s.valid_checks,
    'days_elapsed', s.days_elapsed,
    'mature', (s.valid_checks >= 10 and s.days_elapsed >= p.learning_days),
    'historical_min', s.historical_min,
    'historical_median', case when s.raw_median is not null then round(s.raw_median, 2) else null end,
    'effective_target', case
      when s.valid_checks >= 10 and s.days_elapsed >= p.learning_days
        then least(s.historical_min, round(s.raw_median * 0.95, 2))
      else null
    end
  )
  from stats s
$$;

create or replace function public.product_group_historical(
  p_group_id uuid,
  p_currency text,
  p_learning_days integer,
  p_exclude_product_id uuid default null,
  p_exclude_since timestamptz default null,
  p_as_of timestamptz default null
) returns jsonb language sql stable security definer set search_path = '' as $$
  with stats as (
    select
      count(*)::integer as valid_checks,
      coalesce(greatest(0, floor(extract(epoch from (coalesce(p_as_of, statement_timestamp()) - min(c.checked_at))) / 86400))::integer, 0) as days_elapsed,
      min(c.price) as historical_min,
      (percentile_cont(0.5) within group (order by c.price))::numeric as raw_median
    from public.product_group_members m
    join public.price_checks c on c.product_id = m.product_id
    where m.group_id = p_group_id
      and c.ok
      and c.price is not null
      and c.currency = p_currency
      and (
        p_exclude_product_id is null
        or not (c.product_id = p_exclude_product_id and c.checked_at >= p_exclude_since)
      )
  )
  select jsonb_build_object(
    'learning_days', p_learning_days,
    'valid_checks', s.valid_checks,
    'days_elapsed', s.days_elapsed,
    'mature', (s.valid_checks >= 10 and s.days_elapsed >= p_learning_days),
    'historical_min', s.historical_min,
    'historical_median', case when s.raw_median is not null then round(s.raw_median, 2) else null end,
    'effective_target', case
      when s.valid_checks >= 10 and s.days_elapsed >= p_learning_days
        then least(s.historical_min, round(s.raw_median * 0.95, 2))
      else null
    end
  )
  from stats s
$$;

-- 4. Update purchase_writer_internal.confirm_product_reading to support historical_low and learning_days.
create or replace function purchase_writer_internal.confirm_product_reading(p_id uuid, p_confirmation jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
    v_row public.product_readings;
    v_choice jsonb;
    v_index integer;
    v_price numeric;
    v_reference numeric;
    v_target numeric;
    v_target_type text;
    v_learning_days integer;
    v_currency text;
    v_list uuid;
    v_product uuid;
    v_selector text;
    v_existing public.products;
begin
    select * into v_row from public.product_readings where id = p_id for update;
    if not found then raise sqlstate 'PT404' using message = 'Reading not found'; end if;
    -- Replays return the original product, even if the caller changed its form.
    if v_row.status = 'confirmed' and v_row.product_id is not null then
        return to_jsonb(v_row) - array['recipe','selector','domain','updated_at'];
    end if;
    if v_row.status <> 'ready' then raise sqlstate 'PT409' using message = 'Reading not ready'; end if;
    if v_row.repair_baseline is not null and v_row.repair_product_id is null then
        raise sqlstate 'PT404' using message = 'Product not found';
    end if;
    if v_row.repair_product_id is not null then
        select * into v_existing from public.products where id = v_row.repair_product_id for update;
        if not found then raise sqlstate 'PT404' using message = 'Product not found'; end if;
        if v_row.repair_baseline is distinct from jsonb_build_object('url',v_existing.url,
            'name',v_existing.name,'currency',v_existing.currency,'last_checked_at',v_existing.last_checked_at) then
            raise sqlstate 'PT409' using message = 'Product changed; read again';
        end if;
        if p_confirmation->>'same_product' is distinct from 'true'
            or p_confirmation->>'currency' is distinct from v_existing.currency then
            raise sqlstate 'PT400' using message = 'Confirm the same article and currency';
        end if;
        p_confirmation := p_confirmation || jsonb_build_object('list_id',null,
            'reference_price',v_existing.reference_price::text,'target_type',v_existing.target_type,
            'target_value',case when v_existing.target_type = 'price' then v_existing.target_price::text
                when v_existing.target_type = 'percent' then v_existing.target_percent::text
                else '' end,
            'learning_days',v_existing.learning_days,
            'check_interval_hours',v_existing.check_interval_hours);
    end if;
    if jsonb_typeof(p_confirmation) is distinct from 'object'
       or coalesce(length(btrim(p_confirmation->>'name')),0) not between 1 and 300
       or coalesce(p_confirmation->>'currency','') !~ '^[A-Z]{3}$'
       or coalesce(p_confirmation->>'reference_price','') !~ '^(0|[1-9][0-9]{0,9})(\.[0-9]{1,2})?$'
       or coalesce(p_confirmation->>'target_type','') not in ('price','percent','historical_low')
       or coalesce(p_confirmation->>'check_interval_hours','') not in ('3','6','12','24') then
        raise sqlstate 'PT400' using message = 'Invalid confirmation';
    end if;
    v_target_type := p_confirmation->>'target_type';
    if v_target_type in ('price','percent') then
        if coalesce(p_confirmation->>'target_value','') !~ '^(0|[1-9][0-9]{0,9})(\.[0-9]{1,2})?$' then
            raise sqlstate 'PT400' using message = 'Invalid confirmation';
        end if;
    else
        if coalesce(p_confirmation->>'target_value','') <> ''
           and (p_confirmation->>'target_value') !~ '^(0|[1-9][0-9]{0,9})(\.[0-9]{1,2})?$' then
            raise sqlstate 'PT400' using message = 'Invalid confirmation';
        end if;
    end if;
    begin
        v_list := (p_confirmation->>'list_id')::uuid;
        v_index := (p_confirmation->>'candidate_index')::integer;
        v_learning_days := coalesce(nullif(p_confirmation->>'learning_days','')::integer, 14);
    exception when invalid_text_representation or numeric_value_out_of_range then
        raise sqlstate 'PT400' using message = 'Invalid confirmation IDs';
    end;
    if v_learning_days not in (7, 14, 30, 60) then
        raise sqlstate 'PT400' using message = 'Invalid learning window';
    end if;
    if v_index is not null then
        if v_index < 0 or v_index >= jsonb_array_length(v_row.result->'candidates') then
            raise sqlstate 'PT400' using message = 'Invalid candidate';
        end if;
        v_choice := v_row.result->'candidates'->v_index;
    else
        if coalesce((v_row.result->>'confidence')::numeric,0) < 0.8 and jsonb_array_length(v_row.result->'candidates') > 0 then
            raise sqlstate 'PT400' using message = 'Choose an ambiguous candidate';
        end if;
        v_choice := v_row.result;
    end if;
    if coalesce(v_choice->>'price','') !~ '^(0|[1-9][0-9]{0,9})(\.[0-9]{1,2})?$' then
        raise sqlstate 'PT400' using message = 'No readable price';
    end if;
    v_currency := p_confirmation->>'currency';
    if v_choice->>'currency' is not null and v_choice->>'currency' <> v_currency then
        raise sqlstate 'PT400' using message = 'Currency mismatch';
    end if;
    v_price := (v_choice->>'price')::numeric;
    v_reference := (p_confirmation->>'reference_price')::numeric;
    v_target := case when v_target_type in ('price','percent') then (p_confirmation->>'target_value')::numeric else null end;
    if v_price <= 0 or v_reference <= 0
       or (v_target_type = 'percent' and (v_target <= 0 or v_target > 100)) then
        raise sqlstate 'PT400' using message = 'Invalid price or target';
    end if;
    if v_list is not null then
        perform 1 from public.lists where id = v_list for key share;
        if not found then raise sqlstate 'PT404' using message = 'List not found'; end if;
    end if;
    if v_row.repair_product_id is not null then
        if coalesce(btrim(v_choice->>'name'),'') = ''
            or btrim(p_confirmation->>'name') is distinct from btrim(v_choice->>'name')
            or v_choice->>'currency' is distinct from v_existing.currency then
            raise sqlstate 'PT400' using message = 'Confirm the extracted name and currency';
        end if;
        v_product := v_existing.id;
        -- Alert configuration/state, identity and memberships remain intact; this is a real observation.
        update public.products set url = v_row.url, domain = v_row.domain,
            last_price = v_price, last_checked_at = statement_timestamp(), last_success_at = statement_timestamp(),
            last_method = v_row.result->>'method', last_availability = v_choice->>'availability',
            consecutive_failures = 0, status = case when status = 'paused' then 'paused' else 'active' end
        where id = v_product;
    else
        insert into public.products(url,domain,name,image_url,currency,reference_price,target_type,
          target_price,target_percent,learning_days,check_interval_hours,status,last_price,last_checked_at,last_success_at,last_method,last_availability)
        values(v_row.url,v_row.domain,btrim(p_confirmation->>'name'),v_row.result->>'image_url',v_currency,
          v_reference,v_target_type,
          case when v_target_type = 'price' then v_target when v_target_type = 'percent' then round(v_reference*(1-v_target/100),2) else null end,
          case when v_target_type = 'percent' then v_target else null end,
          v_learning_days,
          (p_confirmation->>'check_interval_hours')::integer,'active',v_price,v_row.updated_at,v_row.updated_at,v_row.result->>'method',v_choice->>'availability')
        returning id into v_product;
        if v_list is not null then
            insert into public.basket_items(list_id, product_id, position)
            select v_list, v_product, coalesce(max(position) + 1, 0)
            from public.basket_items where list_id = v_list;
        end if;
    end if;
    insert into public.price_checks(product_id,checked_at,ok,price,currency,availability,method,confidence,warnings)
    values(v_product,case when v_row.repair_product_id is not null then statement_timestamp() else v_row.updated_at end,true,v_price,v_currency,v_choice->>'availability',v_row.result->>'method',v_row.result->>'confidence',
      coalesce(v_row.result->'warnings','[]'::jsonb) || '["Precio confirmado por el dueño."]'::jsonb);
    v_selector := coalesce(v_choice->>'selector',v_row.selector);
    -- Preserve fingerprints for other URLs when learning this confirmed selection.
    insert into public.domain_recipes(domain,fetch_mode,price_selector,adaptive_state)
    values(v_row.domain,coalesce(v_row.recipe->>'fetch_mode','http'),v_selector,
      jsonb_build_object('version','0.4.15','elements',coalesce(v_row.recipe->'adaptive_state'->'elements','{}'::jsonb),
        'confirmed_candidates',jsonb_build_object(v_row.url,jsonb_build_object('name',v_choice->>'name','currency',v_currency,
          'selector',v_selector,'match_index',v_choice->'match_index','match_count',v_choice->'match_count'))))
    on conflict (domain) do update set
      fetch_mode = excluded.fetch_mode,
      price_selector = coalesce(excluded.price_selector,public.domain_recipes.price_selector),
      adaptive_state = coalesce(public.domain_recipes.adaptive_state,'{}'::jsonb) ||
        jsonb_build_object('version','0.4.15',
          'elements',coalesce(public.domain_recipes.adaptive_state->'elements','{}'::jsonb) || (excluded.adaptive_state->'elements'),
          'confirmed_candidates',coalesce(public.domain_recipes.adaptive_state->'confirmed_candidates','{}'::jsonb) || (excluded.adaptive_state->'confirmed_candidates')),
      updated_at = now();
    update public.product_readings set status = 'confirmed', product_id = v_product, updated_at = now()
    where id = p_id returning * into v_row;
    return to_jsonb(v_row) - array['recipe','selector','domain','updated_at'];
end $$;

-- 5. Update public.mutate_product to allow learning_days and historical_low.
create or replace function public.mutate_product(p_id uuid, p_operation text, p_changes jsonb default '{}')
returns setof public.products language plpgsql security definer set search_path = ''
set default_transaction_isolation = 'serializable' as $$
declare p public.products; updated public.products;
begin
  perform public.enter_purchase_operation();
  if p_operation = 'delete' then
    return query delete from public.products where id = p_id returning *;
    return;
  end if;
  if p_operation is distinct from 'edit' or jsonb_typeof(p_changes) is distinct from 'object' or p_changes = '{}'::jsonb
    or exists(select 1 from jsonb_object_keys(p_changes) k where k not in
      ('status','name','reference_price','target_type','target_price','target_percent','learning_days','check_interval_hours'))
    or (p_changes ? 'status' and p_changes - 'status' <> '{}'::jsonb) then
    raise exception using errcode = 'PT400', message = 'invalid_product_edit';
  end if;
  select * into p from public.products where id = p_id and status <> 'pending_confirmation' for update;
  if not found then return; end if;
  updated := jsonb_populate_record(p, p_changes);
  if updated.status not in ('active','paused','error') or length(btrim(updated.name)) not between 1 and 300
    or updated.reference_price is null or updated.reference_price <= 0
    or updated.check_interval_hours not in (3,6,12,24)
    or updated.learning_days not in (7,14,30,60)
    or updated.target_type not in ('price','percent','historical_low')
    or (p_changes ? 'status' and updated.status not in ('active','paused')) then
    raise exception using errcode = 'PT400', message = 'invalid_product_edit';
  end if;
  return query update public.products set
    status = updated.status,
    name = updated.name,
    reference_price = updated.reference_price,
    target_type = updated.target_type,
    target_price = updated.target_price,
    target_percent = updated.target_percent,
    learning_days = updated.learning_days,
    check_interval_hours = updated.check_interval_hours
    where id = p_id returning *;
  perform public.invalidate_purchase_inputs(array[p_id]);
end $$;

-- 6. Guard learning_days on grouped offers as well.
create or replace function public.guard_grouped_offer() returns trigger language plpgsql security definer set search_path = '' as $$
begin
 if (old.reference_price, old.target_type, old.target_price, old.target_percent, old.learning_days) is distinct from
    (new.reference_price, new.target_type, new.target_price, new.target_percent, new.learning_days)
   and exists(select 1 from public.product_group_members where product_id = old.id) then
   raise sqlstate 'PT409' using message = 'edit_shared_goal_in_group'; end if;
 return new;
end $$;

-- 7. Update product_group_target, product_group_offer, read_product_groups, mutate_product_group, claim_product_group_events.
create or replace function public.product_group_target(g public.product_groups) returns numeric
language sql immutable set search_path = '' as $$
 select case
   when g.target_type = 'percent' then g.reference_price * (1 - g.target_value / 100)
   when g.target_type = 'price' then g.target_value
   else null
 end
$$;

create or replace function public.product_group_offer(p public.products) returns jsonb
language sql stable set search_path = '' as $$
 select jsonb_build_object(
  'id', p.id, 'name', coalesce(p.name, p.domain), 'domain', p.domain, 'url', p.url,
  'image_url', p.image_url, 'currency', p.currency, 'reference_price', p.reference_price,
  'target_type', p.target_type,
  'target_value', case
    when p.target_type = 'percent' then p.target_percent
    when p.target_type = 'price' then p.target_price
    else null
  end,
  'learning_days', p.learning_days,
  'price', p.last_price, 'checked_at', p.last_checked_at, 'status', p.status, 'interval', p.check_interval_hours,
  'excluded', case
    when p.status = 'paused' then 'Revisiones pausadas'
    when p.status = 'pending_confirmation' or p.last_price is null or p.last_success_at is null then 'Sin precio confirmado'
    when p.consecutive_failures > 0 or p.status = 'error' or p.last_checked_at is distinct from p.last_success_at
      then 'Lectura fallida o precio no confirmado'
    when p.last_success_at < statement_timestamp() - make_interval(hours => p.check_interval_hours * 2) then 'Precio desactualizado'
    when lower(regexp_replace(regexp_replace(coalesce(p.last_availability,''),'^.*[/#]',''),'[[:space:]_-]+','','g'))
      in ('outofstock','soldout','discontinued','agotado','agotada','sinstock','nodisponible','oos') then 'Agotado'
    when p.last_price <= 0 then 'Sin precio válido'
    else null
  end)
$$;

create or replace function public.read_product_groups(p_id uuid default null, p_history boolean default false)
returns jsonb language sql stable security definer set search_path = '' as $$
 select coalesce(jsonb_agg(
   to_jsonb(g) || jsonb_build_object(
     'historical', h.hist,
     'target', case
       when g.target_type = 'historical_low' then (h.hist->>'effective_target')::numeric
       else public.product_group_target(g)
     end,
     'offers', coalesce((
       select jsonb_agg(
         public.product_group_offer(p) || jsonb_build_object(
           'history', case when p_history then coalesce((
             select jsonb_agg(
               jsonb_build_object('time', c.checked_at, 'price', case when c.ok and c.currency = p.currency then c.price else null end)
               order by c.checked_at, c.id
             ) from public.price_checks c where c.product_id = p.id
           ), '[]'::jsonb) else '[]'::jsonb end
         ) order by p.domain, p.id
       )
       from public.product_group_members m
       join public.products p on p.id = m.product_id
       where m.group_id = g.id
     ), '[]'::jsonb),
     'events', case when p_history then coalesce((
       select jsonb_agg(e) from (
         select id, kind, status, snapshot, created_at
         from public.product_group_events
         where group_id = g.id
         order by created_at desc, id desc
       ) e
     ), '[]'::jsonb) else '[]'::jsonb end
   ) order by g.created_at desc, g.id
 ), '[]'::jsonb)
 from public.product_groups g
 cross join lateral (
   select public.product_group_historical(g.id, g.currency, g.learning_days) as hist
 ) h
 where (p_id is null and not g.dissolved) or g.id = p_id
$$;

create or replace function public.mutate_product_group(p_id uuid, p_version bigint, p_action text, p_body jsonb)
returns jsonb language plpgsql security definer set search_path = ''
set default_transaction_isolation = 'serializable' as $$
declare
  g public.product_groups;
  old_target numeric;
  old_type text;
  old_days integer;
  v_target_value numeric;
  v_learning_days integer;
  ids uuid[];
  n integer;
  c text;
  p public.products;
begin
 perform public.enter_purchase_operation();
 -- One lock order for membership, edits and claims. No DML grants permit bypass.
 perform pg_advisory_xact_lock(220026);
 if p_id is null or p_body is null or jsonb_typeof(p_body) <> 'object' then
   raise sqlstate 'PT400' using message = 'invalid_group'; end if;
 if p_action = 'create' then
   if exists(select 1 from public.product_groups where id = p_id) then
     raise sqlstate 'PT409' using message = 'group_exists'; end if;
   if p_body->>'same_product' is distinct from 'true' then raise sqlstate 'PT400' using message = 'confirm_identity'; end if;
   select array_agg(value::uuid order by value) into ids from jsonb_array_elements_text(p_body->'product_ids');
   n := cardinality(ids);
   if n is null or n < 2 or n > 50 or n <> (select count(distinct x) from unnest(ids) x) then
     raise sqlstate 'PT400' using message = 'invalid_members'; end if;
   perform 1 from public.products where id = any(ids) order by id for update;
   if exists(select 1 from public.product_goal_deliveries where product_id = any(ids) and expires_at > clock_timestamp()) then
     raise sqlstate 'PT409' using message = 'individual_notice_in_flight'; end if;
   if (select count(*) from public.products where id = any(ids) and status <> 'pending_confirmation'
     and currency is not null and target_type is not null) <> n
     or exists(select 1 from public.product_group_members where product_id = any(ids)) then
     raise sqlstate 'PT409' using message = 'invalid_membership'; end if;
   select min(currency) into c from public.products where id = any(ids);
   if (select count(distinct currency) from public.products where id = any(ids)) <> 1 then
     raise sqlstate 'PT400' using message = 'currency_mismatch'; end if;
   v_learning_days := coalesce(nullif(p_body->>'learning_days','')::integer, 14);
   v_target_value := case when p_body->>'target_type' = 'historical_low' then null else nullif(p_body->>'target_value','')::numeric end;
   insert into public.product_groups(id, name, currency, reference_price, target_type, target_value, learning_days, image_product_id)
   values(p_id, btrim(p_body->>'name'), c, (p_body->>'reference_price')::numeric, p_body->>'target_type',
    v_target_value, v_learning_days, (p_body->>'image_product_id')::uuid) returning * into g;
   insert into public.product_group_members(product_id, group_id) select x, p_id from unnest(ids) x;
 else
   select * into g from public.product_groups where id = p_id and not dissolved for update;
   if not found then raise sqlstate 'PT404' using message = 'group_not_found'; end if;
   if p_version is distinct from g.version then raise sqlstate 'PT409' using message = 'group_changed'; end if;
   old_target := public.product_group_target(g);
   old_type := g.target_type;
   old_days := g.learning_days;
   if p_action = 'edit' then
     if not exists(select 1 from public.product_group_members where group_id = p_id and product_id = (p_body->>'image_product_id')::uuid) then
       raise sqlstate 'PT400' using message = 'invalid_group_image'; end if;
     v_learning_days := coalesce(nullif(p_body->>'learning_days','')::integer, g.learning_days);
     v_target_value := case when p_body->>'target_type' = 'historical_low' then null else nullif(p_body->>'target_value','')::numeric end;
     update public.product_groups set
       name = btrim(p_body->>'name'),
       reference_price = (p_body->>'reference_price')::numeric,
       target_type = p_body->>'target_type',
       target_value = v_target_value,
       learning_days = v_learning_days,
       image_product_id = (p_body->>'image_product_id')::uuid
       where id = p_id returning * into g;
     if old_target is distinct from public.product_group_target(g)
        or old_type is distinct from g.target_type
        or old_days is distinct from g.learning_days then
       update public.product_groups set alert_state = 'armed', last_alert_price = null where id = p_id;
     end if;
   elsif p_action = 'pause' then
     if jsonb_typeof(p_body->'paused') is distinct from 'boolean' then raise sqlstate 'PT400' using message = 'invalid_pause'; end if;
     update public.product_groups set paused = (p_body->>'paused')::boolean where id = p_id;
   elsif p_action = 'add' then
     if p_body->>'same_product' is distinct from 'true' then raise sqlstate 'PT400' using message = 'confirm_identity'; end if;
     select * into p from public.products where id = (p_body->>'product_id')::uuid for update;
     if exists(select 1 from public.product_goal_deliveries where product_id = p.id and expires_at > clock_timestamp()) then
       raise sqlstate 'PT409' using message = 'individual_notice_in_flight'; end if;
     if not found or p.status = 'pending_confirmation' or p.currency is distinct from g.currency
       or p.target_type is null then raise sqlstate 'PT400' using message = 'invalid_offer'; end if;
     if exists(select 1 from public.product_group_members where product_id = p.id)
       or (select count(*) from public.product_group_members where group_id = p_id) >= 50 then
       raise sqlstate 'PT409' using message = 'offer_already_grouped'; end if;
     insert into public.product_group_members values(p.id, p_id, now());
     update public.product_groups set alert_state = 'armed', last_alert_price = null where id = p_id;
   elsif p_action = 'remove' then
     delete from public.product_group_members where group_id = p_id and product_id = (p_body->>'product_id')::uuid;
     if not found then raise sqlstate 'PT404' using message = 'offer_not_found'; end if;
   elsif p_action = 'dissolve' then
     delete from public.product_group_members where group_id = p_id;
   else raise sqlstate 'PT400' using message = 'invalid_action'; end if;
   update public.product_groups set version = version + 1 where id = p_id returning * into g;
 end if;
 if (select count(*) from public.product_group_members where group_id = p_id) < 2 then
   delete from public.product_group_members where group_id = p_id;
   update public.product_groups set dissolved = true where id = p_id;
 else
   if not exists(select 1 from public.product_group_members where group_id = p_id and product_id = g.image_product_id) then
     update public.product_groups set image_product_id = (select min(product_id::text)::uuid
       from public.product_group_members where group_id = p_id) where id = p_id;
   end if;
 end if;
 return public.read_product_groups(p_id, true)->0;
exception when unique_violation then raise sqlstate 'PT409' using message = 'membership_conflict';
 when check_violation or not_null_violation or invalid_text_representation or numeric_value_out_of_range then
 raise sqlstate 'PT400' using message = 'invalid_group';
end $$;

create or replace function public.claim_product_group_events() returns setof public.product_group_events
language plpgsql security definer set search_path = '' set default_transaction_isolation = 'serializable' as $$
declare
  g public.product_groups;
  offer jsonb;
  kind text;
  e public.product_group_events;
  price numeric;
  eff_target numeric;
  hist jsonb;
  excluded integer;
begin
 perform public.enter_purchase_operation(); perform pg_advisory_xact_lock(220026);
 for g in select * from public.product_groups where not dissolved and not paused order by id for update loop
   select x into offer from (select public.product_group_offer(p) x from public.product_group_members m
    join public.products p on p.id = m.product_id where m.group_id = g.id) s
    where x->>'excluded' is null order by (x->>'price')::numeric, x->>'id' limit 1;
   if offer is null then continue; end if;
   price := (offer->>'price')::numeric; kind := null; hist := null;
   if g.target_type = 'historical_low' then
     hist := public.product_group_historical(
       g.id, g.currency, g.learning_days,
       (offer->>'id')::uuid, (offer->>'checked_at')::timestamptz, (offer->>'checked_at')::timestamptz
     );
     if (hist->>'mature')::boolean is distinct from true then continue; end if;
     eff_target := (hist->>'effective_target')::numeric;
     if eff_target is null then continue; end if;
   else
     eff_target := public.product_group_target(g);
   end if;
   if price > eff_target * 1.03 then
     update public.product_groups set alert_state = 'armed' where id = g.id;
   elsif price <= eff_target then
     if g.alert_state = 'armed' then kind := 'goal_reached';
     elsif g.last_alert_price is not null and price <= g.last_alert_price * 0.95 then kind := 'dropped_further'; end if;
   end if;
   if kind is null then continue; end if;
   select count(*) into excluded from public.product_group_members m join public.products p on p.id = m.product_id
    where m.group_id = g.id and public.product_group_offer(p)->>'excluded' is not null;
   insert into public.product_group_events(group_id, version, kind, snapshot)
    values(
      g.id, g.version, kind,
      jsonb_build_object(
        'name', g.name, 'currency', g.currency, 'target_type', g.target_type,
        'target', eff_target, 'price', price, 'offer', offer, 'excluded', excluded
      ) || case when hist is not null then jsonb_build_object('historical', hist) else '{}'::jsonb end
    ) returning * into e;
   -- Advance at claim time: a lost receipt is ambiguous and is never replayed.
   update public.product_groups set alert_state = 'triggered', last_alert_price = price where id = g.id;
   return next e;
 end loop;
end $$;

revoke all on function public.product_historical(public.products),
  public.product_group_historical(uuid, text, integer, uuid, timestamptz, timestamptz)
  from public, anon, authenticated, service_role;
grant execute on function public.product_historical(public.products) to service_role;

notify pgrst, 'reload schema';
commit;
