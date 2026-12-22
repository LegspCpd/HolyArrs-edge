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
| `sources` | Indexers, Jackett/Prowlarr bridge, release search | 11 built-in site cards bundled; card-driven search is **straight** (fetch + readers); the bridge is **straight** | next |
| `mediafiles` | titles, items, quality rules, naming, data packs | plain SQL + rules, no disk | **straight**, biggest single piece |
| `downloads` | qBittorrent/Transmission/SABnzbd/NZBGet clients, queue, path maps, tags | client HTTP APIs and the queue are **straight**; path maps and "seen files" lose meaning without a local disk | **straight** for the queue, **rework** for path maps |
| `importer` | unpack, tag, match, place a finished file | needs to read and write the media files, and to run `7z`/`rar` | **blocked** without a companion host |
| `library` | library folders, adopting, renaming on disk | same as `importer` | **blocked** without a companion host |
| `subtitles` | subtitle languages, sites, matching, saving | searching is **straight**; saving into the library folder is **blocked** | partly |
| `mediaservers` | tell Plex/Jellyfin/Emby to look again | HTTP | **straight** |
| `alerts` | Discord/Telegram/Pushover/webhooks | HTTP | **straight** |
| `metadata` | the metadata server client, ratings, trailers | HTTP | **straight** |
| `discover` | Explore, Popular, Search, People, Calendar, title pages | reads the database through the modules above; heavy read caching moves to Blob | **straight** |
| `suggest` | picking and ordering rows and shelves | pure functions over SQL | **straight** |
| `requests` | asks, approvals, outside lists, reports | SQL + HTTP | **straight** |
| `movies`, `shows`, `music` | the three libraries' logic | SQL + HTTP | **straight** |
| `arrapi` | the Sonarr/Radarr-style API | stateless HTTP | **straight** |
| `backups` | zipped config folder backups | becomes Postgres dumps plus a Blob namespace | **rework** |
| `storage` | what the config folder holds, limits, clearing | becomes Blob and OpenList inventory | **rework** |
| `health` | health checks, the doctor, the support bundle | checks are **straight**; the bundle collects Blob objects instead of files | partly |
| `migrate` | importing from Sonarr/Radarr/Lidarr | reads another app's API only | **straight** |
| `updates` | signed update list for the app binary | there is no binary to update; the platform deploys the code | dropped |
| `setup` | the first-run wizard | the wizard's steps become env checks and the setup API | **straight** |
| `ai` | AI app connections (held back) | HTTP | **straight** |
| `jobs` | the job queue and its loops | `schedules` for daily work, `/api/cron/tick` for maintenance, and a tick piggybacked on API traffic for the rest; a companion cron (GitHub Actions `schedule` or the OpenList host) for minute-level polling | **rework** |

## The two things an edge platform cannot host

**1. Files on the owner's disk (`importer`, `library`, `subtitles` writes, unpack).** The app's job is to rename, unpack and place media files that a Downloader wrote to disk. EdgeOne has no access to that disk, and no `7z`/`unrar`. Three ways out, and the port needs one chosen:

- a small **companion agent** (Go binary, one container, or even the existing plugin mechanism on a Linux box) that does the file work and calls the API back;
- **OpenList as the library**: files live in an OpenList-Worker bucket, so renaming and moving become OpenList API calls, and unpacking streams through the 120 s function with `/tmp`;
- **downloads-only mode**: the app manages sources, requests and downloaders, and another tool does import.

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
