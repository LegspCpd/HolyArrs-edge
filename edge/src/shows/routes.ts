// A show's seasons and episodes: what TMDB says a season holds, next to the
// files this deployment already has of it.

import type { Router } from "../router";
import { fail, json } from "../http";
import type { Db } from "../db";
import { LibraryStore, type LibraryFile } from "../stores/library";
import { MetadataClient, MetadataError } from "../metadata/client";

/** Refuses a request the person may not make, or null to carry on. */
export type ShowGuard = (req: Request) => Promise<Response | null>;

export interface ShowOptions {
	/** The installation token this deployment keeps; empty when it has none yet. */
	token?: () => string | Promise<string>;
	/** Called with a token the metadata server just issued, so it can be kept. */
	remember?: (token: string) => void | Promise<void>;
	/** Where the metadata server is and how it is read. */
	metadata?: { base?: string; language?: string; fetchImpl?: typeof fetch };
	/** Called before a route runs; a Response it returns is sent instead. */
	guard?: ShowGuard;
}

/** The kinds a show is stored under: the scan writes `show`, the grab routes accept `tv`. */
const SHOW_KINDS = "'show', 'tv'";

/** Pictures go through this deployment, so the browser never needs the token. */
const ARTWORK = "/api/v1/artwork/tmdb";

/** A file this deployment holds of one episode. */
export interface SeasonFile {
	id: number;
	path: string;
	season: number;
	episode: number;
	size: number;
}

export interface SeasonView {
	number: number;
	name: string;
	/** How many episodes TMDB says the season has; a season only held here counts its files. */
	episodes: number;
	/** How many of them this deployment has a file of. */
	in_library: number;
	air_date: string;
	poster: string;
	files: Array<{ id: number; path: string; episode: number; size: number }>;
}

export interface EpisodeView {
	number: number;
	name: string;
	overview: string;
	air_date: string;
	still: string;
	runtime: number | null;
	file: { id: number; path: string; size: number } | null;
}

interface TitleRow extends Record<string, unknown> {
	id: number | string;
	kind: string;
	name: string;
	year: number | null;
	imdb: string;
	tmdb: string;
	tvdb: string;
	overview: string | null;
	tmdb_id: number | string | null;
}

const TITLE_SQL = `select t.id, t.kind, t.name, t.year, t.imdb, t.tmdb, t.tvdb, m.overview, m.tmdb_id
	from titles t left join title_metadata m on m.title_id = t.id`;

/** The episodes a file name says it holds: `S01E03` in any case, the last part of the path only. */
export function episodeOfPath(path: string): { season: number; episode: number } | null {
	const name = path.split("/").pop() ?? path;
	const found = /s(\d{1,3})e(\d{1,4})/i.exec(name);
	if (!found) return null;
	return { season: Number(found[1]), episode: Number(found[2]) };
}

/** A title's files by season, each season's episodes in order. Files with no episode number are left out. */
export function groupBySeason(files: LibraryFile[]): Map<number, SeasonFile[]> {
	const grouped = new Map<number, SeasonFile[]>();
	for (const file of files) {
		const at = episodeOfPath(file.path);
		if (!at) continue;
		const season = grouped.get(at.season) ?? [];
		season.push({ id: file.id, path: file.path, season: at.season, episode: at.episode, size: file.size_bytes });
		grouped.set(at.season, season);
	}
	for (const season of grouped.values()) season.sort((a, b) => a.episode - b.episode);
	return grouped;
}

function seasonName(number: number): string {
	return number === 0 ? "Specials" : `Season ${number}`;
}

function picture(posterPath: string, size: string): string {
	const file = posterPath.replace(/^\/+/, "");
	return file ? `${ARTWORK}/${size}/${file}` : "";
}

/** The seasons TMDB lists for a show, as this deployment's own season shape. */
function seasonsIn(answer: Record<string, unknown> | null): SeasonView[] {
	const listed = answer && Array.isArray(answer["seasons"]) ? (answer["seasons"] as Array<Record<string, unknown>>) : [];
	return listed
		.map((row) => ({
			number: Number(row["season_number"] ?? 0),
			name: String(row["name"] ?? "") || seasonName(Number(row["season_number"] ?? 0)),
			episodes: Number(row["episode_count"] ?? 0),
			in_library: 0,
			air_date: String(row["air_date"] ?? ""),
			poster: picture(String(row["poster_path"] ?? ""), "w342"),
			files: [] as SeasonView["files"],
		}))
		.filter((season) => Number.isInteger(season.number) && season.number >= 0);
}

