-- Collections group titles the way a series does, and tags label them. Both are
-- rows of their own rather than a field on the title, so a tag can exist before
-- anything carries it and a title can sit in more than one collection.

create table if not exists collections (
	id bigserial primary key,
	name text not null unique,
	tmdb_id text,
	sort_name text not null default '',
	created_at timestamptz not null default now()
);

-- What is in a collection. A title that leaves the Library takes its place in
-- each collection with it.
create table if not exists title_collections (
	title_id bigint not null references titles (id) on delete cascade,
	collection_id bigint not null references collections (id) on delete cascade,
	primary key (title_id, collection_id)
);

create index if not exists title_collections_collection on title_collections (collection_id, title_id);

create table if not exists tags (
	id bigserial primary key,
	name text not null unique,
	colour text not null default '',
	created_at timestamptz not null default now()
);

create table if not exists title_tags (
	title_id bigint not null references titles (id) on delete cascade,
	tag_id bigint not null references tags (id) on delete cascade,
	primary key (title_id, tag_id)
);

create index if not exists title_tags_tag on title_tags (tag_id, title_id);
