import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { Router } from "../dist/lib.mjs";

// The derived library pages are bundled on their own so the test does not wait
// on the port's wiring in index.ts.
async function load() {
	const lib = await import("../dist/lib.mjs").catch(() => ({}));
	if (typeof lib.registerLibraryDerivedRoutes === "function") return lib;
	const { build } = await import("esbuild");
	const entry = fileURLToPath(new URL("../src/library/derived.ts", import.meta.url));
	const bundled = await build({ entryPoints: [entry], bundle: true, format: "esm", platform: "node", target: "node20", write: false, logLevel: "silent", absWorkingDir: fileURLToPath(new URL("..", import.meta.url)) });
	return import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString("base64")}`);
}

const { registerLibraryDerivedRoutes } = await load();

const token = "owner-token";

/** The guard the app hands these routes: without a session there is no answer but 401. */
const guard = async (req) => {
	const cookie = req.headers.get("cookie") ?? "";
	if (cookie.split(";").some((part) => part.trim() === `holyarrs_session=${token}`)) return null;
	return new Response(JSON.stringify({ error: "sign in first" }), { status: 401, headers: { "content-type": "application/json" } });
};

/** A library of rows: `{ id, title_id, path, size_bytes, step, name, year }`. */
function memoryDb(seed = []) {
	const rows = seed.map((row) => ({ size_bytes: 0, step: "", name: null, year: null, ...row }));
	return {
		async query(sql) {
			// The statement reads the rows in path order, as the store's own listing does.
			if (sql.includes("from library_files")) return rows.map((row) => ({ ...row })).sort((a, b) => String(a.path).localeCompare(String(b.path)));
			return [];
		},
		async exec() {},
	};
}

/** An in-memory store: one list level, and a stat that answers only what it holds. */
function memoryStore(seed = []) {
	const entries = seed.map((entry) => ({ size: 0, ...entry }));
	return {
		kind: "openlist",
		root: "holyarrs",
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
		async move() {},
		async mkdir() {},
	};
}

function app(db, storage) {
	const router = new Router();
	registerLibraryDerivedRoutes(router, storage ? { db, storage, guard } : { db, guard });
	return (path, init = {}) => {
		const headers = new Headers(init.headers ?? {});
		headers.set("cookie", `holyarrs_session=${token}`);
		return router.handle(new Request(`http://edge.test${path}`, { ...init, headers }));
	};
}

const rows = [
	{ id: 1, title_id: 1, path: "library/Arrival (2016)/arrival.2016.1080p.mkv", size_bytes: 8_000_000_000, step: "1080p_bluray", name: "Arrival", year: 2016 },
	{ id: 2, title_id: 2, path: "library/Dune Part Two (2024)/dune.part.two.2024.2160p.mkv", size_bytes: 20_000_000_000, step: "2160p_remux", name: "Dune Part Two", year: 2024 },
	{ id: 3, title_id: 3, path: "library/Havoc (2025)/havoc.2025.1080p.mkv", size_bytes: 2_000_000_000, step: "1080p_web", name: "Havoc", year: 2025 },
	{ id: 4, title_id: 1, path: "library/Arrival (2016) copy/arrival.2016.1080p.mkv", size_bytes: 8_000_000_000, step: "1080p_bluray", name: "Arrival", year: 2016 },
];

const store = memoryStore([
	{ key: "library/Arrival (2016)", dir: true },
	{ key: "library/Arrival (2016)/arrival.2016.1080p.mkv", size: 8_000_000_000 },
	{ key: "library/Arrival (2016)/arrival.2016.1080p.en.srt", size: 40_000 },
	{ key: "library/Dune Part Two (2024)", dir: true },
	{ key: "library/Dune Part Two (2024)/dune.part.two.2024.2160p.mkv", size: 20_000_000_000 },
]);

