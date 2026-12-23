import type { Db } from "../db";
import { fail, json } from "../http";
import type { Router } from "../router";
import type { CoreStore } from "../stores/core";
import type { Storage } from "../storage/types";
import { runChecks, worstOf, type CheckState, type HealthCheck } from "./checks";

/** Answers a Response to refuse the call, or null to let it through. */
export type HealthGuard = (req: Request) => Promise<Response | null>;

export interface HealthOptions {
	db: Db;
	storage?: Storage;
	guard: HealthGuard;
	core?: CoreStore;
	secret?: string;
	/** The metadata server's address. */
	metadata?: string;
	/** This deployment's version, shown in the support bundle. */
	version?: string;
	/** Only for tests: the fetch the metadata server is read with, and the clock behind the cache. */
	fetchImpl?: typeof fetch;
	now?: () => number;
	timeoutMs?: number;
}

/** How long one run of the checks is reused before the page asks again. */
export const CHECKS_CACHE_MS = 60_000;

/** How many of the newest events a support bundle carries. */
export const SUPPORT_EVENTS = 50;

/** How many tables a support bundle counts, so one huge schema cannot stall it. */
const SUPPORT_TABLES = 200;

const SENSITIVE = /(api[-_ ]?key|apikey|access[-_ ]?token|refresh[-_ ]?token|token|password|passwd|passkey|secret)/i;
const PAIR = new RegExp(`${SENSITIVE.source}\\s*[:=]\\s*("[^"]*"|'[^']*'|[^\\s"',;&]+)`, "gi");
const WORD = new RegExp(SENSITIVE.source, "gi");

const HIDDEN = "[hidden]";

/** Masks `word=value` pairs, value and all, so a bundle carries no secret and no half of one. */
export function maskText(text: string): string {
	return text.replace(PAIR, HIDDEN);
}

/** Masks a name that would otherwise spell out which secret sits behind it. */
export function maskName(text: string): string {
	return text.replace(WORD, HIDDEN);
}

/** Event data with the values under secret-like keys dropped, not masked: the key itself is the giveaway. */
function maskData(data: unknown): unknown {
	if (data === null || data === undefined) return data;
	if (typeof data === "string") return maskText(data);
	if (Array.isArray(data)) return data.map(maskData);
	if (typeof data !== "object") return data;
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
		if (SENSITIVE.test(key)) continue;
		out[key] = value;
	}
	return out;
}

function quoteIdent(name: string): string {
	return `"${name.replace(/"/g, '""')}"`;
}

