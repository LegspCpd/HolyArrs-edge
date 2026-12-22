import type { Db } from "../db";

export interface TitleView {
	id: number;
	kind: string;
	name: string;
	year: number | null;
	imdb: string;
	tmdb: string;
	tvdb: string;
	/** Where it was found in the store, when a scan put it there. */
	folder?: string;
}

export interface TitleMetadata {
	tmdb_id: number;
	poster_path: string;
	backdrop_path: string;
	overview: string;
	language: string;
	rating: number | null;
	votes: number;
	runtime: number | null;
	genres: string;
	released: string;
	tagline: string;
}

interface Row extends Record<string, unknown> {
	id: number | string;
	kind: string;
	name: string;
	year: number | null;
	imdb: string;
	tmdb: string;
	tvdb: string;
}

const KINDS = ["movie", "tv", "music"];

export class TitlesStore {
	constructor(private readonly db: Db) {}

	async list(): Promise<TitleView[]> {
		const rows = await this.db.query<Row>("select id, kind, name, year, imdb, tmdb, tvdb, folder from titles order by id desc limit 500");
		return rows.map((row) => ({ id: Number(row.id), kind: row.kind, name: row.name, year: row.year, imdb: row.imdb, tmdb: row.tmdb, tvdb: row.tvdb, folder: String(row["folder"] ?? "") }));
	}

	/** The title a scan found in this folder, or a new one for it. */
	async upsertScanned(entry: { kind: string; name: string; year: number | null; folder: string }): Promise<number> {
		const found = await this.db.query<{ id: number | string }>("select id from titles where folder = $1 and folder <> '' limit 1", [entry.folder]);
		if (found[0]) return Number(found[0].id);
		const rows = await this.db.query<{ id: number | string }>(
			`insert into titles (kind, name, year, folder, source) values ($1, $2, $3, $4, 'scan') returning id`,
			[entry.kind, entry.name, entry.year, entry.folder],
		);
		const id = Number(rows[0]?.id ?? 0);
		await this.db.query("update titles set tmdb = $2 where id = $1", [id, ""]);
		return id;
	}

	async putMetadata(titleId: number, meta: TitleMetadata & { matched_name: string }): Promise<void> {
		await this.db.query(
			`insert into title_metadata (title_id, tmdb_id, matched_name, poster_path, backdrop_path, overview, language, rating, votes, runtime, genres, released, tagline)
			 values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
			 on conflict (title_id) do update set
			   tmdb_id = excluded.tmdb_id, matched_name = excluded.matched_name, poster_path = excluded.poster_path,
			   backdrop_path = excluded.backdrop_path, overview = excluded.overview, language = excluded.language,
			   rating = excluded.rating, votes = excluded.votes, runtime = excluded.runtime, genres = excluded.genres,
			   released = excluded.released, tagline = excluded.tagline, fetched_at = now()`,
			[titleId, meta.tmdb_id, meta.matched_name.slice(0, 200), meta.poster_path, meta.backdrop_path, meta.overview.slice(0, 4000), meta.language, meta.rating, meta.votes, meta.runtime, meta.genres, meta.released, meta.tagline.slice(0, 400)],
		);
		await this.db.query("update titles set tmdb = $2, year = coalesce(year, $3) where id = $1", [titleId, String(meta.tmdb_id), null]);
	}

