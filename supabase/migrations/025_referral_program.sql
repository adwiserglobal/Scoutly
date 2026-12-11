-- Scoutly referral program
-- Referral rewards: 20% off first invoice, 50 credits once on first paid conversion,
-- and 30% of each successfully paid subscription invoice for at most 3 billing cycles.
create extension if not exists pgcrypto;

create table if not exists public.referral_profiles (
  user_uid text primary key references public.app_users(firebase_uid) on delete cascade,
  referral_code text not null unique,
  created_at timestamptz not null default now()
);

create table if not exists public.referral_attributions (
  id uuid primary key default gen_random_uuid(),
  referred_user_uid text not null unique references public.app_users(firebase_uid) on delete cascade,
  referrer_user_uid text not null references public.app_users(firebase_uid) on delete cascade,
  referral_code text not null,
  status text not null default 'pending' check (status in ('pending','converted','cancelled','ineligible')),
  first_paid_at timestamptz,
  stripe_customer_id text,
  stripe_subscription_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint referral_no_self_referral check (referred_user_uid <> referrer_user_uid)
);
create index if not exists referral_attributions_referrer_idx
  on public.referral_attributions(referrer_user_uid, created_at desc);

create table if not exists public.referral_commissions (
  id uuid primary key default gen_random_uuid(),
  attribution_id uuid not null references public.referral_attributions(id) on delete cascade,
  referrer_user_uid text not null references public.app_users(firebase_uid) on delete cascade,
  referred_user_uid text not null references public.app_users(firebase_uid) on delete cascade,
  stripe_invoice_id text not null unique,
  stripe_subscription_id text not null,
  billing_cycle smallint not null check (billing_cycle between 1 and 3),
  currency text not null default 'brl',
  invoice_paid_amount bigint not null check (invoice_paid_amount >= 0),
  commission_amount bigint not null check (commission_amount >= 0),
  status text not null default 'pending' check (status in ('pending','approved','paid','reversed')),
  paid_at timestamptz,
  created_at timestamptz not null default now(),
  unique(attribution_id, billing_cycle)
);
create index if not exists referral_commissions_referrer_idx
  on public.referral_commissions(referrer_user_uid, status, created_at desc);

alter table public.referral_profiles enable row level security;
alter table public.referral_attributions enable row level security;
alter table public.referral_commissions enable row level security;
-- Deliberately no client policies: all writes and privileged reads use the server service key.

notify pgrst, 'reload schema';
