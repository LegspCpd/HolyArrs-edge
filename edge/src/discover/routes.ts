// Explore's browse, genre, catalog and strip routes: what the page asks for
// after its head has arrived.

import type { Router } from "../router";
import { fail, json, readJson, str } from "../http";
import { MetadataClient, MetadataError } from "../metadata/client";
import {
	browseTiles,
	categoryById,
	categoryItems,
	categoryTiles,
	catalogPage,
	CATEGORY_MAX,
	KNOWN_SECTIONS,
	SECTIONS,
	browseTypeOf,
	genreRows,
	genreTargets,
	parseCatalog,
	Tmdb,
	type ProviderCard,
} from "./catalog";

export interface DiscoverOptions {
	/** Where the metadata server is and how it is read. */
	metadata?: { base?: string; language?: string; fetchImpl?: typeof fetch };
	/** The installation token this deployment keeps; empty when it has none yet. */
	token?: () => string | Promise<string>;
	/** Called with a token the metadata server just issued, so it can be kept. */
	remember?: (token: string) => void | Promise<void>;
	/** Called before a route runs; a Response it returns is sent instead. */
	guard?: (req: Request) => Promise<Response | null>;
}

/** The row shapes the New & Popular pages read; nothing is known about the services here. */
const SERVICES_ROW = { id: "np_services", type: "np_services", title: "New on your services" };

/**
 * Explore's lists: the Browse grid and its categories, genre pages, the
 * catalog grid and the New & Popular service rows.
 */
