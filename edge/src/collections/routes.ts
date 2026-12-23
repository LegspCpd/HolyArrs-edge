import type { Router } from "../router";
import { fail, json, readJson, str } from "../http";
import type { Db } from "../db";
import { TitlesStore } from "../stores/titles";
import { cleanTag, cleanTags, CollectionsStore, TagsStore, type Collection, type Tag } from "../stores/collections";

/** Refuses a request the person may not make, or null to carry on. */
export type CollectionsGuard = (req: Request) => Promise<Response | null>;

/** One collection in the shape the Library and the series page read. */
interface CollectionView {
	id: number;
	/** `tmdb:<id>` for a collection TMDB knows, "" for one made by hand. */
	source_id: string;
	name: string;
	owned_titles: number;
	/** Newly released movies of a series are added each day; nothing runs that here yet. */
	keep_complete: boolean;
	title_ids: number[];
	tmdb_id: string;
	sort_name: string;
}

/** One tag in the shape a tag box reads: `label` for a suggestion, `name` for a row. */
interface TagView {
	id: number;
	name: string;
	label: string;
	colour: string;
	titles: number;
	downloaders: number;
	sources: number;
	folders: number;
}

const MAX_NAME = 200;
const MAX_COLOUR = 40;

function collectionView(one: Collection): CollectionView {
	return {
		id: one.id,
		source_id: one.tmdb_id ? `tmdb:${one.tmdb_id}` : "",
		name: one.name,
		owned_titles: one.title_ids.length,
		keep_complete: false,
		title_ids: one.title_ids,
		tmdb_id: one.tmdb_id,
		sort_name: one.sort_name,
	};
}

function tagView(one: Tag): TagView {
	// This deployment keeps no Downloader, Source or Library-folder tags, so a
	// tag is only ever on titles here.
	return { id: one.id, name: one.name, label: one.name, colour: one.colour, titles: one.titles, downloaders: 0, sources: 0, folders: 0 };
}

/** The title ids in a body or query value: whole numbers above zero, each once. */
function titleIds(value: unknown): number[] {
	const out: number[] = [];
	const list = Array.isArray(value) ? value : str(value).split(",");
	for (const entry of list) {
		const id = typeof entry === "number" ? entry : Number(str(entry).trim());
		if (!Number.isInteger(id) || id <= 0) continue;
		if (!out.includes(id)) out.push(id);
	}
	return out;
}

function tmdbId(value: unknown): string {
	const text = typeof value === "number" && Number.isFinite(value) ? String(Math.trunc(value)) : str(value).trim();
	return /^\d{1,12}$/.test(text) ? text : "";
}

function duplicate(err: unknown): boolean {
	const message = err instanceof Error ? err.message : String(err);
	return /duplicate key value|unique/i.test(message);
}

/**
 * The series a Library groups movies by, and the tags a person labels titles
 * with. Collections come from TMDB (a TMDB collection id) or are made by hand;
 * a tag exists as soon as something carries it, or sooner.
 */
