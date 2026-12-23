import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { Router } from "../dist/lib.mjs";

// The adopt routes are bundled on their own so the test does not wait on the
// port's wiring in index.ts.
async function load() {
	const lib = await import("../dist/lib.mjs").catch(() => ({}));
	if (typeof lib.registerAdoptRoutes === "function") return lib;
	const { build } = await import("esbuild");
	const entry = fileURLToPath(new URL("../src/library/adopt_routes.ts", import.meta.url));
	const bundled = await build({ entryPoints: [entry], bundle: true, format: "esm", platform: "node", target: "node20", write: false, logLevel: "silent", absWorkingDir: fileURLToPath(new URL("..", import.meta.url)) });
	return import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString("base64")}`);
}

const { registerAdoptRoutes } = await load();

const token = "owner-token";

/** The guard the app hands these routes: without a session there is no answer but 401. */
const guard = async (req) => {
	const cookie = req.headers.get("cookie") ?? "";
	if (cookie.split(";").some((part) => part.trim() === `holyarrs_session=${token}`)) return null;
	return new Response(JSON.stringify({ error: "sign in first" }), { status: 401, headers: { "content-type": "application/json" } });
};

/** An in-memory store: one list level, real moves, and a record of each move. */
function memoryStore(seed = []) {
	const entries = seed.map((entry) => ({ size: 0, ...entry }));
	const moves = [];
	return {
		kind: "openlist",
		root: "holyarrs",
		moves,
		async list(prefix) {
			return entries
				.filter((entry) => entry.key.startsWith(`${prefix}/`))
				.filter((entry) => !entry.key.slice(prefix.length + 1).includes("/"))
				.map((entry) => ({ key: entry.key, name: entry.key.split("/").pop() ?? "", size: entry.size ?? 0, modified: "", dir: Boolean(entry.dir) }));
		},
		async stat(key) {
			const found = entries.find((entry) => entry.key === key);
			return found ? { key: found.key, name: found.key.split("/").pop() ?? "", size: found.size ?? 0, modified: "", dir: Boolean(found.dir) } : null;
		},
		async put() {},
		async get() {
			return new Response("");
		},
		async del() {},
		async move(from, to) {
			const found = entries.find((entry) => entry.key === from);
			if (!found) throw new Error(`${from} is not in the store`);
			moves.push({ from, to });
			found.key = to;
		},
		async mkdir() {},
	};
}

/** An in-memory titles and library_files pair, answering the statements the stores write. */
function memoryDb(seed = { titles: [], files: [] }) {
	const titles = (seed.titles ?? []).map((row) => ({ imdb: "", tmdb: "", tvdb: "", ...row }));
	const files = (seed.files ?? []).map((row) => ({ ...row }));
	let nextTitle = Math.max(0, ...titles.map((row) => Number(row.id))) + 1;
	let nextFile = Math.max(0, ...files.map((row) => Number(row.id))) + 1;
	const calls = [];
	const db = {
		calls,
		titles,
		files,
		async query(sql, params = []) {
			calls.push({ sql, params });
			const one = sql.trim().toLowerCase();
			if (one.startsWith("select path from library_files")) return files.map((row) => ({ path: row.path }));
			if (one.startsWith("insert into library_files")) {
				const row = { id: nextFile++, title_id: params[0], kind: params[1], path: params[2], size_bytes: params[3], step: params[4], download_id: params[5], moved_from: params[6] };
				const at = files.findIndex((entry) => entry.path === row.path);
				if (at >= 0) files[at] = row;
				else files.push(row);
				return [{ id: row.id }];
			}
			if (one.includes("from titles") && one.includes("select folder")) return titles.filter((row) => row.folder).map((row) => ({ folder: row.folder }));
			if (one.includes("from titles") && one.includes("where folder = $1")) return titles.filter((row) => row.folder === params[0] && row.folder !== "").map((row) => ({ id: row.id }));
			if (one.startsWith("insert into titles")) {
				const row = { id: nextTitle++, kind: params[0], name: params[1], year: params[2], folder: params[3], source: "scan", imdb: "", tmdb: "", tvdb: "" };
				titles.push(row);
				return [{ id: row.id }];
			}
			if (one.startsWith("update titles set tmdb")) {
				const row = titles.find((entry) => Number(entry.id) === Number(params[0]));
				if (row) row.tmdb = params[1];
				return [];
			}
			if (one.includes("from titles")) return titles.filter((row) => Number(row.id) === Number(params[0]));
			return [];
		},
		async exec() {},
	};
	return db;
}

function app(db, storage) {
	const router = new Router();
	registerAdoptRoutes(router, { db, storage, guard });
	return (path, init = {}) => {
		const headers = new Headers(init.headers ?? {});
		headers.set("cookie", `holyarrs_session=${token}`);
		if (init.body) headers.set("content-type", "application/json");
		return router.handle(new Request(`http://edge.test${path}`, { ...init, headers }));
	};
}

