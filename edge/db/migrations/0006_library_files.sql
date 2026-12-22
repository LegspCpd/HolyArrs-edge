create table if not exists library_files (
	id bigserial primary key,
	title_id bigint references titles (id) on delete cascade,
	kind text not null default 'movie',
	path text not null,
	size_bytes bigint not null default 0,
	step text not null default '',
	download_id bigint references downloads (id) on delete set null,
	imported_at timestamptz not null default now(),
	moved_from text not null default ''
);

create unique index if not exists library_files_path on library_files (path);
create index if not exists library_files_title on library_files (title_id, imported_at desc);
