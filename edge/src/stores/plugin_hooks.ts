import { randomBytes, timingSafeEqual } from "node:crypto";
import type { Db } from "../db";

/** Where one job stands: waiting, taken by a plugin, answered, or given up on. */
export type JobState = "pending" | "claimed" | "answered" | "failed";

/** One piece of work a plugin asks for and answers. */
export interface HookJob {
	id: number;
	plugin_id: string;
	hook: string;
	payload: unknown;
	state: JobState;
	claimed_at: string | null;
	answered: unknown;
	created_at: string;
}

const COLUMNS = "id, plugin_id, hook, payload, state, claimed_at, answered, created_at";

/**
 * A claim this old is handed out again: a plugin that took a job and never
 * answered (crashed, lost its network) must not stop the lane forever.
 */
const RECLAIM_SECONDS = 90;

const STATES: JobState[] = ["pending", "claimed", "answered", "failed"];

interface JobRow extends Record<string, unknown> {
	id: number | string;
	plugin_id: string;
	hook: string;
	payload: unknown;
	state: string;
	claimed_at: string | Date | null;
	answered: unknown;
	created_at: string | Date;
}

/** A jsonb column arrives as an object from the driver and as a string from a test stub. */
function valueOf(raw: unknown): unknown {
	if (typeof raw !== "string") return raw ?? null;
	try {
		return JSON.parse(raw) as unknown;
	} catch {
		return null;
	}
}

function jobOf(row: JobRow): HookJob {
	return {
		id: Number(row.id),
		plugin_id: row.plugin_id,
		hook: row.hook,
		payload: valueOf(row.payload) ?? {},
		state: STATES.includes(row.state as JobState) ? (row.state as JobState) : "pending",
		claimed_at: row.claimed_at === null || row.claimed_at === undefined ? null : String(row.claimed_at),
		answered: valueOf(row.answered),
		created_at: String(row.created_at),
	};
}

/**
 * Every query over `plugin_hooks` and `plugin_jobs`. Tokens are minted here
 * and compared here; nothing else reads them.
 */
export class PluginHooksStore {
	constructor(private readonly db: Db) {}

	/**
	 * Gives plugin a token for one hook, replacing the token it had there:
	 * the old one stops working at once, which is how an owner ends access
	 * without stopping a program this deployment does not run.
	 */
	async issue(pluginId: string, hook: string): Promise<{ token: string; created_at: string }> {
		const token = randomBytes(32).toString("base64url");
		const rows = await this.db.query<{ created_at: string | Date }>(
			`insert into plugin_hooks (plugin_id, hook, token)
			 values ($1, $2, $3)
			 on conflict (plugin_id, hook) do update
			 set token = excluded.token, created_at = now(), last_seen_at = null
			 returning created_at`,
			[pluginId, hook, token],
		);
		return { token, created_at: String(rows[0]?.created_at ?? new Date().toISOString()) };
	}

	/**
	 * The plugin a token stands for on this hook, or null. Every stored token
	 * is compared, in constant time and without stopping at a match, so the
	 * time an answer takes says nothing about which token was close.
	 */
	async authenticate(hook: string, token: string): Promise<string | null> {
		if (!token) return null;
		const rows = await this.db.query<{ plugin_id: string; token: string }>("select plugin_id, token from plugin_hooks where hook = $1", [hook]);
		const asked = Buffer.from(token);
		let found = "";
		for (const row of rows) {
			const stored = Buffer.from(String(row.token));
			const same = stored.length === asked.length && timingSafeEqual(stored, asked);
			if (same && !found) found = String(row.plugin_id);
		}
		return found || null;
	}

	/** Records that the plugin asked for work just now. */
	async touch(pluginId: string, hook: string): Promise<void> {
		await this.db.query("update plugin_hooks set last_seen_at = now() where plugin_id = $1 and hook = $2", [pluginId, hook]);
	}

	/** Puts one job in the queue; an empty pluginId leaves it for any plugin serving the hook. */
	async enqueue(entry: { hook: string; pluginId: string; payload: unknown }): Promise<HookJob> {
		const rows = await this.db.query<JobRow>(
			`insert into plugin_jobs (hook, plugin_id, payload)
			 values ($1, $2, $3::jsonb)
			 returning ${COLUMNS}`,
			[entry.hook, entry.pluginId, JSON.stringify(entry.payload ?? null)],
		);
		const row = rows[0];
		if (!row) throw new Error("the job row was not written");
		return jobOf(row);
	}

	/**
	 * Takes the oldest job waiting for this hook and marks it claimed. A job
	 * the owner aimed at another plugin is left alone, and a claim nobody
	 * answered is handed out again once it is stale.
	 */
	async claim(entry: { hook: string; pluginId: string; token: string }): Promise<HookJob | null> {
		const rows = await this.db.query<JobRow>(
			`update plugin_jobs
			 set state = 'claimed', claimed_at = now(), plugin_id = $2, token = $3
			 where id = (
			 	select id from plugin_jobs
			 	where hook = $1
			 		and ((state = 'pending' and (plugin_id = '' or plugin_id = $2))
			 			or (state = 'claimed' and claimed_at < now() - interval '${RECLAIM_SECONDS} seconds'))
			 	order by id
			 	limit 1
			 	for update skip locked
			 )
			 returning ${COLUMNS}`,
			[entry.hook, entry.pluginId, entry.token],
		);
		const row = rows[0];
		return row ? jobOf(row) : null;
	}

	/**
	 * Records the answer to a job this plugin holds. The state is `answered`,
	 * or `failed` when the plugin sent an error instead of data. Null means
	 * no such job is waiting for this plugin: another plugin holds it, it was
	 * already answered, or its claim was handed out again.
	 */
	async answer(entry: { hook: string; id: number; pluginId: string; data: unknown; error: string }): Promise<JobState | null> {
		const state: JobState = entry.error ? "failed" : "answered";
		const answered = entry.error ? { error: entry.error } : { data: entry.data ?? null };
		const rows = await this.db.query<{ id: number | string }>(
			`update plugin_jobs set state = $1, answered = $2::jsonb
			 where id = $3 and hook = $4 and plugin_id = $5 and state = 'claimed'
			 returning id`,
			[state, JSON.stringify(answered), entry.id, entry.hook, entry.pluginId],
		);
		return rows.length > 0 ? state : null;
	}

	/** The jobs of one hook, newest first, for the owner to watch. */
	async jobs(hook: string, options: { state?: JobState | ""; limit?: number } = {}): Promise<HookJob[]> {
		const limit = options.limit && options.limit > 0 ? Math.min(options.limit, 200) : 50;
		const state = options.state ?? "";
		const rows = state
			? await this.db.query<JobRow>(`select ${COLUMNS} from plugin_jobs where hook = $1 and state = $2 order by id desc limit $3`, [hook, state, limit])
			: await this.db.query<JobRow>(`select ${COLUMNS} from plugin_jobs where hook = $1 order by id desc limit $2`, [hook, limit]);
		return rows.map(jobOf);
	}
}
