create table if not exists plugins (
	id bigserial primary key,
	plugin_id text not null,
	version text not null,
	manifest jsonb not null default '{}'::jsonb,
	state text not null default 'installed',
	access jsonb not null default '{}'::jsonb,
	installed_at timestamptz not null default now(),
	updated_at timestamptz not null default now(),
	constraint plugins_state check (state in ('installed', 'approved', 'stopped'))
);

create unique index if not exists plugins_plugin_id on plugins (plugin_id);
