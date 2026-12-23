import type { Db } from "../db";
import type { CoreStore } from "../stores/core";
import type { Storage } from "../storage/types";
import { DEFAULT_SERVICE } from "../metadata/client";
import { open } from "../secrets";

/** What one check found, in the three words the Health page colours by. */
export type CheckState = "ok" | "warning" | "error";

export type CheckKind = "database" | "metadata" | "store" | "disk" | "plugins";

/** One check's answer about one thing, in plain words. */
export interface HealthCheck {
	kind: CheckKind;
	name: string;
	state: CheckState;
	detail: string;
}

/** How long the metadata server is waited on before its check gives up. */
export const METADATA_TIMEOUT_MS = 10_000;

const RANK: Record<CheckState, number> = { ok: 0, warning: 1, error: 2 };

/** The worst state of the checks, which is what the page shows first. */
export function worstOf(checks: HealthCheck[]): CheckState {
	let worst: CheckState = "ok";
	for (const check of checks) {
		if (RANK[check.state] > RANK[worst]) worst = check.state;
	}
	return worst;
}

function reason(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

const TABLE_COUNT =
	"select count(*)::int as tables from information_schema.tables where table_schema not in ('information_schema', 'pg_catalog')";

/**
 * The database answers at all, and how many tables live in it: a connection
 * that works but an empty schema means the migration did not run, which the
 * count shows without reading any table.
 */
export async function checkDatabase(db: Db): Promise<HealthCheck> {
	try {
		const ping = await db.query<{ ok: number | string }>("select 1 as ok");
		if (Number(ping[0]?.["ok"]) !== 1) throw new Error("it answered with something HolyArrs could not read");
		const counted = await db.query<{ tables: number | string }>(TABLE_COUNT);
		const tables = Number(counted[0]?.["tables"] ?? 0);
		const word = tables === 1 ? "table" : "tables";
		return { kind: "database", name: "Database", state: "ok", detail: `The database answered; ${tables} ${word}.` };
	} catch (err) {
		return { kind: "database", name: "Database", state: "error", detail: `The database did not answer: ${reason(err)}.` };
	}
}

export interface MetadataCheckOptions {
	/** The metadata server's address; the app's own by default. */
	base?: string;
	fetchImpl?: typeof fetch;
	timeoutMs?: number;
	/** Whether this deployment holds an installation token; undefined leaves the note out. */
	registered?: boolean;
}

/**
 * The metadata server's cheap readiness page. Busy with a Retry-After is the
 * server pacing this deployment, not an outage, so it counts as up.
 */
export async function checkMetadata(options: MetadataCheckOptions = {}): Promise<HealthCheck> {
	const base = (options.base ?? DEFAULT_SERVICE).replace(/\/+$/, "");
	const doFetch = options.fetchImpl ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
	const timeoutMs = options.timeoutMs ?? METADATA_TIMEOUT_MS;
	const note = options.registered === false ? " This deployment has not registered with it yet." : "";
	const name = "Metadata server";
	try {
		const response = await doFetch(`${base}/metadata/v1/readyz`, {
			headers: { accept: "application/json" },
			signal: AbortSignal.timeout(timeoutMs),
		});
		await response.body?.cancel().catch(() => {});
		if (response.status === 200) {
			return { kind: "metadata", name, state: "ok", detail: `The metadata server answered ready.${note}` };
		}
		if ((response.status === 429 || response.status === 503) && response.headers.get("retry-after")) {
			return { kind: "metadata", name, state: "ok", detail: "The metadata server is busy and asked HolyArrs to slow down; it counts as up." };
		}
		return {
			kind: "metadata",
			name,
			state: "warning",
			detail: `The metadata server answered ${response.status}, so titles, artwork and search may not load.${note}`,
		};
	} catch (err) {
		const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
		const why = timedOut ? `it did not answer within ${Math.round(timeoutMs / 1000)} seconds` : reason(err);
		return { kind: "metadata", name, state: "warning", detail: `The metadata server could not be reached: ${why}.${note}` };
	}
}

/** The store's root as one path, so the detail reads the way the Storage page shows it. */
function rootPath(root: string): string {
	const clean = root.replace(/^\/+|\/+$/g, "");
	return clean ? `/${clean}` : "/";
}

/** Whether the store answers a listing at all; a store that is not configured is a warning, not a failure. */
export async function checkStore(storage?: Storage): Promise<HealthCheck> {
	const name = "Store";
	if (!storage) {
		return {
			kind: "store",
			name,
			state: "warning",
			detail: "No store is configured, so library files, artwork and backups have nowhere to go. Add one in Settings > Storage.",
		};
	}
	try {
		const found = await storage.stat("");
		if (found === null) await storage.list("");
		return { kind: "store", name, state: "ok", detail: `The ${storage.kind} store at ${rootPath(storage.root)} answered.` };
	} catch (err) {
		return { kind: "store", name, state: "error", detail: `The ${storage.kind} store at ${rootPath(storage.root)} did not answer: ${reason(err)}.` };
	}
}

/** Stores report no capacity, so free space is unknown rather than bad. */
export async function checkDisk(storage?: Storage): Promise<HealthCheck> {
	const name = "Disk space";
	if (!storage) {
		return { kind: "disk", name, state: "ok", detail: "No store is configured, so there is no disk to watch." };
	}
	return {
		kind: "disk",
		name,
		state: "ok",
		detail: "The store does not report free space, so HolyArrs cannot warn before it fills. Check the store's own console for capacity.",
	};
}

/** No plugin program runs in this deployment, so plugins cannot break it. */
export async function checkPlugins(db?: Db): Promise<HealthCheck> {
	const name = "Plugins";
	let installed = -1;
	if (db) {
		try {
			const rows = await db.query<{ installed: number | string }>("select count(*)::int as installed from plugins where state <> 'stopped'");
			installed = Number(rows[0]?.["installed"]);
		} catch {
			installed = -1;
		}
	}
	let count = "";
	if (Number.isFinite(installed) && installed >= 0) {
		count = installed === 1 ? " 1 plugin is recorded as installed." : ` ${installed} plugins are recorded as installed.`;
	}
	return {
		kind: "plugins",
		name,
		state: "ok",
		detail: `No plugin program runs in this deployment, so there is nothing here to keep an eye on.${count}`,
	};
}

/** Whether the stored installation token is readable, without ever returning it. */
async function registeredWith(options: CheckOptions): Promise<boolean | undefined> {
	if (!options.core || !options.secret) return undefined;
	try {
		const sealed = await options.core.setting("metadata", "installation");
		return open(sealed, options.secret) !== "";
	} catch {
		return undefined;
	}
}

export interface CheckOptions {
	db: Db;
	storage?: Storage;
	core?: CoreStore;
	secret?: string;
	/** The metadata server's address. */
	metadata?: string;
	fetchImpl?: typeof fetch;
	timeoutMs?: number;
}

/** Every check, worst state first, so the page can draw them in order. */
export async function runChecks(options: CheckOptions): Promise<HealthCheck[]> {
	const registered = await registeredWith(options);
	const checks = await Promise.all([
		checkDatabase(options.db),
		checkMetadata({
			base: options.metadata,
			fetchImpl: options.fetchImpl,
			timeoutMs: options.timeoutMs,
			registered,
		}),
		checkStore(options.storage),
		checkDisk(options.storage),
		checkPlugins(options.db),
	]);
	return checks.sort((a, b) => RANK[b.state] - RANK[a.state]);
}