export function registerDiscoverRoutes(router: Router, options: DiscoverOptions): void {
	const route = (handler: (req: Request, params: Record<string, string>) => Promise<Response>) => async (req: Request, params: Record<string, string>) => {
		const refused = options.guard ? await options.guard(req) : null;
		if (refused) return refused;
		try {
			return await handler(req, params);
		} catch (err) {
			if (err instanceof MetadataError) return fail(err.status === 429 ? 503 : err.status, err.message, err.status === 429 ? { "retry-after": "5" } : {});
			return fail(502, "the metadata server could not be read");
		}
	};

	const tmdb = async (): Promise<Tmdb> => {
		const token = options.token ? await options.token() : "";
		const client = new MetadataClient({ ...options.metadata, token });
		return new Tmdb(client, {
			...(options.metadata?.language ? { language: options.metadata.language } : {}),
			...(options.metadata?.fetchImpl ? { fetchImpl: options.metadata.fetchImpl } : {}),
			...(options.remember ? { keep: options.remember } : {}),
		});
	};

	const tabOf = (req: Request): string | null => new URL(req.url).searchParams.get("type");

	// --- the Browse grid ----------------------------------------------------

	router.get(
		"/api/v1/explore/browse",
		route(async (req) => {
			const sw = browseTypeOf(tabOf(req));
			if (!sw) return fail(400, "type must be all, movies or shows");
			const tiles = await browseTiles(await tmdb(), sw);
			return json({ type: sw, tiles, sections: SECTIONS });
		}),
	);

	router.get(
		"/api/v1/explore/browse/section",
		route(async (req) => {
			const sw = browseTypeOf(tabOf(req));
			if (!sw) return fail(400, "type must be all, movies or shows");
			const section = new URL(req.url).searchParams.get("section") ?? "";
			if (!(KNOWN_SECTIONS as readonly string[]).includes(section)) return fail(400, "section is not a Browse section");
			// Only the sections TMDB's own filters reach are filled; the rest answer with no tiles.
			if (!SECTIONS.some((one) => one.id === section)) return json({ type: sw, section, tiles: [] });
			const tiles = await categoryTiles(await tmdb(), sw, section);
			return json({ type: sw, section, tiles });
		}),
	);

	router.get(
		"/api/v1/explore/browse/category",
		route(async (req) => {
			const url = new URL(req.url);
			const sw = browseTypeOf(url.searchParams.get("type"));
			if (!sw) return fail(400, "type must be all, movies or shows");
			const cat = categoryById(url.searchParams.get("id") ?? "");
			if (!cat) return fail(404, "no such Browse category");
			const items = await categoryItems(await tmdb(), sw, cat, CATEGORY_MAX);
			return json({ type: sw, id: cat.id, name: cat.name, section: cat.section, items });
		}),
	);

	// --- a genre page -------------------------------------------------------

	router.get(
		"/api/v1/explore/genre",
		route(async (req) => {
			const url = new URL(req.url);
			const sw = browseTypeOf(url.searchParams.get("type"));
			if (!sw) return fail(400, "type must be all, movies or shows");
			const wanted = (url.searchParams.get("genre") ?? "").trim();
			if (!wanted) return fail(400, "genre must be a TMDB genre id of that type");
			const page = Math.max(1, Math.min(500, Number(url.searchParams.get("page") ?? 1) || 1));
			const reader = await tmdb();
			const targets = await genreTargets(reader, sw, wanted);
			if (!targets) return fail(400, "genre must be a TMDB genre id of that type");
			const rows = await genreRows(reader, targets, page);
			const hero = rows[0]?.items.filter((card) => card.backdrop).slice(0, 6) ?? [];
			return json({ type: sw, genre: { id: targets[0]?.id ?? 0, name: targets[0]?.name ?? "", kind: targets[0]?.kind ?? "movie" }, hero, rows, partial: false });
		}),
	);

	// --- the catalog grid ---------------------------------------------------

	router.get(
		"/api/v1/explore/catalog",
		route(async (req) => {
			const url = new URL(req.url);
			const sw = browseTypeOf(url.searchParams.get("type"));
			if (!sw) return fail(400, "type must be all, movies or shows");
			const page = Math.max(1, Math.min(500, Number(url.searchParams.get("page") ?? 1) || 1));
			const filter = parseCatalog(url.searchParams);
			const answer = await catalogPage(await tmdb(), sw, filter, page);
			return json({ items: answer.items, next: answer.next });
		}),
	);

	// --- New & Popular's service rows ---------------------------------------

	router.get(
		"/api/v1/explore/new/services",
		route(async (req) => {
			const type = browseTypeOf(tabOf(req)) ?? "all";
			return json({ type, row: { ...SERVICES_ROW, items: [] as ProviderCard[] } });
		}),
	);

	router.get(
		"/api/v1/explore/new/service",
		route(async (req) => {
			const url = new URL(req.url);
			const type = browseTypeOf(url.searchParams.get("type")) ?? "all";
			const id = Number(url.searchParams.get("id") ?? 0);
			if (!Number.isInteger(id) || id <= 0) return fail(400, "id must be a watch provider id");
			return json({ type, service: id, building: false, row: { ...SERVICES_ROW, items: [] as ProviderCard[] } });
		}),
	);

	// --- what the page counted ----------------------------------------------

	router.post(
		"/api/v1/explore/counts",
		route(async (req) => {
			const body = await readJson(req);
			if (!body) return fail(400, "body must be {row_type, event}");
			const event = str(body["event"]);
			if (event !== "open" && event !== "ask") return fail(400, "event must be open or ask");
			// A row view is counted in the server build's own table; this deployment keeps no such table.
			return new Response(null, { status: 204 });
		}),
	);

	// Nothing is kept to read back: a fresh deployment has counted nothing yet.
	router.get("/api/v1/explore/counts", () => json({ ok: true }));

	router.post(
		"/api/v1/explore/strip/counts",
		route(async (req) => {
			const body = await readJson(req);
			if (!body) return fail(400, "body must be {event, categories}");
			const event = str(body["event"]);
			const categories = Array.isArray(body["categories"]) ? (body["categories"] as unknown[]).map(String) : [];
			const ok = event === "shown" ? categories.length >= 1 && categories.length <= 40 : event === "open" && categories.length === 1;
			if (!ok) return fail(400, "event must be shown (1 to 40 categories) or open (one category)");
			return new Response(null, { status: 204 });
		}),
	);

	router.del("/api/v1/explore/strip/counts", () => new Response(null, { status: 204 }));
	router.get("/api/v1/explore/strip/counts", () => json({ ok: true }));
}