	/** Every title a scan found, with what the metadata server says about it. */
	async library(): Promise<Array<TitleView & { metadata: (TitleMetadata & { matched_name: string; fetched_at: string }) | null }>> {
		const rows = await this.db.query<Row>(
			`select t.id, t.kind, t.name, t.year, t.imdb, t.tmdb, t.tvdb, t.folder,
			        m.tmdb_id, m.matched_name, m.poster_path, m.backdrop_path, m.overview, m.language, m.rating, m.votes, m.runtime, m.genres, m.released, m.tagline, m.fetched_at
			 from titles t left join title_metadata m on m.title_id = t.id
			 where t.folder <> '' order by t.name`,
		);
		return rows.map((row) => ({
			id: Number(row.id),
			kind: row.kind,
			name: row.name,
			year: row.year,
			imdb: row.imdb,
			tmdb: row.tmdb,
			tvdb: row.tvdb,
			folder: String(row["folder"] ?? ""),
			metadata: row["tmdb_id"] === null || row["tmdb_id"] === undefined
				? null
				: {
						tmdb_id: Number(row["tmdb_id"]),
						matched_name: String(row["matched_name"] ?? ""),
						poster_path: String(row["poster_path"] ?? ""),
						backdrop_path: String(row["backdrop_path"] ?? ""),
						overview: String(row["overview"] ?? ""),
						language: String(row["language"] ?? ""),
						rating: typeof row["rating"] === "number" ? row["rating"] : null,
						votes: Number(row["votes"] ?? 0),
						runtime: typeof row["runtime"] === "number" ? row["runtime"] : null,
						genres: String(row["genres"] ?? ""),
						released: String(row["released"] ?? ""),
						tagline: String(row["tagline"] ?? ""),
						fetched_at: String(row["fetched_at"] ?? ""),
					},
		}));
	}

	async byId(id: number): Promise<TitleView | null> {
		const rows = await this.db.query<Row>("select id, kind, name, year, imdb, tmdb, tvdb from titles where id = $1", [id]);
		const row = rows[0];
		return row ? { id: Number(row.id), kind: row.kind, name: row.name, year: row.year, imdb: row.imdb, tmdb: row.tmdb, tvdb: row.tvdb } : null;
	}

	async byImdb(imdb: string): Promise<TitleView | null> {
		if (!imdb) return null;
		const rows = await this.db.query<Row>("select id, kind, name, year, imdb, tmdb, tvdb from titles where imdb = $1 limit 1", [imdb]);
		const row = rows[0];
		return row ? { id: Number(row.id), kind: row.kind, name: row.name, year: row.year, imdb: row.imdb, tmdb: row.tmdb, tvdb: row.tvdb } : null;
	}

	async byTmdb(tmdb: string): Promise<TitleView | null> {
		const rows = await this.db.query<Row>("select id, kind, name, year, imdb, tmdb, tvdb from titles where tmdb = $1 limit 1", [tmdb]);
		const row = rows[0];
		return row ? { id: Number(row.id), kind: row.kind, name: row.name, year: row.year, imdb: row.imdb, tmdb: row.tmdb, tvdb: row.tvdb } : null;
	}

	async create(entry: { kind: string; name: string; year?: number | null; imdb?: string; tmdb?: string; tvdb?: string }): Promise<number> {
		const rows = await this.db.query<{ id: number | string }>(
			`insert into titles (kind, name, year, imdb, tmdb, tvdb) values ($1, $2, $3, $4, $5, $6) returning id`,
			[entry.kind, entry.name, entry.year ?? null, entry.imdb ?? "", entry.tmdb ?? "", entry.tvdb ?? ""],
		);
		return Number(rows[0]?.id ?? 0);
	}

	/** The rules a title is picked with, or null when it uses the default preset. */
	async rulesFor(titleId: number): Promise<{ preset: string; isPreset: boolean; body: unknown } | null> {
		const rows = await this.db.query<{ preset: string; is_preset: boolean; body: unknown }>("select preset, is_preset, body from pick_rules where title_id = $1", [titleId]);
		const row = rows[0];
		return row ? { preset: row.preset, isPreset: row.is_preset, body: row.body } : null;
	}

	async putRules(titleId: number, entry: { preset: string; isPreset: boolean; body: unknown }): Promise<void> {
		await this.db.query(
			`insert into pick_rules (title_id, preset, is_preset, body) values ($1, $2, $3, $4::jsonb)
			 on conflict (title_id) do update set preset = excluded.preset, is_preset = excluded.is_preset, body = excluded.body, updated_at = now()`,
			[titleId, entry.preset, entry.isPreset, JSON.stringify(entry.body)],
		);
	}
}

export function knownKind(kind: string): boolean {
	return KINDS.includes(kind);
}
