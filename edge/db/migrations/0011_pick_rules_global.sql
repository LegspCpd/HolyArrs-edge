-- The rules a title is picked with live in pick_rules (0004), one row per
-- title. The same table also holds the sets a person makes for the whole
-- library: those rows carry no title_id and are named, typed and versioned.
alter table pick_rules add column if not exists name text;
alter table pick_rules add column if not exists kinds jsonb not null default '[]'::jsonb;
alter table pick_rules add column if not exists revision int not null default 1;

-- Two sets of the same name would be indistinguishable in every chooser.
create unique index if not exists pick_rules_global_name on pick_rules (lower(name)) where title_id is null and name is not null;
