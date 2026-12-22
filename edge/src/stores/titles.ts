import type { Db } from "../db";

export interface TitleView {
	id: number;
	kind: string;
	name: string;
	year: number | null;
	imdb: string;
	tmdb: string;
	tvdb: string;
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
		const rows = await this.db.query<Row>("select id, kind, name, year, imdb, tmdb, tvdb from titles order by id desc limit 500");
		return rows.map((row) => ({ id: Number(row.id), kind: row.kind, name: row.name, year: row.year, imdb: row.imdb, tmdb: row.tmdb, tvdb: row.tvdb }));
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
