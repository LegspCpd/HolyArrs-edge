-- One owner row: two setup calls racing at a cold start elect one, and the
-- other insert fails here instead of making a second owner. Its own file, so a
-- database that already applied 0001 still gets the index.
create unique index if not exists users_single_owner on users (role) where role = 'owner';
