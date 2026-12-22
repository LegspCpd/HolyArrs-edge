import type { Router } from "../router";
import { fail, json, readJson, str } from "../http";
import type { Db } from "../db";
import { clientFor, DownloadError, KINDS, type DownloaderKind } from "./clients";
import { DownloadersStore } from "../stores/downloaders";
import { open, seal } from "../secrets";

export type DownloaderGuard = (req: Request) => Promise<Response | null>;

const LINK = /^(magnet:|https?:\/\/|nzb:\/\/)/i;

function kind(value: unknown): DownloaderKind | null {
	const text = str(value).toLowerCase();
	return (KINDS as string[]).includes(text) ? (text as DownloaderKind) : null;
}

function urlProblem(url: string): string {
	if (!/^https?:\/\/[^\s/]+/.test(url)) return "the address must start with http:// or https://";
	return "";
}

/**
 * Downloaders and their queues. The password is sealed before it is stored and
 * never leaves the server: a listing says only whether one is set.
 */
export function registerDownloadRoutes(router: Router, db: Db, secret: string, guard: DownloaderGuard, options: { fetchImpl?: typeof fetch } = {}): void {
	const store = new DownloadersStore(db);
	const route = (handler: (req: Request, params: Record<string, string>) => Promise<Response>) => async (req: Request, params: Record<string, string>) => {
		const refused = await guard(req);
		if (refused) return refused;
		try {
			return await handler(req, params);
		} catch (err) {
			if (err instanceof DownloadError) return fail(err.status, err.message);
			return fail(500, "the client call failed");
		}
	};

	const idOf = (params: Record<string, string>): number => Number(params["id"] ?? 0);

	router.get(
		"/api/v1/downloaders",
		route(async () => json({ downloaders: await store.list(), kinds: KINDS })),
	);

	router.post(
		"/api/v1/downloaders",
		route(async (req) => {
			const body = await readJson(req);
			const chosen = kind(body?.["kind"]);
			if (!chosen) return fail(400, `kind must be one of ${KINDS.join(", ")}`);
			const name = str(body?.["name"]).trim();
			if (!name) return fail(400, "give the Downloader a name");
			const url = str(body?.["url"]).trim();
			const problem = urlProblem(url);
			if (problem) return fail(400, problem);
			const id = await store.create({
				kind: chosen,
				name,
				url,
				username: str(body?.["username"]),
				password: seal(str(body?.["password"]), secret),
				category: str(body?.["category"]),
			});
			return json({ id }, 201);
		}),
	);

	router.put(
		"/api/v1/downloaders/:id",
		route(async (req, params) => {
			const id = idOf(params);
			const body = await readJson(req);
			const chosen = kind(body?.["kind"]);
			if (!chosen) return fail(400, `kind must be one of ${KINDS.join(", ")}`);
			const url = str(body?.["url"]).trim();
			const problem = urlProblem(url);
			if (problem) return fail(400, problem);
			const password = typeof body?.["password"] === "string" && str(body["password"]) !== "" ? seal(str(body["password"]), secret) : undefined;
			const changed = await store.update(id, {
				kind: chosen,
				name: str(body?.["name"]).trim(),
				url,
				username: str(body?.["username"]),
				password,
				category: str(body?.["category"]),
			});
			return changed ? json({ ok: true }) : fail(404, "no such Downloader");
		}),
	);

	router.del(
		"/api/v1/downloaders/:id",
		route(async (_req, params) => ((await store.del(idOf(params))) ? json({ ok: true }) : fail(404, "no such Downloader"))),
	);

	router.post(
		"/api/v1/downloaders/:id/test",
		route(async (_req, params) => {
			const id = idOf(params);
			const record = await store.record(id);
			if (!record) return fail(404, "no such Downloader");
			const client = clientFor({ ...record, password: open(record.password, secret) }, options);
			try {
				const version = await client.test();
				await store.noteTest(id, version, "");
				return json({ ok: true, version });
			} catch (err) {
				const message = err instanceof DownloadError ? err.message : "the client did not answer";
				await store.noteTest(id, "", message);
				return fail(502, message);
			}
		}),
	);

	router.get(
		"/api/v1/downloaders/:id/items",
		route(async (_req, params) => {
			const record = await store.record(idOf(params));
			if (!record) return fail(404, "no such Downloader");
			const items = await clientFor({ ...record, password: open(record.password, secret) }, options).list();
			return json({ items });
		}),
	);

	router.post(
		"/api/v1/downloaders/:id/items",
		route(async (req, params) => {
			const id = idOf(params);
			const record = await store.record(id);
			if (!record) return fail(404, "no such Downloader");
			const body = await readJson(req);
			const link = str(body?.["link"]).trim();
			if (!LINK.test(link)) return fail(400, "send a magnet, an http address or an nzb:// link");
			const category = str(body?.["category"]) || record.category;
			await clientFor({ ...record, password: open(record.password, secret) }, options).add({ link, name: str(body?.["name"]), category });
			await store.noteGrab({ downloaderId: id, clientId: str(body?.["client_id"]), title: str(body?.["name"]) || str(body?.["title"]), link, category, size: Number(body?.["size"]) || 0 });
			return json({ ok: true }, 201);
		}),
	);

	for (const action of ["pause", "resume"] as const) {
		router.post(
			`/api/v1/downloaders/:id/items/:item/${action}`,
			route(async (_req, params) => {
				const record = await store.record(idOf(params));
				if (!record) return fail(404, "no such Downloader");
				const client = clientFor({ ...record, password: open(record.password, secret) }, options);
				await client[action](params["item"] ?? "");
				return json({ ok: true });
			}),
		);
	}

	router.del(
		"/api/v1/downloaders/:id/items/:item",
		route(async (req, params) => {
			const record = await store.record(idOf(params));
			if (!record) return fail(404, "no such Downloader");
			const deleteFiles = new URL(req.url).searchParams.get("delete_files") === "1";
			await clientFor({ ...record, password: open(record.password, secret) }, options).remove(params["item"] ?? "", deleteFiles);
			return json({ ok: true });
		}),
	);
}
