import { createHash } from "node:crypto";
import type { Db } from "./db";
import { migrate } from "./db";
import { MIGRATIONS } from "./migrations.generated";
import { AccountsStore, OwnerExists } from "./stores/accounts";
import { CoreStore } from "./stores/core";
import { Router } from "./router";
import { clearCookie, cookieValue, fail, json, readJson, SESSION_COOKIE, setCookie, str, text, type Clock, realClock } from "./http";
import { DEFAULT_MIN_PASSWORD_LENGTH, hashPassword, nameProblem, newSessionToken, passwordProblem, sessionSecret, verifyPassword } from "./auth";
import { catalogCounters, languageCatalog, pluginCatalog, siteCards, themeCatalog, themeFile } from "./catalogs";
import { BUNDLED_LANGUAGES, isBundled, packPath } from "./languages";
import { registerCompatRoutes } from "./compat";
import { registerDownloadActionRoutes } from "./downloads/actions_routes";
import { registerDownloadRoutes } from "./downloads/routes";
import { clientFor } from "./downloads/clients";
import { syncRows } from "./downloads/sync";
import { DownloadersStore } from "./stores/downloaders";
import { registerAlertRoutes } from "./alerts/routes";
import { registerImportRoutes } from "./importer/routes";
import { registerLibraryDerivedRoutes } from "./library/derived";
import { registerLibraryRoutes } from "./library/routes";
import { registerPlaybackRoutes } from "./mediaservers/playback";
import { registerMediaServerRoutes } from "./mediaservers/routes";
import { registerDiscoverRoutes } from "./discover/routes";
import { registerMusicRoutes } from "./music/routes";
import { registerArrApiRoutes } from "./arrapi/routes";
import { registerCollectionRoutes } from "./collections/routes";
import { registerSourceManageRoutes } from "./sources/manage_routes";
import { registerSettingsRoutes } from "./settings/routes";
import { registerSettingsStatusRoutes } from "./settings/status";
import { registerShowRoutes } from "./shows/routes";
import { registerActivityRoutes } from "./activity/routes";
import { registerAdminRoutes } from "./accounts/admin_routes";
import { registerAdoptRoutes } from "./library/adopt_routes";
import { registerHealthRoutes } from "./health/routes";
import { registerBackupRoutes } from "./backups/routes";
import { registerMigrateRoutes } from "./migrate/routes";
import { registerMyRoutes } from "./my/routes";
import { registerTitleExtrasRoutes } from "./titles/extras";
import { registerTitleSearchRoutes } from "./titles/search_routes";
import { registerPickRuleRoutes } from "./mediafiles/pick_rule_routes";
import { registerPluginRoutes } from "./plugins/routes";
import { registerPluginHookRoutes } from "./plugins/hooks";
import { registerRequestRoutes } from "./requests/routes";
import { registerGrabRoutes } from "./titles/routes";
import { registerSourceRoutes } from "./sources/routes";
import { registerStorageRoutes } from "./storage/routes";
import { registerSubtitleRoutes } from "./subtitles/routes";
import { registerSubtitleSearchRoutes } from "./subtitles/search";
import { open, seal } from "./secrets";
import type { Storage } from "./storage/types";

export interface AppOptions {
	db: Db;
	/** Signs session rows. */
	secret: string;
	clock?: Clock;
	version?: string;
	/** Behind an https proxy the cookie is Secure. */
	secureCookies?: boolean;
	/** Where library files, artwork and backups live. Without one the store routes do not exist. */
	storage?: Storage;
	/** Only for tests: the fetch the metadata server is read with. */
	fetchImpl?: typeof fetch;
	/** The key Sonarr- and Radarr-style clients send as X-Api-Key. */
	arrApiKey?: string;
}

export interface Session {
	userId: number;
	sessionId: string;
}

const SESSION_DAYS = 30;
const OWN_THEMES_MAX = 50;

interface UserRow extends Record<string, unknown> {
	id: number | string;
	name: string;
	display_name: string;
	role: string;
	state: string;
}

