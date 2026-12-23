import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { pathToFileURL, fileURLToPath } from "node:url";

import { Router, stubDb } from "../dist/lib.mjs";

// The migrate and backup routes are tested on their own routers, so the test
// does not depend on the app's wiring. esbuild makes the same bundle the build
// does, one module at a time.
const load = async (name) => {
	const outfile = fileURLToPath(new URL(`../dist/${name}.mjs`, import.meta.url));
	await build({
		entryPoints: [fileURLToPath(new URL(`../src/${name}/routes.ts`, import.meta.url))],
		outfile,
		bundle: true,
		format: "esm",
		platform: "node",
		target: "node20",
		logLevel: "warning",
	});
	return import(pathToFileURL(outfile).href);
};

const migrate = await load("migrate");
const backups = await load("backups");

const refuse = async () => new Response(JSON.stringify({ error: "sign in first" }), { status: 401, headers: { "content-type": "application/json" } });
const allow = async () => null;

/** A store over a Map, answering the way the real store does for these routes. */
function memoryStore(seed = {}, options = {}) {
	const files = new Map(Object.entries(seed).map(([key, value]) => [key, typeof value === "string" ? value : JSON.stringify(value)]));
	const calls = [];
	const object = (key) => ({ key, name: key.split("/").pop() ?? "", size: new TextEncoder().encode(files.get(key)).byteLength, modified: "2026-12-01T00:00:00Z", dir: false });
	const store = {
		kind: "blob",
		root: "holyarrs",
		calls,
		files,
		async list(prefix) {
			calls.push({ op: "list", prefix });
			const under = `${prefix}/`;
			const folders = new Set();
			const out = [];
			for (const key of files.keys()) {
				if (!key.startsWith(under)) continue;
				const rest = key.slice(under.length);
				if (rest.includes("/")) folders.add(`${under}${rest.split("/")[0]}`);
				else out.push({ ...object(key), size: options.noSize ? 0 : object(key).size });
			}
			return [...[...folders].map((key) => ({ key, name: key.split("/").pop() ?? "", size: 0, modified: "", dir: true })), ...out];
		},
		async stat(key) {
			calls.push({ op: "stat", key });
			return files.has(key) ? object(key) : null;
		},
		async put(key, body) {
			calls.push({ op: "put", key, body });
			const bytes = body instanceof Uint8Array ? body : new Uint8Array(body);
			files.set(key, new TextDecoder().decode(bytes));
		},
		async get(key) {
			calls.push({ op: "get", key });
			if (!files.has(key)) return new Response("missing", { status: 404 });
			return new Response(files.get(key), { status: 200, headers: { "content-type": "application/json" } });
		},
		async del(key) {
			calls.push({ op: "del", key });
			files.delete(key);
		},
		async move(from, to) {
			calls.push({ op: "move", from, to });
		},
		async mkdir(key) {
			calls.push({ op: "mkdir", key });
		},
	};
	return store;
}

/** The tables the backup copies, each with one row so a dump has something real in it. */
function libraryDb() {
	return stubDb((sql) => {
		const table = /^select \* from ([a-z_]+) limit \d+$/.exec(sql.replace(/\s+/g, " ").trim())?.[1] ?? "";
		if (!table) return [];
		return [{ id: 1, table, name: `${table} row` }];
	});
}

async function call(router, path, init = {}) {
	const res = await router.handle(new Request(`http://edge.test${path}`, init));
	const text = await res.text();
	return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
}

const json = (body) => ({ method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });

// --- every route needs a signed-in owner -------------------------------

test("migrate routes answer 401 without a session", async () => {
	const router = new Router();
	migrate.registerMigrateRoutes(router, stubDb(), refuse);
	for (const [path, init] of [
		["/api/v1/migrate/sources", {}],
		["/api/v1/migrate/preview", json({ kind: "radarr", url: "http://10.0.0.5:7878", api_key: "k" })],
		["/api/v1/migrate/snapshots", {}],
		["/api/v1/migrate/moves", {}],
		["/api/v1/migrate/folders", {}],
		["/api/v1/migrate/folders", json({ path: "/media" })],
	]) {
		const res = await call(router, path, init);
		assert.equal(res.status, 401, `${init.method ?? "GET"} ${path}`);
	}
});

test("backup routes answer 401 without a session", async () => {
	const router = new Router();
	backups.registerBackupRoutes(router, stubDb(), memoryStore(), refuse);
	assert.equal((await call(router, "/api/v1/backups")).status, 401);
	assert.equal((await call(router, "/api/v1/backups", { method: "POST" })).status, 401);
	assert.equal((await call(router, "/api/v1/backups/holyarrs-backup-manual-20261223T033922.123Z.json")).status, 401);
	assert.equal((await call(router, "/api/v1/backups/holyarrs-backup-manual-20261223T033922.123Z.json", { method: "DELETE" })).status, 401);
});

