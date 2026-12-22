import { createHash } from "node:crypto";
import type { Db } from "./db";
import { migrate } from "./db";
import { MIGRATIONS } from "./migrations.generated";
import { Router } from "./router";
import {
	cookieValue,
	clearCookie,
	fail,
	json,
	nameProblem as _unusedNameProblem,
	readJson,
	SESSION_COOKIE,
	setCookie,
	str,
	text,
	type Clock,
	realClock,
} from "./http";
import {
	DEFAULT_MIN_PASSWORD_LENGTH,
	hashPassword,
	nameProblem,
	newSessionToken,
	passwordProblem,
	sessionSecret,
	verifyPassword,
} from "./auth";
import { catalogCounters, languageCatalog, pluginCatalog, siteCards, themeCatalog, themeFile } from "./catalogs";

void _unusedNameProblem;

export interface AppOptions {
	db: Db;
	/** Signs session rows and cron calls. */
	secret: string;
	cronSecret?: string;
	clock?: Clock;
	version?: string;
	/** Behind an https proxy the cookie is Secure. */
	secureCookies?: boolean;
}

export interface Session {
	userId: number;
	sessionId: string;
}

const SESSION_DAYS = 30;

interface UserRow extends Record<string, unknown> {
	id: number | string;
	name: string;
	display_name: string;
	role: string;
	state: string;
}

function userView(row: UserRow) {
	return { id: Number(row.id), name: row.name, display_name: row.display_name, role: row.role, state: row.state };
}

/**
 * The whole edge API. One function, one router: the official web app talks to
 * the same paths it talks to on the server build, so the UI needs no changes.
 */
