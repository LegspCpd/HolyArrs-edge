import type { Router } from "../router";
import { fail, json, readJson, str } from "../http";
import type { Db } from "../db";
import { StorageError, type Storage } from "../storage/types";
import { TitlesStore, knownKind } from "../stores/titles";
import type { ImportGuard } from "../importer/routes";
import { adoptFolder, importOverview, listImportFiles, moveIntoLibrary, MAX_FILES, type MoveItem } from "./adopt";

export interface AdoptOptions {
	db: Db;
	/** The store the folders live in; without one these routes answer 503. */
	storage?: Storage;
	guard: ImportGuard;
	/** The store folder the library lives in; `library` unless the owner moved it. */
	libraryRoot?: string;
	/** The store folder downloads land in; `downloads` unless the owner moved it. */
	downloadRoot?: string;
}

/** The files a body asks to move, or a sentence saying what is wrong with it. */
function itemsOf(body: Record<string, unknown> | null): { items: MoveItem[] } | { error: string } {
	const raw = body?.["items"];
	if (!Array.isArray(raw) || raw.length === 0) return { error: "send 1 to 500 files to bring into the library" };
	if (raw.length > MAX_FILES) return { error: "send 1 to 500 files to bring into the library" };
	const items: MoveItem[] = [];
	for (const one of raw) {
		if (!one || typeof one !== "object") return { error: "each file needs where it is and where it goes" };
		const entry = one as Record<string, unknown>;
		const from = str(entry["from"]).trim();
		const to = str(entry["to"]).trim();
		if (!from || !to) return { error: "each file needs where it is and where it goes" };
		items.push({ from, to });
	}
	return { items };
}

/**
 * Taking what is already in the store into the library: what a folder holds
 * and where each file would go, moving the files a person ticked, the folders
 * an import page offers, and a folder registered as a title of its own.
 */
export function registerAdoptRoutes(router: Router, options: AdoptOptions): void {
	const titles = new TitlesStore(options.db);
	const root = (options.libraryRoot ?? "library").replace(/^\/+|\/+$/g, "");
	const downloads = (options.downloadRoot ?? "downloads").replace(/^\/+|\/+$/g, "");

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

	// What one folder holds: the videos, their size, the name each reads as and
	// where each would be placed.
	router.get(
		"/api/v1/library/import-files",
		route(async (req, storage) => {
			const url = new URL(req.url);
			const folder = (url.searchParams.get("folder") ?? url.searchParams.get("path") ?? "").trim();
			if (!folder) return fail(400, "say which folder to read");
			const listing = await listImportFiles({ db: options.db, storage, folder, libraryRoot: root });
			return json(listing);
		}),
	);

	// Moving the ticked files into the library: one move in the store and one
	// row saying where each file went.
	router.post(
		"/api/v1/library/import-files",
		route(async (req, storage) => {
			const body = await readJson(req);
			const got = itemsOf(body);
			if ("error" in got) return fail(400, got.error);
			const titleId = typeof body?.["title_id"] === "number" ? body["title_id"] : 0;
			const title = titleId ? await titles.byId(titleId) : null;
			if (titleId && !title) return fail(404, "no such title");
			const kind = title?.kind ?? (str(body?.["kind"]).toLowerCase() || "movie");
			if (!knownKind(kind)) return fail(400, "kind is movie, tv or music");
			const done = await moveIntoLibrary({ db: options.db, storage, items: got.items, titleId: title?.id ?? null, kind });
			return json({ moved: done.moved, failed: done.failed, moved_count: done.moved.length, failed_count: done.failed.length });
		}),
	);

	// The folders an import page offers: the library root and the downloads
	// folder, with what each holds.
	router.get(
		"/api/v1/library/import",
		route(async (_req, storage) => json(await importOverview({ db: options.db, storage, libraryRoot: root, downloadRoot: downloads }))),
	);

	// A folder already in the store, registered as a title and scanned for its
	// files: the way a library that was put there by hand is taken over.
	router.post(
		"/api/v1/library/adopt",
		route(async (req, storage) => {
			const body = await readJson(req);
			const folder = str(body?.["folder"]).trim();
			if (!folder) return fail(400, "say which folder to take into the library");
			const year = typeof body?.["year"] === "number" ? (body["year"] as number) : null;
			const adopted = await adoptFolder({
				db: options.db,
				storage,
				folder,
				name: str(body?.["name"]).trim(),
				year,
				kind: str(body?.["kind"]).toLowerCase() || "movie",
			});
			return json({ ...adopted, ok: true });
		}),
	);
}
