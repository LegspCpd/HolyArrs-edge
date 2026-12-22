create table if not exists users (
	id bigserial primary key,
	name text not null,
	name_lower text not null unique,
	display_name text not null default '',
	password_hash text not null default '',
	role text not null default 'user',
	state text not null default 'active',
	created_at timestamptz not null default now(),
	updated_at timestamptz not null default now()
);

-- The owner is one row: two setup calls racing at a cold start elect one, and
-- the other insert fails here instead of making a second owner.
create unique index if not exists users_single_owner on users (role) where role = 'owner';

create table if not exists sessions (
	id text primary key,
	user_id bigint not null references users (id) on delete cascade,
	secret text not null,
	user_agent text not null default '',
	ip text not null default '',
	created_at timestamptz not null default now(),
	last_seen_at timestamptz not null default now(),
	expires_at timestamptz not null
);

create index if not exists sessions_user_id on sessions (user_id);
create index if not exists sessions_expires_at on sessions (expires_at);

create table if not exists settings (
	group_name text not null,
	key text not null,
	value text not null default '',
	updated_at timestamptz not null default now(),
	primary key (group_name, key)
);

create table if not exists events (
	id bigserial primary key,
	kind text not null,
	subject text not null default '',
	text text not null default '',
	data jsonb not null default '{}'::jsonb,
	created_at timestamptz not null default now()
);

create index if not exists events_created_at on events (created_at desc);
create index if not exists events_kind on events (kind, created_at desc);

create table if not exists jobs (
	name text primary key,
	last_run_at timestamptz,
	next_run_at timestamptz,
	last_error text not null default '',
	updated_at timestamptz not null default now()
);
