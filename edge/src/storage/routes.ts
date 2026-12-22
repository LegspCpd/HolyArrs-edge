import type { Router } from "../router";
import { fail, json, readJson, str } from "../http";
import { StorageError, cleanKey, type Storage } from "./types";

/** Answers a Response to refuse the call, or null to let it through. */
export type Guard = (req: Request) => Promise<Response | null>;

function joinKey(folder: string, name: string): string {
	const dir = cleanKey(folder);
	const file = cleanKey(name);
	if (!file || file.includes("/")) throw new StorageError("the file name must be one name", 400);
	return dir ? `${dir}/${file}` : file;
}

/**
 * The store's own endpoints: list, stat, upload, download, delete, move. They
 * are what the Storage settings page and any future artwork or backup writer
 * talk to, so no caller ever needs to know which store is behind them.
 */
export function registerStorageRoutes(router: Router, storage: Storage, guard: Guard): void {
	const route = (handler: (req: Request) => Promise<Response>) => async (req: Request) => {
		const refused = await guard(req);
		if (refused) return refused;
		try {
			return await handler(req);
		} catch (err) {
			if (err instanceof StorageError) return fail(err.status, err.message);
			return fail(500, "the store failed");
		}
	};

	const query = (req: Request, name: string): string => new URL(req.url).searchParams.get(name) ?? "";

	router.get(
		"/api/v1/storage",
		route(async () => json({ driver: storage.kind, root: storage.root })),
	);

	router.get(
		"/api/v1/storage/list",
		route(async (req) => json({ path: query(req, "path"), objects: await storage.list(query(req, "path")) })),
	);

	router.get(
		"/api/v1/storage/stat",
		route(async (req) => {
			const key = query(req, "path");
			if (!key) return fail(400, "say which path");
			const found = await storage.stat(key);
			return found ? json(found) : fail(404, "no such object");
		}),
	);

	router.post(
		"/api/v1/storage/mkdir",
		route(async (req) => {
			const body = await readJson(req);
			const path = cleanKey(str(body?.["path"]));
			if (!path) return fail(400, "say which folder");
			await storage.mkdir(path);
			return json({ ok: true, path });
		}),
	);

	router.post(
		"/api/v1/storage/upload",
		route(async (req) => {
			const folder = query(req, "path");
			const wanted = query(req, "name");
			const type = req.headers.get("content-type") ?? "";
			let key: string;
			let body: ReadableStream<Uint8Array> | Uint8Array | ArrayBuffer;
			if (type.startsWith("multipart/form-data")) {
				const form = await req.formData();
				const file = form.get("file");
				if (!(file instanceof File)) return fail(400, "send the bytes in a field named file");
				key = joinKey(folder, wanted || file.name);
				body = file.stream();
			} else {
				if (!wanted) return fail(400, "a raw upload needs ?name=");
				if (!req.body) return fail(400, "send the bytes");
				key = joinKey(folder, wanted);
				body = req.body;
			}
			await storage.put(key, body);
			const saved = await storage.stat(key);
			return json({ ok: true, key, size: saved?.size ?? 0 });
		}),
	);

	router.get(
		"/api/v1/storage/file",
		route(async (req) => {
			const key = query(req, "path");
			if (!key) return fail(400, "say which file");
			return storage.get(key, req.headers.get("range"));
		}),
	);

	router.del(
		"/api/v1/storage/file",
		route(async (req) => {
			const key = query(req, "path");
			if (!key) return fail(400, "say which file");
			await storage.del(key);
			return json({ ok: true });
		}),
	);

	router.post(
		"/api/v1/storage/move",
		route(async (req) => {
			const body = await readJson(req);
			const from = cleanKey(str(body?.["from"]));
			const to = cleanKey(str(body?.["to"]));
			if (!from || !to) return fail(400, "say from and to");
			await storage.move(from, to);
			return json({ ok: true, from, to });
		}),
	);
}
