import type { Router } from "../router";
import { fail, json, readJson, str } from "../http";
import type { Db } from "../db";
import { MEDIA_SERVER_KINDS, mediaServerClient, MediaServerError, type MediaServerKind } from "./client";
import { IntegrationsStore } from "../stores/integrations";
import { open, seal } from "../secrets";
import type { ImportGuard } from "../importer/routes";

function kindOf(value: unknown): MediaServerKind | null {
	const text = str(value).toLowerCase();
	return (MEDIA_SERVER_KINDS as string[]).includes(text) ? (text as MediaServerKind) : null;
}

/**
 * The media servers the owner runs. The token is sealed before it is stored and
 * never comes back out of the API; every call opens it just for that request.
 */
export function registerMediaServerRoutes(router: Router, db: Db, secret: string, guard: ImportGuard, options: { fetchImpl?: typeof fetch } = {}): void {
	const store = new IntegrationsStore(db);
	const route = (handler: (req: Request, params: Record<string, string>) => Promise<Response>) => async (req: Request, params: Record<string, string>) => {
		const refused = await guard(req);
		if (refused) return refused;
		try {
			return await handler(req, params);
		} catch (err) {
			if (err instanceof MediaServerError) return fail(err.status, err.message);
			return fail(502, "the media server could not be reached");
		}
	};

	const idOf = (params: Record<string, string>): number => Number(params["id"] ?? 0);

	router.get(
		"/api/v1/media-servers",
		route(async () => json({ servers: await store.servers(), kinds: MEDIA_SERVER_KINDS })),
	);

	router.post(
		"/api/v1/media-servers",
		route(async (req) => {
			const body = await readJson(req);
			const kind = kindOf(body?.["kind"]);
			if (!kind) return fail(400, `kind is one of ${MEDIA_SERVER_KINDS.join(", ")}`);
			const name = str(body?.["name"]).trim();
			const url = str(body?.["url"]).trim();
			if (!name) return fail(400, "give the server a name");
			if (!/^https?:\/\/[^\s/]+/.test(url)) return fail(400, "the address must start with http:// or https://");
			const sections = Array.isArray(body?.["sections"]) ? (body["sections"] as unknown[]).map((entry) => String(entry)) : [];
			const id = await store.createServer({ kind, name, url, token: seal(str(body?.["token"]), secret), sections });
			return json({ id }, 201);
		}),
	);

	router.put(
		"/api/v1/media-servers/:id",
		route(async (req, params) => {
			const body = await readJson(req);
			const kind = kindOf(body?.["kind"]);
			if (!kind) return fail(400, `kind is one of ${MEDIA_SERVER_KINDS.join(", ")}`);
			const url = str(body?.["url"]).trim();
			if (!/^https?:\/\/[^\s/]+/.test(url)) return fail(400, "the address must start with http:// or https://");
			const token = typeof body?.["token"] === "string" && str(body["token"]) !== "" ? seal(str(body["token"]), secret) : undefined;
			const sections = Array.isArray(body?.["sections"]) ? (body["sections"] as unknown[]).map((entry) => String(entry)) : [];
			const changed = await store.updateServer(idOf(params), { kind, name: str(body?.["name"]).trim(), url, token, sections });
			return changed ? json({ ok: true }) : fail(404, "no such server");
		}),
	);

	router.del(
		"/api/v1/media-servers/:id",
		route(async (_req, params) => ((await store.deleteServer(idOf(params))) ? json({ ok: true }) : fail(404, "no such server"))),
	);

	router.post(
		"/api/v1/media-servers/:id/test",
		route(async (_req, params) => {
			const id = idOf(params);
			const record = await store.server(id);
			if (!record) return fail(404, "no such server");
			try {
				const version = await mediaServerClient({ ...record, token: open(record.token, secret) }, options).test();
				await store.noteServerTest(id, version, "");
				return json({ ok: true, version });
			} catch (err) {
				const message = err instanceof MediaServerError ? err.message : "the server did not answer";
				await store.noteServerTest(id, "", message);
				return fail(502, message);
			}
		}),
	);

	router.get(
		"/api/v1/media-servers/:id/sections",
		route(async (_req, params) => {
			const record = await store.server(idOf(params));
			if (!record) return fail(404, "no such server");
			return json({ sections: await mediaServerClient({ ...record, token: open(record.token, secret) }, options).sections() });
		}),
	);

	router.post(
		"/api/v1/media-servers/:id/refresh",
		route(async (req, params) => {
			const record = await store.server(idOf(params));
			if (!record) return fail(404, "no such server");
			const body = await readJson(req);
			const sections = Array.isArray(body?.["sections"]) ? (body["sections"] as unknown[]).map((entry) => String(entry)) : undefined;
			await mediaServerClient({ ...record, token: open(record.token, secret) }, options).refresh(sections);
			return json({ ok: true });
		}),
	);
}
