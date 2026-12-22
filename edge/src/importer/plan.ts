import type { Storage, StoredObject } from "../storage/types";
import { isJunk, isSidecar, isVideo, targetPath, type NamingInput } from "../mediafiles/naming";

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
	const listing: StoredObject[] = await input.storage.list(input.folder);
	const videos = listing.filter((entry) => !entry.dir && isVideo(entry.name) && !isJunk(entry.name));
	const videosOnTop = videos.length > 0 ? videos : await deepest(input.storage, input.folder);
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
