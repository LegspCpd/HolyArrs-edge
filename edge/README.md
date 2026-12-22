# HolyArrs on EdgeOne Makers (edge build)

The official SvelteKit web app, unchanged, plus an API that runs as an EdgeOne Makers Cloud Function on top of Neon Postgres and OpenList storage. No local disk, no SQLite, no long-lived process.

```
Cloudflare-style edge  ┌──────────────────────────────┐
   browser  ──────────►│ app/frontend/dist (static)   │  the official UI
                       ├──────────────────────────────┤
                       │ cloud-functions/api/         │  one catch-all function
                       │   [[default]].js             │  ← bundled from edge/src
                       └───────────┬──────────────────┘
                                   │  HTTPS
                    ┌──────────────┴──────────────┐
                    ▼                             ▼
          Neon Postgres (external)      EdgeOne Blob / OpenList-Worker
          users, library, events        posters, subtitles, packs, backups
```

## What is where

| Path | Holds |
|---|---|
| `edge/src/app.ts` | the whole API: routes, auth, add-on reads, the cron tick |
| `edge/src/router.ts` | a Web-Request router (no framework) |
| `edge/src/db.ts` | the Neon SQL-over-HTTP wrapper, the migration runner, a stub for tests |
| `edge/src/auth.ts` | scrypt password hashes, session secrets, the password and name rules |
| `edge/src/catalogs.ts` | the plugin, theme, language and site-card lists built into the deployment |
| `edge/assets/addons/*.json` | those lists, decoded from the signed catalogs |
| `edge/assets/themes/*.json` | the five official themes |
| `edge/db/migrations/*.sql` | Postgres schema, applied on the first request and by any migration run |
| `edge/scripts/build.mjs` | builds the web app, then bundles the function |
| `edge/src/entry.ts` | the platform entry: `onRequest`, reading the project's environment |
| `edgeone.json` | build command, output directory, function limits, cron |

`cloud-functions/api/[[default]].js` is generated and git-ignored: `edge/scripts/build.mjs` writes it, and EdgeOne builds with that same command.

## Environment

Set these on the EdgeOne project (Project settings → Environment variables):

| Variable | Needed | What it does |
|---|---|---|
| `DATABASE_URL` | yes | Neon pooled connection string (`postgresql://…?sslmode=require`). The driver speaks SQL over HTTPS, so no pool is held. |
| `SESSION_SECRET` | yes | Signs session rows and cookies; 32+ random characters. Changing it signs everyone out. |
| `APP_VERSION` | no | Shown by `/api/v1/meta`; defaults to `0.0.0-edge`. |
| `OPENLIST_URL` | for the library | Base address of the OpenList-Worker deployment that holds the files, such as `https://ol.example.com`. |
| `OPENLIST_TOKEN` | one of these | A token made in OpenList. Without it the port signs in itself with `OPENLIST_USERNAME` and `OPENLIST_PASSWORD`. |
| `STORAGE_ROOT` | no | The folder inside that drive that belongs to HolyArrs; default `holyarrs`. |
| `STORAGE_DRIVER` | no | `openlist` or `blob`; picked automatically when only one of them is configured. |
| `BLOB_STORE` | for Blob | The EdgeOne Blob namespace, default `holyarrs`. |
| `INSECURE_COOKIES` | no | `1` only for plain-http testing; cookies are `Secure` otherwise. |

## The store

Local disk is gone, so everything that used to be a file under the config folder
is an object now, behind one interface (`edge/src/storage/types.ts`):

- **`OpenListStorage`** talks to an [OpenList-Worker](https://github.com/openlistteam/openlist-worker)
  deployment over the OpenList HTTP API (`/api/fs/list`, `/api/fs/get`,
  `/api/fs/put`, `/api/fs/move`, `/api/fs/rename`, `/api/fs/remove`). That is the
  bucket: 78 drivers, from S3-compatible stores to cloud drives, so a library can
  live in the owner's own drive or object store.
- **`BlobStorage`** uses EdgeOne Blob for the things that belong to the deployment
  itself: artwork, caches, backups of the database.

Both sit behind `Storage`, so nothing else in the port knows which one is in use.
The owner-only endpoints are:

| Route | Does |
|---|---|
| `GET /api/v1/storage` | which driver and root are in use |
| `GET /api/v1/storage/list?path=` | the objects in a folder, with sizes |
| `GET /api/v1/storage/stat?path=` | one object |
| `POST /api/v1/storage/upload?path=&name=` | raw body upload, or `multipart/form-data` with a `file` field |
| `GET /api/v1/storage/file?path=` | streams the object back, `Range` included |
| `DELETE /api/v1/storage/file?path=` | removes it |
| `POST /api/v1/storage/move` | `{ "from": "...", "to": "..." }`, move or rename |
| `POST /api/v1/storage/mkdir` | makes a folder |

A drive that is down answers 502 with OpenList's own message; it never takes the
rest of the API down, because the store is built once and the routes catch its
errors.

## Deploy

1. In the EdgeOne console (China site), create a Makers project from this GitHub repository, framework **Other**, branch `main`.
2. The build settings come from `edgeone.json`; the console only needs the env vars above.
3. Push to the deploy branch; EdgeOne runs `npm install`, `node edge/scripts/build.mjs` and publishes `app/frontend/dist` with the function beside it.

`.github/workflows/edge-ci.yml` runs the parts that need no account: migrations are generated, TypeScript types, the function bundle, the unit tests, and the official web build. Nothing in this port is built or tested on the contributor's machine.

## Checks that run in CI

```sh
node edge/scripts/gen-migrations.mjs --check   # committed migrations match the .sql files
npx tsc -p edge/tsconfig.json                  # types
node edge/scripts/build.mjs --skip-web          # one self-contained function file
node --test edge/test/*.test.mjs                # unit and route tests, no database needed
```

## Where the port stands

Phase 0 is in this commit: the deployable shell, the Postgres foundation, sessions and the first owner, the four add-on catalogs, and the cron hook. See [the port map](docs/port-map.md) for every module of the original app and what happens to it, including the two that cannot run on an edge platform without a companion host.

## Notes the port keeps

- Paths and JSON fields stay byte for byte what the official UI already calls; that is why the web app builds untouched.
- Stored names stay: the tables keep the app's own names where the port has them (`users`, `sessions`, `settings`, `events`, `jobs`), and new ones are added, never renamed.
- Comments say why; no issue numbers, no dates.
