import type { Db } from "../db";

/** The roles a person can hold, in the order the Users screen lists them. */
export const ROLES = ["owner", "admin", "member"] as const;
export type Role = (typeof ROLES)[number];

/** The states a person can be put in by hand; `locked` is set by a failed sign-in instead. */
export const STATES = ["active", "disabled"] as const;
export type State = (typeof STATES)[number];

/** Everything a person may be given, as the Users screen ticks it. */
export const ALL_PERMS = ["ask", "ask_four_k", "auto_approve", "auto_approve_shows", "auto_approve_four_k", "approve", "manage_library", "save_files"] as const;
export type Perm = (typeof ALL_PERMS)[number];

/** What a new person of a role starts with, matching the server build. */
export function permsFor(role: string): Perm[] {
	if (role === "owner") return [...ALL_PERMS];
	if (role === "admin") return ["ask", "ask_four_k", "auto_approve", "auto_approve_shows", "approve", "manage_library"];
	return ["ask"];
}

export function isRole(value: unknown): value is Role {
	return typeof value === "string" && (ROLES as readonly string[]).includes(value);
}

export function isState(value: unknown): value is State {
	return typeof value === "string" && (STATES as readonly string[]).includes(value);
}

export interface AdminUser {
	id: number;
	name: string;
	display_name: string;
	role: Role;
	state: string;
	created_at: string;
	/** Whether the person signs in with a HolyArrs password. */
	has_password: boolean;
}

export interface KeyRow {
	id: number;
	user_id: number;
	name: string;
	/** The first characters of the key, enough to tell two apart. */
	prefix: string;
	created_at: string;
	last_used_at: string | null;
}

/** A signed-in device: the browser it came from, the address it came from, and when it was last used. */
export interface SessionRow extends Record<string, unknown> {
	id: string;
	user_agent: string;
	ip: string;
	created_at: string;
	last_seen_at: string;
	expires_at: string;
}

export interface InviteRow {
	id: string;
	role: Role;
	note: string;
	/** The name of the person who made the link, "" once that account is gone. */
	created_by: string;
	created_at: string;
	expires_at: string | null;
	used_at: string | null;
}

interface UserRecord extends Record<string, unknown> {
	id: number | string;
	name: string;
	display_name: string | null;
	role: string;
	state: string;
	created_at: string;
	has_password: boolean;
}

interface KeyRecord extends Record<string, unknown> {
	id: number | string;
	user_id: number | string;
	name: string;
	prefix: string;
	created_at: string;
	last_used_at: string | null;
}

interface InviteRecord extends Record<string, unknown> {
	id: string;
	role: string;
	note: string | null;
	created_by: string | null;
	created_at: string;
	expires_at: string | null;
	used_at: string | null;
}

/** `has_password` reads the hash as a yes or no: the hash itself never leaves this module. */
const USER_COLUMNS = "id, name, display_name, role, state, created_at, (password_hash <> '') as has_password";
const KEY_COLUMNS = "id, user_id, name, prefix, created_at, last_used_at";

function userOf(row: UserRecord): AdminUser {
	return {
		id: Number(row.id),
		name: row.name,
		display_name: row.display_name ?? "",
		role: row.role as Role,
		state: row.state,
		created_at: row.created_at,
		has_password: row.has_password === true,
	};
}

function keyOf(row: KeyRecord): KeyRow {
	return {
		id: Number(row.id),
		user_id: Number(row.user_id),
		name: row.name,
		prefix: row.prefix,
		created_at: row.created_at,
		last_used_at: row.last_used_at,
	};
}

function inviteOf(row: InviteRecord): InviteRow {
	return {
		id: row.id,
		role: row.role as Role,
		note: row.note ?? "",
		created_by: row.created_by ?? "",
		created_at: row.created_at,
		expires_at: row.expires_at,
		used_at: row.used_at,
	};
}

/** The database, not this code, decides who wins a race over a taken name or key hash. */
function isUniqueViolation(err: unknown): boolean {
	const message = err instanceof Error ? err.message : String(err);
	return /duplicate key value|unique/i.test(message);
}

/** Every query over `users`, `api_keys`, `sessions` and `invites` for the management screens lives here. */
export class AdminStore {
	constructor(private readonly db: Db) {}

	async users(): Promise<AdminUser[]> {
		const rows = await this.db.query<UserRecord>(`select ${USER_COLUMNS} from users order by id`);
		return rows.map(userOf);
	}

	async user(id: number): Promise<AdminUser | null> {
		const rows = await this.db.query<UserRecord>(`select ${USER_COLUMNS} from users where id = $1`, [id]);
		return rows[0] ? userOf(rows[0]) : null;
	}

