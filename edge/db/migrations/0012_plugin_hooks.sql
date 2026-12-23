-- This deployment starts no plugin program, so a plugin that runs elsewhere
-- asks for work over HTTP. One row here is one token a plugin was given for
-- one hook; the hook is checked on every poll, so a token for `subtitles` is
-- refused on `botcheck`.
create table if not exists plugin_hooks (
	id bigserial primary key,
	plugin_id text not null,
	hook text not null,
	token text not null,
	created_at timestamptz not null default now(),
	last_seen_at timestamptz
);

-- Issuing again for the same plugin and hook replaces the token, which ends
-- the old one the way stopping a plugin does.
create unique index if not exists plugin_hooks_plugin_hook on plugin_hooks (plugin_id, hook);
create unique index if not exists plugin_hooks_token on plugin_hooks (token);

-- One piece of work waiting for a plugin. The owner puts it in; a plugin
-- claims it with its token and answers it. `plugin_id` is empty until a
-- plugin claims the job, unless the owner named the plugin to serve it.
create table if not exists plugin_jobs (
	id bigserial primary key,
	plugin_id text not null default '',
	hook text not null,
	token text not null default '',
	payload jsonb not null default '{}'::jsonb,
	state text not null default 'pending',
	claimed_at timestamptz,
	answered jsonb,
	created_at timestamptz not null default now(),
	constraint plugin_jobs_state check (state in ('pending', 'claimed', 'answered', 'failed'))
);

create index if not exists plugin_jobs_lane on plugin_jobs (hook, state, id);
create index if not exists plugin_jobs_plugin on plugin_jobs (plugin_id, created_at desc);