function reason(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

interface Run {
	at: number;
	checks: HealthCheck[];
	worst: CheckState;
}

/**
 * The health routes: the checks, the states the page waits on, the disks it
 * draws bars for, and a support bundle to attach to a bug report. One run of
 * the checks is kept for a minute so a page that reloads does not ask the
 * metadata server again for every panel.
 */
export function registerHealthRoutes(router: Router, options: HealthOptions): void {
	const now = options.now ?? (() => Date.now());
	const version = options.version ?? "0.0.0-edge";
	let cache: Run | null = null;
	let running: Promise<Run> | null = null;

	const run = async (force: boolean): Promise<Run & { cached: boolean }> => {
		if (!force && cache && now() - cache.at < CHECKS_CACHE_MS) return { ...cache, cached: true };
		// A page that opens two panels at once waits on the run already going
		// rather than starting a second one.
		const shared = running ?? start();
		// A run that had to be made is not cached, whoever waited on it.
		return { ...(await shared), cached: false };
	};

	const start = (): Promise<Run> => {
		running = (async () => {
			const checks = await runChecks({
				db: options.db,
				storage: options.storage,
				core: options.core,
				secret: options.secret,
				metadata: options.metadata,
				fetchImpl: options.fetchImpl,
				timeoutMs: options.timeoutMs,
			});
			const done: Run = { at: now(), checks, worst: worstOf(checks) };
			cache = done;
			return done;
		})();
		const settle = running.finally(() => {
			running = null;
		});
		running = settle as Promise<Run>;
		return running;
	};

	const view = (result: Run & { cached: boolean }) => ({
		checks: result.checks,
		worst: result.worst,
		checked_at: new Date(result.at).toISOString(),
		cached: result.cached,
	});

	const route = (handler: (req: Request) => Promise<Response>) => async (req: Request) => {
		const refused = await options.guard(req);
		if (refused) return refused;
		try {
			return await handler(req);
		} catch {
			return fail(500, "the health checks could not be read");
		}
	};

	router.get(
		"/api/v1/health/checks",
		route(async () => json(view(await run(false)))),
	);

	router.post(
		"/api/v1/health/checks/run",
		route(async () => json(view(await run(true)))),
	);

	router.get(
		"/api/v1/health/states",
		route(async () => {
			const result = await run(false);
			// Nothing is started in stages here, so the list the page iterates is
			// empty rather than missing.
			return json({ safe_mode: false, states: [], ...view(result) });
		}),
	);

	router.get(
		"/api/v1/health/disks",
		route(async () => {
			if (!options.storage) return json({ disks: [] });
			const root = options.storage.root.replace(/^\/+|\/+$/g, "");
			// A store has no capacity to read, so free and total say so with null
			// instead of a number that would be made up.
			return json({
				disks: [{ name: "HolyArrs store", path: root ? `/${root}` : "/", kind: options.storage.kind, free: null, total: null }],
			});
		}),
	);

	router.get(
		"/api/v1/health/support",
		route(async () => json(await supportBundle(options, now, version))),
	);
}

/**
 * A JSON support bundle: what this deployment is, how many rows each table
 * holds, the newest events and the names of the settings. Setting values are
 * never read, and event text is masked, so the bundle can be pasted in public.
 */
async function supportBundle(options: HealthOptions, now: () => number, version: string): Promise<Record<string, unknown>> {
	const bundle: Record<string, unknown> = {
		generated_at: new Date(now()).toISOString(),
		version,
		store: options.storage ? { kind: options.storage.kind, root: options.storage.root } : null,
		tables: [],
		events: [],
		settings: [],
	};
	const note = (into: Record<string, unknown>, err: unknown) => {
		into["error"] = maskText(reason(err));
	};

	try {
		const names = await options.db.query<{ table_schema: string; table_name: string }>(
			`select table_schema, table_name from information_schema.tables
			 where table_schema not in ('information_schema', 'pg_catalog') and table_type = 'BASE TABLE'
			 order by table_schema, table_name`,
		);
		const tables: Array<{ table: string; rows: number | null }> = [];
		for (const name of names.slice(0, SUPPORT_TABLES)) {
			const label = `${name.table_schema}.${name.table_name}`;
			try {
				const counted = await options.db.query<{ rows: number | string }>(
					`select count(*)::int as rows from ${quoteIdent(name.table_schema)}.${quoteIdent(name.table_name)}`,
				);
				tables.push({ table: label, rows: Number(counted[0]?.["rows"] ?? 0) });
			} catch {
				// A table this role cannot read keeps its place without a count.
				tables.push({ table: label, rows: null });
			}
		}
		bundle["tables"] = tables;
		if (names.length > SUPPORT_TABLES) bundle["tables_truncated"] = names.length - SUPPORT_TABLES;
	} catch (err) {
		bundle["tables"] = { rows: null };
		note(bundle["tables"] as Record<string, unknown>, err);
	}

	try {
		const rows = await options.db.query<{ id: number | string; kind: string; subject: string; text: string; data: unknown; created_at: string | Date }>(
			"select id, kind, subject, text, data, created_at from events order by created_at desc limit $1",
			[SUPPORT_EVENTS],
		);
		bundle["events"] = rows.map((row) => ({
			id: Number(row.id),
			kind: row.kind,
			subject: maskText(row.subject),
			text: maskText(row.text),
			data: maskData(row.data),
			at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
		}));
	} catch (err) {
		const events: Record<string, unknown> = { rows: null };
		note(events, err);
		bundle["events"] = events;
	}

	try {
		const rows = await options.db.query<{ group_name: string; key: string }>(
			"select group_name, key from settings order by group_name, key",
		);
		bundle["settings"] = rows.map((row) => ({ group: maskName(row.group_name), key: maskName(row.key) }));
	} catch (err) {
		const settings: Record<string, unknown> = { rows: null };
		note(settings, err);
		bundle["settings"] = settings;
	}

	return bundle;
}
