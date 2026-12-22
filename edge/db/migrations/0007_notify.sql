create table if not exists media_servers (
	id bigserial primary key,
	kind text not null,
	name text not null,
	url text not null,
	token text not null default '',
	sections text not null default '',
	last_test_at timestamptz,
	last_test_version text not null default '',
	last_test_error text not null default '',
	created_at timestamptz not null default now()
);

create unique index if not exists media_servers_name on media_servers (lower(name));

create table if not exists alert_channels (
	id bigserial primary key,
	kind text not null,
	name text not null,
	url text not null default '',
	token text not null default '',
	target text not null default '',
	enabled boolean not null default true,
	last_sent_at timestamptz,
	last_error text not null default '',
	created_at timestamptz not null default now()
);

create unique index if not exists alert_channels_name on alert_channels (lower(name));
