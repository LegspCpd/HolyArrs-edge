// The lists Explore draws: TMDB genre and discover answers read through the
// metadata server, turned into the cards and tiles the web app reads.

import { MetadataError, type MetadataClient } from "../metadata/client";

export type Kind = "movie" | "show";
export type BrowseType = "all" | "movies" | "shows";

export type Query = Record<string, string | number | undefined>;

/** A genre as TMDB lists it. */
export interface Genre {
	id: number;
	name: string;
}

/** One card: the ProviderItem the app draws a movie or show with. */
export interface ProviderCard {
	tmdb_id: string;
	kind: Kind;
	name: string;
	year?: number;
	poster: string | null;
	backdrop: string | null;
	overview: string;
	genres: string[];
	in_library: false;
}

/** A row of a TMDB list, whichever kind it came from. */
export interface TmdbRow {
	id: number;
	title: string;
	name: string;
	release_date: string;
	first_air_date: string;
	overview: string;
	poster_path: string;
	backdrop_path: string;
	genre_ids: number[];
	adult: boolean;
	popularity: number;
	vote_average: number;
	vote_count: number;
	original_language: string;
}

/** One tile of Search's Browse grid. */
export interface BrowseTile {
	kind: Kind;
	genre: number;
	genre_name: string;
	name: string;
	backdrop: string;
	from: string;
	both?: boolean;
}

/** A tile of a Browse section's categories. */
export interface CategoryTile extends BrowseTile {
	category: string;
	section: string;
	count: number;
}

/** The fewest titles with a backdrop a genre or category needs to show. */
export const BROWSE_MIN = 12;
/** The most cards one row holds. */
export const ROW_MAX = 20;
/** The most titles a Browse category view shows. */
export const CATEGORY_MAX = 40;
/** The most titles one catalog answer holds. */
export const CATALOG_WANT = 18;
/** The last page TMDB serves. */
export const CATALOG_MAX_PAGE = 500;

/** The shorter name a tile shows for a genre. */
const TILE_NAME: Record<string, string> = { "Science Fiction": "Sci-Fi" };

/** TMDB's TV genres that are two movie genres in one. */
const SHOW_SPLIT: Record<string, string[]> = {
	"Sci-Fi & Fantasy": ["Science Fiction", "Fantasy"],
	"Action & Adventure": ["Action", "Adventure"],
	"War & Politics": ["War"],
};

/** The combined TV genre a movie genre merges into. */
export const SHOW_GENRE: Record<string, string> = {
	"Science Fiction": "Sci-Fi & Fantasy",
	Fantasy: "Sci-Fi & Fantasy",
	Action: "Action & Adventure",
	Adventure: "Action & Adventure",
	War: "War & Politics",
};

/** Combined TV genres get no tile of their own: the split genres stand in for them. */
const COMBINED = new Set(Object.keys(SHOW_SPLIT));

/** `language` the genre lists are read in, so the names the app knows are the ones TMDB sends. */
const GENRE_LANGUAGE = "en-US";

/** Every Browse section the server build knows; only some can be filled here. */
export const KNOWN_SECTIONS = ["genres", "moods", "stories", "worlds", "eras", "world", "collections"] as const;

/** The Browse sections this deployment fills, in display order. */
export const SECTIONS: Array<{ id: string; title: string }> = [
	{ id: "eras", title: "Eras" },
	{ id: "world", title: "Around the world" },
];

/** The filters one kind of a category is asked for. */
export interface Filter {
	genres?: string;
	lang?: string;
	from?: string;
	to?: string;
}

/** One Browse category. */
export interface Category {
	id: string;
	section: string;
	name: string;
	movie?: Filter;
	show?: Filter;
}

function decade(id: string, name: string, from: string, to: string): Category {
	return { id, section: "eras", name, movie: { from, to }, show: { from, to } };
}

