-- Identity Pass stores only public WebAuthn credentials and short-lived challenges.
-- All reads/writes happen server-side with the Scoutly app's service key.
create table if not exists public.identity_pass_credentials (
  credential_id text primary key,
  firebase_uid text not null references public.app_users(firebase_uid) on delete cascade,
  public_key text not null,
  counter bigint not null default 0,
  transports text[] not null default '{}',
  device_type text,
  backed_up boolean not null default false,
  label text not null default 'Este dispositivo',
  last_ip_hash text,
  last_user_agent_hash text,
  created_at timestamptz not null default now(),
  last_used_at timestamptz
);

create index if not exists identity_pass_credentials_firebase_uid_idx
  on public.identity_pass_credentials(firebase_uid);

create table if not exists public.identity_pass_challenges (
  challenge text primary key,
  firebase_uid text references public.app_users(firebase_uid) on delete cascade,
  purpose text not null check (purpose in ('registration', 'authentication')),
  source_ip_hash text not null,
  source_user_agent_hash text not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create index if not exists identity_pass_challenges_expires_at_idx
  on public.identity_pass_challenges(expires_at);

create table if not exists public.identity_pass_attempts (
  id bigint generated always as identity primary key,
  source_ip_hash text not null,
  created_at timestamptz not null default now()
);

create index if not exists identity_pass_attempts_ip_created_at_idx
  on public.identity_pass_attempts(source_ip_hash, created_at desc);

alter table public.identity_pass_credentials enable row level security;
alter table public.identity_pass_challenges enable row level security;
alter table public.identity_pass_attempts enable row level security;

revoke all on table public.identity_pass_credentials from anon, authenticated;
revoke all on table public.identity_pass_challenges from anon, authenticated;
revoke all on table public.identity_pass_attempts from anon, authenticated;

grant all on table public.identity_pass_credentials to service_role;
grant all on table public.identity_pass_challenges to service_role;
grant all on table public.identity_pass_attempts to service_role;
grant usage, select on sequence public.identity_pass_attempts_id_seq to service_role;
