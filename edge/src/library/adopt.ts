import type { Db } from "../db";
import { cleanKey, StorageError, type Storage, type StoredObject } from "../storage/types";
import { isJunk, isVideo, targetPath } from "../mediafiles/naming";
import { LibraryStore } from "../stores/library";
import { knownKind, TitlesStore } from "../stores/titles";
import { parseTitle } from "./scan";

/** Files one by-hand scan lists, so a folder with thousands of files cannot hold a request open. */
export const MAX_FILES = 500;

/** Folders one overview reads, one list call each. */
const MAX_FOLDERS = 200;

/** Folders a single folder scan walks, for a release that kept its own folders. */
const MAX_WALKED = 40;

/** A folder as a store key: no leading or trailing slashes. */
function keyOf(raw: string): string {
	return cleanKey(raw).replace(/^\/+|\/+$/g, "");
}

export interface ImportFile {
	/** The file itself, as a key in the store. */
	path: string;
	name: string;
	size: number;
	/** The name the file reads as. */
	title: string;
	year: number | null;
	/** The same file, or a file at the place it would go, is already recorded in the library. */
	in_library: boolean;
	/** Where the file would be placed if it were imported under its own name. */
	suggestion: string;
}

export interface ImportListing {
	folder: string;
	files: ImportFile[];
	/** The folder holds more than MAX_FILES videos. */
	more: boolean;
}

export interface MoveItem {
	from: string;
	to: string;
}

export interface MovedFile {
	from: string;
	to: string;
	size: number;
	file_id: number;
}

export interface MoveFailure {
	from: string;
	to: string;
	error: string;
}

export interface MoveResult {
	moved: MovedFile[];
	failed: MoveFailure[];
}

export interface ImportFolder {
	path: string;
	name: string;
	files: number;
	size: number;
	/** The folder is already registered as a title of the library. */
	in_library: boolean;
	/** What the folder would be called if it were adopted. */
	title: string;
	year: number | null;
}

export interface ImportOverview {
	folders: ImportFolder[];
	counts: { files: number; titles: number };
}

export interface Adopted {
	title_id: number;
	folder: string;
	name: string;
	year: number | null;
	kind: string;
	/** Videos found in the folder. */
	files: number;
	/** Videos written to the library. */
	recorded: number;
	failed: Array<{ path: string; error: string }>;
	more: boolean;
}

/**
 * The videos in a folder, looking into its folders too: a release often keeps
 * its own folder, and a download may hold a season of them.
 */
async function videosIn(storage: Storage, folder: string, foldersAtMost = MAX_WALKED): Promise<{ videos: StoredObject[]; more: boolean }> {
	const videos: StoredObject[] = [];
	const queue = [folder];
	const visited = new Set<string>();
	let more = false;
	while (queue.length > 0) {
		if (visited.size >= foldersAtMost) {
			more = true;
			break;
		}
		const at = queue.shift() as string;
		if (visited.has(at)) continue;
		visited.add(at);
		const listing = await storage.list(at);
		for (const entry of listing) {
			if (entry.dir) {
				queue.push(entry.key);
				continue;
			}
			if (!isVideo(entry.name) || isJunk(entry.name)) continue;
			if (videos.length >= MAX_FILES) {
				more = true;
				continue;
			}
			videos.push(entry);
		}
	}
	return { videos, more };
}

/** The paths the library already records, so a page can mark what it would move twice. */
export async function libraryPaths(db: Db): Promise<Set<string>> {
	const rows = await db.query<{ path: string }>("select path from library_files");
	return new Set(rows.map((row) => String(row.path)));
}

/** Where one file would go, under the name it reads as. */
export function suggestionFor(entry: StoredObject, libraryRoot = "library"): { path: string; title: string; year: number | null } {
	const parsed = parseTitle(entry.name);
	const dot = entry.name.lastIndexOf(".");
	const title = parsed.name || (dot > 0 ? entry.name.slice(0, dot) : entry.name);
	const extension = dot > 0 ? entry.name.slice(dot + 1) : "";
	const target = targetPath({ kind: "movie", name: title, year: parsed.year, extension, perTitleFolder: true });
	return { path: `${libraryRoot}/${target}`, title, year: parsed.year };
}

/**
 * What is in a folder and what would become of each file: the video files,
 * their size, the name each reads as, where each would be placed, and whether
 * the library already has it.
 */
export async function listImportFiles(input: { db: Db; storage: Storage; folder: string; libraryRoot?: string }): Promise<ImportListing> {
	const folder = keyOf(input.folder);
	if (!folder) throw new StorageError("say which folder to read", 400);
	const root = (input.libraryRoot ?? "library").replace(/^\/+|\/+$/g, "");
	const found = await videosIn(input.storage, folder);
	const known = await libraryPaths(input.db);
	const files = found.videos.map((entry) => {
		const suggestion = suggestionFor(entry, root);
		return {
			path: entry.key,
			name: entry.name,
			size: entry.size,
			title: suggestion.title,
			year: suggestion.year,
			in_library: known.has(entry.key) || known.has(suggestion.path),
			suggestion: suggestion.path,
		};
	});
	return { folder, files, more: found.more };
}