const anonymous = (db, storage, path, init = {}) => {
	const router = new Router();
	registerAdoptRoutes(router, { db, storage, guard });
	return router.handle(new Request(`http://edge.test${path}`, init));
};

const storeSeed = () => [
	{ key: "library/流浪地球 (2019)", dir: true },
	{ key: "library/流浪地球 (2019)/流浪地球.2019.1080p.mkv", size: 8_000_000_000 },
	{ key: "downloads/Arrival.2016.1080p.mkv", size: 5_000_000_000 },
	{ key: "downloads/Dune.2021.1080p.mkv", size: 9_000_000_000 },
	{ key: "downloads/notes.txt", size: 10 },
];

test("every route asks for a session first", async () => {
	const db = memoryDb();
	const storage = memoryStore(storeSeed());
	assert.equal((await anonymous(db, storage, "/api/v1/library/import-files?folder=downloads")).status, 401);
	assert.equal((await anonymous(db, storage, "/api/v1/library/import")).status, 401);
	assert.equal(
		(await anonymous(db, storage, "/api/v1/library/adopt", { method: "POST", body: JSON.stringify({ folder: "library/流浪地球 (2019)" }), headers: { "content-type": "application/json" } })).status,
		401,
	);
	assert.equal(
		(await anonymous(db, storage, "/api/v1/library/import-files", { method: "POST", body: JSON.stringify({ items: [{ from: "a", to: "b" }] }), headers: { "content-type": "application/json" } })).status,
		401,
	);
});

test("a folder is listed with its videos, the name each reads as, and whether the library has it", async () => {
	const db = memoryDb({ files: [{ id: 1, path: "library/Dune (2021)/Dune (2021).mkv" }] });
	const call = app(db, memoryStore(storeSeed()));
	const body = await (await call("/api/v1/library/import-files?folder=downloads")).json();
	assert.equal(body.folder, "downloads");
	assert.equal(body.files.length, 2, "the text file is not a video");
	const [arrival, dune] = body.files;
	assert.equal(arrival.name, "Arrival.2016.1080p.mkv");
	assert.equal(arrival.size, 5_000_000_000);
	assert.equal(arrival.title, "Arrival");
	assert.equal(arrival.year, 2016);
	assert.equal(arrival.suggestion, "library/Arrival (2016)/Arrival (2016).mkv");
	assert.equal(arrival.in_library, false);
	assert.equal(dune.in_library, true, "the place it would go is already recorded");

	const nested = await (await call("/api/v1/library/import-files?folder=library/流浪地球 (2019)")).json();
	assert.equal(nested.files.length, 1);
	assert.equal(nested.files[0].title, "流浪地球");
	assert.equal(nested.files[0].in_library, false, "only the recorded path counts");

	assert.equal((await call("/api/v1/library/import-files")).status, 400, "a folder is needed");
});

test("the ticked files are moved and the library is told where each went", async () => {
	const db = memoryDb();
	const storage = memoryStore(storeSeed());
	const call = app(db, storage);
	const answer = await call("/api/v1/library/import-files", {
		method: "POST",
		body: JSON.stringify({
			items: [
				{ from: "downloads/Arrival.2016.1080p.mkv", to: "library/Arrival (2016)/Arrival (2016).mkv" },
				{ from: "downloads/gone.mkv", to: "library/Gone (2020)/Gone (2020).mkv" },
			],
		}),
	});
	assert.equal(answer.status, 200);
	const body = await answer.json();
	assert.equal(body.moved.length, 1);
	assert.equal(body.failed.length, 1, "one file the store refused does not stop the other");
	assert.match(body.failed[0].error, /not in the store/);
	assert.deepEqual(storage.moves, [{ from: "downloads/Arrival.2016.1080p.mkv", to: "library/Arrival (2016)/Arrival (2016).mkv" }]);
	const row = db.files.find((entry) => entry.path === "library/Arrival (2016)/Arrival (2016).mkv");
	assert.ok(row, "the file is recorded in the library");
	assert.equal(row.moved_from, "downloads/Arrival.2016.1080p.mkv");
	assert.equal(row.size_bytes, 5_000_000_000);
	assert.equal(row.title_id, null);

	const noItems = await call("/api/v1/library/import-files", { method: "POST", body: JSON.stringify({ items: [] }) });
	assert.equal(noItems.status, 400);
});

