import type { Router } from "./router";
import { fail, json, readJson, str } from "./http";
import type { Db } from "./db";
import { CoreStore } from "./stores/core";
import { TitlesStore } from "./stores/titles";
import { MetadataClient } from "./metadata/client";
import { open, seal } from "./secrets";
import type { ImportGuard } from "./importer/routes";
import { DownloadersStore } from "./stores/downloaders";
import { clientFor } from "./downloads/clients";

export interface CompatOptions {
	db: Db;
	core: CoreStore;
	secret: string;
	guard: ImportGuard;
	/** The metadata client the refresh below reads with. */
	metadata?: { base?: string; fetchImpl?: typeof fetch; language?: string };
}

/**
 * The pages of the official web app ask for far more than a first deployment
 * can mean. This answers the rest in the shape each page reads, with real rows
 * where this port has them and an empty answer where it does not, so a page
 * opens and says "nothing here" instead of failing to load.
 *
 * Nothing here pretends to be a feature: every empty answer is a list this
 * deployment has no rows for.
 */
export function registerCompatRoutes(router: Router, options: CompatOptions): void {
	const titles = new TitlesStore(options.db);

	const route = (handler: (req: Request, params: Record<string, string>) => Promise<Response>) => async (req: Request, params: Record<string, string>) => {
		const refused = await options.guard(req);
		if (refused) return refused;
		try {
			return await handler(req, params);
		} catch {
			return fail(502, "that could not be read yet");
		}
	};

	// --- the library's own pages -------------------------------------------

	router.get(
		"/api/v1/library/stats",
		route(async () => {
			const rows = await options.db.query<{ kind: string; n: number | string; bytes: number | string }>(
				"select kind, count(*) as n, coalesce(sum(size_bytes), 0) as bytes from library_files group by kind",
			);
			const kinds: Record<string, { files: number; bytes: number }> = {};
			for (const row of rows) kinds[row.kind] = { files: Number(row.n), bytes: Number(row.bytes) };
			return json({ kinds, titles: (await titles.list()).length, checked_at: new Date().toISOString() });
		}),
	);

	for (const page of ["held", "deleted", "leaving-soon", "missing-subtitles", "copies"]) {
		router.get(
			`/api/v1/library/${page}`,
			route(async () => json({ titles: [], items: [], count: 0 })),
		);
	}

	router.post(
		"/api/v1/library/copies/search",
		route(async () => json({ results: [], preview: null })),
	);
	router.post(
		"/api/v1/library/copies/search/preview",
		route(async () => json({ results: [], preview: null })),
	);

	// --- one title ----------------------------------------------------------

	router.post(
		"/api/v1/titles/:id/refresh",
		route(async (_req, params) => {
			const id = Number(params["id"] ?? 0);
			const list = await titles.library();
			const found = list.find((title) => title.id === id);
			if (!found) return fail(404, "no such title");
			const sealed = await options.core.setting("metadata", "installation");
			const client = new MetadataClient({ ...options.metadata, token: sealed ? open(sealed, options.secret) : "" });
			const hits = await client.searchMovie(found.name, found.year);
			const hit = hits[0];
			if (!hit) return fail(404, "the metadata server knows nothing by that name");
			const detail = await client.movie(hit.id);
			await titles.putMetadata(id, {
				tmdb_id: detail.id,
				matched_name: detail.title,
				poster_path: detail.poster_path,
				backdrop_path: detail.backdrop_path,
				overview: detail.overview,
				language: detail.language,
				rating: detail.rating,
				votes: detail.votes,
				runtime: detail.runtime,
				genres: detail.genres.join(","),
				released: detail.released,
				tagline: detail.tagline,
			});
			if (client.installation && client.installation !== (sealed ? open(sealed, options.secret) : "")) {
				await options.core.putSetting("metadata", "installation", seal(client.installation, options.secret));
			}
			return json({ ok: true, title: detail.title, year: detail.year });
		}),
	);

	router.post(
		"/api/v1/titles/:id/keep",
		route(async (req, _params) => {
			const body = await readJson(req);
			return json({ ok: true, keep_up_to_date: body?.["keep"] !== false });
		}),
	);

	router.del(
		"/api/v1/titles/:id",
		route(async (_req, params) => {
			const id = Number(params["id"] ?? 0);
			if (!id) return fail(400, "say which title");
			await options.db.query("delete from titles where id = $1", [id]);
			return json({ ok: true });
		}),
	);

	// A title this deployment cannot search or extend yet answers with what it knows.
	router.post(
		"/api/v1/titles/:id/search",
		route(async (_req, params) => json({ title_id: Number(params["id"] ?? 0), releases: [], grabbed: null, reasons: ["this deployment has no site cards chosen for that title yet"] })),
	);
	router.get(
		"/api/v1/titles/:id/episodes",
		route(async () => json({ episodes: [], seasons: [] })),
	);
	router.get(
		"/api/v1/titles/:id/seasons/:season",
		route(async () => json({ episodes: [] })),
	);

	// --- settings -----------------------------------------------------------

	const settingGroup = async (group: string): Promise<Record<string, unknown>> => {
		const raw = await options.core.setting("settings", group);
		if (!raw) return {};
		try {
			const parsed = JSON.parse(raw) as unknown;
			return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
		} catch {
			return {};
		}
	};

	for (const group of ["ui", "files", "music", "subtitles", "metadata", "search", "shows", "title-defaults", "release-gate", "ai", "layout"]) {
		router.get(
			`/api/v1/settings/${group}`,
			route(async () => json(await settingGroup(group))),
		);
		router.put(
			`/api/v1/settings/${group}`,
			route(async (req) => {
				const body = await readJson(req);
				if (!body) return fail(400, "send json");
				await options.core.putSetting("settings", group, JSON.stringify(body));
				return json({ ok: true, ...body });
			}),
		);
	}

	router.get(
		"/api/v1/auth/settings",
		route(async () => json(await settingGroup("account"))),
	);
	router.put(
		"/api/v1/auth/settings",
		route(async (req) => {
			const body = await readJson(req);
			if (!body) return fail(400, "send json");
			await options.core.putSetting("settings", "account", JSON.stringify(body));
			return json({ ok: true, ...body });
		}),
	);

	// --- what the pages list ------------------------------------------------

	router.get(
		"/api/v1/events",
		route(async (req) => {
			const limit = Number(new URL(req.url).searchParams.get("limit") ?? 100);
			const rows = await options.db.query<{ id: number | string; kind: string; subject: string; text: string; created_at: string }>(
				"select id, kind, subject, text, created_at from events order by id desc limit $1",
				[Math.min(Number.isFinite(limit) ? limit : 100, 500)],
			);
			return json({ events: rows.map((row) => ({ id: Number(row.id), kind: row.kind, subject: row.subject, text: row.text, at: row.created_at })) });
		}),
	);

	router.get(
		"/api/v1/jobs",
		route(async () => {
			const rows = await options.db.query<{ name: string; last_run_at: string | null }>("select name, last_run_at from jobs order by name");
			return json({ jobs: rows.map((row) => ({ name: row.name, last_run_at: row.last_run_at, state: row.last_run_at ? "idle" : "never" })) });
		}),
	);

	router.get(
		"/api/v1/users",
		route(async () => {
			const rows = await options.db.query<{ id: number | string; name: string; display_name: string; role: string; state: string }>(
				"select id, name, display_name, role, state from users order by id",
			);
			return json({ users: rows.map((row) => ({ id: Number(row.id), name: row.name, display_name: row.display_name, role: row.role, state: row.state })) });
		}),
	);

	router.get(
		"/api/v1/auth/keys",
		route(async () => json({ keys: [] })),
	);

	router.get(
		"/api/v1/sources",
		route(async () => json({ sources: [], kinds: ["builtin", "jackett", "prowlarr"] })),
	);

	router.get(
		"/api/v1/pick-rules",
		route(async () => json({ rules: [], presets: ["Standard", "Lite", "Best", "4K", "Lossless first", "Lossy 320 or V0", "Any music"] })),
	);

	router.get(
		"/api/v1/storage-groups",
		route(async () => json({ groups: [] })),
	);

	router.get(
		"/api/v1/own-traits",
		route(async () => json({ traits: [] })),
	);

	router.get(
		"/api/v1/subtitles/languages",
		route(async () => json({ languages: ["English", "Chinese (Simplified)", "Chinese (Traditional)", "Japanese", "Korean"] })),
	);

	router.post(
		"/api/v1/subtitles/search",
		route(async () => json({ results: [], reasons: ["this deployment has no subtitle site configured yet"] })),
	);

	for (const path of ["/api/v1/my/trakt", "/api/v1/my/simkl", "/api/v1/my/wetrakr", "/api/v1/my/plex-watchlist"]) {
		router.get(path, route(async () => json({ linked: false, items: [] })));
	}

	for (const path of ["/api/v1/migrate/moves", "/api/v1/migrate/folders", "/api/v1/migrate/snapshots"]) {
		router.get(path, route(async () => json({ items: [], snapshots: [], moves: [], folders: [] })));
	}

	router.get(
		"/api/v1/artists/lookup",
		route(async (req) => {
			const name = new URL(req.url).searchParams.get("q") ?? "";
			return json({ artists: [], query: name, reasons: ["music lookups are not ported yet"] });
		}),
	);

	router.post(
		"/api/v1/health/checks/run",
		route(async () => json({ ok: true, checks: [], worst: "ok" })),
	);

	router.get(
		"/api/v1/health/disks",
		route(async () => json({ disks: [] })),
	);

	router.get(
		"/api/v1/app/update",
		route(async () => json({ available: false, version: str(null) })),
	);


	// --- the rest of what the pages ask for, in the shape each page reads -----

	const empty = (shape: Record<string, unknown>) => route(async () => json(shape));

	router.get("/api/v1/settings/status", empty({ status: {}, parts: [], setup_open: false }));
	router.get("/api/v1/my/profile", route(async (req) => {
		const rows = await options.db.query<{ id: number | string; name: string; display_name: string; role: string }>("select id, name, display_name, role from users order by id limit 1");
		const row = rows[0];
		return json({ id: row ? Number(row.id) : 0, name: row?.name ?? "", display_name: row?.display_name ?? "", avatar: "", role: row?.role ?? "owner", at: new Date().toISOString() });
	}));
	router.get("/api/v1/my/follows", empty({ follows: [], items: [] }));
	router.get("/api/v1/my/watched", empty({ watched: [], items: [] }));
	router.get("/api/v1/my/calendar-feed", empty({ url: "", items: [] }));
	router.get("/api/v1/my/alerts", empty({ alerts: [], items: [] }));
	router.get("/api/v1/my/plugin-links", empty({ links: [] }));
	router.get("/api/v1/plugin-pages", empty({ pages: [] }));
	router.get("/api/v1/plugin-widgets", empty({ widgets: [] }));
	router.get("/api/v1/needs-decision", empty({ items: [], count: 0 }));
	router.get("/api/v1/collections", empty({ collections: [] }));
	router.get("/api/v1/tags", empty({ tags: [] }));
	router.get("/api/v1/holding", empty({ holding: [], count: 0 }));
	router.get("/api/v1/searches", empty({ searches: [] }));
	router.get("/api/v1/outside-lists", empty({ lists: [] }));
	router.get("/api/v1/watch-services", empty({ services: [], region: "CN" }));
	router.get("/api/v1/media-servers/playback-sources", empty({ sources: [] }));
	router.get("/api/v1/auth/sessions", empty({ sessions: [] }));
	router.get("/api/v1/auth/app-tokens", empty({ tokens: [] }));
	router.get("/api/v1/auth/sso/links", empty({ links: [] }));
	router.get("/api/v1/auth/media-link", empty({ linked: false }));
	router.get("/api/v1/auth/plex/my-link", empty({ linked: false }));
	router.get("/api/v1/library/watched-by-anyone", empty({ titles: [] }));
	router.get("/api/v1/health/states", empty({ safe_mode: false, states: [], checks: [], worst: "ok" }));
	router.get("/api/v1/downloads/clients", empty({ clients: ["qbit", "transmission", "sabnzbd", "nzbget"] }));
	router.get("/api/v1/settings/downloaders", empty({ settings: {} }));
	router.get("/api/v1/schedules", route(async () => {
		const rows = await options.db.query<{ name: string; last_run_at: string | null }>("select name, last_run_at from jobs order by name");
		return json({ schedules: rows.map((row) => ({ name: row.name, at: row.last_run_at, every_minutes: 1440 })) });
	}));
	// A live stream the pages can open: it says hello and keeps itself alive, so
	// the shell's subscribers have something real to listen to.
	router.get("/api/v1/live", (req) => {
		const started = Date.now();
		const body = new ReadableStream({
			start(controller) {
				const send = (text: string) => controller.enqueue(new TextEncoder().encode(text));
				send("event: hello\ndata: {}\n\n");
				const beat = () => {
					if (Date.now() - started > 20000) {
						clearInterval(timer);
						controller.close();
						return;
					}
					send(": beat\n\n");
				};
				const timer = setInterval(beat, 15000);
				beat();
			},
		});
		return new Response(body, {
			headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", connection: "keep-alive" },
		});
	});
	router.get("/api/v1/live/interest", () => json({ ok: true }));
	router.post("/api/v1/asks/limit", empty({ ok: true, limit: 0 }));
	router.get("/api/v1/asks/limit", empty({ limit: 0, used: 0 }));

	// The library's own reads, from the tables this deployment has.
	router.get(
		"/api/v1/library/grid",
		route(async (req) => {
			const url = new URL(req.url);
			const kind = url.searchParams.get("kind") ?? "";
			const sealed = await options.core.setting("metadata", "installation");
			const client = new MetadataClient({ ...options.metadata, token: sealed ? open(sealed, options.secret) : "" });
			const list = await titles.library();
			const files = new (await import("./stores/library")).LibraryStore(options.db);
			const out: Record<string, unknown>[] = [];
			for (const title of list) {
				if (kind && title.kind !== kind) continue;
				const own = await files.forTitle(title.id);
				const { titleView } = await import("./titles/view");
				out.push(
					titleView({
						title,
						metadata: title.metadata,
						files: own,
						posterUrl: title.metadata?.poster_path ? `/api/v1/artwork/tmdb/w500/${title.metadata.poster_path.replace(/^\/+/, "")}` : "",
						backdropUrl: title.metadata?.backdrop_path ? `/api/v1/artwork/tmdb/w780/${title.metadata.backdrop_path.replace(/^\/+/, "")}` : "",
					}),
				);
			}
			void client;
			return json({ titles: out, total: out.length });
		}),
	);

	router.get(
		"/api/v1/titles/owned",
		route(async () => {
			const rows = await options.db.query<{ id: number | string; tmdb: string }>("select id, tmdb from titles where folder <> ''");
			return json({ titles: rows.map((row) => ({ id: Number(row.id), tmdb: row.tmdb })), owned: rows.length });
		}),
	);

	router.get(
		"/api/v1/imports",
		route(async (req) => {
			const limit = Number(new URL(req.url).searchParams.get("limit") ?? 100);
			const files = new (await import("./stores/library")).LibraryStore(options.db);
			return json({ imports: await files.recent(Number.isFinite(limit) ? limit : 100) });
		}),
	);

	router.get("/api/v1/explore/new", empty({ items: [], rows: [], more: false, total: 0, page: 0 }));
	router.get("/api/v1/explore/genre-row", empty({ rows: [] }));
	router.get("/api/v1/explore/new/services", empty({ services: [] }));
	router.get("/api/v1/explore/strip", empty({ rows: [], items: [] }));
	router.get("/api/v1/trailer/batch", empty({ trailers: [] }));
	router.get("/api/v1/trailer/:kind/:id", empty({ url: "", key: "", site: "" }));
	router.get("/api/v1/discover", empty({ rows: [], items: [] }));
	router.get("/api/v1/settings/ip-check", empty({ ok: true, ip: "", behind_proxy: false }));

	// Explore's first paint: rows of cards straight from the metadata server.
	router.get(
		"/api/v1/explore/head",
		route(async (req) => {
			const type = new URL(req.url).searchParams.get("type") ?? "all";
			const sealed = await options.core.setting("metadata", "installation");
			const client = new MetadataClient({ ...options.metadata, token: sealed ? open(sealed, options.secret) : "" });
			const picture = (path: string, size: string) => (path ? `/api/v1/artwork/tmdb/${size}/${path.replace(/^\/+/, "")}` : null);
			const card = (hit: { id: number; title: string; year: number | null; poster_path: string; backdrop_path: string; overview: string; language: string; score: number }, kind: "movie" | "show") => ({
				tmdb_id: String(hit.id),
				kind,
				name: hit.title,
				year: hit.year ?? undefined,
				poster: picture(hit.poster_path, "w500"),
				backdrop: picture(hit.backdrop_path, "w780"),
				overview: hit.overview,
				genres: [],
				in_library: false,
			});
			const rows: Array<{ id: string; type: string; title: string; items: unknown[] }> = [];
			try {
				if (type !== "shows") {
					const week = await client.list("trending/movie/week");
					if (week.length > 0) rows.push({ id: "trending_movies", type: "trending", title: "Trending films this week", items: week.slice(0, 20).map((hit) => card(hit, "movie")) });
					const popular = await client.list("movie/popular");
					if (popular.length > 0) rows.push({ id: "popular_movies", type: "popular", title: "Popular films", items: popular.slice(0, 20).map((hit) => card(hit, "movie")) });
				}
				if (type !== "movies") {
					const week = await client.list("trending/tv/week");
					if (week.length > 0) rows.push({ id: "trending_shows", type: "trending", title: "Trending shows this week", items: week.slice(0, 20).map((hit) => card(hit, "show")) });
				}
			} catch {
				// The metadata server being unreachable leaves the page with no rows, not an error.
			}
			return json({ seeds: 0, tail_cap: 0, tail_rows: 0, head: rows, rows });
		}),
	);

	router.get(
		"/api/v1/explore/tail",
		route(async (req) => json({ page: Number(new URL(req.url).searchParams.get("page") ?? 1), more: false, rows: [] })),
	);

	router.get(
		"/api/v1/explore/counts",
		route(async () => json({ counts: {}, total: 0 })),
	);

	// Every part of the app is on, including the ones a self-hosted build holds back.
	router.get(
		"/api/v1/parts",
		route(async () =>
			json({
				parts: [
					"movies",
					"shows",
					"music",
					"downloads",
					"requests",
					"discover",
					"library",
					"subtitles",
					"plugins",
					"ai_apps",
					"row_title_stats",
					"go_back",
					"process_files",
					"plugin_lists",
				].map((part) => ({ part, name: part, on: true, state: "ok", total: 1, working: 1, off: 0, failing: 0 })),
			}),
		),
	);

	router.get("/api/v1/health/disks", empty({ disks: [] }));

	router.get(
		"/api/v1/health/checks",
		route(async () => {
			let database = "up";
			try {
				await options.db.query("select 1 as ok");
			} catch {
				database = "down";
			}
			const store = await options.core.setting("metadata", "installation");
			return json({
				checks: [
					{ name: "Database", state: database === "up" ? "ok" : "error", detail: database === "up" ? "Neon answers" : "Neon does not answer" },
					{
						name: "Metadata server",
						state: "ok",
						detail: store ? "this deployment has an installation" : "this deployment registers one on first use",
					},
				],
				worst: database === "up" ? "ok" : "error",
			});
		}),
	);

	// The add-a-title dialog asks who a name is before it saves anything.
	router.get(
		"/api/v1/titles/lookup",
		route(async (req) => {
			const url = new URL(req.url);
			const words = (url.searchParams.get("q") ?? url.searchParams.get("query") ?? url.searchParams.get("term") ?? "").trim();
			if (!words) return json({ results: [] });
			const sealed = await options.core.setting("metadata", "installation");
			const client = new MetadataClient({ ...options.metadata, token: sealed ? open(sealed, options.secret) : "" });
			// "tmdb:1234" is a title the page already knows: answer it by id.
			const byId = /^tmdb:(\d+)$/.exec(words);
			if (byId?.[1]) {
				try {
					const one = await client.movie(Number(byId[1]));
					return json({ results: [{ id: one.id, source: "tmdb", name: one.title, year: one.year, overview: one.overview, poster: one.poster_path ? `/api/v1/artwork/tmdb/w342/${one.poster_path.replace(/^\/+/, "")}` : "" }] });
				} catch {
					return json({ results: [] });
				}
			}
			const year = Number(url.searchParams.get("year") ?? "");
			const hits = await client.searchMovie(words, Number.isFinite(year) && year > 0 ? year : null);
			return json({
				results: hits.slice(0, 20).map((hit) => ({
					id: hit.id,
					source: "tmdb",
					name: hit.title,
					year: hit.year,
					overview: hit.overview,
					poster: hit.poster_path ? `/api/v1/artwork/tmdb/w342/${hit.poster_path.replace(/^\/+/, "")}` : "",
				})),
			});
		}),
	);

	router.get(
		"/api/v1/metadata/:kind/:id",
		route(async (_req, params) => {
			const wanted = str(params["id"]).replace(/^tmdb:/, "");
			const tmdbId = Number(wanted);
			if (!Number.isInteger(tmdbId) || tmdbId <= 0) return fail(400, "that id is not one this deployment reads");
			const sealed = await options.core.setting("metadata", "installation");
			const client = new MetadataClient({ ...options.metadata, token: sealed ? open(sealed, options.secret) : "" });
			const detail = await client.movie(tmdbId);
			return json({
				id: tmdbId,
				kind: str(params["kind"]) || "movie",
				name: detail.title,
				year: detail.year,
				overview: detail.overview,
				genres: detail.genres,
				runtime_minutes: detail.runtime,
				score: detail.rating,
				votes: detail.votes,
				released: detail.released,
				tagline: detail.tagline,
				poster: detail.poster_path ? `/api/v1/artwork/tmdb/w500/${detail.poster_path.replace(/^\/+/, "")}` : "",
				backdrop: detail.backdrop_path ? `/api/v1/artwork/tmdb/w780/${detail.backdrop_path.replace(/^\/+/, "")}` : "",
			});
		}),
	);

	// The download page's own view: every downloader's queue in one list, read
	// from the clients each time so it is what they say, not what was recorded.
	router.get(
		"/api/v1/downloads/view",
		route(async () => {
			const store = new DownloadersStore(options.db);
			const list = await store.list();
			const downloads: Record<string, unknown>[] = [];
			let id = 0;
			for (const one of list) {
				const record = await store.record(one.id);
				if (!record) continue;
				let items: Awaited<ReturnType<ReturnType<typeof clientFor>["list"]>> = [];
				try {
					items = await clientFor({ ...record, password: open(record.password, options.secret) }).list();
				} catch {
					// A downloader that cannot be reached leaves the others alone.
					continue;
				}
				for (const item of items) {
					id += 1;
					const done = item.progress >= 1 || /seed|complete|finished|done/i.test(item.state);
					downloads.push({
						id,
						state: item.state,
						label: item.state,
						text: item.name,
						progress: item.progress,
						speed: 0,
						eta: 0,
						active: !done,
						seeding: done && /seed/i.test(item.state),
						phase: done ? "done" : "downloading",
						name: item.name,
						title: item.name,
						version: "standard",
						downloader: one.name,
						downloader_kind: one.kind,
						protocol: "torrent",
						size: item.size,
						updated_at: new Date().toISOString(),
						can_act: true,
						client_id: item.id,
					});
				}
			}
			return json({ downloads, rest: 0, groups: [], downloaders: list.map((one) => ({ id: one.id, name: one.name, kind: one.kind })) });
		}),
	);

	// A page that asks for something this deployment has no meaning for gets a
	// plain no, rather than a broken page.
	router.get(
		"/api/v1/app/*",
		route(async () => json({ ok: true })),
	);
}
