import type { Router } from "../router";
import { fail, json, readJson, str } from "../http";
import type { Db } from "../db";
import { ASK_STATES, AsksStore, type AskState } from "../stores/asks";
import { knownKind, TitlesStore } from "../stores/titles";

export interface WhoAmI {
	userId: number;
	owner: boolean;
}

/** Who is asking, or a Response to refuse them. */
export type Who = (req: Request) => Promise<WhoAmI | Response>;

/**
 * Asks: someone wants a title, the owner decides, and the grab follows an
 * approval. A member sees their own asks; the owner sees every one.
 */
export function registerRequestRoutes(router: Router, db: Db, who: Who): void {
	const asks = new AsksStore(db);
	const titles = new TitlesStore(db);

	const route = (handler: (req: Request, params: Record<string, string>, me: WhoAmI) => Promise<Response>) => async (req: Request, params: Record<string, string>) => {
		const answer = await who(req);
		if (answer instanceof Response) return answer;
		return handler(req, params, answer);
	};

	router.get(
		"/api/v1/requests",
		route(async (req, _params, me) => {
			const state = new URL(req.url).searchParams.get("state") ?? "";
			if (state && !(ASK_STATES as readonly string[]).includes(state)) return fail(400, `state is one of ${ASK_STATES.join(", ")}`);
			const list = await asks.list(me.owner ? { state: state || undefined } : { askedBy: me.userId, state: state || undefined });
			return json({ requests: list, states: ASK_STATES });
		}),
	);

	router.post(
		"/api/v1/requests",
		route(async (req, _params, me) => {
			const body = await readJson(req);
			if (!body) return fail(400, "send json");
			const name = str(body["name"]).trim();
			if (!name) return fail(400, "say what to ask for");
			const kind = str(body["kind"]).toLowerCase() || "movie";
			if (!knownKind(kind)) return fail(400, "kind is movie, tv or music");
			const imdb = str(body["imdb"]);
			const titleId = typeof body["title_id"] === "number" ? body["title_id"] : 0;
			const title = titleId ? await titles.byId(titleId) : imdb ? await titles.byImdb(imdb) : null;
			const id = await asks.create({
				titleId: title?.id ?? null,
				kind: title?.kind ?? kind,
				name: title?.name ?? name,
				year: title?.year ?? (typeof body["year"] === "number" ? body["year"] : null),
				imdb: title?.imdb ?? imdb,
				askedBy: me.userId,
				note: str(body["note"]),
			});
			return json({ id }, 201);
		}),
	);

	const decide = (state: AskState) =>
		route(async (req, params, me) => {
			if (!me.owner) return fail(403, "only the owner decides");
			const body = await readJson(req);
			const moved = await asks.move(Number(params["id"] ?? 0), state, me.userId, str(body?.["note"]));
			return moved ? json({ ok: true, state }) : fail(404, "no ask waiting for that");
		});

	router.post("/api/v1/requests/:id/approve", decide("approved"));
	router.post("/api/v1/requests/:id/decline", decide("turned_down"));
	router.post("/api/v1/requests/:id/available", decide("available"));

	router.del(
		"/api/v1/requests/:id",
		route(async (_req, params, me) => {
			const id = Number(params["id"] ?? 0);
			const ask = await asks.byId(id);
			if (!ask) return fail(404, "no such ask");
			if (!me.owner && ask.asked_by !== me.userId) return fail(403, "that is not yours to remove");
			const removed = await asks.del(id);
			return removed ? json({ ok: true }) : fail(409, "that ask has already been decided");
		}),
	);

	// The pages ask at /asks, not /requests: same rows, the names the window uses.
	router.get(
		"/api/v1/asks",
		route(async (req, _params, me) => {
			const url = new URL(req.url);
			const state = url.searchParams.get("state") ?? "";
			const list = await asks.list(me.owner ? { state: state || undefined } : { askedBy: me.userId, state: state || undefined });
			return json({ asks: list, requests: list, states: ASK_STATES });
		}),
	);

	router.post(
		"/api/v1/asks",
		route(async (req, _params, me) => {
			const body = await readJson(req);
			if (!body) return fail(400, "send json");
			const kind = str(body["kind"]).toLowerCase() || "movie";
			if (!knownKind(kind)) return fail(400, "kind is movie, tv or music");
			// The dialogs send the details source's id as "tmdb:550" or "imdb:tt....".
			const ident = str(body["id"]) || str(body["source_id"]);
			const [source, value] = ident.includes(":") ? (ident.split(":", 2) as [string, string]) : ["", ""];
			const name = str(body["name"]).trim() || str(body["title"]).trim();
			const imdb = source === "imdb" ? value : str(body["imdb"]);
			const title = value && source === "tmdb" ? await titles.byTmdb(value) : imdb ? await titles.byImdb(imdb) : null;
			if (!title && !name) return fail(400, "say what to ask for");
			const id = await asks.create({
				titleId: title?.id ?? null,
				kind: title?.kind ?? kind,
				name: title?.name ?? name,
				year: title?.year ?? (typeof body["year"] === "number" ? body["year"] : null),
				imdb: title?.imdb ?? imdb,
				askedBy: me.userId,
				note: str(body["note"]),
			});
			return json({ id }, 201);
		}),
	);

	router.post(
		"/api/v1/asks/limit",
		route(async () => json({ ok: true, limit: 0 })),
	);

	router.post(
		"/api/v1/asks/remove",
		route(async (req, _params, me) => {
			const body = await readJson(req);
			const id = typeof body?.["id"] === "number" ? body["id"] : Number(str(body?.["id"]));
			if (!id) return fail(400, "say which ask");
			const ask = await asks.byId(id);
			if (!ask) return fail(404, "no such ask");
			if (!me.owner && ask.asked_by !== me.userId) return fail(403, "that is not yours to remove");
			const removed = await asks.del(id);
			return removed ? json({ ok: true }) : fail(409, "that ask has already been decided");
		}),
	);

}
