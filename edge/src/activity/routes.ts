import type { Router } from "../router";
import { fail, json } from "../http";
import type { Db } from "../db";

/** Refuses a request the person may not make, or null to carry on. */
export type ActivityGuard = (req: Request) => Promise<Response | null>;

export interface ActivityOptions {
	/** Owner and admin only: the history clean-up and the Library figures. */
	ownerGuard: ActivityGuard;
	/** Anyone signed in: reading the history. */
	userGuard: ActivityGuard;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;
const MAX_KINDS = 128;
const MAX_KIND_LENGTH = 60;

// The edge Events table keeps kind, subject, text and data, with no column of
// its own for who did it, so the writer's actor is read from data.actor.
const ACTOR_SOURCE = "events here carry no actor column, so actor is whatever the writer put in data.actor, and empty when it named none";
const NO_PLAYS = "these are the marks people made on titles here; play counts come from a media server, which this deployment does not read, so each mark counts as one play and no episodes are counted";
const NO_FILE_FACTS = "resolution, codec and container figures need each file read; this deployment counts the files it imported and nothing else";

/** A day (2026-12-23) or a full ISO instant, read as the time it names. */
function parseTime(value: string): Date | null {
	const text = value.trim();
	const at = /^\d{4}-\d{2}-\d{2}$/.test(text) ? new Date(`${text}T00:00:00.000Z`) : new Date(text);
	return Number.isNaN(at.getTime()) ? null : at;
}

/** A time as the ISO string the pages read, whatever the driver hands back. */
function isoOf(value: unknown): string | null {
	if (value instanceof Date) return value.toISOString();
	if (typeof value === "string") return value;
	return value === null || value === undefined ? null : String(value);
}

function countOf(value: unknown): number {
	const n = Number(value ?? 0);
	return Number.isFinite(n) ? n : 0;
}

/** One Event in the shape a history row reads. */
interface EventView {
	id: number;
	kind: string;
	subject: string;
	text: string;
	at: string;
	actor: string;
}

interface EventRow extends Record<string, unknown> {
	id: number | string;
	kind: string;
	subject: string;
	text: string;
	data?: unknown;
	actor?: string;
	created_at: unknown;
}

function eventView(row: EventRow): EventView {
	const actor = typeof row.actor === "string" ? row.actor : actorInData(row.data);
	return {
		id: Number(row.id),
		kind: String(row.kind ?? ""),
		subject: String(row.subject ?? ""),
		text: String(row.text ?? ""),
		at: isoOf(row.created_at) ?? "",
		actor,
	};
}

function actorInData(data: unknown): string {
	if (!data || typeof data !== "object") return "";
	const actor = (data as Record<string, unknown>)["actor"];
	return typeof actor === "string" ? actor : "";
}

/** What a History list asks for, already checked, or the refusal to send back. */
type Filter = { where: string; params: unknown[] };

/**
 * The Events a list asks for. Kinds are a comma list and `import_*` keeps every
 * outcome of one step, the way the History filter words them.
 */
function readFilter(query: URLSearchParams): Filter | Response {
	const clauses: string[] = [];
	const params: unknown[] = [];

	const kinds = (query.get("kind") ?? "")
		.split(",")
		.map((one) => one.trim())
		.filter((one) => one !== "");
	if (kinds.length > MAX_KINDS) return fail(400, `kind is a comma list of at most ${MAX_KINDS} Event kinds`);
	const exact: string[] = [];
	const prefixes: string[] = [];
	for (const kind of kinds) {
		if (kind.length > MAX_KIND_LENGTH) return fail(400, `a kind is at most ${MAX_KIND_LENGTH} letters`);
		if (kind.endsWith("*")) prefixes.push(kind.slice(0, -1));
		else exact.push(kind);
	}
	if (exact.length) {
		const slots = exact.map((kind) => {
			params.push(kind);
			return `$${params.length}`;
		});
		clauses.push(`kind in (${slots.join(", ")})`);
	}
	for (const prefix of prefixes) {
		params.push(`${prefix}%`);
		clauses.push(`kind like $${params.length}`);
	}

	const actor = (query.get("actor") ?? "").trim();
	if (actor) {
		params.push(actor);
		clauses.push(`(coalesce(data->>'actor', '') = $${params.length} or subject = $${params.length})`);
	}

	const since = (query.get("since") ?? "").trim();
	if (since) {
		const at = parseTime(since);
		if (!at) return fail(400, "since is a date like 2026-10-01 or a full ISO time");
		params.push(at.toISOString());
		clauses.push(`created_at >= $${params.length}`);
	}

	return { where: clauses.length ? `where ${clauses.join(" and ")}` : "", params };
}

/** A page size: the default for one out of range, as the app's own pages read it. */
function readLimit(query: URLSearchParams): number {
	const raw = (query.get("limit") ?? "").trim();
	const n = Number(raw);
	return raw === "" || !Number.isSafeInteger(n) || n < 1 || n > MAX_LIMIT ? DEFAULT_LIMIT : n;
}

/** Where a page starts, or the refusal to send back. */
function readOffset(query: URLSearchParams): number | Response {
	const raw = (query.get("offset") ?? "").trim();
	if (raw === "") return 0;
	const n = Number(raw);
	if (!Number.isSafeInteger(n) || n < 0) return fail(400, "offset is a whole number of 0 or more");
	return n;
}

/**
 * History and the two Library figures: the Events this deployment recorded,
 * one of them, their clean-up, and what the Library holds.
 */
export function registerActivityRoutes(router: Router, db: Db, options: ActivityOptions): void {
	const guarded = (guard: ActivityGuard, message: string) => (handler: (req: Request, params: Record<string, string>) => Promise<Response>) => async (req: Request, params: Record<string, string>) => {
		const refused = await guard(req);
		if (refused) return refused;
		try {
			return await handler(req, params);
		} catch {
			return fail(502, message);
		}
	};
	const signedIn = guarded(options.userGuard, "the events could not be read");
	const ownerOnly = guarded(options.ownerGuard, "the events could not be read");

	router.get(
		"/api/v1/activity",
		signedIn(async (req) => {
			const query = new URL(req.url).searchParams;
			const filter = readFilter(query);
			if (filter instanceof Response) return filter;
			const limit = readLimit(query);
			const offset = readOffset(query);
			if (offset instanceof Response) return offset;

			const rows = await db.query<EventRow>(
				`select id, kind, subject, text, coalesce(data->>'actor', '') as actor, created_at
				 from events ${filter.where}
				 order by created_at desc, id desc
				 limit $${filter.params.length + 1} offset $${filter.params.length + 2}`,
				[...filter.params, limit, offset],
			);
			const counted = await db.query<{ n: number | string }>(`select count(*)::int as n from events ${filter.where}`, filter.params);
			const kinds = await db.query<{ kind: string }>("select distinct kind from events order by kind");
			return json({
				events: rows.map(eventView),
				total: countOf(counted[0]?.["n"]),
				kinds: kinds.map((row) => String(row.kind)),
				limit,
				offset,
				note: ACTOR_SOURCE,
			});
		}),
	);

	router.get(
		"/api/v1/events/:id",
		signedIn(async (_req, params) => {
			const id = Number(params["id"] ?? "");
			if (!Number.isSafeInteger(id) || id <= 0) return fail(400, "an event's id is a whole number above zero");
			const rows = await db.query<EventRow>("select id, kind, subject, text, data, created_at from events where id = $1", [id]);
			const row = rows[0];
			if (!row) return fail(404, "no event with that id");
			return json({ event: eventView(row) });
		}),
	);

	router.del(
		"/api/v1/events",
		ownerOnly(async (req) => {
			const before = (new URL(req.url).searchParams.get("before") ?? "").trim();
			if (!before) return fail(400, "before is the time to drop events older than, like 2026-10-01 or 2026-10-01T00:00:00Z");
			const at = parseTime(before);
			if (!at) return fail(400, "before is the time to drop events older than, like 2026-10-01 or 2026-10-01T00:00:00Z");
			const gone = await db.query<{ id: number | string }>("delete from events where created_at < $1 returning id", [at.toISOString()]);
			return json({ ok: true, deleted: gone.length, before: at.toISOString() });
		}),
	);

	router.get(
		"/api/v1/library/stats/check",
		ownerOnly(async () => {
			const totals = await db.query<{ files: number | string; bytes: number | string; titles: number | string; last_import_at: unknown }>(
				"select count(*)::int as files, coalesce(sum(size_bytes), 0)::bigint as bytes, count(distinct title_id)::int as titles, max(imported_at) as last_import_at from library_files",
			);
			const steps = await db.query<{ step: string; files: number | string; bytes: number | string }>(
				"select step, count(*)::int as files, coalesce(sum(size_bytes), 0)::bigint as bytes from library_files group by step order by step",
			);
			const total = totals[0];
			return json({
				files: countOf(total?.["files"]),
				bytes: countOf(total?.["bytes"]),
				titles: countOf(total?.["titles"]),
				by_step: steps.map((row) => ({ step: String(row.step ?? ""), files: countOf(row.files), bytes: countOf(row.bytes) })),
				last_import_at: isoOf(total?.["last_import_at"] ?? null),
				read_at: new Date().toISOString(),
				reason: NO_FILE_FACTS,
			});
		}),
	);

	router.get(
		"/api/v1/library/stats/watched",
		ownerOnly(async () => {
			const readAt = new Date().toISOString();
			let rows: Array<Record<string, unknown>>;
			try {
				rows = await db.query(
					`select w.user_id, u.name, count(*)::int as watched,
						count(*) filter (where t.kind = 'movie')::int as movies,
						count(*) filter (where t.kind = 'show')::int as shows,
						max(w.watched_at) as last_watched_at
					 from watched w
					 join users u on u.id = w.user_id
					 left join titles t on t.id = w.title_id
					 group by w.user_id, u.name
					 order by max(w.watched_at) desc`,
				);
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				return json({ enabled: false, read_at: readAt, source: "marks", reason: `the watched table could not be read: ${message}`, people: [], total: 0 });
			}
			let total = 0;
			const people = rows.map((row) => {
				const watched = countOf(row["watched"]);
				total += watched;
				const name = String(row["name"] ?? "");
				const id = Number(row["user_id"] ?? 0);
				return {
					key: `user:${id}`,
					server: "HolyArrs",
					server_kind: "holyarrs",
					name,
					linked: true,
					user_id: id,
					user_name: name,
					movies: countOf(row["movies"]),
					shows: countOf(row["shows"]),
					episodes: 0,
					plays: watched,
					watched,
					last_watched_at: isoOf(row["last_watched_at"] ?? null),
				};
			});
			return json({ enabled: true, read_at: readAt, source: "marks", reason: NO_PLAYS, people, total });
		}),
	);
}
