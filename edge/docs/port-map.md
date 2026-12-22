# Port map: the server app → EdgeOne Makers

Every module of the original Go app, what it does, and what it becomes here. Status is one of:

- **done** — in this deployment already.
- **straight** — an HTTP-and-SQL module: same behaviour, written against Postgres and `fetch`.
- **rework** — needs a new mechanism because the platform has no local disk, no long process, or no sub-second scheduler.
- **blocked** — cannot work on an edge platform without a companion program on the owner's own machine.

## The platform facts this map is built on

| Fact | Consequence |
|---|---|
| Cloud Functions run Node.js 20.x, one request per invocation, max 120 s | No long-lived loop, no in-memory state between two requests that can be relied on |
| `schedules` in `edgeone.json`: 5-field cron, smallest supported gap is a day | Polling every few minutes needs another trigger (see **jobs**) |
| No persistent filesystem; `includeFiles` only copies build output | Anything the Go app did with disk has to move to Blob/OpenList or a companion host |
| Edge Functions block UDP and listening sockets; Cloud Functions may open outbound TCP/HTTPS | Torrent and usenet clients are still reached over HTTP APIs; a BitTorrent peer loop is not possible |
| `@edgeone/pages-blob` gives namespaces, keys, list, delete and presigned uploads | Object storage is a first-class API, not a mounted folder |

## Modules

| Module | Original job | Here | Status |
|---|---|---|---|
| `core` | database, settings, secrets, jobs, outbound HTTP, webserver | `edge/src/{db,http,router,app}.ts`; Postgres migrations; one router | done (foundation) |
| `accounts` | users, sessions, sign-in, invites, SSO, API keys, kid limits | scrypt hashes, HMAC-marked session rows, `holyarrs_session` cookie, setup + login + me + state | done (password path); invites, SSO, Plex/Jellyfin sign-in, 2FA and API keys are **straight**, next |
| `plugins` | signed list, manifest checks, install, sandbox, hooks | the catalog is built in and served at `/api/v1/plugins`; approval flow is **straight**; the **binary sandbox is blocked** (see below) | partly |
| `accounts/themes` | built-in and own themes, the server default | five official themes bundled, `/api/v1/my/themes` and `/api/v1/public/themes/:id` | partly (read side); own-theme saving and the default theme are **straight** |
| `plugins/languages` | signed language packs | the published list is built in and served at `/api/v1/languages` | partly; packs themselves are **rework** (serve them from Blob, no signature chain) |
| `sources` | Indexers, Jackett/Prowlarr bridge, release search | 11 built-in site cards bundled; `edge/src/sources` ports the card format, slot filling, the JSON and RSS readers, the value rules (size, count, date, hash, IMDb) and the search with pacing and timeout. The Jackett/Prowlarr bridge is next | partly (card search works, bridge pending); HTML cards are not ported |
| `mediafiles` | titles, items, quality rules, naming, data packs | `edge/src/mediafiles/rules.ts` ports the ladder (film and music), the seven shipped presets, equal steps, allowed steps, stops-at, refusal (never, must-have, blocked groups, size bands) and ordering. Titles, items, naming and data packs are still to come; the exact point scale of the original judge is not compared against this one yet | partly |
| `downloads` | qBittorrent/Transmission/SABnzbd/NZBGet clients, queue, path maps, tags | `edge/src/downloads`: the four clients (qBittorrent's cookie sign-in, Transmission's 409 session handshake, SABnzbd's api modes, NZBGet's JSON-RPC) over one `Client` interface; passwords sealed with AES-256-GCM before they are stored, never returned; `downloaders` and `downloads` rows plus the owner routes. Deluge, rTorrent, aria2 and the built-in direct client are next. Path maps lose their meaning without a local disk | mostly done; path maps and tags left |
| `importer` | unpack, tag, match, place a finished file | `edge/src/importer`: a dry-run plan (the biggest video becomes the release, the subtitles beside it come along, samples and junk stay), then a move inside the store and a `library_files` row. Naming follows the app's shape (`Name (Year)/Name (Year) [Step].ext`, `Show/Season 02/Show - S02E03 - Title.ext`). Unpacking archives is still to come | partly, decision taken: OpenList is the library |
| `library` | library folders, adopting, renaming on disk | folders become OpenList paths under the store root; adopting a folder is `list` plus `stat` | **rework**, decision taken: OpenList is the library |
| `subtitles` | subtitle languages, sites, matching, saving | searching is **straight**; saving writes the subtitle into the OpenList bucket next to its file | **straight** on top of the store |
| `mediaservers` | tell Plex/Jellyfin/Emby to look again | `edge/src/mediaservers`: identity test, Plex section list, and a refresh (a section by key, or every library); the token is sealed at rest and never leaves the server | done (client and routes) |
| `alerts` | Discord/Telegram/Pushover/webhooks | `edge/src/alerts`: the four channels, one message to every channel that is on (or to named ones), per-channel results and the last error kept | done (channels and routes) |
| `metadata` | the metadata server client, ratings, trailers | `edge/src/metadata`: registers an installation (verified against the live service: `POST /metadata/v1/installations` → 201 with a token), reads TMDB-shaped answers at `/metadata/v1/tmdb/...`, and proxies pictures at `/metadata/v1/img/tmdb/<size>/<file>`. Music lookups, trailers and ratings ladders are still to come | partly |
| `discover` | Explore, Popular, Search, People, Calendar, title pages | reads the database through the modules above; heavy read caching moves to Blob | **straight** |
| `suggest` | picking and ordering rows and shelves | pure functions over SQL | **straight** |
| `requests` | asks, approvals, outside lists, reports | `edge/src/requests`: an ask is saved, listed per person (the owner sees every one), and moves through `asked → approved → available` or `turned_down`; the grab an approval leads to is `POST /api/v1/grab`. Outside lists and reports are next | partly |
| `movies`, `shows`, `music` | the three libraries' logic | SQL + HTTP | **straight** |
| `arrapi` | the Sonarr/Radarr-style API | stateless HTTP | **straight** |
| `backups` | zipped config folder backups | becomes Postgres dumps plus a Blob namespace | **rework** |
| `storage` | what the config folder holds, limits, clearing | `edge/src/storage`: an OpenList-Worker bucket for library files and EdgeOne Blob for the deployment's own objects, behind one interface with the owner-only routes in `storage/routes.ts` | done (foundation) |
| `health` | health checks, the doctor, the support bundle | checks are **straight**; the bundle collects Blob objects instead of files | partly |
| `migrate` | importing from Sonarr/Radarr/Lidarr | reads another app's API only | **straight** |
| `updates` | signed update list for the app binary | there is no binary to update; the platform deploys the code | dropped |
| `setup` | the first-run wizard | the wizard's steps become env checks and the setup API | **straight** |
| `ai` | AI app connections (held back) | HTTP | **straight** |
| `jobs` | the job queue and its loops | `schedules` for daily work, `/api/cron/tick` for maintenance, and a tick piggybacked on API traffic for the rest; a companion cron (GitHub Actions `schedule` or the OpenList host) for minute-level polling | **rework** |

