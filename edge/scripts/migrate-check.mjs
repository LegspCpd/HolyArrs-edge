// Applies every migration to a real Postgres, so the schema is proven against a
// server rather than against a stub. Run by CI with TEST_DATABASE_URL set:
//
//   node edge/scripts/migrate-check.mjs
//
// It uses the same statement splitter the deployment uses, so a file that only
// works in one piece fails here too.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";

const url = process.env.TEST_DATABASE_URL ?? "";
if (!url) {
	console.error("TEST_DATABASE_URL is not set; this check needs a real Postgres");
	process.exit(1);
}

const split = (sql) => {
	const out = [];
	let current = "";
	let quote = null;
	let dollar = null;
	for (let i = 0; i < sql.length; i++) {
		const char = sql[i];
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
};

const dir = "edge/db/migrations";
const client = new pg.Client({ connectionString: url });
await client.connect();
let applied = 0;
try {
	// Twice, so the second run proves every statement can meet an existing schema.
	for (let pass = 1; pass <= 2; pass++) {
		for (const name of readdirSync(dir).filter((entry) => entry.endsWith(".sql")).sort()) {
			const statements = split(readFileSync(join(dir, name), "utf8")).filter((one) => one.trim() !== "" && one.trim() !== ";");
			for (const statement of statements) await client.query(statement);
			applied += 1;
			console.log(`pass ${pass}: ${name} (${statements.length} statements)`);
		}
	}
	const tables = await client.query("select table_name from information_schema.tables where table_schema = 'public' order by table_name");
	console.log(`migrations: ${applied} applied twice over ${tables.rows.length} tables`);
} finally {
	await client.end();
}
