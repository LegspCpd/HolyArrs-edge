import type { Db } from "../db";

export interface UserRow extends Record<string, unknown> {
	id: number | string;
	name: string;
	display_name: string;
	role: string;
	state: string;
}

export interface SessionRow extends Record<string, unknown> {
	id: string;
	user_id: number | string;
	secret: string;
	expires_at: string;
}

/** A unique index on the owner role refused a second owner; the caller answers 409. */
export class OwnerExists extends Error {
	constructor() {
		super("the owner is already set up");
		this.name = "OwnerExists";
	}
}

function isUniqueViolation(err: unknown): boolean {
	const message = err instanceof Error ? err.message : String(err);
	return message.includes("users_single_owner") || message.includes("duplicate key value");
}

/** Every query over `users` and `sessions` lives here, and nowhere else. */
export class AccountsStore {
	constructor(private readonly db: Db) {}

	async owner(): Promise<UserRow | null> {
		const rows = await this.db.query<UserRow>("select id, name, display_name, role, state from users where role = 'owner' order by id limit 1");
		return rows[0] ?? null;
	}

	async userById(id: number): Promise<UserRow | null> {
		const rows = await this.db.query<UserRow>("select id, name, display_name, role, state from users where id = $1", [id]);
		return rows[0] ?? null;
	}

	async userForSignIn(name: string): Promise<(UserRow & { password_hash: string }) | null> {
		const rows = await this.db.query<UserRow & { password_hash: string }>(
			"select id, name, display_name, role, state, password_hash from users where name_lower = lower($1)",
			[name],
		);
		return rows[0] ?? null;
	}

	/** Makes the first owner. The database, not this code, decides who wins a race. */
	async createOwner(name: string, displayName: string, passwordHash: string): Promise<number> {
		try {
			const rows = await this.db.query<{ id: number | string }>(
				`insert into users (name, name_lower, display_name, password_hash, role)
				 values ($1, lower($1), $2, $3, 'owner') returning id`,
				[name, displayName, passwordHash],
			);
			return Number(rows[0]?.id ?? 0);
		} catch (err) {
			if (isUniqueViolation(err)) throw new OwnerExists();
			throw err;
		}
	}

	async session(id: string): Promise<SessionRow | null> {
		const rows = await this.db.query<SessionRow>("select id, user_id, secret, expires_at from sessions where id = $1", [id]);
		return rows[0] ?? null;
	}

	async createSession(id: string, userId: number, secret: string, userAgent: string, ip: string, expiresAt: Date): Promise<void> {
		await this.db.query(
			`insert into sessions (id, user_id, secret, user_agent, ip, expires_at)
			 values ($1, $2, $3, $4, $5, $6)`,
			[id, userId, secret, userAgent, ip, expiresAt.toISOString()],
		);
	}

	async deleteSession(id: string): Promise<void> {
		await this.db.query("delete from sessions where id = $1", [id]);
	}

	async deleteExpiredSessions(): Promise<void> {
		await this.db.query("delete from sessions where expires_at < now()");
	}
}
