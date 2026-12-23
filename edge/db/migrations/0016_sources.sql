-- The Jackett and Prowlarr a person runs, which HolyArrs searches beside the
-- built-in site cards. A card is built into the deployment and has no row
-- here, so `kind` says which of the three a row is and a stored row is always
-- a bridge.
create table if not exists sources (
	id bigserial primary key,
	kind text not null,
	name text not null,
	url text not null,
	api_key text not null default '',
	category text not null default '',
	enabled boolean not null default true,
	last_test_at timestamptz,
	last_test_version text not null default '',
	last_test_error text not null default '',
	added_at timestamptz not null default now(),
	constraint sources_kind check (kind in ('builtin', 'jackett', 'prowlarr'))
);

-- One Jackett on one address is one source, however often the form is sent.
create unique index if not exists sources_kind_url on sources (kind, url);