/** The categories this deployment can fill: the ones TMDB's discover filters reach without keywords. */
export const CATEGORIES: Category[] = [
	{ id: "classics", section: "eras", name: "Classics before 1970", movie: { to: "1969-12-31" }, show: { to: "1969-12-31" } },
	decade("70s", "70s", "1970-01-01", "1979-12-31"),
	decade("80s", "80s", "1980-01-01", "1989-12-31"),
	decade("90s", "90s", "1990-01-01", "1999-12-31"),
	decade("2000s", "2000s", "2000-01-01", "2009-12-31"),
	decade("2010s", "2010s", "2010-01-01", "2019-12-31"),
	{ id: "classic-animation", section: "eras", name: "Classic animation", movie: { genres: "16", to: "1999-12-31" }, show: { genres: "16", to: "1999-12-31" } },

	{ id: "korean", section: "world", name: "Korean", movie: { lang: "ko" }, show: { lang: "ko" } },
	{ id: "japanese", section: "world", name: "Japanese", movie: { lang: "ja" }, show: { lang: "ja" } },
	{ id: "spanish", section: "world", name: "Spanish", movie: { lang: "es" }, show: { lang: "es" } },
	{ id: "french", section: "world", name: "French", movie: { lang: "fr" }, show: { lang: "fr" } },
	{ id: "hindi", section: "world", name: "Bollywood & Hindi", movie: { lang: "hi" }, show: { lang: "hi" } },
	{ id: "italian", section: "world", name: "Italian", movie: { lang: "it" }, show: { lang: "it" } },
	{ id: "german", section: "world", name: "German", movie: { lang: "de" }, show: { lang: "de" } },
	{ id: "chinese", section: "world", name: "Chinese", movie: { lang: "zh" }, show: { lang: "zh" } },
];

export function categoryById(id: string): Category | undefined {
	return CATEGORIES.find((c) => c.id === id);
}

/** Reads ?type=; anything else is not a tab. */
export function browseTypeOf(value: string | null): BrowseType | null {
	const v = (value ?? "").trim();
	if (v === "" || v === "all") return "all";
	if (v === "movies" || v === "shows") return v;
	return null;
}

export function kindsOf(sw: BrowseType): Kind[] {
	return sw === "movies" ? ["movie"] : sw === "shows" ? ["show"] : ["movie", "show"];
}

/** The kind a genre list is read for, and the discover path it fills. */
export function discoverPath(kind: Kind): string {
	return kind === "show" ? "discover/tv" : "discover/movie";
}

function listPath(kind: Kind): string {
	return kind === "show" ? "tv" : "movie";
}

/** The date field a kind's discover filter and sort use. */
function dateKey(kind: Kind): string {
	return kind === "show" ? "first_air_date" : "primary_release_date";
}

/** Where the app serves a poster or a backdrop from, at one of the server's sizes. */
export function picture(path: string, size: string): string | null {
	const file = String(path ?? "").replace(/^\/+/, "");
	return file ? `/api/v1/artwork/tmdb/${size}/${file}` : null;
}

function dateOf(row: TmdbRow, kind: Kind): string {
	return kind === "show" ? row.first_air_date : row.release_date;
}

function nameOf(row: TmdbRow, kind: Kind): string {
	return kind === "show" ? row.name : row.title;
}

export function cardOf(row: TmdbRow, kind: Kind, names: Map<number, string>): ProviderCard {
	const date = dateOf(row, kind);
	const year = /^\d{4}/.test(date) ? Number(date.slice(0, 4)) : null;
	const genres = row.genre_ids.map((id) => names.get(id) ?? "").filter(Boolean);
	return {
		tmdb_id: String(row.id),
		kind,
		name: nameOf(row, kind),
		...(year ? { year } : {}),
		poster: picture(row.poster_path, "w500"),
		backdrop: picture(row.backdrop_path, "w780"),
		overview: row.overview,
		genres,
		in_library: false,
	};
}

