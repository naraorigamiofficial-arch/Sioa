-- VAGH 2027: paid registration (ticket + paper pack)
-- Registrations are written ONLY by edge functions (service role). Clients can read their own row.

-- ── Staff (organisers). Not writable by any client. ──
create table if not exists public.sioa_staff (
  user_id uuid primary key references auth.users(id) on delete cascade,
  note text,
  created_at timestamptz not null default now()
);
alter table public.sioa_staff enable row level security;
-- no policies: invisible to clients

create or replace function public.is_sioa_staff()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.sioa_staff where user_id = auth.uid());
$$;
revoke all on function public.is_sioa_staff() from public;
grant execute on function public.is_sioa_staff() to authenticated;

-- ── Config (single row, public read) ──
create table if not exists public.vagh2027_config (
  id int primary key default 1 check (id = 1),
  registration_opens_at timestamptz not null,
  registration_closes_at timestamptz,
  competition_starts_at timestamptz not null,
  updated_at timestamptz not null default now()
);
alter table public.vagh2027_config enable row level security;
create policy "Public can read vagh2027 config" on public.vagh2027_config for select using (true);
insert into public.vagh2027_config (id, registration_opens_at, registration_closes_at, competition_starts_at)
values (1, '2026-11-25 00:00:00+05:30', null, '2027-06-20 00:00:00+05:30')
on conflict (id) do nothing;

-- ── Pricing (public read). amount_minor = paise for INR, cents for USD ──
create table if not exists public.vagh2027_pricing (
  residence text not null check (residence in ('india','abroad')),
  plan text not null check (plan in ('single','combo')),
  currency text not null check (currency in ('INR','USD')),
  amount_minor int not null check (amount_minor > 0),
  includes_paper boolean not null,
  primary key (residence, plan)
);
alter table public.vagh2027_pricing enable row level security;
create policy "Public can read vagh2027 pricing" on public.vagh2027_pricing for select using (true);
insert into public.vagh2027_pricing values
  ('india',  'single', 'INR', 29900, true),   -- ₹299, 1 pack (20 × 25 cm double tissue)
  ('india',  'combo',  'INR', 54900, true),   -- PLACEHOLDER ₹549, 2 packs
  ('abroad', 'single', 'USD',   500, false),  -- $5, ticket only
  ('abroad', 'combo',  'USD',   900, false)   -- PLACEHOLDER $9, ticket only
on conflict (residence, plan) do nothing;

-- ── Registrations ──
create sequence if not exists public.vagh2027_ticket_seq start 1;

create table if not exists public.vagh2027_registrations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null unique references auth.users(id) on delete restrict,
  status text not null default 'pending' check (status in ('pending','paid','failed','refunded','cancelled')),
  ticket_number int unique,
  ticket_code text unique,

  full_name text not null,
  artist_name text,
  email text not null,
  phone text not null,
  age int check (age is null or (age between 5 and 120)),
  instagram text,

  categories text[] not null check (
    array_length(categories, 1) between 1 and 2
    and categories <@ array['folding','designing']::text[]
  ),
  plan text not null check (plan in ('single','combo')),
  residence text not null check (residence in ('india','abroad')),
  country text not null,
  origin_basis text not null check (origin_basis in ('indian_resident','indian_citizen_abroad','oci','pio')),
  origin_declared boolean not null check (origin_declared),

  address_line1 text,
  address_line2 text,
  city text,
  state text,
  pincode text,
  constraint india_needs_address check (
    residence <> 'india' or (address_line1 is not null and city is not null and state is not null and pincode ~ '^[1-9][0-9]{5}$')
  ),

  currency text not null,
  amount_minor int not null,
  razorpay_order_id text unique,
  razorpay_payment_id text unique,
  paid_at timestamptz,

  paper_packs int not null default 0,
  shipping_status text not null default 'not_applicable'
    check (shipping_status in ('not_applicable','to_pack','packed','shipped','delivered','returned')),
  courier text,
  tracking_number text,
  shipped_at timestamptz,
  staff_notes text,

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists vagh2027_reg_status_idx on public.vagh2027_registrations(status);

alter table public.vagh2027_registrations enable row level security;
create policy "Users read own vagh2027 registration" on public.vagh2027_registrations
  for select using (auth.uid() = user_id);
create policy "Staff read all vagh2027 registrations" on public.vagh2027_registrations
  for select using (public.is_sioa_staff());
-- no insert/update/delete policies for clients: edge functions use the service role.

create or replace function public.vagh2027_touch() returns trigger language plpgsql set search_path = public as $$
begin new.updated_at := now(); return new; end $$;
drop trigger if exists vagh2027_touch on public.vagh2027_registrations;
create trigger vagh2027_touch before update on public.vagh2027_registrations
  for each row execute function public.vagh2027_touch();

-- Idempotent: mark an order paid and assign a ticket. Called by edge functions only.
create or replace function public.vagh2027_mark_paid(p_order_id text, p_payment_id text, p_amount_minor int, p_currency text)
returns public.vagh2027_registrations
language plpgsql security definer set search_path = public as $$
declare r public.vagh2027_registrations;
begin
  select * into r from public.vagh2027_registrations where razorpay_order_id = p_order_id for update;
  if not found then raise exception 'order not found'; end if;
  if r.status = 'paid' then return r; end if;
  if r.amount_minor <> p_amount_minor or r.currency <> p_currency then
    raise exception 'amount mismatch';
  end if;
  update public.vagh2027_registrations set
    status = 'paid',
    razorpay_payment_id = p_payment_id,
    paid_at = now(),
    ticket_number = nextval('public.vagh2027_ticket_seq'),
    ticket_code = 'VAGH27-' || lpad(currval('public.vagh2027_ticket_seq')::text, 4, '0'),
    paper_packs = case when residence = 'india' then array_length(categories, 1) else 0 end,
    shipping_status = case when residence = 'india' then 'to_pack' else 'not_applicable' end
  where id = r.id
  returning * into r;
  return r;
end $$;
revoke all on function public.vagh2027_mark_paid(text, text, int, text) from public, anon, authenticated;

-- Staff: update shipping info
create or replace function public.vagh2027_staff_update_shipping(
  p_id uuid, p_shipping_status text, p_courier text, p_tracking text, p_notes text)
returns public.vagh2027_registrations
language plpgsql security definer set search_path = public as $$
declare r public.vagh2027_registrations;
begin
  if not public.is_sioa_staff() then raise exception 'not allowed'; end if;
  update public.vagh2027_registrations set
    shipping_status = p_shipping_status,
    courier = nullif(trim(p_courier), ''),
    tracking_number = nullif(trim(p_tracking), ''),
    staff_notes = nullif(trim(p_notes), ''),
    shipped_at = case when p_shipping_status = 'shipped' and shipped_at is null then now() else shipped_at end
  where id = p_id and status = 'paid'
  returning * into r;
  if not found then raise exception 'registration not found or unpaid'; end if;
  return r;
end $$;
revoke all on function public.vagh2027_staff_update_shipping(uuid, text, text, text, text) from public, anon;
grant execute on function public.vagh2027_staff_update_shipping(uuid, text, text, text, text) to authenticated;
grant execute on function public.vagh2027_mark_paid(text, text, int, text) to service_role;
