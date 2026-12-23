// A title page's extras: the cast and crew, the trailer, the pictures and the
// scores, read from the metadata server for one title.

import type { Router } from "../router";
import type { Db } from "../db";
import { fail, json, str } from "../http";
import { MetadataClient, MetadataError } from "../metadata/client";

export interface TitleExtrasOptions {
	/** The title store; extras are read by TMDB id, so it is not consulted. */
	db: Db;
	/** The installation token this deployment keeps; empty when it has none yet. */
	token?: () => string | Promise<string>;
	/** Called with a token the metadata server just issued, so it can be kept. */
	remember?: (token: string) => void | Promise<void>;
	/** Where the metadata server is and how it is read. */
	metadata?: { base?: string; language?: string; fetchImpl?: typeof fetch };
	/** Called before a route runs; a Response it returns is sent instead. */
	guard?: (req: Request) => Promise<Response | null>;
}

export interface CastMember {
	name: string;
	character: string;
	order: number;
	profile: string;
}

export interface CrewMember {
	name: string;
	job: string;
}

export interface Trailer {
	key: string;
	site: string;
	name: string;
}

export interface TitleExtras {
	cast: CastMember[];
	crew: CrewMember[];
	trailer: Trailer | null;
	images: { posters: string[]; backdrops: string[] };
	ratings: { tmdb: { value: number; votes: number }; raw: Record<string, unknown> };
	/** Set only when the metadata server could not be read; the page draws anyway. */
	reason?: string;
}

/** Where this deployment serves a picture, so the browser never needs the token. */
const ARTWORK = "/api/v1/artwork/tmdb";
const POSTER = `${ARTWORK}/w500/`;
const BACKDROP = `${ARTWORK}/w780/`;
const PROFILE = `${ARTWORK}/w185/`;

const DEFAULT_LANGUAGE = "zh-CN";

type Json = Record<string, unknown>;

function record(value: unknown): Json {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};
}

/** One TMDB file as a picture this deployment serves; empty when it is not one. */
function picture(prefix: string, file: unknown): string {
	const name = str(file).replace(/^\/+/, "");
	return /^[A-Za-z0-9._-]+$/.test(name) ? prefix + name : "";
}

/** The first YouTube trailer in a TMDB `videos` list, else nothing. */
export function trailerOf(videos: unknown): Trailer | null {
	if (!Array.isArray(videos)) return null;
	for (const entry of videos) {
		const row = record(entry);
		if (str(row["site"]) !== "YouTube" || str(row["type"]) !== "Trailer") continue;
		const key = str(row["key"]);
		if (!key) continue;
		return { key, site: "YouTube", name: str(row["name"]) || "Trailer" };
	}
	return null;
}

/** The billed cast, in the order TMDB bills it. */
export function castOf(credits: unknown): CastMember[] {
	const rows = Array.isArray(record(credits)["cast"]) ? (record(credits)["cast"] as unknown[]) : [];
	const cast: CastMember[] = [];
	for (const entry of rows) {
		const row = record(entry);
		const name = str(row["name"]);
		if (!name) continue;
		cast.push({
			name,
			character: str(row["character"]),
			order: typeof row["order"] === "number" ? row["order"] : cast.length,
			profile: picture(PROFILE, row["profile_path"]),
		});
	}
	return cast.sort((one, other) => one.order - other.order);
}

/** Everyone with a named job, once per person and job. */
export function crewOf(credits: unknown): CrewMember[] {
	const rows = Array.isArray(record(credits)["crew"]) ? (record(credits)["crew"] as unknown[]) : [];
	const crew: CrewMember[] = [];
	const seen = new Set<string>();
	for (const entry of rows) {
		const row = record(entry);
		const name = str(row["name"]);
		const job = str(row["job"]);
		if (!name || !job) continue;
		const key = `${name}\u0000${job}`;
		if (seen.has(key)) continue;
		seen.add(key);
		crew.push({ name, job });
	}
	return crew;
}

/** Every differently named picture of one kind, as served pictures. */
function picturesOf(images: unknown, name: string, prefix: string): string[] {
	const rows = Array.isArray(record(images)[name]) ? (record(images)[name] as unknown[]) : [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const entry of rows) {
		const url = picture(prefix, record(entry)["file_path"]);
		if (!url || seen.has(url)) continue;
		seen.add(url);
		out.push(url);
	}
	return out;
}