function rowOf(raw: Record<string, unknown>): TmdbRow {
	const genreIDs = Array.isArray(raw["genre_ids"]) ? (raw["genre_ids"] as unknown[]).map(Number).filter((n) => Number.isFinite(n)) : [];
	return {
		id: Number(raw["id"] ?? 0),
		title: String(raw["title"] ?? ""),
		name: String(raw["name"] ?? ""),
		release_date: String(raw["release_date"] ?? ""),
		first_air_date: String(raw["first_air_date"] ?? ""),
		overview: String(raw["overview"] ?? ""),
		poster_path: String(raw["poster_path"] ?? ""),
		backdrop_path: String(raw["backdrop_path"] ?? ""),
		genre_ids: genreIDs,
		adult: raw["adult"] === true,
		popularity: Number(raw["popularity"] ?? 0),
		vote_average: Number(raw["vote_average"] ?? 0),
		vote_count: Number(raw["vote_count"] ?? 0),
		original_language: String(raw["original_language"] ?? ""),
	};
}

/**
 * TMDB read the way the discover engine reads it: the lists come back whole,
 * so a show's name and first air date are read as such.
 */
export class Tmdb {
	private readonly client: MetadataClient;
	private readonly doFetch: typeof fetch;
	private readonly keep?: (token: string) => Promise<void> | void;
	readonly language: string;

	constructor(client: MetadataClient, options: { language?: string; fetchImpl?: typeof fetch; keep?: (token: string) => Promise<void> | void } = {}) {
		this.client = client;
		this.doFetch = options.fetchImpl ?? ((input, init) => fetch(input, init));
		this.keep = options.keep;
		this.language = options.language ?? "zh-CN";
	}

	/** The installation token, registering one the first time it is needed. */
	private async token(again = false): Promise<string> {
		if (this.client.registered && !again) return this.client.installation;
		const made = await this.client.register();
		await this.keep?.(made);
		return made;
	}

	private async get(url: URL, token: string): Promise<Response> {
		return this.doFetch(url.toString(), {
			headers: { accept: "application/json", authorization: `Bearer ${token}` },
			signal: AbortSignal.timeout(15000),
		});
	}

	/** One TMDB answer as it comes: a list holds `results`, a genre list `genres`. */
	async answer(path: string, query: Query = {}): Promise<Record<string, unknown>> {
		const url = new URL(`${this.client.base}/metadata/v1/tmdb/${String(path).replace(/^\/+/, "")}`);
		for (const [key, value] of Object.entries({ language: this.language, include_adult: "false", ...query })) {
			if (value !== undefined && value !== "") url.searchParams.set(key, String(value));
		}
		let token = await this.token();
		let response = await this.get(url, token);
		if (response.status === 401) {
			token = await this.token(true);
			response = await this.get(url, token);
		}
		if (response.status === 404) throw new MetadataError("the metadata server has nothing for that", 404);
		if (response.status === 429) throw new MetadataError("the metadata server is busy; try again in a minute", 429);
		if (!response.ok) throw new MetadataError(`the metadata server answered ${response.status}`, 502);
		const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
		if (!body) throw new MetadataError("the metadata server sent something that is not an answer", 502);
		return body;
	}

	/** One page of a list, and how many pages it holds. */
	async paged(path: string, query: Query = {}, page = 1): Promise<{ rows: TmdbRow[]; pages: number }> {
		const body = await this.answer(path, { ...query, page });
		const listed = Array.isArray(body["results"]) ? (body["results"] as Record<string, unknown>[]) : [];
		const rows = listed.map(rowOf).filter((row) => row.id > 0 && !row.adult);
		const pages = typeof body["total_pages"] === "number" ? Number(body["total_pages"]) : 0;
		return { rows, pages };
	}

	async list(path: string, query: Query = {}, page = 1): Promise<TmdbRow[]> {
		return (await this.paged(path, query, page)).rows;
	}