// --- migrate -----------------------------------------------------------

test("migrate sources lists every old app and the address already kept for one", async () => {
	const db = stubDb((sql) => {
		if (sql.startsWith("select kind, url from downloaders")) return [{ kind: "qbit", url: "http://10.0.0.9:8080" }];
		return [];
	});
	const router = new Router();
	migrate.registerMigrateRoutes(router, db, allow);

	const res = await call(router, "/api/v1/migrate/sources");
	assert.equal(res.status, 200);
	assert.equal(res.body.imports_supported, false);
	assert.match(res.body.reason, /cannot read an old app/);
	const kinds = res.body.sources.map((one) => one.kind);
	for (const kind of ["radarr", "sonarr", "lidarr", "prowlarr", "bazarr", "seerr", "overseerr", "qbittorrent", "sabnzbd"]) assert.ok(kinds.includes(kind), kind);
	const qbit = res.body.sources.find((one) => one.kind === "qbittorrent");
	assert.deepEqual([qbit.name, qbit.configured, qbit.url], ["qBittorrent", true, "http://10.0.0.9:8080"]);
	const radarr = res.body.sources.find((one) => one.kind === "radarr");
	assert.deepEqual([radarr.configured, radarr.url], [false, ""]);
});

test("migrate sources still answers when the downloaders table is missing", async () => {
	const db = stubDb(() => {
		throw new Error('relation "downloaders" does not exist');
	});
	const router = new Router();
	migrate.registerMigrateRoutes(router, db, allow);
	const res = await call(router, "/api/v1/migrate/sources");
	assert.equal(res.status, 200);
	assert.ok(res.body.sources.every((one) => one.configured === false));
});

test("migrate preview reads nothing and says so, with the shape the setup screen counts", async () => {
	const router = new Router();
	migrate.registerMigrateRoutes(router, stubDb(), allow);

	const res = await call(router, "/api/v1/migrate/preview", json({ kind: "sonarr", url: "http://10.0.0.5:8989", api_key: "secret-key" }));
	assert.equal(res.status, 200);
	assert.equal(res.body.imports_supported, false);
	assert.match(res.body.reason, /nothing was read/);
	assert.equal(res.body.counts.titles, 0);
	assert.equal(res.body.counts.indexers, 0);
	assert.equal(res.body.counts.usenet_servers, 0);
	assert.equal(JSON.stringify(res.body).includes("secret-key"), false, "the key must never be answered");

	assert.equal((await call(router, "/api/v1/migrate/preview", json({ kind: "emby", url: "http://x" }))).status, 400);
	assert.equal((await call(router, "/api/v1/migrate/preview", json({ kind: "radarr" }))).status, 400);
	assert.equal((await call(router, "/api/v1/migrate/preview", { method: "POST", body: "nope", headers: { "content-type": "text/plain" } })).status, 400);
});

test("migrate lists are empty, each with a reason", async () => {
	const router = new Router();
	migrate.registerMigrateRoutes(router, stubDb(), allow);

	const snapshots = await call(router, "/api/v1/migrate/snapshots");
	assert.deepEqual(snapshots.body.snapshots, []);
	assert.match(snapshots.body.reason, /no disk/);

	const moves = await call(router, "/api/v1/migrate/moves");
	assert.deepEqual(moves.body.moves, []);
	assert.ok(moves.body.reason);

	const folders = await call(router, "/api/v1/migrate/folders", json({ path: "/media" }));
	assert.deepEqual(folders.body.folders, []);
	assert.equal(folders.body.path, "/media");
	assert.equal(folders.body.checked, 0);
	assert.ok(folders.body.reason);

	const listing = await call(router, "/api/v1/migrate/folders");
	assert.deepEqual([listing.body.path, listing.body.folders], ["", []]);
});

// --- backups -----------------------------------------------------------

test("the backup list is empty on a store with no backups", async () => {
	const router = new Router();
	const store = memoryStore({ "artwork/a.jpg": "x" });
	backups.registerBackupRoutes(router, stubDb(), store, allow);

	const res = await call(router, "/api/v1/backups");
	assert.equal(res.status, 200);
	assert.deepEqual(res.body.backups, []);
	assert.equal(res.body.preset, "off");
	assert.equal(res.body.restore_waiting, false);
	assert.ok(res.body.key_note);
	assert.equal(store.calls[0].prefix, "backups");
});

