import type { Router } from "../router";
import { fail, json, readJson, str } from "../http";
import type { Db } from "../db";
import type { Storage } from "../storage/types";
import type { CoreStore } from "../stores/core";
import { TitlesStore } from "../stores/titles";
import { LibraryStore } from "../stores/library";
import { titleView } from "../titles/view";
import { bestMatch, foundTitles } from "./scan";
import { MetadataClient, MetadataError } from "../metadata/client";
import { open, seal } from "../secrets";
import type { ImportGuard } from "../importer/routes";

export interface LibraryOptions {
	db: Db;
	storage?: Storage;
	core: CoreStore;
	secret: string;
	guard: ImportGuard;
	/** The store folder the library lives in; `library` unless the owner moved it. */
	root?: string;
	metadata?: { base?: string; fetchImpl?: typeof fetch; language?: string };
}

const INSTALLATION = "installation";

/** The sizes the picture server answers; anything else is a 400 there. */
const SIZES = new Set(["w92", "w154", "w185", "w300", "w342", "w500", "w780", "w1280", "h632", "original"]);

/**
 * The library as the store holds it: folders the owner put there, each read as
 * a title, matched against the metadata server, and shown with its poster, its
 * year, its rating and its description.
 */
export function registerLibraryRoutes(router: Router, options: LibraryOptions): void {
	const titles = new TitlesStore(options.db);
	const files = new LibraryStore(options.db);
	// Pictures go through this deployment, so the browser never needs the token.
	const picture = "/api/v1/artwork/tmdb";
	const root = (options.root ?? "library").replace(/^\/+|\/+$/g, "");

	/** The metadata client for this deployment, registering once and keeping the token sealed. */
	const client = async (): Promise<MetadataClient> => {
		const sealed = await options.core.setting("metadata", INSTALLATION);
		const token = sealed ? open(sealed, options.secret) : "";
		return new MetadataClient({ ...options.metadata, token });
	};

	/** Keeps a token the client registered, so the next request starts with it. */
	const remember = async (made: MetadataClient, before: string): Promise<void> => {
		const token = made.installation;
		if (!token || token === before) return;
		await options.core.putSetting("metadata", INSTALLATION, seal(token, options.secret));
	};

	const route = (handler: (req: Request, params: Record<string, string>) => Promise<Response>) => async (req: Request, params: Record<string, string>) => {
		const refused = await options.guard(req);
		if (refused) return refused;
		try {
			return await handler(req, params);
		} catch (err) {
			if (err instanceof MetadataError) return fail(err.status, err.message);
			return fail(502, "the store or the metadata server could not be read");
		}
	};

	router.post(
		"/api/v1/library/scan",
		route(async () => {
			if (!options.storage) return fail(503, "no store is configured: set OPENLIST_URL or BLOB_STORE");
			const entries = await options.storage.list(root);
			if (entries.length === 0) return json({ root, found: 0, matched: 0, unmatched: [], note: `nothing is in /${root} yet` });
			const found = foundTitles(entries);
			const meta = await client();
			const before = meta.installation;
			const unmatched: Array<{ name: string; year: number | null; reason: string }> = [];
			let matched = 0;

			for (const one of found) {
				const titleId = await titles.upsertScanned({ kind: "movie", name: one.name, year: one.year, folder: one.folder });
				try {
					const hits = await meta.searchMovie(one.name, one.year);
					const best = bestMatch(one, hits);
					if (!best.hit) {
						unmatched.push({ name: one.name, year: one.year, reason: best.reason });
						continue;
					}
					const detail = await meta.movie(best.hit.id);
					await titles.putMetadata(titleId, {
						tmdb_id: detail.id,
						matched_name: detail.title,
						poster_path: detail.poster_path,
						backdrop_path: detail.backdrop_path,
						overview: detail.overview,
						language: detail.language,
						rating: detail.rating,
						votes: detail.votes,
						runtime: detail.runtime,
						genres: detail.genres.join(","),
						released: detail.released,
						tagline: detail.tagline,
					});
					matched += 1;
				} catch (err) {
					unmatched.push({ name: one.name, year: one.year, reason: err instanceof Error ? err.message : "the metadata server could not be asked" });
				}
			}
			await remember(meta, before);
			return json({ root, found: found.length, matched, unmatched });
		}),
	);

	// The folder the library lives in, in the shape the pages read. On edge there
	// is one: the store's library root.
	router.get(
		"/api/v1/library-folders",
		route(async () =>
			json({
				library_folders: [
					{
						id: 1,
						path: `/${root}`,
						kind: "movie",
						label: options.storage?.kind === "openlist" ? "OpenList" : options.storage ? "Blob" : "Not configured",
						default_pick_rules_id: null,
						free_space: -1,
						health: "ok",
						health_reason: "",
					},
				],
			}),
		),
	);

	// The Library grid: every title a scan found, in the shape the page draws.
	router.get(
		"/api/v1/titles",
		route(async (req) => {
			const url = new URL(req.url);
			const kind = (url.searchParams.get("kind") ?? "").trim();
			const meta = await client();
			const before = meta.installation;
			const list = await titles.library();
			const out: Record<string, unknown>[] = [];
			for (const title of list) {
				if (kind && title.kind !== kind) continue;
				const own = await files.forTitle(title.id);
				out.push(
					titleView({
						title,
						metadata: title.metadata,
						files: own,
						posterUrl: title.metadata?.poster_path ? `${picture}/w500/${title.metadata.poster_path.replace(/^\/+/, "")}` : "",
						backdropUrl: title.metadata?.backdrop_path ? `${picture}/w780/${title.metadata.backdrop_path.replace(/^\/+/, "")}` : "",
					}),
				);
			}
			await remember(meta, before);
			return json({ titles: out });
		}),
	);

	// "lookup" searches the metadata server; :id would otherwise take it as a title.
	router.get(
		"/api/v1/titles/lookup",
		async (req) => {
			const refused = await options.guard(req);
			if (refused) return refused;
			const url = new URL(req.url);
			const words = (url.searchParams.get("q") ?? url.searchParams.get("query") ?? url.searchParams.get("term") ?? "").trim();
			if (!words) return json({ results: [] });
			const meta = await client();
			const before = meta.installation;
			const byId = /^tmdb:(\d+)$/.exec(words);
			const hits = byId?.[1] ? [await meta.movie(Number(byId[1])).catch(() => null)].filter((hit) => hit !== null) : await meta.searchMovie(words, null);
			await remember(meta, before);
			return json({
				results: hits.slice(0, 20).map((hit) => ({
					id: hit.id,
					source: "tmdb",
					name: hit.title,
					year: hit.year,
					overview: hit.overview,
					poster: hit.poster_path ? `${picture}/w342/${hit.poster_path.replace(/^\/+/, "")}` : "",
				})),
			});
		},
	);

	// "owned" is a list, not a title id, so it is answered before :id can take it.
	router.get(
		"/api/v1/titles/owned",
		route(async () => {
			const rows = await options.db.query<{ id: number | string; tmdb: string }>("select id, tmdb from titles where folder <> ''");
			return json({ titles: rows.map((row) => ({ id: Number(row.id), tmdb: row.tmdb })), owned: rows.length });
		}),
	);

	router.get(
		"/api/v1/titles/:id",
		route(async (_req, params) => {
			const id = Number(params["id"] ?? 0);
			const list = await titles.library();
			const title = list.find((entry) => entry.id === id);
			if (!title) return fail(404, "no such title");
			const meta = await client();
			const before = meta.installation;
			const own = await files.forTitle(id);
			const view = titleView({
				title,
				metadata: title.metadata,
				files: own,
				posterUrl: title.metadata?.poster_path ? `${picture}/w500/${title.metadata.poster_path.replace(/^\/+/, "")}` : "",
				backdropUrl: title.metadata?.backdrop_path ? `${picture}/w780/${title.metadata.backdrop_path.replace(/^\/+/, "")}` : "",
			});
			await remember(meta, before);
			// The title page reads a TitleView, not a wrapper.
			return json(view);
		}),
	);

	// A wrong match is fixed by hand: the owner gives the TMDB id and the details follow.
	router.post(
		"/api/v1/library/:id/match",
		route(async (req, params) => {
			const titleId = Number(params["id"] ?? 0);
			const body = await readJson(req);
			const tmdbId = typeof body?.["tmdb_id"] === "number" ? body["tmdb_id"] : Number(str(body?.["tmdb_id"]));
			if (!titleId || !Number.isInteger(tmdbId) || tmdbId <= 0) return fail(400, "give a title id and a TMDB id");
			const meta = await client();
			const before = meta.installation;
			const detail = await meta.movie(tmdbId);
			await titles.putMetadata(titleId, {
				tmdb_id: detail.id,
				matched_name: detail.title,
				poster_path: detail.poster_path,
				backdrop_path: detail.backdrop_path,
				overview: detail.overview,
				language: detail.language,
				rating: detail.rating,
				votes: detail.votes,
				runtime: detail.runtime,
				genres: detail.genres.join(","),
				released: detail.released,
				tagline: detail.tagline,
			});
			await remember(meta, before);
			return json({ ok: true, title: detail.title, year: detail.year, poster_url: meta.imageUrl(detail.poster_path, "w500") });
		}),
	);

	// The search behind the picker a person uses to fix a match.
	router.get(
		"/api/v1/library/search",
		route(async (req) => {
			const url = new URL(req.url);
			const query = (url.searchParams.get("query") ?? "").trim();
			if (!query) return fail(400, "say what to look for");
			const year = Number(url.searchParams.get("year") ?? "");
			const meta = await client();
			const before = meta.installation;
			const hits = await meta.searchMovie(query, Number.isFinite(year) && year > 0 ? year : null);
			await remember(meta, before);
			return json({
				hits: hits.slice(0, 12).map((hit) => ({ ...hit, poster_url: hit.poster_path ? `${picture}/w342/${hit.poster_path.replace(/^\/+/, "")}` : "" })),
			});
		}),
	);

	router.get(
		"/api/v1/library",
		route(async () => {
			const meta = await client();
			const before = meta.installation;
			const list = await titles.library();
			await remember(meta, before);
			return json({
				root,
				titles: list.map((title) => ({
					...title,
					poster_url: title.metadata?.poster_path ? meta.imageUrl(title.metadata.poster_path, "w500") : "",
					backdrop_url: title.metadata?.backdrop_path ? meta.imageUrl(title.metadata.backdrop_path, "w780") : "",
				})),
			});
		}),
	);

	// The pictures are fetched by this deployment and handed on, so the
	// installation token never reaches the browser.
	router.get("/api/v1/artwork/tmdb/:size/:file", async (req, params) => {
		const refused = await options.guard(req);
		if (refused) return refused;
		try {
			const meta = await client();
			const before = meta.installation;
			const size = str(params["size"]) || "w500";
			if (!SIZES.has(size)) return fail(400, "that picture size is not one this server serves");
			const picture = await meta.image(size, str(params["file"]));
			await remember(meta, before);
			const headers = new Headers();
			for (const name of ["content-type", "content-length", "etag", "last-modified"]) {
				const value = picture.headers.get(name);
				if (value) headers.set(name, value);
			}
			headers.set("cache-control", "public, max-age=86400");
			return new Response(picture.body, { status: picture.status, headers });
		} catch (err) {
			return fail(err instanceof MetadataError ? err.status : 502, err instanceof Error ? err.message : "the picture could not be read");
		}
	});
}