	async genres(kind: Kind): Promise<Genre[]> {
		const body = await this.answer(`genre/${listPath(kind)}/list`, { language: GENRE_LANGUAGE });
		const listed = Array.isArray(body["genres"]) ? (body["genres"] as Record<string, unknown>[]) : [];
		return listed
			.map((entry) => ({ id: Number(entry["id"] ?? 0), name: String(entry["name"] ?? "") }))
			.filter((genre) => genre.id > 0 && genre.name !== "");
	}

	async genreNames(kind: Kind): Promise<Map<number, string>> {
		return new Map((await this.genres(kind)).map((genre) => [genre.id, genre.name]));
	}
}

/** Runs `work` over `items`, at most `size` at a time, keeping the order. */
async function inRounds<T, R>(items: T[], size: number, work: (item: T) => Promise<R>): Promise<R[]> {
	const out = new Array<R>(items.length);
	for (let at = 0; at < items.length; at += size) {
		const round = items.slice(at, at + size);
		await Promise.all(round.map(async (item, i) => (out[at + i] = await work(item))));
	}
	return out;
}

/** The kind and names a title's genre counts for: under All a combined TV genre counts as its movie genres. */
function coverGenre(sw: BrowseType, kind: Kind, name: string): Array<[Kind, string]> {
	if (sw === "all" && kind === "show") {
		const split = SHOW_SPLIT[name];
		if (split) return split.map((one) => ["movie" as Kind, one]);
	}
	return [[kind, name]];
}

/** One genre's candidates, before a backdrop is picked for its tile. */
interface Candidate {
	kind: Kind;
	name: string;
	weight: number;
	rows: TmdbRow[];
}

/**
 * The Browse grid's genre tiles: every genre of the tab with BROWSE_MIN titles
 * that have a backdrop, biggest first. Each backdrop is used once, and a name
 * shows once, so under All both kinds share one tile.
 */
export async function browseTiles(tmdb: Tmdb, sw: BrowseType, pages = 2): Promise<BrowseTile[]> {
	const lists = new Map<Kind, Genre[]>();
	const by = new Map<string, Candidate>();
	for (const kind of kindsOf(sw)) {
		const genres = await tmdb.genres(kind);
		lists.set(kind, genres);
		const names = new Map(genres.map((genre) => [genre.id, genre.name]));
		const rows: TmdbRow[] = [];
		for (let page = 1; page <= pages; page++) {
			try {
				rows.push(...(await tmdb.list(discoverPath(kind), { sort_by: "popularity.desc", "vote_count.gte": 20 }, page)));
			} catch (err) {
				// A later page that fails keeps the titles already read.
				if (page === 1) throw err;
				break;
			}
		}
		for (const row of rows) {
			if (!row.backdrop_path) continue;
			for (const genre of row.genre_ids.map((id) => names.get(id) ?? "").filter(Boolean)) {
				for (const [at, name] of coverGenre(sw, kind, genre)) {
					const key = `${at}|${name}`;
					const found = by.get(key) ?? { kind: at, name, weight: 0, rows: [] };
					found.weight += 1 + row.popularity / 100;
					found.rows.push(row);
					by.set(key, found);
				}
			}
		}
	}
	const list = [...by.values()].sort((a, b) => {
		if (a.weight !== b.weight) return b.weight - a.weight;
		if (a.name !== b.name) return a.name < b.name ? -1 : 1;
		return a.kind < b.kind ? -1 : 1;
	});
	const used = new Set<string>();
	const named = new Set<string>();
	const out: BrowseTile[] = [];
	for (const cand of list) {
		if (named.has(cand.name) || COMBINED.has(cand.name) || cand.rows.length < BROWSE_MIN) continue;
		const rows = [...cand.rows].sort((a, b) => b.popularity - a.popularity);
		const pick = rows.find((row) => !used.has(row.backdrop_path));
		if (!pick) continue;
		const genre = (lists.get(cand.kind) ?? []).find((one) => one.name === cand.name);
		if (!genre) continue;
		used.add(pick.backdrop_path);
		named.add(cand.name);
		out.push({
			kind: cand.kind,
			genre: genre.id,
			genre_name: cand.name,
			name: TILE_NAME[cand.name] ?? cand.name,
			backdrop: picture(pick.backdrop_path, "w780") ?? "",
			from: `${cand.kind}:${pick.id}`,
			...(sw === "all" && SHOW_GENRE[cand.name] ? { both: true } : {}),
		});
	}
	return out;
}

