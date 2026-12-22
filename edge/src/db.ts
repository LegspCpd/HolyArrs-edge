import { neon } from "@neondatabase/serverless";

export interface Db {
	/** Runs one statement and gives back its rows. */
	query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
	exec(statements: string[]): Promise<void>;
}

/**
 * A thin wrapper over Neon's SQL-over-HTTP driver: every call is one HTTPS
 * request, so no pool is held between invocations, which is what a Cloud
 * Function needs where containers come and go.
 */
export function neonDb(url: string): Db {
	const sql = neon(url);
	return {
		async query<T extends Record<string, unknown>>(statement: string, params: unknown[] = []): Promise<T[]> {
			const rows = await sql.query(statement, params);
			return (Array.isArray(rows) ? rows : []) as T[];
		},
		async exec(statements: string[]) {
			for (const statement of statements) await sql.query(statement, []);
		},
	};
}

/** A Db over hand-made answers: what the unit tests use, so they need no database. */
export function stubDb(answer: (sql: string, params: unknown[]) => Record<string, unknown>[] = () => []): Db & {
	calls: Array<{ sql: string; params: unknown[] }>;
} {
	const calls: Array<{ sql: string; params: unknown[] }> = [];
	return {
		calls,
		async query<T extends Record<string, unknown>>(statement: string, params: unknown[] = []): Promise<T[]> {
			calls.push({ sql: statement, params });
			return answer(statement, params) as T[];
		},
		async exec() {},
	};
}

export interface Migration {
	name: string;
	sql: string;
}

/**
 * Applies each migration once, in name order. Every migration is written with
 * `create … if not exists` and its record is inserted with `on conflict do
 * nothing`, so two cold instances starting at once both finish: neither holds a
 * lock the other needs.
 */
export async function migrate(db: Db, migrations: Migration[]): Promise<string[]> {
	await db.exec([
		`create table if not exists edge_migrations (
			name text primary key,
			applied_at timestamptz not null default now()
		)`,
	]);
	const rows = await db.query<{ name: string }>("select name from edge_migrations");
	const done = new Set(rows.map((row) => row.name));
	const applied: string[] = [];
	for (const migration of [...migrations].sort((a, b) => a.name.localeCompare(b.name))) {
		if (done.has(migration.name)) continue;
		await db.exec([migration.sql]);
		await db.query("insert into edge_migrations (name) values ($1) on conflict (name) do nothing", [migration.name]);
		applied.push(migration.name);
	}
	return applied;
}
