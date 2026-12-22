create table if not exists asks (
	id bigserial primary key,
	title_id bigint references titles (id) on delete set null,
	kind text not null default 'movie',
	name text not null,
	year int,
	imdb text not null default '',
	state text not null default 'asked',
	asked_by bigint references users (id) on delete set null,
	decided_by bigint references users (id) on delete set null,
	note text not null default '',
	created_at timestamptz not null default now(),
	decided_at timestamptz
);

create index if not exists asks_state on asks (state, created_at desc);
create index if not exists asks_asked_by on asks (asked_by, created_at desc);