/** One TMDB movie row with `credits,images,videos` appended, as the page reads it. */
export function extrasOf(row: Json): TitleExtras {
	const value = typeof row["vote_average"] === "number" ? row["vote_average"] : 0;
	const votes = typeof row["vote_count"] === "number" ? row["vote_count"] : 0;
	return {
		cast: castOf(row["credits"]),
		crew: crewOf(row["credits"]),
		trailer: trailerOf(record(row["videos"])["results"]),
		images: {
			posters: picturesOf(row["images"], "posters", POSTER),
			backdrops: picturesOf(row["images"], "backdrops", BACKDROP),
		},
		// No outside rating service is reached from here, so only TMDB's own score is known.
		ratings: { tmdb: { value, votes }, raw: {} },
	};
}

/** The shape a page gets when the metadata server cannot be read. */
export function emptyExtras(reason: string): TitleExtras {
	return { cast: [], crew: [], trailer: null, images: { posters: [], backdrops: [] }, ratings: { tmdb: { value: 0, votes: 0 }, raw: {} }, reason };
}

/**
 * A title's extras and its trailer: GET /api/v1/titles/:id/extras reads the
 * movie's credits, pictures, videos and score in one answer, and
 * GET /api/v1/trailer/:kind/:id asks only for the trailer.
 */
export function registerTitleExtrasRoutes(router: Router, options: TitleExtrasOptions): void {
	const doFetch: typeof fetch = options.metadata?.fetchImpl ?? ((input, init) => fetch(input, init));
	const language = options.metadata?.language ?? DEFAULT_LANGUAGE;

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

	/** The metadata client for this deployment, carrying the token it keeps. */
	const client = async (): Promise<MetadataClient> => new MetadataClient({ ...options.metadata, token: options.token ? await options.token() : "" });

	/** Keeps a token the client just registered. */
	const keep = async (made: MetadataClient, before: string): Promise<void> => {
		const token = made.installation;
		if (!token || token === before || !options.remember) return;
		await options.remember(token);
	};

	/** One TMDB path, asked again once with a fresh token the server no longer knows. */
	const read = async (made: MetadataClient, path: string, append: string): Promise<Json> => {
		const before = made.installation;
		if (!made.registered) await made.register();
		await keep(made, before);
		const ask = async (): Promise<Response> => {
			const url = new URL(`${made.base}/metadata/v1/tmdb${path}`);
			url.searchParams.set("language", language);
			url.searchParams.set("append_to_response", append);
			return doFetch(url.toString(), { headers: { accept: "application/json", authorization: `Bearer ${made.installation}` }, signal: AbortSignal.timeout(15000) });
		};
		let response = await ask();
		if (response.status === 401) {
			const stale = made.installation;
			await made.register();
			await keep(made, stale);
			response = await ask();
		}
		if (response.status === 404) throw new MetadataError("the metadata server has nothing for that", 404);
		if (!response.ok) throw new MetadataError(`the metadata server answered ${response.status}`, 502);
		return record(await response.json().catch(() => ({})));
	};

	const tmdbId = (id: string): number | null => {
		if (!/^\d+$/.test(id)) return null;
		const value = Number(id);
		return Number.isSafeInteger(value) && value > 0 ? value : null;
	};

	router.get(
		"/api/v1/titles/:id/extras",
		route(async (_req, params) => {
			const id = tmdbId(str(params["id"]));
			if (id === null) return fail(400, "the title id must be a TMDB movie id");
			const made = await client();
			try {
				const row = await read(made, `/movie/${id}`, "credits,images,videos");
				return json(extrasOf(row));
			} catch (err) {
				if (err instanceof MetadataError && err.status === 404) return fail(404, err.message);
				// A hiccup never empties the page's credits section for good: it says why it is empty.
				return json(emptyExtras(err instanceof Error ? err.message : "the metadata server could not be read"));
			}
		}),
	);

	router.get(
		"/api/v1/trailer/:kind/:id",
		route(async (_req, params) => {
			const kind = str(params["kind"]).toLowerCase();
			const part = kind === "movie" ? "movie" : kind === "tv" || kind === "show" ? "tv" : "";
			if (!part) return fail(400, "kind is movie or tv");
			const id = tmdbId(str(params["id"]));
			if (id === null) return fail(400, "the title id must be a TMDB id");
			const row = await read(await client(), `/${part}/${id}`, "videos");
			const trailer = trailerOf(record(row["videos"])["results"]);
			if (!trailer) return json({ key: "", site: "", name: "", reason: "this title has no YouTube trailer" });
			return json(trailer);
		}),
	);
}