export function createApp(options: AppOptions): (req: Request) => Promise<Response> {
	const clock = options.clock ?? realClock;
	const router = new Router();
	const secure = options.secureCookies ?? true;

	const sessionFrom = async (req: Request): Promise<Session | null> => {
		const token = cookieValue(req, SESSION_COOKIE);
		if (!token) return null;
		const id = createHash("sha256").update(token).digest("hex");
		const rows = await options.db.query<{ secret: string; user_id: number | string; expires_at: string }>(
			"select secret, user_id, expires_at from sessions where id = $1",
			[id],
		);
		const row = rows[0];
		if (!row) return null;
		if (new Date(row.expires_at).getTime() <= clock().getTime()) return null;
		if (row.secret !== sessionSecret(token, options.secret)) return null;
		return { userId: Number(row.user_id), sessionId: id };
	};

	const startSession = async (req: Request, userId: number): Promise<string> => {
		const token = newSessionToken();
		const id = createHash("sha256").update(token).digest("hex");
		const expires = new Date(clock().getTime() + SESSION_DAYS * 86400_000);
		await options.db.query(
			`insert into sessions (id, user_id, secret, user_agent, ip, expires_at)
			 values ($1, $2, $3, $4, $5, $6)`,
			[id, userId, sessionSecret(token, options.secret), req.headers.get("user-agent") ?? "", req.headers.get("cf-connecting-ip") ?? "", expires.toISOString()],
		);
		return token;
	};

	const ownerRow = async (): Promise<UserRow | null> => {
		const rows = await options.db.query<UserRow>("select id, name, display_name, role, state from users where role = 'owner' order by id limit 1");
		return rows[0] ?? null;
	};

	// --- health -------------------------------------------------------------

	router.get("/healthz", () => json({ ok: true }));
	router.get("/ping", () => text("pong"));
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

	router.get("/api/v1/auth/state", async (req) => {
		const owner = await ownerRow();
		const out: Record<string, unknown> = {
			needs_setup: !owner,
			ways: ["password"],
			min_password_length: DEFAULT_MIN_PASSWORD_LENGTH,
			theme: { id: "holyarrs", mode: "system", accent: "", colour_blind: false },
		};
		const session = await sessionFrom(req);
		if (session) {
			const rows = await options.db.query("select first_run_done from users where id = $1", [session.userId]);
			out["ready"] = rows.length > 0;
		}
		return json(out);
	});

	router.post("/api/v1/auth/setup", async (req) => {
		const body = await readJson(req);
		if (!body) return fail(400, "send json");
		const name = str(body["name"]);
		const password = str(body["password"]);
		const problem = nameProblem(name) || passwordProblem(password);
		if (problem) return fail(400, problem);
		if (await ownerRow()) return fail(409, "the owner is already set up; sign in instead");
		const hash = await hashPassword(password);
		const rows = await options.db.query<{ id: number | string }>(
			`insert into users (name, name_lower, display_name, password_hash, role)
			 values ($1, lower($1), $2, $3, 'owner') returning id`,
			[name, str(body["display_name"]).slice(0, 64), hash],
		);
		const id = Number(rows[0]?.id ?? 0);
		const token = await startSession(req, id);
		await options.db.query(`insert into events (kind, subject, text) values ('auth.owner_created', $1, 'The owner account was made')`, [name]);
		return json(
			{ id, name, display_name: str(body["display_name"]).slice(0, 64), role: "owner", state: "active" },
			200,
			{ "set-cookie": setCookie(SESSION_COOKIE, token, SESSION_DAYS * 86400, secure) },
		);
	});

	router.post("/api/v1/auth/login", async (req) => {
		const body = await readJson(req);
		if (!body) return fail(400, "send json");
		const name = str(body["name"]);
		const password = str(body["password"]);
		if (!name || !password) return fail(401, "wrong name or password");
		const rows = await options.db.query<UserRow & { password_hash: string }>(
			"select id, name, display_name, role, state, password_hash from users where name_lower = lower($1)",
			[name],
		);
		const row = rows[0];
		if (!row || !row.password_hash || row.state !== "active") return fail(401, "wrong name or password");
		if (!(await verifyPassword(password, row.password_hash))) return fail(401, "wrong name or password");
		const token = await startSession(req, Number(row.id));
		return json(userView(row), 200, { "set-cookie": setCookie(SESSION_COOKIE, token, SESSION_DAYS * 86400, secure) });
	});

	router.post("/api/v1/auth/logout", async (req) => {
		const session = await sessionFrom(req);
		if (session) await options.db.query("delete from sessions where id = $1", [session.sessionId]);
		return json({ ok: true }, 200, { "set-cookie": clearCookie(SESSION_COOKIE, secure) });
	});

	router.get("/api/v1/auth/me", async (req) => {
		const session = await sessionFrom(req);
		if (!session) return fail(401, "sign in first");
		const rows = await options.db.query<UserRow>("select id, name, display_name, role, state from users where id = $1", [session.userId]);
		const row = rows[0];
		if (!row) return fail(401, "sign in first");
		return json(userView(row));
	});

	// --- add-ons, read from the lists built into this deployment -----------

	router.get("/api/v1/plugins", () => json({ plugins: pluginCatalog(), counters: catalogCounters() }));

	router.get("/api/v1/languages", () =>
		json({
			languages: [
				{ code: "en", state: "built_in" },
				...languageCatalog().map((entry) => ({ code: entry.code, state: "available", version: entry.version, size: entry.size, downloads: entry.downloads })),
			],
			auto_browser: true,
			offline: true,
		}),
	);

	router.get("/api/v1/my/themes", () => json({ themes: themeCatalog() }));

	router.get("/api/v1/public/themes/:id", (_req, params) => {
		const file = themeFile(params["id"] ?? "");
		return file ? json(file) : fail(404, "no such theme");
	});

	router.get("/api/v1/addons/indexers", () => json({ cards: siteCards(), counters: catalogCounters() }));

	// --- the tick a cron job drives ----------------------------------------

	router.post("/api/cron/tick", async (req) => {
		const expected = options.cronSecret;
		if (expected) {
			const given = req.headers.get("x-cron-secret") ?? "";
			if (given !== expected) return fail(401, "no");
		}
		const started = clock().toISOString();
		await options.db.query("delete from sessions where expires_at < now()");
		await options.db.query(
			`insert into jobs (name, last_run_at, updated_at) values ('tick', now(), now())
			 on conflict (name) do update set last_run_at = now(), updated_at = now()`,
		);
		return json({ ok: true, started });
	});

	// --- database first, then requests ------------------------------------

	let ready: Promise<void> | null = null;
	const ensureSchema = () => {
		ready ??= migrate(options.db, MIGRATIONS).then(() => undefined);
		return ready;
	};

	return async (req: Request) => {
		const url = new URL(req.url);
		if (url.pathname === "/healthz" || url.pathname === "/ping") return router.handle(req);
		await ensureSchema();
		return router.handle(req);
	};
}
