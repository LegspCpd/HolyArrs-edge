import type { Db } from "../db";

/** The Alerts a person may switch off. A kind with no row saved counts as on. */
export const ALERT_KINDS = ["new_episodes", "title_ready", "request_decided"] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];
export type AlertPrefs = Record<AlertKind, boolean>;

/** The kind named in a body, or null when this deployment does not send it. */
export function alertKindOf(raw: string): AlertKind | null {
	const one = raw.trim().toLowerCase();
	return (ALERT_KINDS as readonly string[]).includes(one) ? (one as AlertKind) : null;
}

/** Every kind on: what a person has until they turn one off. */
export function allAlertPrefs(): AlertPrefs {
	const out = {} as AlertPrefs;
	for (const kind of ALERT_KINDS) out[kind] = true;
	return out;
}

/** Where the app serves a poster for a metadata path, or "" when there is none. */
export function posterOf(path: string): string {
	const file = path.replace(/^\/+/, "");
	return file ? `/api/v1/artwork/tmdb/w500/${file}` : "";
}

/** One title a person follows or has watched, as the account page reads it. */
export interface MyTitle {
	title_id: number;
	kind: string;
	name: string;
	year: number | null;
	/** The TMDB id as the Library keeps it, "" when the title has none. */
	tmdb_id: string;
	poster: string;
	poster_path: string;
	/** When the follow was made or the title was marked watched. */
	at: string;
}

interface Row extends Record<string, unknown> {
	title_id: number | string;
	kind: string;
	name: string;
	year: number | null;
	tmdb: string | null;
	poster_path: string | null;
	at: string | Date | null;
}

interface PrefRow extends Record<string, unknown> {
	kind: string;
	on: boolean | string | number | null;
}

function stamp(value: unknown): string {
	if (value instanceof Date) return value.toISOString();
	return typeof value === "string" ? value : "";
}

function onOf(value: boolean | string | number | null): boolean {
	return value === true || value === 1 || value === "1" || value === "t" || value === "true";
}

function view(row: Row): MyTitle {
	const posterPath = row.poster_path ?? "";
	return {
		title_id: Number(row.title_id),
		kind: row.kind,
		name: row.name,
		year: row.year,
		tmdb_id: row.tmdb ?? "",
		poster: posterOf(posterPath),
		poster_path: posterPath,
		at: stamp(row.at),
	};
}

/**
 * One person's own rows: what they follow, what they have watched, and which
 * Alerts they want. The owner's list of every ask lives in the requests store.
 */
export class MyStore {
	constructor(private readonly db: Db) {}

	async follows(userId: number): Promise<MyTitle[]> {
		const rows = await this.db.query<Row>(
			`select f.title_id, t.kind, t.name, t.year, t.tmdb, coalesce(m.poster_path, '') as poster_path, f.created_at as at
			 from follows f
			 join titles t on t.id = f.title_id
			 left join title_metadata m on m.title_id = f.title_id
			 where f.user_id = $1
			 order by f.created_at desc, f.title_id`,
			[userId],
		);
		return rows.map(view);
	}

	async hasTitle(titleId: number): Promise<boolean> {
		const rows = await this.db.query("select id from titles where id = $1", [titleId]);
		return rows.length > 0;
	}

	/** Follows a title; false when this deployment has no title with that id. */
	async follow(userId: number, titleId: number): Promise<boolean> {
		if (!(await this.hasTitle(titleId))) return false;
		await this.db.query("insert into follows (user_id, title_id) values ($1, $2) on conflict (user_id, title_id) do nothing", [userId, titleId]);
		return true;
	}

	/** Stops following; false when the title was not followed. */
	async unfollow(userId: number, titleId: number): Promise<boolean> {
		const rows = await this.db.query("delete from follows where user_id = $1 and title_id = $2 returning title_id", [userId, titleId]);
		return rows.length > 0;
	}

	async watched(userId: number): Promise<MyTitle[]> {
		const rows = await this.db.query<Row>(
			`select w.title_id, t.kind, t.name, t.year, t.tmdb, coalesce(m.poster_path, '') as poster_path, w.watched_at as at
			 from watched w
			 join titles t on t.id = w.title_id
			 left join title_metadata m on m.title_id = w.title_id
			 where w.user_id = $1
			 order by w.watched_at desc, w.title_id`,
			[userId],
		);
		return rows.map(view);
	}

	/** Marks a title watched; false when this deployment has no title with that id. */
	async markWatched(userId: number, titleId: number): Promise<boolean> {
		if (!(await this.hasTitle(titleId))) return false;
		await this.db.query("insert into watched (user_id, title_id) values ($1, $2) on conflict (user_id, title_id) do nothing", [userId, titleId]);
		return true;
	}

	/** Clears a watched mark; false when the title was not marked. */
	async unmarkWatched(userId: number, titleId: number): Promise<boolean> {
		const rows = await this.db.query("delete from watched where user_id = $1 and title_id = $2 returning title_id", [userId, titleId]);
		return rows.length > 0;
	}

	/** Every kind, on unless the person turned it off. */
	async prefs(userId: number): Promise<AlertPrefs> {
		const rows = await this.db.query<PrefRow>('select kind, "on" from alerts_prefs where user_id = $1', [userId]);
		const out = allAlertPrefs();
		for (const row of rows) {
			const kind = alertKindOf(row.kind ?? "");
			if (kind) out[kind] = onOf(row["on"]);
		}
		return out;
	}

	async setPref(userId: number, kind: AlertKind, on: boolean): Promise<void> {
		await this.db.query('insert into alerts_prefs (user_id, kind, "on") values ($1, $2, $3) on conflict (user_id, kind) do update set "on" = excluded."on"', [userId, kind, on]);
	}
}