function userView(row: UserRow) {
	const owner = row.role === "owner" || row.role === "admin";
	// The shell reads every one of these as it signs in; a missing one makes the
	// whole page fail before it draws anything.
	return {
		id: Number(row.id),
		name: row.name,
		display_name: row.display_name,
		role: row.role,
		state: row.state,
		via: "password",
		csrf: "",
		perms: owner ? ["manage_library", "settings", "requests", "downloads"] : ["requests"],
		two_factor: false,
		must_two_factor: false,
		safe_mode: false,
		auth_method: "password",
		local_recent: true,
		outside_recent: false,
		recent_proof: true,
		has_password: true,
		setup_open: false,
		setup_skipped: false,
		avatar: null,
		max_rating: "",
		rating_country: "",
		held: [],
		views: {},
		opens_on: null,
		hands_off: false,
		custom_css: false,
		owner,
	};
}

/**
 * The whole edge API. One function, one router: the official web app talks to
 * the same paths it talks to on the server build, so the UI needs no changes.
 */
export function createApp(options: AppOptions): (req: Request) => Promise<Response> {
	const clock = options.clock ?? realClock;
	const secure = options.secureCookies ?? true;
	const accounts = new AccountsStore(options.db);
	const core = new CoreStore(options.db);
	const router = new Router();

	const sessionFrom = async (req: Request): Promise<Session | null> => {
		const token = cookieValue(req, SESSION_COOKIE);
		if (!token) return null;
		const id = createHash("sha256").update(token).digest("hex");
		const row = await accounts.session(id);
		if (!row) return null;
		if (new Date(row.expires_at).getTime() <= clock().getTime()) return null;
		if (row.secret !== sessionSecret(token, options.secret)) return null;
		return { userId: Number(row.user_id), sessionId: id };
	};

	const startSession = async (req: Request, userId: number): Promise<string> => {
		const token = newSessionToken();
		const id = createHash("sha256").update(token).digest("hex");
		const expires = new Date(clock().getTime() + SESSION_DAYS * 86400_000);
		await accounts.createSession(
			id,
			userId,
			sessionSecret(token, options.secret),
			req.headers.get("user-agent") ?? "",
			req.headers.get("cf-connecting-ip") ?? req.headers.get("x-forwarded-for") ?? "",
			expires,
		);
		return token;
	};

	// --- health -------------------------------------------------------------

	router.get("/healthz", () => json({ ok: true }));
	router.get("/ping", () => text("pong"));
	// The edge router only reaches this function under /api, so the probes live
	// there as well as at the root.
	router.get("/api/healthz", () => json({ ok: true }));
	router.get("/api/ping", () => text("pong"));
	router.get("/api/readyz", async () => {
		try {
			await options.db.query("select 1 as ok");
			return json({ ok: true, database: "up" });
		} catch {
			return json({ ok: false, database: "down" }, 503);
		}
	});
	router.get("/readyz", async () => {
		try {
			await options.db.query("select 1 as ok");
			return json({ ok: true, database: "up" });
		} catch {
			return json({ ok: false, database: "down" }, 503);
		}
	});

	// --- what this build is ------------------------------------------------

	router.get("/api/v1/meta", () =>
		json({
			app: "holyarrs-edge",
			platform: "edgeone",
			version: options.version ?? "0.0.0-edge",
			catalogs: catalogCounters(),
		}),
	);

	// --- sign-in and the first owner ---------------------------------------

	router.get("/api/v1/auth/state", async () => {
		const owner = await accounts.owner();
		const out: Record<string, unknown> = {
			needs_setup: !owner,
			ways: ["password"],
			min_password_length: DEFAULT_MIN_PASSWORD_LENGTH,
			theme: { id: "holyarrs", mode: "system", accent: "", colour_blind: false },
		};
		// The first-run wizard is not on edge yet, so `setup_open` is never set:
		// announcing it makes the sign-in page render a wizard that cannot finish.
		return json(out);
	});

	// What the sign-in and welcome pages ask for before anyone is signed in.
	router.get("/api/v1/public/languages", () => json({ installed: ["en", ...BUNDLED_LANGUAGES] }));
	router.get("/api/v1/public/signin-art", () => json({ art: "", slots: [] }));

	// The first-run wizard. It only records the choices: there is no folder to
	// scan and no downloader to test until the owner adds one.
	router.post("/api/v1/auth/setup/language/:code", async (_req, params) => {
		const code = (params["code"] ?? "").toLowerCase();
		if (!code) return fail(400, "say which language");
		await core.putSetting("accounts", "setup_language", code);
		return json({ ok: true, language: code });
	});

	router.post("/api/v1/auth/setup/done", async (req) => {
		const session = await sessionFrom(req);
		if (!session) return fail(401, "sign in first");
		await core.putSetting("accounts", "first_run_done", "1");
		return json({ ok: true });
	});

	router.get("/api/v1/auth/setup/discover", () => json({ steps: [], done: null }));

	for (const path of [
		"/api/v1/auth/setup/account",
		"/api/v1/auth/setup/hide-card",
		"/api/v1/auth/setup/media-server/:kind",
		"/api/v1/auth/setup/link/:kind",
		"/api/v1/auth/setup/plex/start",
		"/api/v1/auth/setup/plex/finish",
	]) {
		router.on("PUT", path, async () => json({ ok: true }));
		router.on("POST", path, async () => json({ ok: true, linked: false }));
	}

	router.post("/api/v1/auth/setup", async (req) => {
		const body = await readJson(req);
		if (!body) return fail(400, "send json");
		const name = str(body["name"]);
		const password = str(body["password"]);
		const problem = nameProblem(name) || passwordProblem(password);
		if (problem) return fail(400, problem);
		if (await accounts.owner()) return fail(409, "the owner is already set up; sign in instead");
		const display = str(body["display_name"]).slice(0, 64);
		let id: number;
		try {
			id = await accounts.createOwner(name, display, await hashPassword(password));
		} catch (err) {
			if (err instanceof OwnerExists) return fail(409, "the owner is already set up; sign in instead");
			throw err;
		}
		const token = await startSession(req, id);
		await core.event("auth.owner_created", name, "The owner account was made");
		return json({ id, name, display_name: display, role: "owner", state: "active" }, 200, {
			"set-cookie": setCookie(SESSION_COOKIE, token, SESSION_DAYS * 86400, secure),
		});
	});

	router.post("/api/v1/auth/login", async (req) => {
		const body = await readJson(req);
		if (!body) return fail(400, "send json");
		const name = str(body["name"]);
		const password = str(body["password"]);
		if (!name || !password) return fail(401, "wrong name or password");
		const row = await accounts.userForSignIn(name);
		if (!row || !row.password_hash || row.state !== "active") return fail(401, "wrong name or password");
		if (!(await verifyPassword(password, row.password_hash))) return fail(401, "wrong name or password");
		const token = await startSession(req, Number(row.id));
		return json(userView(row), 200, { "set-cookie": setCookie(SESSION_COOKIE, token, SESSION_DAYS * 86400, secure) });
	});

	router.post("/api/v1/auth/logout", async (req) => {
		const session = await sessionFrom(req);
		if (session) await accounts.deleteSession(session.sessionId);
		return json({ ok: true }, 200, { "set-cookie": clearCookie(SESSION_COOKIE, secure) });
	});

	router.get("/api/v1/auth/me", async (req) => {
		const session = await sessionFrom(req);
		if (!session) return fail(401, "sign in first");
		const row = await accounts.userById(session.userId);
		if (!row) return fail(401, "sign in first");
		return json(userView(row));
	});

	// --- what the shell asks for on every page ----------------------------

	const defaultPick = { id: "holyarrs", mode: "system", accent: "", colour_blind: false };

	router.get("/api/v1/health", async () => {
		let ok = true;
		try {
			await options.db.query("select 1 as ok");
		} catch {
			ok = false;
		}
		return json({
			ok,
			version: options.version ?? "0.0.0-edge",
			schema: MIGRATIONS.length,
			uptime_s: Math.round(process.uptime?.() ?? 0),
			write_wait_p95_ms: 0,
			write_wait_samples: 0,
			writes: 0,
			sources: [],
			downloaders: [],
			checks: [],
			parts: [],
			today: { grabbed: 0, imported: 0, failed: 0 },
			live_clients: 0,
		});
	});

	// The metadata service is not ported yet; saying so keeps the page honest
	// instead of showing an empty catalogue as if it were the real one.
	router.get("/api/v1/metadata/health", () => json({ up: false }));

	// The home page in the shape it reads: nothing has arrived, nothing is
	// wanted, and the Library holds what the store has. It is not a stand-in for
	// rows that are simply not built yet.
	router.get("/api/v1/home", async (req) => {
		const session = await sessionFrom(req);
		const row = session ? await accounts.userById(session.userId) : null;
		let titles = 0;
		try {
			const rows = await options.db.query<{ n: number | string }>("select count(*) as n from titles where folder <> ''");
			titles = Number(rows[0]?.n ?? 0);
		} catch {
			titles = 0;
		}
		return json({
			// No rows means "this deployment has none to show": the page draws its own
			// empty state rather than a row of nothing.
			rows: [],
			owner: Boolean(row && (row.role === "owner" || row.role === "admin")),
			kid: false,
			arrived: [],
			new_seasons: [],
			following: [],
			soon: [],
			missing_count: 0,
			ask_progress: {},
			// Today's numbers the board formats; a fresh deployment has grabbed none.
			head: { grabbed: 0, imported: 0, failed: 0 },
			library: {
				movie: { titles, parts: titles, items: titles, on_disk: titles, missing: 0, downloading: 0, size: 0 },
				show: { titles: 0, parts: 0, items: 0, on_disk: 0, missing: 0, downloading: 0, size: 0 },
				artist: { titles: 0, parts: 0, items: 0, on_disk: 0, missing: 0, downloading: 0, size: 0 },
			},
		});
	});

	// No inbox and no live push on an edge deployment yet: both answer in the
	// shape their page reads, with nothing in them, rather than erroring.
	router.get("/api/v1/messages", () => json({ messages: [], unread: 0, waiting: 0, reports_open: 0 }));
	router.post("/api/v1/live/interest", () => json({ ok: true }));

	// The Storage page lists the folders the app lives in. On edge those are the
	// store's own names rather than paths, and there is no free space to report.
	router.get("/api/v1/app/storage", () => {
		const store = options.storage;
		return json({
			app: store ? [{ name: `${store.kind} · ${store.root}`, path: `/${store.root}`, free_bytes: -1, kind: store.kind }] : [],
			library_folders: [],
			save_path: store ? `/${store.root}` : "",
		});
	});

	router.get("/api/v1/my/theme", async (req) => {
		const session = await sessionFrom(req);
		if (!session) return fail(401, "sign in first");
		const saved = await core.setting("accounts", `theme_pick:${session.userId}`);
		const pick = saved ? (JSON.parse(saved) as typeof defaultPick) : defaultPick;
		return json({ pick, default: defaultPick, saved: Boolean(saved) });
	});

	router.put("/api/v1/my/theme", async (req) => {
		const session = await sessionFrom(req);
		if (!session) return fail(401, "sign in first");
		const body = await readJson(req);
		if (!body) return fail(400, "send json");
		const pick = {
			id: str(body["id"]) || defaultPick.id,
			mode: ["light", "dark", "system"].includes(str(body["mode"])) ? str(body["mode"]) : defaultPick.mode,
			accent: /^#[0-9a-f]{6}$/i.test(str(body["accent"])) ? str(body["accent"]) : "",
			colour_blind: body["colour_blind"] === true,
		};
		await core.putSetting("accounts", `theme_pick:${session.userId}`, JSON.stringify(pick));
		return json({ ok: true, pick });
	});

	// --- add-ons, read from the lists built into this deployment -----------



	// Every language this deployment carries is already installed, so nothing is
	// downloaded to show the app in one. The rest are still listed, and can be
	// installed from the signed pack list when someone wants one.
	router.get("/api/v1/languages", () =>
		json({
			languages: [
				{ code: "en", state: "built_in" },
				...BUNDLED_LANGUAGES.map((code) => ({ code, state: "installed", version: options.version ?? "0.0.0-edge", built_in: true })),
				...languageCatalog()
					.filter((entry) => !isBundled(entry.code))
					.map((entry) => ({ code: entry.code, state: "available", version: entry.version, size: entry.size, downloads: entry.downloads })),
			],
			auto_browser: true,
			offline: false,
		}),
	);

	router.post("/api/v1/languages/:code", (_req, params) =>
		isBundled(params["code"] ?? "") ? json({ ok: true, state: "installed" }) : fail(409, "that language is not built into this deployment; pick one of the installed ones"),
	);

	router.del("/api/v1/languages/:code", (_req, params) =>
		isBundled(params["code"] ?? "") ? fail(409, "that language is built into this deployment and cannot be removed") : json({ ok: true }),
	);

	// The pack itself is a static file beside the app, so the browser fetches it
	// from the same origin with no function call behind it.
	router.get("/api/v1/languages/:code/pack", (_req, params) => {
		const code = (params["code"] ?? "").toLowerCase();
		if (!isBundled(code)) return fail(404, "no pack for that language here");
		return new Response(null, { status: 302, headers: { location: packPath(code), "cache-control": "public, max-age=86400" } });
	});

	// The page reads `themes` as a person's own saved themes and `packs` as the
	// read-only looks this deployment brings; a bundled theme belongs in packs.
	router.get("/api/v1/my/themes", () =>
		json({
			themes: [],
			max: OWN_THEMES_MAX,
			packs: themeCatalog().map((entry) => ({ id: entry.id, theme: entry.file })),
		}),
	);

	router.get("/api/v1/public/themes/:id", (_req, params) => {
		const file = themeFile(params["id"] ?? "");
		return file ? json(file) : fail(404, "no such theme");
	});

	router.get("/api/v1/addons/indexers", () => json({ cards: siteCards(), counters: catalogCounters() }));

	// --- site cards and a search through one ------------------------------

	registerSourceRoutes(router, async (req) => {
		const session = await sessionFrom(req);
		return session ? null : fail(401, "sign in first");
	});

	// --- downloaders, their queues, and a grab ----------------------------

	const ownerOnly = async (req: Request): Promise<Response | null> => {
		const session = await sessionFrom(req);
		if (!session) return fail(401, "sign in first");
		const row = await accounts.userById(session.userId);
		return row && (row.role === "owner" || row.role === "admin") ? null : fail(403, "only the owner may do that");
	};
	registerDownloadRoutes(router, options.db, options.secret, ownerOnly);
	registerDownloadActionRoutes(router, { db: options.db, secret: options.secret, guard: ownerOnly, ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) });
	registerGrabRoutes(router, options.db, options.secret, ownerOnly);

	if (options.storage) registerImportRoutes(router, options.db, options.storage, ownerOnly);
	registerMediaServerRoutes(router, options.db, options.secret, ownerOnly);
	registerPlaybackRoutes(router, { db: options.db, secret: options.secret, guard: ownerOnly, ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) });
	if (options.storage) registerSubtitleRoutes(router, options.db, options.storage, ownerOnly);
	// The library's pages read the rows whatever the store is doing; only the
	// scan and the import need one, and they say so plainly when there is none.
	registerLibraryRoutes(router, { db: options.db, ...(options.storage ? { storage: options.storage } : {}), core, secret: options.secret, guard: ownerOnly, metadata: { fetchImpl: options.fetchImpl } });
	registerAlertRoutes(router, options.db, options.secret, ownerOnly);

	const whoOf = async (req: Request) => {
		const session = await sessionFrom(req);
		if (!session) return fail(401, "sign in first");
		const row = await accounts.userById(session.userId);
		if (!row) return fail(401, "sign in first");
		return { userId: session.userId, owner: row.role === "owner" || row.role === "admin" };
	};
	registerMyRoutes(router, options.db, whoOf);
	registerRequestRoutes(router, options.db, async (req) => {
		const session = await sessionFrom(req);
		if (!session) return fail(401, "sign in first");
		const row = await accounts.userById(session.userId);
		if (!row) return fail(401, "sign in first");
		return { userId: session.userId, owner: row.role === "owner" || row.role === "admin" };
	});

	// --- the store (OpenList-Worker or EdgeOne Blob) -----------------------

	if (options.storage) {
		const storage = options.storage;
		registerStorageRoutes(router, storage, async (req) => {
			const session = await sessionFrom(req);
			if (!session) return fail(401, "sign in first");
			const row = await accounts.userById(session.userId);
			if (!row || (row.role !== "owner" && row.role !== "admin")) return fail(403, "only the owner may use the store");
			return null;
		});
	}

	// --- the tick a scheduled task drives ----------------------------------

	/** Reads every downloader once, so the rows follow what the clients say. */
	const syncEveryDownloader = async (): Promise<{ matched: number; changed: number; unreachable: string[] }> => {
		const store = new DownloadersStore(options.db);
		const list = await store.list();
		let matched = 0;
		let changed = 0;
		const unreachable: string[] = [];
		for (const one of list) {
			const record = await store.record(one.id);
			if (!record) continue;
			try {
				const items = await clientFor({ ...record, password: open(record.password, options.secret) }).list();
				const done = await syncRows(options.db, one.id, items);
				matched += done.matched;
				changed += done.changed;
			} catch {
				unreachable.push(one.name);
			}
		}
		return { matched, changed, unreachable };
	};

	router.post("/api/cron/tick", async () => {
		const started = clock().toISOString();
		await accounts.deleteExpiredSessions();
		const synced = await syncEveryDownloader().catch(() => ({ matched: 0, changed: 0, unreachable: [] as string[] }));
		await core.heartbeat("tick");
		return json({ ok: true, started, synced });
	});

	// The Downloads page asks for this when it opens, so the rows are never far behind.
	router.post("/api/v1/downloads/sync", async (req) => {
		const session = await sessionFrom(req);
		if (!session) return fail(401, "sign in first");
		const row = await accounts.userById(session.userId);
		if (!row || (row.role !== "owner" && row.role !== "admin")) return fail(403, "only the owner may sync downloaders");
		return json({ ok: true, ...(await syncEveryDownloader()) });
	});

	// --- everything else the pages ask for --------------------------------

	const anyUser = async (req: Request): Promise<Response | null> => {
		const session = await sessionFrom(req);
		return session ? null : fail(401, "sign in first");
	};
	registerDiscoverRoutes(router, {
		metadata: { fetchImpl: options.fetchImpl },
		token: async () => {
			const sealed = await core.setting("metadata", "installation");
			return sealed ? open(sealed, options.secret) : "";
		},
		remember: (issued: string) => core.putSetting("metadata", "installation", seal(issued, options.secret)),
		guard: anyUser,
	});
	registerArrApiRoutes(router, options.db, { ...(options.arrApiKey ? { apiKey: options.arrApiKey } : {}) });
	registerMigrateRoutes(router, options.db, anyUser);
	if (options.storage) registerBackupRoutes(router, options.db, options.storage, ownerOnly);
	registerPickRuleRoutes(router, options.db, ownerOnly);
	registerPluginRoutes(router, options.db, ownerOnly);
	registerPluginHookRoutes(router, options.db, ownerOnly);
	registerAdminRoutes(router, options.db, async (req) => {
		const refused = await ownerOnly(req);
		if (refused) return refused;
		const session = await sessionFrom(req);
		const row = session ? await accounts.userById(session.userId) : null;
		return session && row ? { userId: session.userId, role: row.role, sessionId: session.sessionId } : fail(401, "sign in first");
	});
	registerActivityRoutes(router, options.db, { ownerGuard: ownerOnly, userGuard: anyUser });
	registerSourceManageRoutes(router, { db: options.db, secret: options.secret, guard: ownerOnly, ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) });
	// The status and storage answers come first: the typed groups below would
	// otherwise take "status" as a group name and answer 404.
	registerSettingsStatusRoutes(router, { db: options.db, core, ...(options.storage ? { storage: options.storage } : {}), guard: ownerOnly });
	registerSettingsRoutes(router, options.db, core, ownerOnly);
	registerCollectionRoutes(router, options.db, ownerOnly);
	if (options.storage) registerLibraryDerivedRoutes(router, { db: options.db, storage: options.storage, guard: ownerOnly });
	if (options.storage) registerAdoptRoutes(router, { db: options.db, storage: options.storage, guard: ownerOnly });
	registerShowRoutes(router, options.db, {
		token: async () => {
			const sealed = await core.setting("metadata", "installation");
			return sealed ? open(sealed, options.secret) : "";
		},
		remember: (issued: string) => core.putSetting("metadata", "installation", seal(issued, options.secret)),
		metadata: { fetchImpl: options.fetchImpl },
		guard: anyUser,
	});
	registerHealthRoutes(router, { db: options.db, ...(options.storage ? { storage: options.storage } : {}), guard: ownerOnly, core, secret: options.secret, ...(options.version ? { version: options.version } : {}), ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) });
	registerTitleSearchRoutes(router, { db: options.db, secret: options.secret, guard: ownerOnly, ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) });
	registerTitleExtrasRoutes(router, {
		db: options.db,
		token: async () => {
			const sealed = await core.setting("metadata", "installation");
			return sealed ? open(sealed, options.secret) : "";
		},
		remember: (issued: string) => core.putSetting("metadata", "installation", seal(issued, options.secret)),
		...(options.fetchImpl ? { metadata: { fetchImpl: options.fetchImpl } } : {}),
		guard: anyUser,
	});

	registerSubtitleSearchRoutes(router, { guard: anyUser, ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) });
	registerMusicRoutes(router, options.db, anyUser, { metadata: { fetchImpl: options.fetchImpl } });
	registerCompatRoutes(router, { db: options.db, core, secret: options.secret, guard: anyUser, metadata: { fetchImpl: options.fetchImpl } });

	// --- database first, then requests ------------------------------------

	let ready: Promise<void> | null = null;
	const ensureSchema = () => {
		ready ??= migrate(options.db, MIGRATIONS).then(() => undefined).catch((err: unknown) => {
			// A cold database or a Neon blip must not poison this instance forever.
			ready = null;
			throw err;
		});
		return ready;
	};

	// The paths that never touch a row: they answer even when the database is
	// not set up, so the shell and the add-on lists still work.
	const dbFree = (path: string): boolean =>
		path === "/healthz" ||
		path === "/ping" ||
		path === "/readyz" ||
		path === "/api/healthz" ||
		path === "/api/ping" ||
		path === "/api/readyz" ||
		path.startsWith("/api/v1/meta") ||
		path.startsWith("/api/v1/health") ||
		path.startsWith("/api/v1/languages") ||
		path.startsWith("/api/v1/my/themes") ||
		path.startsWith("/api/v1/public/") ||
		path.startsWith("/api/v1/metadata/health") ||
		path.startsWith("/api/v1/addons/");

	return async (req: Request) => {
		const path = new URL(req.url).pathname;
		// A visit with no session needs no database to be told it is not signed in.
		if ((path === "/api/v1/auth/me" || path === "/api/v1/my/theme") && !cookieValue(req, SESSION_COOKIE)) {
			return fail(401, "sign in first");
		}
		if (!dbFree(path)) {
			try {
				await ensureSchema();
			} catch {
				return fail(503, "the database is not ready: set DATABASE_URL and try again");
			}
		}
		return router.handle(req);
	};
}
