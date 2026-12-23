-- Keys and invite links for the management screens. A key is kept as its
-- sha256 and a short prefix, so a row read from this table cannot be used to
-- sign in: the key itself is shown once, when it is made.
create table if not exists api_keys (
	id bigserial primary key,
	user_id bigint not null references users (id) on delete cascade,
	name text not null,
	prefix text not null default '',
	hash text not null,
	created_at timestamptz not null default now(),
	last_used_at timestamptz
);

create unique index if not exists api_keys_hash on api_keys (hash);
create index if not exists api_keys_user_id on api_keys (user_id);

-- An invite link lets one person make an account. `id` is the sha256 of the
-- token in the link, so the list names a link without holding anything that
-- can be used to join through it.
create table if not exists invites (
	id text primary key,
	role text not null default 'member',
	note text not null default '',
	created_by bigint references users (id) on delete set null,
	created_at timestamptz not null default now(),
	expires_at timestamptz,
	used_at timestamptz,
	used_by bigint references users (id) on delete set null,
	constraint invites_role check (role in ('admin', 'member'))
);

create index if not exists invites_created_at on invites (created_at desc);
