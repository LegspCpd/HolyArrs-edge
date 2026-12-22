export interface Db {
	/** Runs one statement and gives back its rows. */
	query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
	exec(statements: string[]): Promise<void>;
}

/**
 * Splits a migration file into one statement per string. Neon's HTTP driver
 * uses the extended protocol, which takes exactly one command per call, so a
 * whole `.sql` file with several statements would be refused.
 */
export function splitStatements(sql: string): string[] {
	const out: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;
	let dollar: string | null = null;
	for (let i = 0; i < sql.length; i++) {
		const char = sql[i] as string;
		const rest = sql.slice(i);
		if (dollar) {
			current += char;
			if (rest.startsWith(dollar)) {
				current += rest.slice(1, dollar.length);
				i += dollar.length - 1;
				dollar = null;
			}
			continue;
		}
		if (quote) {
			current += char;
			if (char === quote) quote = null;
			continue;
		}
		if (char === "-" && rest.startsWith("--")) {
			const end = sql.indexOf("\n", i);
			i = end < 0 ? sql.length : end;
			continue;
		}
		if (char === "/" && rest.startsWith("/*")) {
			const end = sql.indexOf("*/", i);
			i = end < 0 ? sql.length : end + 1;
			continue;
		}
		if (char === "$") {
			const tag = /^\$([A-Za-z_]*)\$/.exec(rest);
			if (tag) {
				dollar = tag[0];
				current += tag[0];
				i += tag[0].length - 1;
				continue;
			}
		}
		if (char === "'" || char === '"') {
			quote = char;
			current += char;
			continue;
		}
		if (char === ";") {
			if (current.trim()) out.push(`${current.trim()};`);
			current = "";
			continue;
		}
		current += char;
	}
	if (current.trim()) out.push(current.trim());
	return out;
}

/**
 * A thin wrapper over Neon's SQL-over-HTTP driver: every call is one HTTPS
 * request, so no pool is held between invocations, which is what a Cloud
 * Function needs where containers come and go.
 */
export function neonDb(url: string): Db {
	let driver: { query: (statement: string, params?: unknown[]) => Promise<unknown> } | null = null;
	const connect = async () => {
		if (driver) return driver;
		const mod = (await import("@neondatabase/serverless")) as { neon: (connectionString: string) => unknown };
		const sql = mod.neon(url) as { query: (statement: string, params?: unknown[]) => Promise<unknown> };
		driver = { query: (statement, params) => sql.query(statement, params) };
		return driver;
	};
	return {
		async query<T extends Record<string, unknown>>(statement: string, params: unknown[] = []): Promise<T[]> {
			const db = await connect();
			const rows = await db.query(statement, params);
			return (Array.isArray(rows) ? rows : []) as T[];
		},
		async exec(statements: string[]) {
			const db = await connect();
			for (const statement of statements) {
				for (const one of splitStatements(statement)) await db.query(one, []);
			}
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
		const statements = splitStatements(migration.sql).filter((one) => one.trim() !== "" && one.trim() !== ";");
		for (const statement of statements) {
			try {
				await db.query(statement, []);
			} catch (err) {
				// A statement another instance already applied is not a failure.
				const message = err instanceof Error ? err.message : String(err);
				if (!/already exists|duplicate key value/i.test(message)) throw err;
			}
		}
		await db.query("insert into edge_migrations (name) values ($1) on conflict (name) do nothing", [migration.name]);
		applied.push(migration.name);
	}
	return applied;
}
