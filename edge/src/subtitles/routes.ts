import type { Router } from "../router";
import { fail, json, readJson, str } from "../http";
import type { Db } from "../db";
import type { Storage } from "../storage/types";
import { LibraryStore } from "../stores/library";
import { isSidecar } from "../mediafiles/naming";
import { StorageError } from "../storage/types";

export type SubtitleGuard = (req: Request) => Promise<Response | null>;

const MAX_SUBTITLE = 2 << 20;

/**
 * Subtitles that sit beside a file in the store: what is there, saving one the
 * owner brings, and removing one. A search of outside sites is a different job
 * and this deployment has none configured.
 */
export function registerSubtitleRoutes(router: Router, db: Db, storage: Storage, guard: SubtitleGuard): void {
	const files = new LibraryStore(db);

	const route = (handler: (req: Request, params: Record<string, string>) => Promise<Response>) => async (req: Request, params: Record<string, string>) => {
		const refused = await guard(req);
		if (refused) return refused;
		try {
			return await handler(req, params);
		} catch (err) {
			if (err instanceof StorageError) return fail(err.status, err.message);
			return fail(502, "the store could not be read");
		}
	};

	/** The folder a library file sits in, and its name without an extension. */
	const besideOf = (path: string): { folder: string; base: string } => {
		const at = path.lastIndexOf("/");
		const name = at < 0 ? path : path.slice(at + 1);
		const dot = name.lastIndexOf(".");
		return { folder: at < 0 ? "" : path.slice(0, at), base: dot < 0 ? name : name.slice(0, dot) };
	};

	router.get(
		"/api/v1/titles/:id/subtitles",
		route(async (_req, params) => {
			const titleId = Number(params["id"] ?? 0);
			const own = await files.forTitle(titleId);
			const out: Array<{ file: string; language: string; path: string; bytes: number }> = [];
			for (const one of own) {
				const { folder, base } = besideOf(one.path);
				for (const entry of await storage.list(folder)) {
					if (entry.dir || !isSidecar(entry.name)) continue;
					if (entry.name !== `${base}.srt` && !entry.name.startsWith(`${base}.`)) continue;
					// "film.en.srt" and "film.zh-hans.srt": the first part after the name is the language.
					const rest = entry.name.slice(base.length + 1).split(".");
					const language = rest.length >= 2 ? (rest[0] ?? "").toLowerCase() : "";
					out.push({ file: one.path, language, path: entry.key, bytes: entry.size });
				}
			}
			return json({ subtitles: out });
		}),
	);

	router.post(
		"/api/v1/titles/:id/subtitles",
		route(async (req, params) => {
			const titleId = Number(params["id"] ?? 0);
			const own = await files.forTitle(titleId);
			if (own.length === 0) return fail(404, "that title has no file in the library");
			const body = await readJson(req);
			const language = str(body?.["language"]).trim().toLowerCase() || "und";
			const text = str(body?.["content"]);
			if (!text.trim()) return fail(400, "send the subtitle as content, base64 or plain text");
			if (text.length > MAX_SUBTITLE) return fail(413, "that subtitle is larger than 2 MB");
			if (!/^[a-z]{2,3}(-[a-z]{2,4})?$/.test(language)) return fail(400, "language is a code such as en, zh or pt-br");
			const target = own[0];
			if (!target) return fail(404, "that title has no file in the library");
			const { folder, base } = besideOf(target.path);
			const key = `${folder}/${base}.${language}.srt`;
			await storage.put(key, new TextEncoder().encode(text));
			return json({ ok: true, path: key, language }, 201);
		}),
	);

	router.del(
		"/api/v1/titles/:id/subtitles",
		route(async (req, params) => {
			const titleId = Number(params["id"] ?? 0);
			const path = new URL(req.url).searchParams.get("path") ?? "";
			if (!path) return fail(400, "say which subtitle");
			const own = await files.forTitle(titleId);
			const { folder } = besideOf(own[0]?.path ?? "");
			// Only a subtitle beside this title's own file, never another title's.
			if (!folder || !path.startsWith(`${folder}/`) || !isSidecar(path)) return fail(403, "that file is not this title's subtitle");
			await storage.del(path);
			return json({ ok: true });
		}),
	);
}
