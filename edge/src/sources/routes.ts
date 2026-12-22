import type { Router } from "../router";
import { fail, json, readJson, str } from "../http";
import { cards, cardById } from "../catalogs";
import { checkCard, CardError, type Query } from "./card";
import { searchCard, SearchError } from "./search";

export type SourceGuard = (req: Request) => Promise<Response | null>;

function queryOf(body: Record<string, unknown> | null): Query {
	const number = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
	return {
		text: str(body?.["text"]).trim(),
		imdb: str(body?.["imdb"]).trim(),
		tmdb: str(body?.["tmdb"]).trim(),
		tvdb: str(body?.["tvdb"]).trim(),
		season: number(body?.["season"]),
		episode: number(body?.["episode"]),
		kind: str(body?.["kind"]).trim(),
		kinds: Array.isArray(body?.["kinds"]) ? (body?.["kinds"] as unknown[]).map((entry) => String(entry)) : undefined,
		page: number(body?.["page"]),
		limit: number(body?.["limit"]),
	};
}

/**
 * The site cards and a search through one of them. This is the read side of
 * the sources module: it never adds a Source, it asks a card that is already
 * built into the deployment.
 */
export function registerSourceRoutes(router: Router, guard: SourceGuard): void {
	const route = (handler: (req: Request, params: Record<string, string>) => Promise<Response>) => async (req: Request, params: Record<string, string>) => {
		const refused = await guard(req);
		if (refused) return refused;
		try {
			return await handler(req, params);
		} catch (err) {
			if (err instanceof SearchError) return fail(err.status, err.message);
			if (err instanceof CardError) return fail(400, err.message);
			return fail(502, "the site could not be read");
		}
	};

	router.get(
		"/api/v1/sources/cards",
		route(async () =>
			json({
				cards: cards().map((card) => ({
					id: card.id,
					name: card.name,
					about: card.about,
					languages: card.languages,
					kinds: card.kinds,
					private: card.private,
					addresses: card.addresses,
					kinds_of_text: card.search_text ?? "",
				})),
			}),
		),
	);

	router.get(
		"/api/v1/sources/cards/:id",
		route(async (_req, params) => {
			const card = cardById(params["id"] ?? "");
			return card ? json(card) : fail(404, "no such site");
		}),
	);

	router.post(
		"/api/v1/sources/search",
		route(async (req) => {
			const body = await readJson(req);
			const id = str(body?.["id"]);
			const card = cardById(id);
			if (!card) return fail(404, "no such site");
			const query = queryOf(body);
			if (!query.text && !query.imdb && !query.tmdb && !query.tvdb) return fail(400, "say what to search for");
			const result = await searchCard({ card, query });
			return json({ id, address: result.address, url: result.url, count: result.items.length, items: result.items });
		}),
	);

	// A card that is not in the list: what a new site is checked with before it is kept.
	router.post(
		"/api/v1/sources/preview",
		route(async (req) => {
			const body = await readJson(req);
			const card = checkCard(body?.["card"]);
			const query = queryOf(body);
			const result = await searchCard({ card, query });
			return json({ id: card.id, address: result.address, url: result.url, count: result.items.length, items: result.items });
		}),
	);
}