	async ownerCount(): Promise<number> {
		const rows = await this.db.query<{ n: number | string }>("select count(*) as n from users where role = 'owner'");
		return Number(rows[0]?.n ?? 0);
	}

	/** Makes a person; "taken" when the name already belongs to someone. */
	async createUser(name: string, displayName: string, role: Role, passwordHash: string): Promise<number | "taken"> {
		try {
			const rows = await this.db.query<{ id: number | string }>(
				`insert into users (name, name_lower, display_name, password_hash, role)
				 values ($1, lower($1), $2, $3, $4) returning id`,
				[name, displayName, passwordHash, role],
			);
			return Number(rows[0]?.id ?? 0);
		} catch (err) {
			if (isUniqueViolation(err)) return "taken";
			throw err;
		}
	}

	/** Changes what was named and leaves the rest as it was; false when there is no such person. */
	async updateUser(id: number, change: { display_name?: string; role?: Role; state?: State }): Promise<boolean> {
		const rows = await this.db.query<{ id: number | string }>(
			`update users set display_name = coalesce($2, display_name), role = coalesce($3, role), state = coalesce($4, state), updated_at = now()
			 where id = $1 returning id`,
			[id, change.display_name ?? null, change.role ?? null, change.state ?? null],
		);
		return rows.length > 0;
	}

	/**
	 * Removes a person. The statement itself refuses the last owner, so two
	 * calls at once cannot leave the deployment without one.
	 */
	async deleteUser(id: number): Promise<boolean> {
		const rows = await this.db.query<{ id: number | string }>(
			"delete from users where id = $1 and (role <> 'owner' or (select count(*) from users where role = 'owner') > 1) returning id",
			[id],
		);
		return rows.length > 0;
	}

	/** Saves a key's prefix and hash, and gives back the new row's id and time. */
	async createKey(userId: number, name: string, prefix: string, hash: string): Promise<{ id: number; created_at: string }> {
		const rows = await this.db.query<{ id: number | string; created_at: string }>(
			"insert into api_keys (user_id, name, prefix, hash) values ($1, $2, $3, $4) returning id, created_at",
			[userId, name, prefix, hash],
		);
		const row = rows[0];
		return { id: Number(row?.id ?? 0), created_at: row?.created_at ?? "" };
	}

	/** The owner sees every key; anyone else sees their own. */
	async keys(all: boolean, userId: number): Promise<KeyRow[]> {
		const rows = all
			? await this.db.query<KeyRecord>(`select ${KEY_COLUMNS} from api_keys order by id`)
			: await this.db.query<KeyRecord>(`select ${KEY_COLUMNS} from api_keys where user_id = $1 order by id`, [userId]);
		return rows.map(keyOf);
	}

	async deleteKey(id: number, all: boolean, userId: number): Promise<boolean> {
		const rows = await this.db.query<{ id: number | string }>("delete from api_keys where id = $1 and ($2::boolean or user_id = $3) returning id", [id, all, userId]);
		return rows.length > 0;
	}

	/** The live sessions of one person, newest use first. */
	async sessions(userId: number): Promise<SessionRow[]> {
		return this.db.query<SessionRow>(
			`select id, user_agent, ip, created_at, last_seen_at, expires_at from sessions
			 where user_id = $1 and expires_at > now() order by last_seen_at desc`,
			[userId],
		);
	}

	async deleteSession(userId: number, id: string): Promise<boolean> {
		const rows = await this.db.query<{ id: string }>("delete from sessions where user_id = $1 and id = $2 returning id", [userId, id]);
		return rows.length > 0;
	}

	/** Ends every session of one person but the one asked with, and counts what it ended. */
	async deleteOtherSessions(userId: number, keep: string): Promise<number> {
		const rows = await this.db.query<{ id: string }>("delete from sessions where user_id = $1 and id <> $2 returning id", [userId, keep]);
		return rows.length;
	}

	async invites(): Promise<InviteRow[]> {
		const rows = await this.db.query<InviteRecord>(
			`select i.id, i.role, i.note, u.name as created_by, i.created_at, i.expires_at, i.used_at
			 from invites i left join users u on u.id = i.created_by order by i.created_at desc`,
		);
		return rows.map(inviteOf);
	}

	async createInvite(row: { id: string; role: Role; note: string; createdBy: number; expiresAt: string | null }): Promise<void> {
		await this.db.query("insert into invites (id, role, note, created_by, expires_at) values ($1, $2, $3, $4, $5)", [row.id, row.role, row.note, row.createdBy, row.expiresAt]);
	}

	async deleteInvite(id: string): Promise<boolean> {
		const rows = await this.db.query<{ id: string }>("delete from invites where id = $1 returning id", [id]);
		return rows.length > 0;
	}
}
