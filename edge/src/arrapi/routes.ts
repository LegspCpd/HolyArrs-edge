import type { Router } from "../router";
import { fail, json } from "../http";
import type { Db } from "../db";
import { PRESETS } from "../mediafiles/rules";

export interface ArrApiOptions {
	/** The key a caller sends as X-Api-Key. Without one the interface stays off. */
	apiKey?: string;
}

/** The version an app reads before it asks for anything, as the old apps report it. */
export const ARR_VERSION = "5.0.99.0";

/** The name the status answer carries; the old apps put their own here. */
const APP_NAME = "HolyArrs";

interface TitleRow extends Record<string, unknown> {
	id: number | string;
	name: string;
	year: number | string | null;
	imdb: string;
	tvdb: string;
	tmdb: string;
	folder: string;
	tmdb_id: number | string | null;
	overview: string | null;
	genres: string | null;
	runtime: number | string | null;
	language: string | null;
}

interface SumRow extends Record<string, unknown> {
	title_id: number | string;
	n: number | string;
	bytes: number | string;
	first_path: string | null;
}

/** What the library holds of one title: how many files, their size, and one path to it. */
interface Held {
	files: number;
	bytes: number;
	first_path: string;
}

const COLUMNS = "t.id, t.name, t.year, t.imdb, t.tvdb, t.tmdb, t.folder, m.tmdb_id, m.overview, m.genres, m.runtime, m.language";

/**
 * A read-only Sonarr/Radarr shaped interface over the titles this deployment
 * keeps, so a tool that already speaks those apps can see the library without
 * knowing HolyArrs' own API. Every answer is one this port can back with rows:
 * a title with no episodes, profiles with no qualities, and a health list with
 * nothing in it all say so rather than inventing an answer.
 */