/** TMDB's seasons and the files held here, one season each: a season held here but unknown to TMDB is kept. */
export function mergeSeasons(listed: SeasonView[], grouped: Map<number, SeasonFile[]>): SeasonView[] {
	const byNumber = new Map<number, SeasonView>();
	for (const season of listed) byNumber.set(season.number, season);
	for (const [number, files] of grouped) {
		const season = byNumber.get(number) ?? { number, name: seasonName(number), episodes: files.length, in_library: 0, air_date: "", poster: "", files: [] };
		season.files = files.map((file) => ({ id: file.id, path: file.path, episode: file.episode, size: file.size }));
		season.in_library = files.length;
		byNumber.set(number, season);
	}
	return [...byNumber.values()].sort((a, b) => a.number - b.number);
}

/** The episodes TMDB lists for one season. */
function episodesIn(answer: Record<string, unknown> | null): EpisodeView[] {
	const listed = answer && Array.isArray(answer["episodes"]) ? (answer["episodes"] as Array<Record<string, unknown>>) : [];
	return listed
		.map((row) => ({
			number: Number(row["episode_number"] ?? 0),
			name: String(row["name"] ?? ""),
			overview: String(row["overview"] ?? ""),
			air_date: String(row["air_date"] ?? ""),
			still: picture(String(row["still_path"] ?? ""), "w300"),
			runtime: typeof row["runtime"] === "number" ? row["runtime"] : null,
			file: null,
		}))
		.filter((episode) => Number.isInteger(episode.number) && episode.number > 0);
}

/** TMDB's episodes with the file held of each; a file of an episode TMDB does not list is kept. */
export function mergeEpisodes(listed: EpisodeView[], local: SeasonFile[]): EpisodeView[] {
	const held = new Map(local.map((file) => [file.episode, { id: file.id, path: file.path, size: file.size }]));
	const out = listed.map((episode) => ({ ...episode, file: held.get(episode.number) ?? null }));
	const known = new Set(listed.map((episode) => episode.number));
	for (const file of local) {
		if (known.has(file.episode)) continue;
		out.push({ number: file.episode, name: "", overview: "", air_date: "", still: "", runtime: null, file: { id: file.id, path: file.path, size: file.size } });
	}
	return out.sort((a, b) => a.number - b.number);
}

/** Why a title has no seasons to read: it is a film, or it has no TMDB id yet. */
function noShowReason(title: TitleRow): string {
	if (title.kind === "movie") return "that title is a film, so it has no seasons";
	return "that title has no TMDB show id yet, so its seasons and episodes are not here";
}

function showView(row: TitleRow): Record<string, unknown> {
	const ids: Record<string, string> = {};
	const tmdb = String(row.tmdb_id ?? "") || String(row.tmdb ?? "");
	if (tmdb) ids["tmdb"] = tmdb;
	if (row.imdb) ids["imdb"] = row.imdb;
	if (row.tvdb) ids["tvdb"] = row.tvdb;
	return { id: Number(row.id), kind: row.kind, name: row.name, year: row.year, overview: String(row.overview ?? ""), ids };
}

/** The TMDB id a show is read by; a film's id names a film there, so it is not one. */
function tvIdOf(row: TitleRow): string {
	if (row.kind !== "show" && row.kind !== "tv") return "";
	return String(row.tmdb_id ?? "") || String(row.tmdb ?? "");
}

/**
 * Reads TMDB-shaped answers the metadata server sends. The client it is given
 * registers and keeps the installation token; the paths below hand back a shape
 * other than a list of results, so the answer is read as it comes.
 */
class ShowMetadata {
	private readonly doFetch: typeof fetch;
	private readonly language: string;

	constructor(
		private readonly client: MetadataClient,
		options: ShowOptions,
		private readonly keep?: (token: string) => void | Promise<void>,
	) {
		this.doFetch = options.metadata?.fetchImpl ?? ((input, init) => fetch(input, init));
		this.language = options.metadata?.language ?? "zh-CN";
	}

	private async token(again = false): Promise<string> {
		if (this.client.registered && !again) return this.client.installation;
		const made = await this.client.register();
		await this.keep?.(made);
		return made;
	}