test("a backup is written to the store as JSON rows of every table", async () => {
	const router = new Router();
	const store = memoryStore();
	backups.registerBackupRoutes(router, libraryDb(), store, allow);

	const res = await call(router, "/api/v1/backups", { method: "POST" });
	assert.equal(res.status, 201);
	assert.match(res.body.name, /^holyarrs-backup-manual-\d{8}T\d{6}\.\d{3}Z\.json$/);
	assert.equal(res.body.kind, "manual");
	assert.equal(store.calls[0].op, "put");
	assert.equal(store.calls[0].key, `backups/${res.body.name}`);

	const written = JSON.parse(store.files.get(`backups/${res.body.name}`));
	assert.equal(written.app, "holyarrs");
	assert.equal(written.format, "json-tables");
	assert.deepEqual(Object.keys(written.tables).sort(), ["asks", "downloaders", "downloads", "library_files", "title_metadata", "titles", "users"]);
	for (const table of Object.keys(written.tables)) {
		assert.equal(written.tables[table].count, 1, table);
		assert.equal(written.tables[table].rows[0].table, table);
		assert.equal(written.tables[table].truncated, false);
	}
	assert.deepEqual(written.left_out, []);
});

test("the backup list reads names, kinds and sizes back", async () => {
	const router = new Router();
	const store = memoryStore({
		"backups/holyarrs-backup-manual-20261223T033922.123Z.json": { tables: {} },
		"backups/holyarrs-backup-scheduled-20261201T010203.000Z.json": { tables: {} },
		"backups/notes.txt": "not a backup",
	});
	backups.registerBackupRoutes(router, stubDb(), store, allow);

	const res = await call(router, "/api/v1/backups");
	assert.equal(res.status, 200);
	assert.deepEqual(
		res.body.backups.map((one) => [one.name, one.kind, one.created_at]),
		[
			["holyarrs-backup-manual-20261223T033922.123Z.json", "manual", "2026-12-23T03:39:22.123Z"],
			["holyarrs-backup-scheduled-20261201T010203.000Z.json", "scheduled", "2026-12-01T01:02:03.000Z"],
		],
	);
	assert.ok(res.body.backups.every((one) => one.size > 0));
});

test("a store that lists no sizes still shows each backup's size", async () => {
	const router = new Router();
	const store = memoryStore({ "backups/holyarrs-backup-manual-20261223T033922.123Z.json": { tables: {} } }, { noSize: true });
	backups.registerBackupRoutes(router, stubDb(), store, allow);

	const res = await call(router, "/api/v1/backups");
	assert.equal(res.status, 200);
	assert.ok(res.body.backups[0].size > 0);
	assert.deepEqual(store.calls.map((one) => one.op), ["list", "stat"]);
});

test("a delete only reaches a backup inside the backups folder", async () => {
	const router = new Router();
	const store = memoryStore({
		"backups/holyarrs-backup-manual-20261223T033922.123Z.json": { tables: {} },
		"artwork/a.jpg": "keep me",
	});
	backups.registerBackupRoutes(router, stubDb(), store, allow);

	for (const name of ["..%2Fartwork%2Fa.jpg", "a%2Fb.json", "x%5Cy.json", "notes.txt", "%2E%2E%2Fartwork%2Fa.jpg"]) {
		const res = await call(router, `/api/v1/backups/${name}`, { method: "DELETE" });
		assert.equal(res.status, 400, name);
	}
	assert.equal(store.calls.filter((one) => one.op === "del").length, 0, "a refused delete must not reach the store");

	const missing = await call(router, "/api/v1/backups/holyarrs-backup-manual-20200101T000000.000Z.json", { method: "DELETE" });
	assert.equal(missing.status, 404);

	const gone = await call(router, "/api/v1/backups/holyarrs-backup-manual-20261223T033922.123Z.json", { method: "DELETE" });
	assert.equal(gone.status, 204);
	assert.deepEqual(store.calls.filter((one) => one.op === "del").map((one) => one.key), ["backups/holyarrs-backup-manual-20261223T033922.123Z.json"]);
	assert.equal(store.files.get("artwork/a.jpg"), "keep me");
});

test("a backup downloads from the store, and a missing one is 404", async () => {
	const router = new Router();
	const store = memoryStore({ "backups/holyarrs-backup-manual-20261223T033922.123Z.json": { app: "holyarrs" } });
	backups.registerBackupRoutes(router, stubDb(), store, allow);

	const res = await call(router, "/api/v1/backups/holyarrs-backup-manual-20261223T033922.123Z.json");
	assert.equal(res.status, 200);
	assert.deepEqual(res.body, { app: "holyarrs" });
	assert.match(res.headers.get("content-disposition"), /attachment; filename="holyarrs-backup-manual-/);

	assert.equal((await call(router, "/api/v1/backups/holyarrs-backup-manual-20200101T000000.000Z.json")).status, 404);
	assert.equal((await call(router, "/api/v1/backups/a%2Fb.json")).status, 400);
});
