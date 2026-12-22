import { StorageError, type Storage, type StoredObject } from "../storage/types";
import { isJunk, isSidecar, isVideo, targetPath, type NamingInput } from "../mediafiles/naming";
import { isArchive, listZip, readZipEntry, safeEntryName, unsupportedArchive, ZipError } from "./unzip";

export interface PlanStep {
	from: string;
	to: string;
	size: number;
	/** What this file is, in a word: the release itself, or a subtitle beside it. */
	role: "video" | "subtitle";
}

export interface ImportPlan {
	steps: PlanStep[];
	/** Files left where they are, and why. */
	skipped: Array<{ path: string; reason: string }>;
}

export interface PlanInput {
	storage: Storage;
	/** The folder the download left its files in. */
	folder: string;
	naming: NamingInput;
	/** Where the library lives inside the store. */
	libraryRoot?: string;
}

/**
 * What an import would do, without doing it: the biggest video in the folder
 * becomes the release, the subtitle files that sit beside it come along, and
 * everything else stays where it is.
 */
export async function planImport(input: PlanInput): Promise<ImportPlan> {
	let listing: StoredObject[] = await input.storage.list(input.folder);
	let videos = listing.filter((entry) => !entry.dir && isVideo(entry.name) && !isJunk(entry.name));
	let videosOnTop = videos.length > 0 ? videos : await deepest(input.storage, input.folder);
	void videos;
	// A release that arrived as a zip is opened first, then read like any other.
	if (videosOnTop.length === 0) {
		try {
			const opened = await unpackArchive(input.storage, input.folder);
			if (opened) {
				listing = await input.storage.list(opened.folder);
				const found = listing.filter((entry) => !entry.dir && isVideo(entry.name) && !isJunk(entry.name));
				// An archive that kept its own folder is looked into one level.
				videosOnTop = found.length > 0 ? found : await deepest(input.storage, opened.folder);
			}
		} catch (err) {
			if (err instanceof ZipError) throw new StorageError(err.message, 409);
			throw err;
		}
	}
	if (videosOnTop.length === 0) {
		return { steps: [], skipped: listing.map((entry) => ({ path: entry.key, reason: "not a video" })) };
	}

	const release = videosOnTop.reduce((best, entry) => (entry.size > best.size ? entry : best));
	const library = (input.libraryRoot ?? "library").replace(/^\/+|\/+$/g, "");
	const extension = release.name.slice(release.name.lastIndexOf(".") + 1);
	const target = `${library}/${targetPath({ ...input.naming, extension })}`;

	const steps: PlanStep[] = [{ from: release.key, to: target, size: release.size, role: "video" }];
	const skipped: Array<{ path: string; reason: string }> = [];
	const targetDirectory = target.slice(0, target.lastIndexOf("/"));
	const base = release.name.slice(0, release.name.lastIndexOf("."));

	for (const entry of listing) {
		if (entry.dir || entry.key === release.key) continue;
		if (isJunk(entry.name)) {
			skipped.push({ path: entry.key, reason: "junk" });
			continue;
		}
		if (isSidecar(entry.name)) {
			const sameBase = entry.name.startsWith(base) || /^subtitle|\.(eng|chs|cht|chi|jpn|jpn|jap)\./i.test(entry.name);
			if (!sameBase) {
				skipped.push({ path: entry.key, reason: "a subtitle for another file" });
				continue;
			}
			steps.push({ from: entry.key, to: `${targetDirectory}/${entry.name}`, size: entry.size, role: "subtitle" });
			continue;
		}
		skipped.push({ path: entry.key, reason: videosOnTop.length > 1 ? "another video in the folder" : "not the release" });
	}
	return { steps, skipped };
}

/** The largest archive this deployment will open in memory, in bytes. */
const MAX_ARCHIVE = 512 << 20;

/**
 * Opens a zip beside the release and writes what is inside it next to the
 * archive, so the plan that follows sees the film. A rar or 7z says so.
 */
export async function unpackArchive(storage: Storage, folder: string): Promise<{ folder: string; files: number } | null> {
	const listing = await storage.list(folder);
	const archives = listing.filter((entry) => !entry.dir && (isArchive(entry.name) || unsupportedArchive(entry.name)));
	if (archives.length !== 1) return null;
	const archive = archives[0] as StoredObject;
	if (unsupportedArchive(archive.name)) throw new ZipError(`${archive.name}: rar and 7z archives are not opened by this deployment`);
	if (archive.size > MAX_ARCHIVE) throw new ZipError(`${archive.name} is larger than the 512 MB this deployment opens`);
	const response = await storage.get(archive.key);
	const bytes = new Uint8Array(await response.arrayBuffer());
	const target = `${folder}/${archive.name.replace(/\.zip$/i, "")}`;
	let files = 0;
	for (const entry of listZip(bytes)) {
		const name = safeEntryName(entry.name);
		if (!name || name.endsWith("/")) continue;
		const leaf = name.split("/").pop() ?? "";
		if (isJunk(leaf)) continue;
		await storage.put(`${target}/${name}`, await readZipEntry(bytes, entry));
		files += 1;
	}
	return { folder: target, files };
}

/** One level down, for a folder that holds only the release's own folder. */
async function deepest(storage: Storage, folder: string): Promise<StoredObject[]> {
	const found: StoredObject[] = [];
	const listing = await storage.list(folder);
	for (const entry of listing) {
		if (!entry.dir) continue;
		const inner = await storage.list(entry.key);
		for (const child of inner) if (!child.dir && isVideo(child.name) && !isJunk(child.name)) found.push(child);
	}
	return found;
}

/** Does what the plan says, and answers what it did. */
export async function applyImport(storage: Storage, plan: ImportPlan): Promise<{ moved: PlanStep[]; failed: Array<{ step: PlanStep; error: string }> }> {
	const moved: PlanStep[] = [];
	const failed: Array<{ step: PlanStep; error: string }> = [];
	for (const step of plan.steps) {
		try {
			const folder = step.to.slice(0, step.to.lastIndexOf("/"));
			if (folder) await storage.mkdir(folder);
			await storage.move(step.from, step.to);
			moved.push(step);
		} catch (err) {
			failed.push({ step, error: err instanceof Error ? err.message : "the store refused the move" });
		}
	}
	return { moved, failed };
}