export function registerCollectionRoutes(router: Router, db: Db, guard: CollectionsGuard): void {
	const titles = new TitlesStore(db);
	const collections = new CollectionsStore(db);
	const tags = new TagsStore(db);

	const route = (handler: (req: Request, params: Record<string, string>) => Promise<Response>) => async (req: Request, params: Record<string, string>) => {
		const refused = await guard(req);
		if (refused) return refused;
		try {
			return await handler(req, params);
		} catch {
			return fail(502, "the store could not be read");
		}
	};

	router.get(
		"/api/v1/collections",
		route(async () => {
			const list = await collections.list();
			return json({ collections: list.map(collectionView) });
		}),
	);

	router.post(
		"/api/v1/collections",
		route(async (req) => {
			const body = await readJson(req);
			if (!body) return fail(400, "send json");
			const name = str(body["name"]).trim();
			if (!name) return fail(400, "say what the collection is called");
			if (name.length > MAX_NAME) return fail(400, `a collection name is at most ${MAX_NAME} characters`);
			const id = await collections.save({ name, tmdb_id: tmdbId(body["tmdb_id"]), sort_name: str(body["sort_name"]).trim().slice(0, MAX_NAME) });
			const wanted = titleIds(body["title_ids"]);
			if (wanted.length > 0) await collections.addTitles(id, wanted);
			const saved = await collections.byId(id);
			return json(collectionView(saved ?? { id, name, tmdb_id: "", sort_name: "", title_ids: [] }), 201);
		}),
	);

	router.del(
		"/api/v1/collections/:id",
		route(async (_req, params) => {
			const id = Number(params["id"] ?? 0);
			if (!Number.isInteger(id) || id <= 0) return fail(404, "no such collection");
			if (!(await collections.remove(id))) return fail(404, "no such collection");
			return new Response(null, { status: 204 });
		}),
	);

	router.post(
		"/api/v1/collections/:id/titles",
		route(async (req, params) => {
			const id = Number(params["id"] ?? 0);
			const body = await readJson(req);
			const wanted = titleIds(body?.["title_ids"]);
			if (wanted.length === 0) return fail(400, "give the title ids to put in the collection");
			if (!(await collections.byId(id))) return fail(404, "no such collection");
			await collections.addTitles(id, wanted);
			const saved = await collections.byId(id);
			return json(collectionView(saved ?? { id, name: "", tmdb_id: "", sort_name: "", title_ids: [] }));
		}),
	);

	router.del(
		"/api/v1/collections/:id/titles",
		route(async (req, params) => {
			const id = Number(params["id"] ?? 0);
			const url = new URL(req.url);
			const body = await readJson(req);
			const wanted = titleIds(body?.["title_ids"] ?? url.searchParams.get("title_ids"));
			if (wanted.length === 0) return fail(400, "give the title ids to take out of the collection");
			if (!(await collections.byId(id))) return fail(404, "no such collection");
			await collections.removeTitles(id, wanted);
			const saved = await collections.byId(id);
			return json(collectionView(saved ?? { id, name: "", tmdb_id: "", sort_name: "", title_ids: [] }));
		}),
	);

	router.get(
		"/api/v1/tags",
		route(async () => json({ tags: (await tags.list()).map(tagView) })),
	);

	router.post(
		"/api/v1/tags",
		route(async (req) => {
			const body = await readJson(req);
			if (!body) return fail(400, "send json");
			const name = cleanTag(str(body["name"]));
			if (!name) return fail(400, "say what the tag is called");
			const saved = await tags.save({ name, colour: str(body["colour"]).trim().slice(0, MAX_COLOUR) });
			return json(tagView(saved), 201);
		}),
	);

	router.put(
		"/api/v1/tags/:id",
		route(async (req, params) => {
			const id = Number(params["id"] ?? 0);
			const body = await readJson(req);
			if (!body) return fail(400, "send json");
			const raw = str(body["name"]).trim();
			const name = raw ? cleanTag(raw) : null;
			if (raw && !name) return fail(400, "say what the tag is called");
			const colour = typeof body["colour"] === "string" ? str(body["colour"]).trim().slice(0, MAX_COLOUR) : null;
			let saved: Tag | null = null;
			try {
				saved = await tags.update(id, { name, colour });
			} catch (err) {
				if (duplicate(err)) return fail(409, "a tag with that name is already saved");
				throw err;
			}
			if (!saved) return fail(404, "no such tag");
			return json(tagView(saved));
		}),
	);

	router.del(
		"/api/v1/tags/:id",
		route(async (_req, params) => {
			const id = Number(params["id"] ?? 0);
			if (!(await tags.remove(id))) return fail(404, "no such tag");
			return new Response(null, { status: 204 });
		}),
	);

	router.get(
		"/api/v1/titles/:id/tags",
		route(async (_req, params) => {
			const id = Number(params["id"] ?? 0);
			if (!(await titles.byId(id))) return fail(404, "no such title");
			return json({ title_id: id, tags: await tags.forTitle(id) });
		}),
	);

	// The tags a title carries are set whole: what is sent is what the title has
	// afterwards, and a tag that is new is made on the way.
	router.post(
		"/api/v1/titles/:id/tags",
		route(async (req, params) => {
			const id = Number(params["id"] ?? 0);
			const body = await readJson(req);
			if (!body || !Array.isArray(body["tags"])) return fail(400, "send the tags as a list");
			if (!(await titles.byId(id))) return fail(404, "no such title");
			return json({ title_id: id, tags: await tags.setTitleTags(id, cleanTags(body["tags"] as unknown[])) });
		}),
	);
}