	/** One answer, or null when the server has nothing at that path. */
	async read(path: string, query: Record<string, string> = {}): Promise<Record<string, unknown> | null> {
		const url = new URL(`${this.client.base}/metadata/v1/tmdb/${path.replace(/^\/+/, "")}`);
		url.searchParams.set("language", this.language);
		for (const [key, value] of Object.entries(query)) if (value !== "") url.searchParams.set(key, value);
		const ask = (token: string) =>
			this.doFetch(url.toString(), { headers: { accept: "application/json", authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) });
		let response = await ask(await this.token());
		if (response.status === 401) response = await ask(await this.token(true));
		if (response.status === 404) return null;
		if (response.status === 429) throw new MetadataError("the metadata server is busy; try again in a minute", 429);
		if (!response.ok) throw new MetadataError(`the metadata server answered ${response.status}`, 502);
		const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
		if (!body) throw new MetadataError("the metadata server sent something that is not an answer", 502);
		return body;
	}
}

/**
 * A show's page data: the shows this deployment holds, one show's seasons from
 * TMDB beside the files held here, and one season's episodes the same way.
 */
export function registerShowRoutes(router: Router, db: Db, options: ShowOptions = {}): void {
	const files = new LibraryStore(db);

	const route = (handler: (req: Request, params: Record<string, string>) => Promise<Response>) => async (req: Request, params: Record<string, string>) => {
		const refused = options.guard ? await options.guard(req) : null;
		if (refused) return refused;
		try {
			return await handler(req, params);
		} catch (err) {
			if (err instanceof MetadataError) return fail(err.status === 429 ? 503 : err.status, err.message, err.status === 429 ? { "retry-after": "5" } : {});
			return fail(502, "the metadata server or the library could not be read");
		}
	};

	const metadata = async (): Promise<ShowMetadata> => {
		const token = options.token ? await options.token() : "";
		return new ShowMetadata(new MetadataClient({ ...options.metadata, token }), options, options.remember);
	};

	const titleById = async (id: number): Promise<TitleRow | null> => {
		if (!Number.isInteger(id) || id <= 0) return null;
		const rows = await db.query<TitleRow>(`${TITLE_SQL} where t.id = $1`, [id]);
		return rows[0] ?? null;
	};

	// --- the shows in the Library ------------------------------------------

	router.get(
		"/api/v1/shows",
		route(async () => {
			const rows = await db.query<TitleRow>(`${TITLE_SQL} where t.kind in (${SHOW_KINDS}) order by t.name`);
			return json({ shows: rows.map(showView) });
		}),
	);

	// --- one show's seasons ------------------------------------------------

	router.get(
		"/api/v1/titles/:id/seasons",
		route(async (_req, params) => {
			const title = await titleById(Number(params["id"] ?? 0));
			if (!title) return fail(404, "no such title");
			const tvId = tvIdOf(title);
			if (!tvId) return json({ title_id: Number(title.id), tmdb: "", seasons: [], reason: noShowReason(title) });

			const grouped = groupBySeason(await files.forTitle(Number(title.id)));
			const answer = await (await metadata()).read(`/tv/${tvId}`);
			return json({
				title_id: Number(title.id),
				tmdb: tvId,
				seasons: mergeSeasons(seasonsIn(answer), grouped),
				reason: answer ? "" : "the metadata server has no show with that id",
			});
		}),
	);

	// --- one season's episodes ---------------------------------------------

	router.get(
		"/api/v1/titles/:id/seasons/:season/episodes",
		route(async (_req, params) => {
			const title = await titleById(Number(params["id"] ?? 0));
			if (!title) return fail(404, "no such title");
			const season = Number(params["season"] ?? "");
			if (!Number.isInteger(season) || season < 0) return fail(404, "no such season");
			const tvId = tvIdOf(title);
			if (!tvId) return json({ title_id: Number(title.id), tmdb: "", season, episodes: [], reason: noShowReason(title) });

			const held = groupBySeason(await files.forTitle(Number(title.id))).get(season) ?? [];
			const answer = await (await metadata()).read(`/tv/${tvId}/season/${season}`);
			return json({
				title_id: Number(title.id),
				tmdb: tvId,
				season,
				episodes: mergeEpisodes(episodesIn(answer), held),
				reason: answer ? "" : "the metadata server has no such season",
			});
		}),
	);
}
