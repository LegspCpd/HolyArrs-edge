import type { Router } from "../router";
import { fail, json } from "../http";
import type { Db } from "../db";
import type { ImportGuard } from "../importer/routes";
import { isSidecar, isVideo } from "../mediafiles/naming";
import { StorageError, type Storage, type StoredObject } from "../storage/types";
import { parseTitle } from "./scan";

export interface LibraryDerivedOptions {
	db: Db;
	/** The store the library lives in; without one every page answers 503. */
	storage?: Storage;
	guard: ImportGuard;
}

export interface DerivedFile {
	id: number;
	title_id: number | null;
	name: string;
	year: number | null;
	path: string;
	/** The name of the file itself. */
	file: string;
	size_bytes: number;
	step: string;
}

export interface MissingSubtitle {
	title_id: number | null;
	name: string;
	year: number | null;
	/** The name of the video itself. */
	file: string;
	/** Where the video sits in the store. */
	path: string;
}

export interface DeletedFile {
	title_id: number | null;
	name: string;
	year: number | null;
	path: string;
	size_bytes: number;
	/** When the file went missing; null because this deployment keeps no such record. */
	missing_since: null;
}

export interface CopyGroup {
	title_id: number;
	name: string;
	year: number | null;
	count: number;
	files: Array<{ id: number; path: string; size_bytes: number; step: string }>;
}

interface Row extends Record<string, unknown> {
	id: number | string;
	title_id: number | string | null;
	path: string;
	size_bytes: number | string;
	step: string;
	name: string | null;
	year: number | string | null;
}

/** Why the two pages that need another system are empty here. */
export const NO_HOLDING = "this deployment has no holding folder: nothing is kept back when a file is replaced or deleted, so nothing is waiting to be restored";
export const NO_LEAVING_SOURCE = "this deployment has no media server to ask which titles are about to leave, so no title is known to be going";

/** The folder a file sits in, its name, and its name without an extension. */
function partsOf(path: string): { folder: string; name: string; base: string } {
	const at = path.lastIndexOf("/");
	const name = at < 0 ? path : path.slice(at + 1);
	const dot = name.lastIndexOf(".");
	return { folder: at < 0 ? "" : path.slice(0, at), name, base: dot <= 0 ? name : name.slice(0, dot) };
}

/** "Film.mkv" is covered by "Film.srt", "Film.srt" is not covered by "Film 2.srt". */
function covers(base: string, subtitle: string): boolean {
	const stem = subtitle.slice(0, subtitle.lastIndexOf(".")).toLowerCase();
	const said = base.toLowerCase();
	return stem === said || stem.startsWith(`${said}.`);
}

export function registerLibraryDerivedRoutes(router: Router, options: LibraryDerivedOptions): void {
	/** Every file the library holds, named by its title where the title is known. */
	const rows = async (): Promise<DerivedFile[]> => {
		const found = await options.db.query<Row>(
			`select f.id, f.title_id, f.path, f.size_bytes, f.step, t.name, t.year
			 from library_files f left join titles t on t.id = f.title_id
			 order by f.path`,
		);
		return found.map((row) => {
			const { name, base } = partsOf(row.path);
			const guessed = row.name ? { name: String(row.name), year: row.year === null ? null : Number(row.year) } : parseTitle(base);
			return {
				id: Number(row.id),
				title_id: row.title_id === null ? null : Number(row.title_id),
				name: guessed.name,
				year: guessed.year,
				path: row.path,
				size_bytes: Number(row.size_bytes),
				file: name,
				step: row.step,
			};
		});
	};

	const route = (handler: (req: Request, storage: Storage) => Promise<Response>) => async (req: Request) => {
		const refused = await options.guard(req);
		if (refused) return refused;
		const storage = options.storage;
		if (!storage) return fail(503, "no store is configured: set OPENLIST_URL or BLOB_STORE");
		try {
			return await handler(req, storage);
		} catch (err) {
			if (err instanceof StorageError) return fail(err.status, err.message);
			return fail(502, "the store or the library could not be read");
		}
	};

	// Videos with no subtitle beside them: one read of each folder, matched by
	// the name the video carries.
	router.get(
		"/api/v1/library/missing-subtitles",
		route(async (req, storage) => {
			const url = new URL(req.url);
			const only = Number(url.searchParams.get("title") ?? 0);
			const folders = new Map<string, StoredObject[]>();
			const titles: MissingSubtitle[] = [];
			for (const row of await rows()) {
				if (!isVideo(row.file)) continue;
				if (Number.isFinite(only) && only > 0 && row.title_id !== only) continue;
				const { folder, base } = partsOf(row.path);
				let listing = folders.get(folder);
				if (!listing) {
					listing = await storage.list(folder);
					folders.set(folder, listing);
				}
				const covered = listing.some((entry) => !entry.dir && isSidecar(entry.name) && covers(base, entry.name));
				if (covered) continue;
				titles.push({ title_id: row.title_id, name: row.name, year: row.year, file: row.file, path: row.path });
			}
			return json({ titles, count: titles.length });
		}),
	);

	// Files the library still has a row for but the store no longer holds.
	router.get(
		"/api/v1/library/deleted",
		route(async (_req, storage) => {
			const items: DeletedFile[] = [];
			for (const row of await rows()) {
				if (await storage.stat(row.path)) continue;
				items.push({ title_id: row.title_id, name: row.name, year: row.year, path: row.path, size_bytes: row.size_bytes, missing_since: null });
			}
			return json({ items, count: items.length });
		}),
	);

	// Nothing is ever put aside on this deployment, so the page is honestly empty.
	router.get(
		"/api/v1/library/held",
		route(async () => json({ items: [], count: 0, reason: NO_HOLDING })),
	);

	// No outside list says what is leaving, so nothing can be known to leave.
	router.get(
		"/api/v1/library/leaving-soon",
		route(async () => json({ items: [], count: 0, reason: NO_LEAVING_SOURCE })),
	);

	// One title held more than once: every copy the library rows still name.
	router.get(
		"/api/v1/library/copies",
		route(async () => {
			const byTitle = new Map<number, CopyGroup>();
			for (const row of await rows()) {
				if (row.title_id === null) continue;
				let group = byTitle.get(row.title_id);
				if (!group) {
					group = { title_id: row.title_id, name: row.name, year: row.year, count: 0, files: [] };
					byTitle.set(row.title_id, group);
				}
				group.files.push({ id: row.id, path: row.path, size_bytes: row.size_bytes, step: row.step });
				group.count = group.files.length;
			}
			const copies = [...byTitle.values()].filter((group) => group.count > 1).sort((a, b) => a.name.localeCompare(b.name));
			return json({ copies, total: copies.length, duplicates: copies.reduce((sum, group) => sum + group.count - 1, 0) });
		}),
	);
}
