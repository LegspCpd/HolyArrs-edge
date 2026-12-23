import type { Router } from "../router";
import { fail, json } from "../http";
import type { Db } from "../db";
import { DEFAULT_SERVICE } from "../metadata/client";

/** Refuses a request the person may not make, or null to carry on. */
export type MusicGuard = (req: Request) => Promise<Response | null>;

export interface MusicOptions {
	/** The metadata server the artist search asks; omitted: the app's own. */
	metadata?: { base?: string; token?: string; fetchImpl?: typeof fetch };
}

/** An artist in the Library: its titles row, which is all this deployment keeps of one. */
export interface MusicArtistView {
	id: number;
	name: string;
	year: number | null;
}

/** One artist the metadata server found by name. */
export interface MusicLookupArtist {
	mbid: string;
	name: string;
	score: number;
	title_id?: number;
}

/**
 * This deployment keeps a title per film, show or artist and nothing under it:
 * no parts table means no album, pressing or track rows to read, and no music
 * source means no discography, songs or pictures. Every music answer here says
 * what it has, and says plainly what this deployment cannot have.
 */
const NO_ALBUM_ROWS = "this deployment keeps no album rows, so an artist has no albums to list here";
const NO_PAGE = "this deployment keeps no music source, so an artist's albums, songs and pictures are not here";
const NO_LOOKUP_BY_ID = "this deployment cannot look an artist up by MusicBrainz id; search by name instead";
const LOOKUP_HELP = "send ?term=<artist name> or an id such as mbid:5b11f4ce-a62d-471e-81fc-a69a8278c7da";

const MBID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ARTISTS_MAX = 500;

/** A metadata server refusal, with the status the route answers it with. */
class LookupFailed extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
		this.name = "LookupFailed";
	}
}

/** One row of the metadata server's music suggest answer. */
interface SuggestItem {
	kind?: string;
	name?: string;
	mbid?: string;
	p?: number;
}

/**
 * The installations the metadata server gave this instance, kept in memory so a
 * warm function registers once. The server build keeps its token sealed in the
 * settings table; this deployment can be given one through `metadata.token`.
 */
const installations = new Map<string, string>();

async function installation(base: string, given: string, doFetch: typeof fetch): Promise<string> {
	if (given) return given;
	const kept = installations.get(base);
	if (kept) return kept;
	const response = await doFetch(`${base}/metadata/v1/installations`, { method: "POST", headers: { accept: "application/json" }, signal: AbortSignal.timeout(15000) });
	const body = (await response.json().catch(() => ({}))) as { schema_version?: number; token?: string };
	if (!response.ok || body.schema_version !== 1 || !body.token) throw new LookupFailed(502, "the metadata server refused this deployment's registration");
	installations.set(base, body.token);
	return body.token;
}

/** Artists whose name looks like the words given, as the server's music search knows them. */
async function suggestByName(term: string, base: string, given: string, doFetch: typeof fetch): Promise<SuggestItem[]> {
	const url = new URL(`${base}/metadata/v1/music/suggest`);
	url.searchParams.set("q", term);
	const read = (token: string) =>
		doFetch(url.toString(), { headers: { accept: "application/json", authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) });
	let response = await read(await installation(base, given, doFetch));
	if (response.status === 401) {
		// A token the server no longer knows: register once more and ask again.
		installations.delete(base);
		response = await read(await installation(base, given, doFetch));
	}
	if (response.status === 429) throw new LookupFailed(429, "the metadata server is busy; try again in a minute");
	if (!response.ok) throw new LookupFailed(502, `the metadata server answered ${response.status}`);
	const body = (await response.json().catch(() => ({}))) as { items?: unknown };
	return Array.isArray(body.items) ? (body.items as SuggestItem[]) : [];
}

/** An artist's page with nothing in it: the shape the app's page reads, honestly empty. */
function emptyArtistPage(mbid: string, name: string, titleId?: number) {
	return {
		mbid,
		name,
		...(titleId ? { title_id: titleId } : {}),
		genres: [] as string[],
		image: "",
		have: 0,
		total: 0,
		bio: null,
		albums: [] as unknown[],
		latest: null,
		top: [] as unknown[],
		similar: [] as unknown[],
		related: [] as unknown[],
		kid: false,
		missing: { count: 0, size_bytes: 0, albums: [] as string[] },
		incomplete: true,
		gap: { state: "unavailable", message: NO_PAGE },
	};
}

/**
 * The music Library as far as this deployment keeps one: the artists its
 * titles hold, an empty album list (there are no album rows here), and the
 * metadata server's name search for artists to add.
 */
