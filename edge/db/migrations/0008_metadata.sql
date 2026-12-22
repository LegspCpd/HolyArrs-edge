create table if not exists title_metadata (
	title_id bigint primary key references titles (id) on delete cascade,
	tmdb_id bigint not null,
	matched_name text not null default '',
	poster_path text not null default '',
	backdrop_path text not null default '',
	overview text not null default '',
	language text not null default '',
	rating real,
	votes bigint not null default 0,
	runtime int,
	genres text not null default '',
	released text not null default '',
	tagline text not null default '',
	fetched_at timestamptz not null default now()
);

create index if not exists title_metadata_tmdb on title_metadata (tmdb_id);

-- Where a title was found in the store, so a scan can find the same title again.
alter table titles add column if not exists folder text not null default '';
alter table titles add column if not exists source text not null default '';
