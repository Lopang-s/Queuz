-- Run once in Supabase: SQL Editor > New query > paste everything > Run
-- (If you ran an older version of this file, delete the old tables first: drop table messages, tickets, services, businesses cascade;)
create table businesses (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  slug text not null unique check (slug ~ '^[a-z0-9-]{2,40}$'),   -- used in the QR link: /?b=slug
  staff_pin text not null,
  -- true: the system sends WhatsApp/SMS itself. false (test-run mode): staff tap WhatsApp/Call links, no messaging account needed
  auto_messages boolean not null default true,
  -- who sends SMS: platform = we send and pay (and bill them), own = their own SMS gateway (they pay), none = WhatsApp only
  sms_mode text not null default 'platform' check (sms_mode in ('platform','own','none')),
  sms_gateway_url text, sms_gateway_headers jsonb, sms_gateway_body text,
  created_at timestamptz not null default now()
);
create table services (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses(id),
  name text not null,
  avg_service_sec int not null default 600
);
create table tickets (
  id uuid primary key default gen_random_uuid(),
  service_id uuid not null references services(id),
  queue_date date not null default ((now() at time zone 'Africa/Gaborone')::date),
  number int not null,
  name text not null,
  phone text,
  channel text not null default 'none' check (channel in ('whatsapp','sms','none')),
  status text not null default 'waiting' check (status in ('waiting','called','done','skipped')),
  created_at timestamptz not null default now(),
  called_at timestamptz, done_at timestamptz,
  alerted boolean not null default false,
  notify_sent_at timestamptz, notify_sid text, notify_body text,
  notify_read boolean not null default false,
  notify_failed boolean not null default false,
  sms_fallback_sent boolean not null default false,
  unique (service_id, queue_date, number)
);
-- One row per message sent: your billing record. paid_by says whose account paid for it.
create table messages (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses(id),
  ticket_id uuid,
  channel text not null check (channel in ('whatsapp','sms')),
  paid_by text not null check (paid_by in ('platform','business')),
  ok boolean not null,
  created_at timestamptz not null default now()
);
-- Lock the tables: only our server (secret key) can read or write them.
alter table businesses enable row level security;
alter table services enable row level security;
alter table tickets enable row level security;
alter table messages enable row level security;

create or replace function join_queue(p_service uuid, p_name text, p_phone text, p_channel text)
returns tickets language plpgsql as $$
declare n int; t tickets; d date := (now() at time zone 'Africa/Gaborone')::date;
begin
  perform pg_advisory_xact_lock(hashtext(p_service::text));
  select coalesce(max(number),0)+1 into n from tickets where service_id = p_service and queue_date = d;
  insert into tickets(service_id, queue_date, number, name, phone, channel)
  values (p_service, d, n, p_name, p_phone, p_channel) returning * into t;
  return t;
end $$;

-- Tiny, fast status lookup for the patient page (keeps data use very low)
create or replace function ticket_status(p_ticket uuid) returns json language plpgsql stable as $$
declare t tickets; s services; b businesses; ahead int; srv int; avg_sec numeric; n int;
        d date := (now() at time zone 'Africa/Gaborone')::date;
begin
  select * into t from tickets where id = p_ticket;
  if not found then return null; end if;
  if t.queue_date <> d then return json_build_object('status','expired'); end if;
  select * into s from services where id = t.service_id;
  select * into b from businesses where id = s.business_id;
  select count(*) into ahead from tickets where service_id = t.service_id and queue_date = d and status = 'waiting' and number < t.number;
  select number into srv from tickets where service_id = t.service_id and queue_date = d and status = 'called' order by number desc limit 1;
  select avg(extract(epoch from (done_at - called_at))), count(*) into avg_sec, n
    from (select done_at, called_at from tickets where service_id = t.service_id and queue_date = d and status = 'done' and called_at is not null order by done_at desc limit 10) x;
  if n < 3 or avg_sec is null then avg_sec := s.avg_service_sec; end if;
  return json_build_object('number', t.number, 'name', t.name, 'status', t.status, 'service', s.name, 'business', b.name,
    'now_serving', srv, 'ahead', ahead,
    'eta_min', case when t.status = 'waiting' then greatest(1, round((ahead + case when srv is null then 0 else 1 end) * avg_sec / 60)) else 0 end);
end $$;

-- Deletes old tickets (90 days) to keep the database small. Message records stay for billing (14 months).
create or replace function cleanup_old() returns int language plpgsql as $$
declare n int;
begin
  delete from tickets where created_at < now() - interval '90 days';
  get diagnostics n = row_count;
  delete from messages where created_at < now() - interval '14 months';
  return n;
end $$;

-- Usage and pilot numbers for the admin page, counted inside the database
create or replace function admin_usage() returns json language sql stable as $$
  with m as (select (date_trunc('month', now() at time zone 'Africa/Gaborone') at time zone 'Africa/Gaborone') as start)
  select coalesce(json_agg(r), '[]'::json) from (
    select b.id as business_id,
      (select count(*) from messages x, m where x.business_id = b.id and x.ok and x.channel = 'whatsapp' and x.created_at >= m.start) as whatsapp,
      (select count(*) from messages x, m where x.business_id = b.id and x.ok and x.channel = 'sms' and x.paid_by = 'platform' and x.created_at >= m.start) as sms_we_pay,
      (select count(*) from messages x, m where x.business_id = b.id and x.ok and x.channel = 'sms' and x.paid_by = 'business' and x.created_at >= m.start) as sms_they_pay,
      (select count(*) from tickets t join services v on v.id = t.service_id, m where v.business_id = b.id and t.status = 'done' and t.created_at >= m.start) as served,
      (select count(*) from tickets t join services v on v.id = t.service_id where v.business_id = b.id and t.status = 'done' and t.created_at >= now() - interval '14 days') as served14,
      (select count(*) from tickets t join services v on v.id = t.service_id where v.business_id = b.id and t.status = 'skipped' and t.created_at >= now() - interval '14 days') as skipped14,
      (select round(avg(extract(epoch from (t.called_at - t.created_at)) / 60)) from tickets t join services v on v.id = t.service_id where v.business_id = b.id and t.called_at is not null and t.created_at >= now() - interval '14 days') as avg_wait
    from businesses b) r $$;

-- A demo business to practise with (staff PIN 1234, manual messages). Delete it before going live.
with b as (insert into businesses(name, slug, staff_pin, auto_messages) values ('Demo Clinic','demo','1234', false) returning id)
insert into services(business_id, name) select id, unnest(array['General queue','Pharmacy']) from b;
