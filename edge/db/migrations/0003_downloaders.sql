create table if not exists downloaders (
	id bigserial primary key,
	kind text not null,
	name text not null,
	url text not null,
	username text not null default '',
	password text not null default '',
	category text not null default '',
	last_test_at timestamptz,
	last_test_version text not null default '',
	last_test_error text not null default '',
	created_at timestamptz not null default now(),
	updated_at timestamptz not null default now()
);

create unique index if not exists downloaders_name on downloaders (lower(name));

create table if not exists downloads (
	id bigserial primary key,
	downloader_id bigint not null references downloaders (id) on delete cascade,
	client_id text not null default '',
	title text not null,
	link text not null default '',
	category text not null default '',
	state text not null default 'queued',
	size_bytes bigint not null default 0,
	grabbed_at timestamptz not null default now(),
	updated_at timestamptz not null default now()
);

create index if not exists downloads_downloader on downloads (downloader_id, grabbed_at desc);
create unique index if not exists downloads_client_id on downloads (downloader_id, client_id) where client_id <> '';
