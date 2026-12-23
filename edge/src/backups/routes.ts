import type { Db } from "../db";
import type { Router } from "../router";
import type { Storage, StoredObject } from "../storage/types";
import { StorageError } from "../storage/types";
import { fail, json } from "../http";

/** Answers a Response to refuse the call, or null to let it through. */
export type BackupGuard = (req: Request) => Promise<Response | null>;

/** Every backup this deployment writes lives under this prefix, and nothing else does. */
export const BACKUP_FOLDER = "backups";

/** The tables a backup copies. A store-only port has no other rows worth keeping. */
export const BACKUP_TABLES = ["users", "titles", "title_metadata", "library_files", "asks", "downloaders", "downloads"] as const;

/** Rows kept per table, so one huge table cannot fill a function's memory. */
const MAX_ROWS = 50_000;

const NAME_RE = /^holyarrs-backup-(manual|scheduled|update|pre-update)-(\d{8}T\d{6}\.\d{3}Z)\.json$/;
const STAMP_LAYOUT = /(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})\.(\d{3})Z/;

const KEY_NOTE =
	"this deployment has no master key kit: the database is Neon's, and its own backups are taken outside HolyArrs";

export interface BackupInfo {
	name: string;
	kind: string;
	created_at: string;
	size: number;
	note?: string;
}

/** `20261223T033922.123Z`, the stamp the server build puts in a backup's name. */
function stamp(at: Date): string {
	return at.toISOString().replace(/[-:]/g, "");
}

/** The instant in a backup's name, or "" when the name carries none. */
function stampedAt(name: string): string {
	const m = STAMP_LAYOUT.exec(name);
	if (!m) return "";
	const [, y, mo, d, h, mi, s, ms] = m;
	return `${y}-${mo}-${d}T${h}:${mi}:${s}.${ms}Z`;
}

function infoOf(object: StoredObject): BackupInfo {
	const named = NAME_RE.exec(object.name);
	const created = stampedAt(object.name) || object.modified || "";
	return { name: object.name, kind: named?.[1] ?? "manual", created_at: created, size: object.size };
}

/**
 * A Blob store lists a key without its size, and a backup shown as empty would
 * be a lie, so the newest ones are asked. A listing is short and a stat costs
 * one call, but a store with many old backups still answers at once.
 */
const SIZE_LOOKUPS = 20;

async function fillSizes(storage: Storage, backups: BackupInfo[]): Promise<void> {
	const unknown = backups.filter((one) => one.size === 0).slice(0, SIZE_LOOKUPS);
	await Promise.all(
		unknown.map(async (one) => {
			try {
				const found = await storage.stat(`${BACKUP_FOLDER}/${one.name}`);
				if (found) one.size = found.size;
			} catch {
				// A stat that fails leaves the size the listing gave.
			}
		}),
	);
}

/** One table's rows, or what could be read of them, and whether the rest was left out. */
interface TableCopy {
	rows: Record<string, unknown>[];
	truncated: boolean;
}

async function copyTable(db: Db, table: string): Promise<TableCopy> {
	const rows = await db.query(`select * from ${table} limit ${MAX_ROWS + 1}`);
	if (rows.length > MAX_ROWS) return { rows: rows.slice(0, MAX_ROWS), truncated: true };
	return { rows, truncated: false };
}

/**
 * The backup routes, over the store rather than a disk: a listing, a manual
 * backup written as JSON, a download and a delete. A Cloud Function has no
 * pg_dump, so a backup is the rows of each table as JSON instead of an SQL
 * dump, and putting one back is not offered here.
 */
export function registerBackupRoutes(router: Router, db: Db, storage: Storage, guard: BackupGuard): void {
	const route = (handler: (req: Request, params: Record<string, string>) => Promise<Response>) => async (req: Request, params: Record<string, string>) => {
		const refused = await guard(req);
		if (refused) return refused;
		try {
			return await handler(req, params);
		} catch (err) {
			if (err instanceof StorageError) return fail(err.status, err.message);
			return fail(502, "the store failed");
		}
	};

	router.get(
		"/api/v1/backups",
		route(async () => {
			const objects = await storage.list(BACKUP_FOLDER);
			const backups = objects
				.filter((one) => !one.dir && one.name.endsWith(".json"))
				.map(infoOf)
				.sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0));
			await fillSizes(storage, backups);
			return json({
				backups,
				// Nothing here runs on a schedule: a backup is taken when a person asks for one.
				preset: "off",
				restore_waiting: false,
				key_note: KEY_NOTE,
				key_kit: null,
				format: "json",
			});
		}),
	);

	router.post(
		"/api/v1/backups",
		route(async () => {
			const at = new Date();
			const name = `holyarrs-backup-manual-${stamp(at)}.json`;
			const tables: Record<string, TableCopy & { count: number }> = {};
			const leftOut: string[] = [];
			for (const table of BACKUP_TABLES) {
				const copy = await copyTable(db, table);
				tables[table] = { ...copy, count: copy.rows.length };
				if (copy.truncated) leftOut.push(table);
			}
			const body = JSON.stringify({
				app: "holyarrs",
				format: "json-tables",
				kind: "manual",
				created_at: at.toISOString(),
				tables,
				left_out: leftOut,
			});
			const bytes = new TextEncoder().encode(body);
			const key = `${BACKUP_FOLDER}/${name}`;
			await storage.put(key, bytes);
			const saved = await storage.stat(key);
			const info: BackupInfo = {
				name,
				kind: "manual",
				created_at: at.toISOString(),
				size: saved?.size ?? bytes.byteLength,
				note: leftOut.length
					? `rows of ${leftOut.join(", ")} were left out: a table has more rows than one backup takes`
					: "a JSON copy of the database tables; putting one back is not offered here",
			};
			return json(info, 201);
		}),
	);

	router.get(
		"/api/v1/backups/:name",
		route(async (_req, params) => {
			const key = backupKey(params["name"] ?? "");
			if (!key) return fail(400, "that name is not a backup's");
			const found = await storage.stat(key);
			if (!found) return fail(404, "no such backup");
			const answer = await storage.get(key);
			const headers = new Headers(answer.headers);
			headers.set("content-type", "application/json; charset=utf-8");
			headers.set("content-disposition", `attachment; filename="${found.name}"`);
			headers.set("cache-control", "no-store");
			return new Response(answer.body, { status: 200, headers });
		}),
	);

	router.del(
		"/api/v1/backups/:name",
		route(async (_req, params) => {
			const key = backupKey(params["name"] ?? "");
			if (!key) return fail(400, "that name is not a backup's");
			const found = await storage.stat(key);
			if (!found || found.dir) return fail(404, "no such backup");
			await storage.del(key);
			return new Response(null, { status: 204 });
		}),
	);
}

/**
 * A backup name is one file inside the backups folder: no slash, no `..`, so a
 * delete can never reach another object in the store.
 */
function backupKey(name: string): string {
	if (!name || name === "." || name === "..") return "";
	if (name.includes("/") || name.includes("\\") || name.includes("\u0000")) return "";
	if (!/^[A-Za-z0-9][A-Za-z0-9._ -]{0,200}\.json$/.test(name)) return "";
	return `${BACKUP_FOLDER}/${name}`;
}