## What an edge platform cannot host on its own

**1. Files on the owner's disk (`importer`, `library`, `subtitles` writes, unpack).** The app's job is to rename, unpack and place media files that a Downloader wrote to disk. EdgeOne has no access to that disk, and no `7z`/`unrar`.

**Decided: OpenList is the library.** Files live in an OpenList-Worker bucket, so renaming, moving and copying are `/api/fs/move`, `/api/fs/rename` and `/api/fs/copy`; `list` and `stat` are what adopting a folder means; uploading a subtitle is one `PUT /api/fs/put`. Unpacking is the one piece that still needs compute: an archive streams through the function's `/tmp` with a 120 s budget, and anything larger is handed to an OpenList side task.

What that leaves for a Downloader on the owner's machine is the gap between "finished on disk" and "in the bucket": a small companion uploader, or a Downloader that already writes through an OpenList-mounted path. That is a deployment choice, not a rewrite of this API.

**2. The plugin binary sandbox.** Published plugins are Linux executables run under seccomp with cgroups and a network lock. A Cloud Function cannot start a process. What survives unchanged: the catalog, the permission model, the approval flow, the hooks over HTTP. What must change: a plugin becomes either a **built-in TypeScript module** compiled into the function, or a **remote plugin** (its own deployment) that the function calls — the hook contract already is plain HTTP with a bearer token, so a remote plugin is a small change to how a plugin is started, not to how it talks.

## Order of work

1. Finish `accounts` (invites, 2FA, API keys) and theme writes; wire the setup wizard end to end. — **straight**
2. `mediafiles` + `sources` + `downloads`: the request → search → grab → track path. — **straight**, the largest block
3. `metadata`, `discover`, `suggest`, `movies`, `shows`, `music`: the whole browsing side. — **straight**
4. `requests`, `mediaservers`, `alerts`, `arrapi`, `migrate`, `health`. — **straight**
5. Storage: Blob namespaces for posters and packs, OpenList for library objects; then `backups` and `storage`. — **rework**
6. `jobs`: the tick, then the companion cron. — **rework**
7. The two blocked areas, once the companion/OpenList decision is made.
8. Built-in replacements for the official plugins worth keeping (language packs, music checks, whisper subtitles as an HTTP call), so "plugins work" stays true on the edge.

## The metadata service, as it answers today

Probed from this machine while planning the browse side:

| Address | Answer |
|---|---|
| `GET https://api.holyarrs.com/metadata/v1/readyz` | `200 {"ok":true}` — reachable, needs no token |
| `GET https://api.holyarrs.com/metadata/v1/tmdb…` | `401` — the client registers an installation first (`POST /metadata/v1/installations`) and every later call carries what that gave back |
| `GET https://api.holyarrs.com/metadata/v1/img/…` | `400 invalid_query` without the right query parameters |

So browsing on the edge is not just HTTP: each deployment needs its own
installation, and every poster, title detail, row and trailer call goes through
it. Two shapes are possible and the owner should pick one before that module is
written:

- **register an installation per deployment**, exactly as the server build does, so the edge app shows the same catalogue;
- **point at the owner's own metadata source** through settings, so no install is bound to the deployment.

Until then, `metadata`, `discover` and `suggest` stay unported, and the app shows what it already knows from `library_files` and `titles`.
