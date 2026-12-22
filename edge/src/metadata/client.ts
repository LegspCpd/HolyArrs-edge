export interface MovieHit {
	id: number;
	title: string;
	original_title: string;
	year: number | null;
	poster_path: string;
	backdrop_path: string;
	overview: string;
	language: string;
	score: number;
}

export interface MovieDetail extends MovieHit {
	runtime: number | null;
	genres: string[];
	rating: number | null;
	votes: number;
	released: string;
	tagline: string;
}

export const DEFAULT_SERVICE = "https://api.holyarrs.com";

export class MetadataError extends Error {
	constructor(
		message: string,
		readonly status = 502,
	) {
		super(message);
		this.name = "MetadataError";
	}
}

export interface MetadataOptions {
	/** The metadata server; the app's own by default. */
	base?: string;
	/** What this deployment was given when it registered, if it has one. */
	token?: string;
	language?: string;
	fetchImpl?: typeof fetch;
}

/**
 * The metadata server, spoken to the way the app speaks to it: register once,
 * then read TMDB-shaped answers with the token it gave back.
 */
export class MetadataClient {
	readonly base: string;
	private token: string;
	private readonly doFetch: typeof fetch;
	private readonly language: string;

	constructor(options: MetadataOptions = {}) {
		this.base = (options.base ?? DEFAULT_SERVICE).replace(/\/+$/, "");
		this.token = options.token ?? "";
		this.doFetch = options.fetchImpl ?? ((input, init) => fetch(input, init));
		this.language = options.language ?? "zh-CN";
	}

	get registered(): boolean {
		return this.token !== "";
	}

	/** The installation token this client holds, so a caller can keep it. */
	get installation(): string {
		return this.token;
	}

	/** Asks the server for an installation of its own. It needs no credential. */
	async register(): Promise<string> {
		const response = await this.doFetch(`${this.base}/metadata/v1/installations`, this.timed({ method: "POST", headers: { accept: "application/json" } }));
		const body = (await response.json().catch(() => ({}))) as { schema_version?: number; token?: string; error?: { code?: string } };
		if (response.status === 429) throw new MetadataError("the metadata server is busy; try again in a minute", 429);
		if (!response.ok || body.schema_version !== 1 || !body.token) {
			throw new MetadataError(body.error?.code ? `the metadata server refused the registration (${body.error.code})` : "the metadata server refused the registration", 502);
		}
		this.token = body.token;
		return body.token;
	}

	/** Nothing here waits on the metadata server forever. */
	private timed(init: RequestInit = {}, ms = 15000): RequestInit {
		return { ...init, signal: AbortSignal.timeout(ms) };
	}

	private async read<T>(path: string, query: Record<string, string> = {}): Promise<T> {
		if (!this.token) await this.register();
		const url = new URL(`${this.base}/metadata/v1/tmdb${path}`);
		const wanted = { language: this.language, include_adult: "false", ...query };
		for (const [key, value] of Object.entries(wanted)) if (value !== "") url.searchParams.set(key, value);
		const response = await this.doFetch(url.toString(), this.timed({ headers: { accept: "application/json", authorization: `Bearer ${this.token}` } }));
		if (response.status === 401) {
			// A token the server no longer knows: register once more and ask again.
			await this.register();
			const again = await this.doFetch(url.toString(), this.timed({ headers: { accept: "application/json", authorization: `Bearer ${this.token}` } }));
			if (!again.ok) throw new MetadataError(`the metadata server answered ${again.status}`, 502);
			return (await again.json()) as T;
		}
		if (response.status === 404) throw new MetadataError("the metadata server has nothing for that", 404);
		if (!response.ok) throw new MetadataError(`the metadata server answered ${response.status}`, 502);
		return (await response.json()) as T;
	}

	/** Films whose name looks like the words given, best match first. */
	async searchMovie(title: string, year?: number | null): Promise<MovieHit[]> {
		const answer = await this.read<{ results?: Array<Record<string, unknown>> }>("/search/movie", {
			query: title,
			year: year ? String(year) : "",
		});
		return (answer.results ?? []).map((row) => hitOf(row));
	}

	/** A TMDB list such as `trending/movie/week` or `movie/popular`, as cards. */
	async list(path: string, query: Record<string, string> = {}): Promise<MovieHit[]> {
		const answer = await this.read<{ results?: Array<Record<string, unknown>> }>(`/${path.replace(/^\/+/, "")}`, query);
		return (answer.results ?? []).map((row) => hitOf(row));
	}

	async movie(id: number): Promise<MovieDetail> {
		const row = await this.read<Record<string, unknown>>(`/movie/${id}`, {
			append_to_response: "credits,images,release_dates",
		});
		const hit = hitOf(row);
		const genres = Array.isArray(row["genres"]) ? (row["genres"] as Array<{ name?: string }>).map((genre) => String(genre.name ?? "")) : [];
		return {
			...hit,
			runtime: typeof row["runtime"] === "number" ? row["runtime"] : null,
			genres: genres.filter(Boolean),
			rating: typeof row["vote_average"] === "number" ? row["vote_average"] : null,
			votes: typeof row["vote_count"] === "number" ? row["vote_count"] : 0,
			released: String(row["release_date"] ?? ""),
			tagline: String(row["tagline"] ?? ""),
		};
	}

	/** Where the server serves a poster or a backdrop, at one of its sizes. */
	imageUrl(path: string, size = "w500"): string {
		const file = path.replace(/^\/+/, "");
		return file ? `${this.base}/metadata/v1/img/tmdb/${size}/${file}` : "";
	}

	/** The picture itself, so it can be forwarded without handing out the token. */
	async image(size: string, file: string): Promise<Response> {
		if (!this.token) await this.register();
		const clean = file.replace(/[^A-Za-z0-9._-]/g, "");
		if (!clean) throw new MetadataError("that is not a picture name", 400);
		const response = await this.doFetch(`${this.base}/metadata/v1/img/tmdb/${encodeURIComponent(size)}/${clean}`, this.timed({ headers: { authorization: `Bearer ${this.token}` } }, 20000));
		if (!response.ok) throw new MetadataError(`the picture server answered ${response.status}`, response.status === 404 ? 404 : 502);
		return response;
	}
}

function hitOf(row: Record<string, unknown>): MovieHit {
	const date = String(row["release_date"] ?? "");
	return {
		id: typeof row["id"] === "number" ? row["id"] : Number(row["id"] ?? 0),
		title: String(row["title"] ?? ""),
		original_title: String(row["original_title"] ?? ""),
		year: /^\d{4}/.test(date) ? Number(date.slice(0, 4)) : null,
		poster_path: String(row["poster_path"] ?? ""),
		backdrop_path: String(row["backdrop_path"] ?? ""),
		overview: String(row["overview"] ?? ""),
		language: String(row["original_language"] ?? ""),
		score: typeof row["vote_average"] === "number" ? row["vote_average"] : 0,
	};
}