/** The discover filters one kind of a category asks for. */
function filterQuery(kind: Kind, filter: Filter): Query {
	const query: Query = { sort_by: "popularity.desc", "vote_count.gte": 20 };
	if (filter.genres) query["with_genres"] = filter.genres;
	if (filter.from) query[`${dateKey(kind)}.gte`] = filter.from;
	if (filter.to) query[`${dateKey(kind)}.lte`] = filter.to;
	if (filter.lang) query["with_original_language"] = filter.lang;
	return query;
}

/**
 * One section's category tiles: each category needs BROWSE_MIN titles with a
 * backdrop, and its art is the most popular one whose backdrop no tile used.
 */
export async function categoryTiles(tmdb: Tmdb, sw: BrowseType, section: string): Promise<CategoryTile[]> {
	const cats = CATEGORIES.filter((c) => c.section === section);
	if (cats.length === 0) return [];
	const used = new Set<string>();
	const fetched = await inRounds(cats, 4, async (cat) => {
		const found: Array<{ kind: Kind; row: TmdbRow }> = [];
		for (const kind of kindsOf(sw)) {
			const filter = kind === "show" ? cat.show : cat.movie;
			if (!filter) continue;
			try {
				const rows = await tmdb.list(discoverPath(kind), filterQuery(kind, filter));
				for (const row of rows) if (row.backdrop_path) found.push({ kind, row });
			} catch {
				// A category the metadata server cannot answer is left out, not failed.
			}
		}
		return found;
	});
	const out: CategoryTile[] = [];
	cats.forEach((cat, at) => {
		const found = (fetched[at] ?? []).sort((a, b) => b.row.popularity - a.row.popularity);
		if (found.length < BROWSE_MIN) return;
		const pick = found.find((one) => !used.has(one.row.backdrop_path));
		if (!pick) return;
		used.add(pick.row.backdrop_path);
		out.push({
			kind: pick.kind,
			genre: 0,
			genre_name: cat.name,
			name: cat.name,
			backdrop: picture(pick.row.backdrop_path, "w780") ?? "",
			from: `${pick.kind}:${pick.row.id}`,
			category: cat.id,
			section: cat.section,
			count: found.length,
		});
	});
	return out;
}