export function registerMusicRoutes(router: Router, db: Db, guard: MusicGuard, options: MusicOptions = {}): void {
	const base = (options.metadata?.base ?? DEFAULT_SERVICE).replace(/\/+$/, "");
	const given = options.metadata?.token ?? "";
	const doFetch = options.metadata?.fetchImpl ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));

	const route = (handler: (req: Request, params: Record<string, string>) => Promise<Response>) => async (req: Request, params: Record<string, string>) => {
		const refused = await guard(req);
		if (refused) return refused;
		try {
			return await handler(req, params);
		} catch (err) {
			if (err instanceof LookupFailed) return fail(err.status, err.message);
			return fail(500, "the music pages could not be read");
		}
	};

	/** Artists the Library holds, in name order. */
	const artistRows = async (extra = "", params: unknown[] = []): Promise<MusicArtistView[]> => {
		const rows = await db.query<{ id: number | string; name: string; year: number | null }>(
			`select id, name, year from titles where kind = 'artist'${extra} order by name, id limit ${ARTISTS_MAX}`,
			params,
		);
		return rows.map((row) => ({ id: Number(row.id), name: row.name, year: row.year ?? null }));
	};

	/** A title by its path id, or null when there is none. */
	const titleOf = async (raw: string): Promise<{ id: number; kind: string; name: string; year: number | null } | null> => {
		if (!/^\d+$/.test(raw) || Number(raw) <= 0) return null;
		const rows = await db.query<{ id: number | string; kind: string; name: string; year: number | null }>("select id, kind, name, year from titles where id = $1", [Number(raw)]);
		const row = rows[0];
		return row ? { id: Number(row.id), kind: row.kind, name: row.name, year: row.year ?? null } : null;
	};

	// --- the artists to add -----------------------------------------------

	// Before /api/v1/artists/:id, so "lookup" is a search and not an artist id.
	router.get(
		"/api/v1/artists/lookup",
		route(async (req) => {
			const query = new URL(req.url).searchParams;
			const term = (query.get("term") ?? query.get("q") ?? "").trim();
			if (!term || term.length > 200) return fail(400, LOOKUP_HELP);
			const byId = term.toLowerCase().replace(/^(mbid|musicbrainz):/, "");
			if (MBID.test(byId)) return json({ artists: [], source: "musicbrainz", reason: NO_LOOKUP_BY_ID });

			let items: SuggestItem[];
			try {
				items = await suggestByName(term, base, given, doFetch);
			} catch (err) {
				const reason = err instanceof LookupFailed ? err.message : "the metadata server could not be reached";
				if (err instanceof LookupFailed && err.status === 429) return json({ artists: [], source: "musicbrainz", reason }, 429, { "retry-after": "5" });
				return json({ artists: [], source: "musicbrainz", reason });
			}

			// A title keeps no MusicBrainz id here, so an artist the Library holds is
			// found by the name it was added under.
			const held = new Map<string, number>();
			for (const row of await db.query<{ id: number | string; name: string }>("select id, name from titles where kind = 'artist' limit $1", [ARTISTS_MAX])) {
				held.set(row.name.trim().toLowerCase(), Number(row.id));
			}
			const artists = items
				.filter((item) => item.kind === "artist" && typeof item.mbid === "string" && MBID.test(item.mbid))
				.map((item) => {
					const mbid = String(item.mbid).toLowerCase();
					const name = String(item.name ?? "");
					const titleId = held.get(name.trim().toLowerCase());
					const out: MusicLookupArtist = { mbid, name, score: Number(item.p ?? 0) };
					if (titleId) out.title_id = titleId;
					return out;
				});
			return json({ artists, source: "musicbrainz" });
		}),
	);

	// --- artists ----------------------------------------------------------

	router.get("/api/v1/artists", route(async () => json({ artists: await artistRows() })));

	router.get(
		"/api/v1/artists/:id",
		route(async (_req, params) => {
			const want = params["id"] ?? "";
			const found = /^\d+$/.test(want) ? await artistRows(" and id = $1", [Number(want)]) : [];
			const artist = found[0];
			if (!artist) return fail(404, "no such artist");
			return json({ artist, albums: [], reason: NO_ALBUM_ROWS });
		}),
	);

	// --- albums -----------------------------------------------------------

	router.get("/api/v1/albums", route(async () => json({ albums: [], reason: NO_ALBUM_ROWS })));

	router.get(
		"/api/v1/albums/:id",
		route(async (_req, params) => {
			const id = Number(params["id"] ?? 0);
			if (!Number.isInteger(id) || id <= 0) return fail(404, "not found");
			return fail(404, "no such album");
		}),
	);

	router.get(
		"/api/v1/titles/:id/albums",
		route(async (_req, params) => {
			const title = await titleOf(params["id"] ?? "");
			if (!title) return fail(404, "no such title");
			if (title.kind !== "artist") return fail(404, "that Title is not an artist");
			// ?included=true leaves out the albums the artist's kinds do not include;
			// with no album rows to filter, both answers are the same empty list.
			return json({ albums: [], reason: NO_ALBUM_ROWS });
		}),
	);

	// --- one artist's page ------------------------------------------------

	router.get(
		"/api/v1/music/artists/:id",
		route(async (req, params) => {
			const raw = params["id"] ?? "";
			const part = new URL(req.url).searchParams.get("part") ?? "";
			let page: ReturnType<typeof emptyArtistPage> | null = null;
			if (/^\d+$/.test(raw)) {
				const title = await titleOf(raw);
				if (title && title.kind === "artist") page = emptyArtistPage("", title.name, title.id);
			} else if (MBID.test(raw)) {
				page = emptyArtistPage(raw.toLowerCase(), "");
			} else {
				return fail(400, "mbid must be a MusicBrainz artist id");
			}
			if (!page) return fail(404, "no artist with that id");
			switch (part) {
				case "similar":
					return json({ similar: [] });
				case "more":
					return json({ essential: [], appears_on: [] });
				case "videos":
					return json({ videos: [] });
				case "video":
					return fail(404, "no video");
				default:
					return json(page);
			}
		}),
	);
}