export function registerArrApiRoutes(router: Router, db: Db, options: ArrApiOptions = {}): void {
	const wanted = (options.apiKey ?? "").trim();
	const profiles = Object.keys(PRESETS).map((name, index) => ({ id: index + 1, name, items: [] }));

	const route =
		(handler: (req: Request, params: Record<string, string>) => Promise<Response>) =>
		async (req: Request, params: Record<string, string>): Promise<Response> => {
			if (!wanted || !sameKey(req.headers.get("x-api-key") ?? "", wanted)) return fail(401, "an X-Api-Key header with this deployment's key is needed");
			try {
				return await handler(req, params);
			} catch {
				return fail(502, "the library could not be read yet");
			}
		};

	/** The titles of one kind, with what the metadata server says about them. */
	const titles = async (kind: string, id: number | null = null): Promise<TitleRow[]> => {
		const where = id === null ? "t.kind = $1" : "t.kind = $1 and t.id = $2";
		const params = id === null ? [kind] : [kind, id];
		return db.query<TitleRow>(
			`select ${COLUMNS} from titles t left join title_metadata m on m.title_id = t.id where ${where} order by t.name, t.id`,
			params,
		);
	};

	/** The files each title has, summed, with one of their paths for a title with no folder of its own. */
	const held = async (id: number | null = null): Promise<Map<number, Held>> => {
		const where = id === null ? "title_id is not null" : "title_id = $1";
		const rows = await db.query<SumRow>(
			`select title_id, count(*) as n, coalesce(sum(size_bytes), 0) as bytes, min(path) as first_path from library_files where ${where} group by title_id`,
			id === null ? [] : [id],
		);
		const out = new Map<number, Held>();
		for (const row of rows) {
			out.set(Number(row.title_id), { files: Number(row.n), bytes: Number(row.bytes), first_path: String(row.first_path ?? "") });
		}
		return out;
	};

	const number = (value: unknown, fallback = 0): number => {
		const n = Number(value);
		return Number.isFinite(n) ? n : fallback;
	};

	const folder = (row: TitleRow, hold: Held | undefined): string => {
		const own = String(row.folder ?? "");
		if (own) return own;
		// A title put there by a download has no scanned folder, so its path is the folder its file sits in.
		const at = (hold?.first_path ?? "").lastIndexOf("/");
		return at > 0 ? (hold?.first_path ?? "").slice(0, at) : "";
	};

	const genres = (row: TitleRow): string[] =>
		String(row.genres ?? "")
			.split(",")
			.map((one) => one.trim())
			.filter(Boolean);

	const movie = (row: TitleRow, hold: Held | undefined): Record<string, unknown> => {
		const path = folder(row, hold);
		return {
			id: Number(row.id),
			title: String(row.name),
			sortTitle: String(row.name).toLowerCase(),
			year: number(row.year),
			tmdbId: number(row.tmdb_id) || number(row.tmdb),
			imdbId: String(row.imdb ?? ""),
			overview: String(row.overview ?? ""),
			originalLanguage: String(row.language ?? ""),
			runtime: number(row.runtime),
			genres: genres(row),
			path,
			folderName: path,
			// Every title here is one the library keeps; the port records no monitor flag of its own.
			monitored: true,
			status: "released",
			hasFile: (hold?.files ?? 0) > 0,
			sizeOnDisk: hold?.bytes ?? 0,
			qualityProfileId: 1,
			images: [],
			tags: [],
		};
	};

	const series = (row: TitleRow, hold: Held | undefined): Record<string, unknown> => {
		const path = folder(row, hold);
		const files = hold?.files ?? 0;
		return {
			id: Number(row.id),
			title: String(row.name),
			sortTitle: String(row.name).toLowerCase(),
			year: number(row.year),
			tvdbId: number(row.tvdb),
			tmdbId: number(row.tmdb_id) || number(row.tmdb),
			imdbId: String(row.imdb ?? ""),
			overview: String(row.overview ?? ""),
			originalLanguage: String(row.language ?? ""),
			runtime: number(row.runtime),
			genres: genres(row),
			seriesType: "standard",
			status: "continuing",
			path,
			monitored: true,
			sizeOnDisk: hold?.bytes ?? 0,
			qualityProfileId: 1,
			// The port keeps no episode list, so no season can be named; the files it holds are all it can count.
			seasons: [],
			statistics: {
				seasonCount: 0,
				episodeFileCount: files,
				sizeOnDisk: hold?.bytes ?? 0,
			},
			images: [],
			tags: [],
		};
	};

	router.get(
		"/api/v3/system/status",
		route(async () =>
			json({
				appName: APP_NAME,
				instanceName: APP_NAME,
				version: ARR_VERSION,
				// The deployment runs on a serverless runtime whose operating system is not visible from here.
				osName: "edge",
				isProduction: true,
				isDebug: false,
				urlBase: "",
				databaseType: "postgres",
			}),
		),
	);

	router.get("/api/v3/qualityprofile", route(async () => json(profiles)));

	router.get(
		"/api/v3/health",
		route(async () => json([])),
	);

	for (const [kind, path, shape] of [
		["movie", "movie", movie],
		["tv", "series", series],
	] as const) {
		router.get(
			`/api/v3/${path}`,
			route(async () => {
				const rows = await titles(kind);
				const have = await held();
				return json(rows.map((row) => shape(row, have.get(Number(row.id)))));
			}),
		);
		router.get(
			`/api/v3/${path}/:id`,
			route(async (_req, params) => {
				const id = Number(params["id"] ?? "");
				if (!Number.isInteger(id) || id <= 0) return fail(404, `no ${path} with that id`);
				const rows = await titles(kind, id);
				const row = rows[0];
				if (!row) return fail(404, `no ${path} with that id`);
				const have = await held(id);
				return json(shape(row, have.get(id)));
			}),
		);
	}
}

/** Compares a key the caller sent with the one this deployment keeps, one byte at a time. */
function sameKey(given: string, wanted: string): boolean {
	if (given.length !== wanted.length) return false;
	let diff = 0;
	for (let i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ wanted.charCodeAt(i);
	return diff === 0;
}
