# Where the edge build stands

One page for what exists today, so nobody has to read the diff to find out.

## The pieces

| Area | File | What it does |
|---|---|---|
| Accounts | `src/app.ts`, `src/auth.ts`, `src/stores/accounts.ts` | first owner, sign-in, sign-out, sessions (`holyarrs_session`), scrypt passwords, one owner enforced by a unique index |
| Add-ons | `src/catalogs.ts`, `src/assets/` | the published plugin, theme, language and site-card lists, built into the deployment |
| Store | `src/storage/` | OpenList-Worker over its `/api/fs/*` API, EdgeOne Blob behind the same `Storage` interface, owner-only routes |
| Site search | `src/sources/` | card format, slot filling, JSON and RSS readers, the app's value rules, search with pacing and a public-address guard |
| Quality | `src/mediafiles/rules.ts`, `src/mediafiles/releasename.ts` | the ladder, the seven presets, refusal and scoring; a release name's source, size, traits and step |
| Downloaders | `src/downloads/` | qBittorrent, Transmission, SABnzbd, NZBGet; sealed passwords; queue rows |
| Grab | `src/grab.ts`, `src/titles/routes.ts` | search → refuse/score → best → downloader → `downloads` row |
| Asks | `src/requests/routes.ts`, `src/stores/asks.ts` | asked → approved → available, or turned down; only the owner decides |
| Import | `src/importer/`, `src/mediafiles/naming.ts` | plan the move of a finished download into the library, then do it inside the store |
| Metadata | `src/metadata/client.ts`, `src/library/` | the drive's folders are read as titles (name and year), matched on the metadata server, and kept with poster, rating and description; pictures are proxied so the installation token stays server-side |

## Endpoints

```
GET  /healthz  /ping  /readyz  /api/v1/meta

GET  /api/v1/auth/state          POST /api/v1/auth/setup
POST /api/v1/auth/login          POST /api/v1/auth/logout
GET  /api/v1/auth/me
GET  /api/v1/health              GET  /api/v1/metadata/health
GET  /api/v1/my/theme            PUT  /api/v1/my/theme

GET  /api/v1/plugins             GET  /api/v1/languages
GET  /api/v1/my/themes           GET  /api/v1/public/themes/:id
GET  /api/v1/addons/indexers

GET  /api/v1/storage             GET  /api/v1/storage/list
GET  /api/v1/storage/stat        POST /api/v1/storage/upload
GET  /api/v1/storage/file        DELETE /api/v1/storage/file
POST /api/v1/storage/move        POST /api/v1/storage/mkdir

GET  /api/v1/sources/cards       GET  /api/v1/sources/cards/:id
POST /api/v1/sources/search      POST /api/v1/sources/preview

GET  /api/v1/downloaders         POST /api/v1/downloaders
PUT  /api/v1/downloaders/:id     DELETE /api/v1/downloaders/:id
POST /api/v1/downloaders/:id/test
GET  /api/v1/downloaders/:id/items
POST /api/v1/downloaders/:id/items
POST /api/v1/downloaders/:id/items/:item/pause|resume
DELETE /api/v1/downloaders/:id/items/:item

GET  /api/v1/titles              POST /api/v1/titles
POST /api/v1/grab

GET  /api/v1/requests            POST /api/v1/requests
POST /api/v1/requests/:id/approve|decline|available
DELETE /api/v1/requests/:id

POST /api/v1/imports/plan        POST /api/v1/imports/apply
GET  /api/v1/library/files

POST /api/v1/library/scan        GET  /api/v1/library
GET  /api/v1/artwork/tmdb/:size/:file
GET  /api/v1/library/search      POST /api/v1/library/:id/match

POST /api/cron/tick
```

## Tables

`users`, `sessions`, `settings`, `events`, `jobs` (0001), `users_single_owner` (0002), `downloaders`, `downloads` (0003), `titles`, `pick_rules` (0004), `asks` (0005), `library_files` (0006). Every migration is written to be applied again safely.

## Environment

`DATABASE_URL` and `SESSION_SECRET` are required. The store is `OPENLIST_URL` + (`OPENLIST_TOKEN` or `OPENLIST_USERNAME`/`OPENLIST_PASSWORD`) or `BLOB_STORE`. `STORAGE_ROOT`, `STORAGE_DRIVER`, `APP_VERSION`, `INSECURE_COOKIES` are optional.

## Not done yet

- Browsing: `metadata`, `discover`, `suggest`, and the title pages that read them. This is the largest remaining block.
- `subtitles`, `mediaservers`, `alerts`: straight HTTP ports.
- Unpacking an archive, and the upload path from a downloader's own disk into the store.
- The exact point scale of the app's judge, and the rest of the release-name reader (episodes, groups, languages).
- HTML site cards.
- The plugin binary sandbox: the catalog and approval are portable, running a Linux binary is not.

## Checks

`node edge/scripts/gen-migrations.mjs --check`, `npx tsc -p edge/tsconfig.json`, `node edge/scripts/build.mjs --skip-web`, `node --test edge/test/*.test.mjs`, `npm --prefix app/frontend run build`. All of them run in `.github/workflows/edge-ci.yml`; none of them has ever been run on a contributor's machine.
