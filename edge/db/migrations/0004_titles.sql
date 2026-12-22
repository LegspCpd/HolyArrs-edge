create table if not exists titles (
	id bigserial primary key,
	kind text not null,
	name text not null,
	year int,
	imdb text not null default '',
	tmdb text not null default '',
	tvdb text not null default '',
	added_at timestamptz not null default now(),
	updated_at timestamptz not null default now()
);

create unique index if not exists titles_imdb on titles (imdb) where imdb <> '';
create index if not exists titles_name on titles (lower(name), year);

-- The rules a title is picked with; the body is one PickRulesBody.
create table if not exists pick_rules (
	id bigserial primary key,
	title_id bigint unique references titles (id) on delete cascade,
	preset text not null default 'Standard',
	is_preset boolean not null default true,
	body jsonb not null,
	updated_at timestamptz not null default now()
);
