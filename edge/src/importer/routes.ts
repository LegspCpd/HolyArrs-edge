import type { Router } from "../router";
import { fail, json, readJson, str } from "../http";
import type { Db } from "../db";
import type { Storage } from "../storage/types";
import { applyImport, planImport } from "./plan";
import { isMusicRules, goodEveryday } from "../mediafiles/rules";
import { LibraryStore } from "../stores/library";
import { knownKind, TitlesStore } from "../stores/titles";
import type { NamingInput } from "../mediafiles/naming";

export type ImportGuard = (req: Request) => Promise<Response | null>;

function namingOf(body: Record<string, unknown> | null, title: { name: string; year: number | null; kind: string }): NamingInput | null {
	const name = str(body?.["name"]).trim() || title.name;
	if (!name) return null;
	const kind = str(body?.["kind"]).toLowerCase() || title.kind;
	if (kind !== "movie" && kind !== "tv" && kind !== "music") return null;
	return {
		kind,
		name,
		year: typeof body?.["year"] === "number" ? body["year"] : title.year,
		step: str(body?.["step"]),
		extension: str(body?.["extension"]) || "mkv",
		season: typeof body?.["season"] === "number" ? body["season"] : undefined,
		episode: typeof body?.["episode"] === "number" ? body["episode"] : undefined,
		episodeTitle: str(body?.["episode_title"]),
		perTitleFolder: body?.["per_title_folder"] !== false,
	};
}

/**
 * Bringing a finished download into the library: what it would do, then doing
 * it. The files live in the store (OpenList or Blob), so an import is a move in
 * the store and a row saying where the file went.
 */
export function registerImportRoutes(router: Router, db: Db, storage: Storage, guard: ImportGuard): void {
	const titles = new TitlesStore(db);
	const library = new LibraryStore(db);

	const route = (handler: (req: Request) => Promise<Response>) => async (req: Request) => {
		const refused = await guard(req);
		if (refused) return refused;
		return handler(req);
	};

	type Target = { ok: true; folder: string; title: { id: number; name: string; year: number | null; kind: string }; naming: NamingInput } | { ok: false; response: Response };

	const target = async (body: Record<string, unknown> | null): Promise<Target> => {
		const titleId = typeof body?.["title_id"] === "number" ? body["title_id"] : 0;
		const title = titleId ? await titles.byId(titleId) : null;
		const folder = str(body?.["folder"]).replace(/^\/+|\/+$/g, "");
		if (!folder) return { ok: false, response: fail(400, "say which folder the download is in") };
		const base = title ?? { id: 0, name: str(body?.["name"]).trim(), year: typeof body?.["year"] === "number" ? (body["year"] as number) : null, kind: str(body?.["kind"]).toLowerCase() || "movie" };
		const picked = { id: base.id ?? 0, name: base.name, year: base.year ?? null, kind: base.kind };
		if (!base.name) return { ok: false, response: fail(400, "say what the release is called") };
		if (!knownKind(base.kind)) return { ok: false, response: fail(400, "kind is movie, tv or music") };
		const naming = namingOf(body, picked);
		if (!naming) return { ok: false, response: fail(400, "that naming is not one this app writes") };
		return { ok: true, folder, title: picked, naming };
	};

	router.post(
		"/api/v1/imports/plan",
		route(async (req) => {
			const body = await readJson(req);
			const got = await target(body);
			if (!got.ok) return got.response;
			const plan = await planImport({ storage, folder: got.folder, naming: got.naming, libraryRoot: str(body?.["library_root"]) || undefined });
			return json({ folder: got.folder, plan });
		}),
	);

	router.post(
		"/api/v1/imports/apply",
		route(async (req) => {
			const body = await readJson(req);
			const got = await target(body);
			if (!got.ok) return got.response;
			const plan = await planImport({ storage, folder: got.folder, naming: got.naming, libraryRoot: str(body?.["library_root"]) || undefined });
			if (plan.steps.length === 0) return fail(409, "there is no release in that folder to bring into the library");
			// A file already in the library is not replaced: the owner decides.
			const clash = await storage.stat(plan.steps[0]?.to ?? "");
			if (clash) return fail(409, `${plan.steps[0]?.to} is already in the library`);
			const done = await applyImport(storage, plan);
			const downloadId = typeof body?.["download_id"] === "number" ? body["download_id"] : null;
			for (const step of done.moved) {
				// A subtitle beside a film is part of the import, not a library file of
				// its own: it would give the title a second "owned" copy and double its size.
				if (step.role !== "video") continue;
				await library.record({
					titleId: got.title.id || null,
					kind: got.title.kind,
					path: step.to,
					size: step.size,
					step: str(body?.["step"]),
					downloadId,
					movedFrom: step.from,
				});
			}
			return json({ moved: done.moved, failed: done.failed, skipped: plan.skipped });
		}),
	);

	router.get(
		"/api/v1/library/files",
		route(async () => json({ files: await library.recent(), defaultRules: goodEveryday(), music: isMusicRules(goodEveryday()) })),
	);
}