test("a moved file can be given to a title, which says its kind", async () => {
	const db = memoryDb({ titles: [{ id: 7, kind: "tv", name: "Severance", year: 2022, folder: "library/Severance" }] });
	const call = app(db, memoryStore(storeSeed()));
	const answer = await call("/api/v1/library/import-files", {
		method: "POST",
		body: JSON.stringify({ title_id: 7, items: [{ from: "downloads/Arrival.2016.1080p.mkv", to: "library/Severance/Arrival.mkv" }] }),
	});
	const body = await answer.json();
	assert.equal(body.moved.length, 1);
	assert.equal(db.files[0].title_id, 7);
	assert.equal(db.files[0].kind, "tv");

	const missing = await call("/api/v1/library/import-files", { method: "POST", body: JSON.stringify({ title_id: 99, items: [{ from: "a", to: "b" }] }) });
	assert.equal(missing.status, 404);
});

test("a folder already in the store becomes a title with its files", async () => {
	const db = memoryDb();
	const storage = memoryStore(storeSeed());
	const call = app(db, storage);
	const answer = await call("/api/v1/library/adopt", { method: "POST", body: JSON.stringify({ folder: "library/流浪地球 (2019)" }) });
	assert.equal(answer.status, 200);
	const body = await answer.json();
	assert.equal(body.folder, "library/流浪地球 (2019)");
	assert.equal(body.name, "流浪地球", "the name is read off the folder");
	assert.equal(body.year, 2019);
	assert.equal(body.kind, "movie");
	assert.equal(body.files, 1);
	assert.equal(body.recorded, 1);

	const title = db.titles[0];
	assert.equal(title.folder, "library/流浪地球 (2019)");
	assert.equal(title.name, "流浪地球");
	assert.equal(title.year, 2019);
	assert.equal(title.source, "scan");
	assert.equal(db.files[0].path, "library/流浪地球 (2019)/流浪地球.2019.1080p.mkv");
	assert.equal(db.files[0].title_id, title.id);

	const again = await (await call("/api/v1/library/adopt", { method: "POST", body: JSON.stringify({ folder: "library/流浪地球 (2019)" }) })).json();
	assert.equal(again.title_id, title.id, "the same folder stays one title");
	assert.equal(db.titles.length, 1);

	const bad = await call("/api/v1/library/adopt", { method: "POST", body: JSON.stringify({ folder: "library/x", kind: "book" }) });
	assert.equal(bad.status, 400);
	const none = await call("/api/v1/library/adopt", { method: "POST", body: JSON.stringify({}) });
	assert.equal(none.status, 400);
});

test("the import page is told which folders there are and what they hold", async () => {
	const db = memoryDb({ titles: [{ id: 1, kind: "movie", name: "流浪地球", year: 2019, folder: "library/流浪地球 (2019)" }] });
	const storage = memoryStore(storeSeed());
	const call = app(db, storage);
	const body = await (await call("/api/v1/library/import")).json();
	const library = body.folders.find((one) => one.path === "library/流浪地球 (2019)");
	assert.ok(library, "the library root is read");
	assert.equal(library.files, 1);
	assert.equal(library.in_library, true);
	assert.equal(library.title, "流浪地球");
	assert.equal(body.counts.files, 3, "one in the library folder and two loose in downloads");
	assert.ok(body.counts.titles >= 2);
});

test("the routes answer 503 when no store is configured", async () => {
	const db = memoryDb();
	const router = new Router();
	registerAdoptRoutes(router, { db, guard });
	const answer = await router.handle(new Request("http://edge.test/api/v1/library/import", { headers: { cookie: `holyarrs_session=${token}` } }));
	assert.equal(answer.status, 503);
});
