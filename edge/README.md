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
| `CRON_SECRET` | no | When set, `/api/cron/tick` needs `x-cron-secret: <value>`. Set it once a scheduled task exists. |
| `APP_VERSION` | no | Shown by `/api/v1/meta`; defaults to `0.0.0-edge`. |
| `OPENLIST_URL`, `OPENLIST_TOKEN` | later | The OpenList-Worker instance that holds library files (see the port map). |
| `INSECURE_COOKIES` | no | `1` only for plain-http testing; cookies are `Secure` otherwise. |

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
node --test edge/test/                          # unit and route tests, no database needed
```

## Where the port stands

Phase 0 is in this commit: the deployable shell, the Postgres foundation, sessions and the first owner, the four add-on catalogs, and the cron hook. See [the port map](docs/port-map.md) for every module of the original app and what happens to it, including the two that cannot run on an edge platform without a companion host.

## Notes the port keeps

- Paths and JSON fields stay byte for byte what the official UI already calls; that is why the web app builds untouched.
- Stored names stay: the tables keep the app's own names where the port has them (`users`, `sessions`, `settings`, `events`, `jobs`), and new ones are added, never renamed.
- Comments say why; no issue numbers, no dates.