test("the derived library pages ask for a signed-in person first", async () => {
	const router = new Router();
	registerLibraryDerivedRoutes(router, { db: memoryDb(rows), storage: store, guard });
	for (const path of ["/api/v1/library/missing-subtitles", "/api/v1/library/deleted", "/api/v1/library/held", "/api/v1/library/leaving-soon", "/api/v1/library/copies"]) {
		const answer = await router.handle(new Request(`http://edge.test${path}`));
		assert.equal(answer.status, 401, path);
	}
});

test("a video with no subtitle beside it is listed, one with a subtitle is not", async () => {
	// The second copy of Arrival sits in a folder of its own, so this page reads
	// only the three films whose folders the store answers for.
	const call = app(memoryDb(rows.slice(0, 3)), store);
	const body = await (await call("/api/v1/library/missing-subtitles")).json();
	// Arrival has an .en.srt beside it, so only the other two videos are named.
	assert.equal(body.count, 2);
	assert.deepEqual(
		body.titles.map((one) => one.path),
		["library/Dune Part Two (2024)/dune.part.two.2024.2160p.mkv", "library/Havoc (2025)/havoc.2025.1080p.mkv"],
	);
	const dune = body.titles[0];
	assert.equal(dune.title_id, 2);
	assert.equal(dune.name, "Dune Part Two");
	assert.equal(dune.year, 2024);
	assert.equal(dune.file, "dune.part.two.2024.2160p.mkv");

	const one = await (await call("/api/v1/library/missing-subtitles?title=1")).json();
	assert.equal(one.count, 0, "Arrival has its subtitle");

	const duneOnly = await (await call("/api/v1/library/missing-subtitles?title=2")).json();
	assert.equal(duneOnly.count, 1);
});

test("a library row whose file the store no longer holds is deleted", async () => {
	const call = app(memoryDb(rows), store);
	const body = await (await call("/api/v1/library/deleted")).json();
	// The second copy of Arrival and the whole of Havoc are not in the store.
	assert.equal(body.count, 2);
	assert.deepEqual(
		body.items.map((one) => one.path),
		["library/Arrival (2016) copy/arrival.2016.1080p.mkv", "library/Havoc (2025)/havoc.2025.1080p.mkv"],
	);
	assert.equal(body.items[0].missing_since, null);
	assert.equal(body.items[0].title_id, 1);
	assert.equal(body.items[0].name, "Arrival");
	assert.equal(body.items[1].size_bytes, 2_000_000_000);
});

test("a title held more than once is grouped with every copy", async () => {
	const call = app(memoryDb(rows), store);
	const body = await (await call("/api/v1/library/copies")).json();
	assert.equal(body.total, 1);
	assert.equal(body.duplicates, 1);
	const arrival = body.copies[0];
	assert.equal(arrival.title_id, 1);
	assert.equal(arrival.name, "Arrival");
	assert.equal(arrival.count, 2);
	assert.deepEqual(arrival.files.map((one) => one.path), ["library/Arrival (2016) copy/arrival.2016.1080p.mkv", "library/Arrival (2016)/arrival.2016.1080p.mkv"], "the copies are listed in the order the rows are read");

	const none = await (await app(memoryDb([rows[1]]), store)("/api/v1/library/copies")).json();
	assert.deepEqual(none.copies, [], "one copy of a title is no duplicate");
});

test("the pages this deployment cannot fill say why they are empty", async () => {
	const call = app(memoryDb(rows), store);
	const held = await (await call("/api/v1/library/held")).json();
	assert.deepEqual(held.items, []);
	assert.match(held.reason, /holding folder/);
	const leaving = await (await call("/api/v1/library/leaving-soon")).json();
	assert.deepEqual(leaving.items, []);
	assert.match(leaving.reason, /media server/);
});

test("without a store every page says so plainly", async () => {
	const call = app(memoryDb(rows), null);
	for (const path of ["/api/v1/library/missing-subtitles", "/api/v1/library/deleted", "/api/v1/library/held", "/api/v1/library/leaving-soon", "/api/v1/library/copies"]) {
		const answer = await call(path);
		assert.equal(answer.status, 503, path);
		assert.match((await answer.json()).error, /OPENLIST_URL or BLOB_STORE/);
	}
});