/**
 * Moves the files a person ticked into the library and records where each one
 * went. One file the store refuses does not stop the rest: it is named with its
 * reason and the others carry on.
 */
export async function moveIntoLibrary(input: { db: Db; storage: Storage; items: MoveItem[]; titleId: number | null; kind: string }): Promise<MoveResult> {
	const files = new LibraryStore(input.db);
	const moved: MovedFile[] = [];
	const failed: MoveFailure[] = [];
	for (const item of input.items) {
		const from = String(item.from ?? "");
		const to = String(item.to ?? "");
		try {
			const source = keyOf(from);
			const target = keyOf(to);
			if (!source || !target) throw new StorageError("both the file and where it goes are needed", 400);
			if (source === target) throw new StorageError("the file is already there", 400);
			const folder = target.slice(0, target.lastIndexOf("/"));
			if (folder) await input.storage.mkdir(folder);
			const size = (await input.storage.stat(source))?.size ?? 0;
			await input.storage.move(source, target);
			const fileId = await files.record({ titleId: input.titleId, kind: input.kind, path: target, size, step: "", downloadId: null, movedFrom: source });
			moved.push({ from: source, to: target, size, file_id: fileId });
		} catch (err) {
			failed.push({ from, to, error: err instanceof Error ? err.message : "the store refused the move" });
		}
	}
	return { moved, failed };
}

/**
 * A folder that is already in the store, taken into the library as a title:
 * the title is registered, then every video under the folder is recorded, so
 * the Library shows a title with the files it owns.
 */
export async function adoptFolder(input: { db: Db; storage: Storage; folder: string; name?: string; year?: number | null; kind?: string }): Promise<Adopted> {
	const titles = new TitlesStore(input.db);
	const files = new LibraryStore(input.db);
	const folder = keyOf(input.folder);
	if (!folder) throw new StorageError("say which folder to take into the library", 400);
	const kind = (input.kind ?? "movie").toLowerCase();
	if (!knownKind(kind)) throw new StorageError("kind is movie, tv or music", 400);
	const leaf = folder.split("/").pop() ?? folder;
	const parsed = parseTitle(leaf);
	const name = (input.name ?? "").trim() || parsed.name || leaf;
	if (!name) throw new StorageError("say what the folder is called", 400);
	const year = input.year ?? parsed.year ?? null;
	const titleId = await titles.upsertScanned({ kind, name, year, folder });
	const found = await videosIn(input.storage, folder);
	let recorded = 0;
	const failed: Array<{ path: string; error: string }> = [];
	for (const entry of found.videos) {
		try {
			await files.record({ titleId, kind, path: entry.key, size: entry.size, step: "", downloadId: null, movedFrom: "" });
			recorded += 1;
		} catch (err) {
			failed.push({ path: entry.key, error: err instanceof Error ? err.message : "the library could not be written" });
		}
	}
	return { title_id: titleId, folder, name, year, kind, files: found.videos.length, recorded, failed, more: found.more };
}

/** The titles the library already holds, by the folder they were found in. */
async function ownedFolders(db: Db): Promise<Set<string>> {
	const rows = await db.query<{ folder: string }>("select folder from titles where folder <> ''");
	return new Set(rows.map((row) => String(row.folder)));
}

/**
 * The folders an import may start from: the library's own root (folders a
 * scan has not taken yet) and the store's downloads, with what each holds.
 */
export async function importOverview(input: { db: Db; storage: Storage; libraryRoot?: string; downloadRoot?: string }): Promise<ImportOverview> {
	const library = (input.libraryRoot ?? "library").replace(/^\/+|\/+$/g, "");
	const downloads = (input.downloadRoot ?? "downloads").replace(/^\/+|\/+$/g, "");
	const owned = await ownedFolders(input.db);
	const folders: ImportFolder[] = [];
	const titlesFound = new Set<string>();
	let files = 0;

	for (const at of [library, downloads].filter(Boolean)) {
		let listing: StoredObject[] = [];
		try {
			listing = await input.storage.list(at);
		} catch {
			// A store with no downloads folder answers with nothing, not an error.
			continue;
		}
		for (const entry of listing) {
			if (!entry.dir) {
				if (!isVideo(entry.name) || isJunk(entry.name)) continue;
				const parsed = parseTitle(entry.name);
				files += 1;
				titlesFound.add(`${parsed.name}\u0000${parsed.year ?? ""}`);
				continue;
			}
			if (folders.length >= MAX_FOLDERS) break;
			const inside = await videosIn(input.storage, entry.key);
			const parsed = parseTitle(entry.name);
			const size = inside.videos.reduce((sum, one) => sum + one.size, 0);
			files += inside.videos.length;
			if (parsed.name) titlesFound.add(`${parsed.name}\u0000${parsed.year ?? ""}`);
			folders.push({
				path: entry.key,
				name: entry.name,
				files: inside.videos.length,
				size,
				in_library: owned.has(entry.key),
				title: parsed.name || entry.name,
				year: parsed.year,
			});
		}
	}

	return { folders, counts: { files, titles: titlesFound.size } };
}
