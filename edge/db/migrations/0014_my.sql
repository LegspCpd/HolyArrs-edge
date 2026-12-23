-- What a person follows and what they have watched are rows of their own, not
-- fields on the title: the same title can be followed by one person and not
-- another, and a title that leaves the Library takes its rows with it.

create table if not exists follows (
	user_id bigint not null references users (id) on delete cascade,
	title_id bigint not null references titles (id) on delete cascade,
	created_at timestamptz not null default now(),
	primary key (user_id, title_id)
);

create index if not exists follows_title on follows (title_id);

create table if not exists watched (
	user_id bigint not null references users (id) on delete cascade,
	title_id bigint not null references titles (id) on delete cascade,
	watched_at timestamptz not null default now(),
	primary key (user_id, title_id)
);

create index if not exists watched_title on watched (title_id);

-- Which Alerts a person wants. A kind with no row here counts as on, so a new
-- kind reaches everyone without a backfill. `on` is a keyword and stays quoted.
create table if not exists alerts_prefs (
	user_id bigint not null references users (id) on delete cascade,
	kind text not null,
	"on" boolean not null default true,
	primary key (user_id, kind)
);