/** One category's titles, most popular first. */
export async function categoryItems(tmdb: Tmdb, sw: BrowseType, cat: Category, want = CATEGORY_MAX): Promise<ProviderCard[]> {
	const kinds = kindsOf(sw);
	const pages = want > ROW_MAX ? 2 : 1;
	const found = await inRounds(kinds, 2, async (kind) => {
		const filter = kind === "show" ? cat.show : cat.movie;
		if (!filter) return [] as ProviderCard[];
		const names = await tmdb.genreNames(kind);
		const cards: ProviderCard[] = [];
		for (let page = 1; page <= pages; page++) {
			const rows = await tmdb.list(discoverPath(kind), filterQuery(kind, filter), page);
			for (const row of rows) cards.push(cardOf(row, kind, names));
		}
		return cards;
	});
	const seen = new Set<string>();
	const out: ProviderCard[] = [];
	for (const card of found.flat()) {
		const key = `${card.kind}:${card.tmdb_id}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(card);
		if (out.length === want) break;
	}
	return out;
}

/** One film or show's rank inside a genre list, for the genre page's rows. */
export interface GenreTarget {
	kind: Kind;
	id: number;
	name: string;
}

/** The rows of a genre page. */
export interface GenreRow {
	id: string;
	type: string;
	title: string;
	items: ProviderCard[];
}

/** Reads ?genre=: a TMDB genre id (or its name) of that tab, else null. */
export async function genreTargets(tmdb: Tmdb, sw: BrowseType, wanted: string): Promise<GenreTarget[] | null> {
	const primary: Kind = sw === "shows" ? "show" : "movie";
	const genres = await tmdb.genres(primary);
	const genre = /^\d+$/.test(wanted) ? genres.find((one) => one.id === Number(wanted)) : genres.find((one) => one.name.toLowerCase() === wanted.toLowerCase());
	if (!genre) return null;
	const out: GenreTarget[] = [{ kind: primary, id: genre.id, name: genre.name }];
	// Under All a merged genre's page holds the shows of the combined TV genre too.
	const combined = sw === "all" ? SHOW_GENRE[genre.name] : "";
	if (combined) {
		const shows = await tmdb.genres("show");
		const one = shows.find((other) => other.name === combined);
		if (one) out.push({ kind: "show", id: one.id, name: one.name });
	}
	return out;
}

function daysBefore(days: number): string {
	return new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
}

/** A genre page's rows: Trending, Best new, Top-rated classics. */
export async function genreRows(tmdb: Tmdb, targets: GenreTarget[], page = 1): Promise<GenreRow[]> {
	const reads = await inRounds(targets, 2, async (target) => {
		const names = await tmdb.genreNames(target.kind);
		const inside = { with_genres: String(target.id), "vote_count.gte": 50 };
		const [popular, trending, best, classics] = await Promise.all([
			tmdb.list(discoverPath(target.kind), { ...inside, sort_by: "popularity.desc" }, page).catch(() => [] as TmdbRow[]),
			tmdb.list(`trending/${listPath(target.kind)}/week`, {}, page).catch(() => [] as TmdbRow[]),
			tmdb
				.list(discoverPath(target.kind), {
					with_genres: String(target.id),
					[`${dateKey(target.kind)}.gte`]: daysBefore(730),
					"vote_average.gte": 7.5,
					"vote_count.gte": 300,
					sort_by: "vote_average.desc",
				})
				.catch(() => [] as TmdbRow[]),
			tmdb
				.list(discoverPath(target.kind), {
					with_genres: String(target.id),
					[`${dateKey(target.kind)}.lte`]: daysBefore(7300),
					"vote_count.gte": 500,
					sort_by: "vote_average.desc",
				})
				.catch(() => [] as TmdbRow[]),
		]);
		const cards = (rows: TmdbRow[]): ProviderCard[] => rows.map((row) => cardOf(row, target.kind, names));
		return { kind: target.kind, trending: interleave([cards(popular), cards(trending)]), best: cards(best), classics: cards(classics) };
	});
	const merged = (pick: (one: (typeof reads)[number]) => ProviderCard[]): ProviderCard[] => {
		const seen = new Set<string>();
		const out: ProviderCard[] = [];
		for (const card of reads.flatMap(pick)) {
			const key = `${card.kind}:${card.tmdb_id}`;
			if (seen.has(key)) continue;
			seen.add(key);
			out.push(card);
			if (out.length === ROW_MAX) break;
		}
		return out;
	};
	const lower = (targets[0]?.name ?? "").toLowerCase();
	const named: Array<{ id: string; type: string; title: string; pick: (one: (typeof reads)[number]) => ProviderCard[] }> = [
		{ id: "genre_trending", type: "trending", title: `Trending ${lower}`, pick: (one) => one.trending },
		{ id: "genre_best", type: "best", title: `Best new ${lower}`, pick: (one) => one.best },
		{ id: "genre_classics", type: "classics", title: `Top-rated ${lower} classics`, pick: (one) => one.classics },
	];
	return named.map((row) => ({ id: row.id, type: row.type, title: row.title, items: merged(row.pick) })).filter((row) => row.items.length > 0);
}

/** Takes one card from each list in turn, each title once. */
function interleave(lists: ProviderCard[][]): ProviderCard[] {
	const seen = new Set<string>();
	const out: ProviderCard[] = [];
	for (let at = 0; ; at++) {
		let any = false;
		for (const list of lists) {
			const card = list[at];
			if (!card) continue;
			any = true;
			const key = `${card.kind}:${card.tmdb_id}`;
			if (seen.has(key)) continue;
			seen.add(key);
			out.push(card);
		}
		if (!any) return out;
	}
}

/** What the catalog's filters ask for. */
export interface CatalogFilter {
	sort: "popular" | "score" | "newest";
	with: string[];
	without: string[];
	from: string;
	to: string;
	min: number;
	max: number;
	votes: number;
	rated: boolean;
	lang: string[];
	nolang: string[];
	origin: string;
	services: string;
	region: string;
}

const MAX_PICK = 10;
const MAX_LANG = 5;

function ids(value: string | null): string[] {
	return [...new Set((value ?? "").split(",").filter((one) => /^\d+$/.test(one)))].slice(0, MAX_PICK);
}

function day(value: string | null): string {
	const text = (value ?? "").trim();
	return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : "";
}

function score(value: string | null, none: number): number {
	const text = (value ?? "").trim();
	return /^(10|\d(\.5)?)$/.test(text) ? Number(text) : none;
}

/** Reads the catalog's query string the way the app writes it. */
export function parseCatalog(params: URLSearchParams): CatalogFilter {
	const sort = params.get("sort");
	const langs = [...new Set((params.get("lang") ?? "").split(",").filter((one) => /^[a-z]{2}$/.test(one)))].slice(0, MAX_LANG);
	return {
		sort: sort === "score" || sort === "newest" ? sort : "popular",
		with: ids(params.get("with")),
		without: ids(params.get("without")),
		from: day(params.get("from")),
		to: day(params.get("to")),
		min: score(params.get("min"), 0),
		max: score(params.get("max"), 10),
		votes: /^\d{1,6}$/.test((params.get("votes") ?? "").trim()) ? Number(params.get("votes")) : 0,
		rated: params.get("rated") === "1",
		lang: langs,
		nolang: [...new Set((params.get("nolang") ?? "").split(",").filter((one) => /^[a-z]{2}$/.test(one)))].slice(0, MAX_PICK),
		origin: /^[a-z]{2}$/i.test((params.get("origin") ?? "").trim()) ? (params.get("origin") ?? "").trim().toUpperCase() : "",
		services: (params.get("services") ?? "").split("|").filter((one) => /^\d+$/.test(one)).slice(0, MAX_PICK).join("|"),
		region: /^[a-z]{2}$/i.test((params.get("region") ?? "").trim()) ? (params.get("region") ?? "").trim().toUpperCase() : "",
	};
}

/** The tab's genre ids as TMDB's list for one kind reads them; null when the kind has no such genre. */
function genreIDsFor(kind: Kind, tabIDs: string[], movieNames: Map<number, string>, showByName: Map<string, number>): string[] | null {
	if (tabIDs.length === 0) return [];
	if (kind === "movie") {
		return tabIDs.every((id) => movieNames.has(Number(id))) ? tabIDs : null;
	}
	const out: string[] = [];
	for (const id of tabIDs) {
		const name = movieNames.get(Number(id));
		if (!name) return null;
		const showID = showByName.get(SHOW_GENRE[name] ?? name);
		if (showID === undefined) return null;
		out.push(String(showID));
	}
	return out;
}

/** One list's discover query for the catalog's filters. */
function catalogQuery(kind: Kind, filter: CatalogFilter, movieNames: Map<number, string>, showByName: Map<string, number>): Query | null {
	const withIDs = genreIDsFor(kind, filter.with, movieNames, showByName);
	const withoutIDs = genreIDsFor(kind, filter.without, movieNames, showByName);
	if (!withIDs || !withoutIDs) return null;
	const query: Query = {};
	if (kind === "show") {
		query["sort_by"] = filter.sort === "score" ? "vote_average.desc" : filter.sort === "newest" ? "first_air_date.desc" : "popularity.desc";
	} else {
		query["sort_by"] = filter.sort === "score" ? "vote_average.desc" : filter.sort === "newest" ? "primary_release_date.desc" : "popularity.desc";
	}
	if (withIDs.length) query["with_genres"] = withIDs.join(",");
	if (withoutIDs.length) query["without_genres"] = withoutIDs.join(",");
	if (filter.from) query[`${dateKey(kind)}.gte`] = filter.from;
	if (filter.to) query[`${dateKey(kind)}.lte`] = filter.to;
	if (filter.min > 0) query["vote_average.gte"] = filter.min;
	if (filter.max < 10) query["vote_average.lte"] = filter.max;
	// A list sorted or filtered by score keeps titles with a handful of votes off the top.
	const floor = Math.max(filter.votes, filter.sort === "score" ? 200 : filter.sort === "newest" ? 5 : 0, filter.rated ? 1 : 0);
	if (floor > 0) query["vote_count.gte"] = floor;
	if (filter.origin) query["with_origin_country"] = filter.origin;
	if (filter.services && filter.region) {
		query["with_watch_providers"] = filter.services;
		query["watch_region"] = filter.region;
		query["with_watch_monetization_types"] = "flatrate";
	}
	return query;
}

/** One catalog answer: the page's titles and the page to ask for next (0 at the end). */
export async function catalogPage(tmdb: Tmdb, sw: BrowseType, filter: CatalogFilter, page: number): Promise<{ items: ProviderCard[]; next: number }> {
	const movieList = await tmdb.genres("movie");
	const showList = await tmdb.genres("show");
	const movieNames = new Map(movieList.map((genre) => [genre.id, genre.name]));
	const showNames = new Map(showList.map((genre) => [genre.id, genre.name]));
	const showByName = new Map(showList.map((genre) => [genre.name, genre.id]));
	const sources: Array<{ kind: Kind; names: Map<number, string>; query: Query }> = [];
	for (const kind of kindsOf(sw)) {
		const query = catalogQuery(kind, filter, movieNames, showByName);
		if (!query) continue;
		for (const lang of filter.lang.length ? filter.lang : [""]) {
			sources.push({ kind, names: kind === "show" ? showNames : movieNames, query: { ...query, ...(lang ? { with_original_language: lang } : {}) } });
		}
	}
	// Several kinds and languages never multiply into a burst.
	const chosen = sources.slice(0, 8);
	let pages = 0;
	let failure: unknown = null;
	let answered = 0;
	const found = await inRounds(chosen, 3, async (source) => {
		try {
			const answer = await tmdb.paged(discoverPath(source.kind), source.query, page);
			answered += 1;
			pages = Math.max(pages, answer.pages);
			return answer.rows.map((row) => cardOf(row, source.kind, source.names));
		} catch (err) {
			failure ??= err;
			return [] as ProviderCard[];
		}
	});
	if (answered === 0 && failure) throw failure;
	const seen = new Set<string>();
	const items: ProviderCard[] = [];
	for (const card of found.flat()) {
		const key = `${card.kind}:${card.tmdb_id}`;
		if (seen.has(key)) continue;
		seen.add(key);
		items.push(card);
	}
	const next = pages > page && page < CATALOG_MAX_PAGE ? page + 1 : 0;
	if (items.length <= CATALOG_WANT) return { items, next };
	return { items: items.slice(0, CATALOG_WANT), next };
}
