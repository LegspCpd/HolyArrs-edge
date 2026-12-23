import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Router, CoreStore, stubDb } from "../dist/lib.mjs";

// The settings routes are bundled on their own, as the other modules' are, so
// the test needs no app wiring. esbuild makes the same module the build does.
const routes = await (async () => {
	const outfile = fileURLToPath(new URL("../dist/settings.mjs", import.meta.url));
	await build({
		entryPoints: [fileURLToPath(new URL("../src/settings/routes.ts", import.meta.url))],
		outfile,
		bundle: true,
		format: "esm",
		platform: "node",
		target: "node20",
		logLevel: "warning",
	});
	return import(pathToFileURL(outfile).href);
})();

const { registerSettingsRoutes } = routes;

/** A settings table kept in a Map, answering the two statements the store sends. */
const coreDb = () => {
	const rows = new Map();
	return stubDb((sql, params) => {
		if (sql.includes("from settings")) {
			const value = rows.get(`${params[0]}\u0000${params[1]}`);
			return value === undefined ? [] : [{ value }];
		}
		if (sql.includes("insert into settings")) {
			rows.set(`${params[0]}\u0000${params[1]}`, params[2]);
			return [];
		}
		return [];
	});
};

const guard = async (req) => (req.headers.get("cookie") === "holyarrs_session=owner" ? null : new Response(JSON.stringify({ error: "sign in first" }), { status: 401, headers: { "content-type": "application/json" } }));

const app = () => {
	const db = coreDb();
	const router = new Router();
	registerSettingsRoutes(router, db, new CoreStore(db), guard);
	return router;
};

const call = (router, path, init = {}) => {
	const headers = new Headers(init.headers ?? {});
	headers.set("cookie", "holyarrs_session=owner");
	return router.handle(new Request(`http://edge.test${path}`, { ...init, headers }));
};

const put = (router, path, body) => call(router, path, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("settings need a signed-in person", async () => {
	const router = new Router();
	registerSettingsRoutes(router, coreDb(), new CoreStore(coreDb()), guard);
	const response = await router.handle(new Request("http://edge.test/api/v1/settings/ui"));
	assert.equal(response.status, 401);
});

test("a group answers its defaults before anything is saved", async () => {
	const body = await (await call(app(), "/api/v1/settings/ui")).json();
	assert.deepEqual(body, { density: "comfortable", poster_size: "m", language: "en" });
});

test("a saved value is read back over its default", async () => {
	const router = app();
	const saved = await put(router, "/api/v1/settings/ui", { density: "compact" });
	assert.equal(saved.status, 200);
	const body = await saved.json();
	assert.equal(body.ok, true);
	assert.deepEqual(body.settings, { density: "compact", poster_size: "m", language: "en" });

	const fetched = await (await call(router, "/api/v1/settings/ui")).json();
	assert.deepEqual(fetched, { density: "compact", poster_size: "m", language: "en" });
});

test("every group answers with its fields", async () => {
	const body = await (await call(app(), "/api/v1/settings")).json();
	assert.deepEqual(Object.keys(body.groups), ["ui", "files", "naming", "search", "shows", "subtitles", "release-gate"]);
	assert.equal(body.groups.search.results_per_page, 50);
	assert.equal(body.groups.subtitles.languages.length, 0);
});

test("a number outside its range is refused with the field named", async () => {
	const response = await put(app(), "/api/v1/settings/search", { results_per_page: 0 });
	assert.equal(response.status, 400);
	const body = await response.json();
	assert.equal(body.field, "results_per_page");
	assert.match(body.error, /10 to 200/);
});

test("a word outside the enum, or the wrong type, is refused", async () => {
	const word = await put(app(), "/api/v1/settings/ui", { poster_size: "xl" });
	assert.equal(word.status, 400);
	assert.equal((await word.json()).field, "poster_size");

	const bool = await put(app(), "/api/v1/settings/files", { recycle_bin: "yes" });
	assert.equal(bool.status, 400);
	assert.equal((await bool.json()).field, "recycle_bin");
});

test("a subtitle language list is kept as codes, and a bad one is refused", async () => {
	const router = app();
	const saved = await put(router, "/api/v1/settings/subtitles", { languages: ["EN", "pt-br"] });
	assert.equal(saved.status, 200);
	assert.deepEqual((await saved.json()).settings.languages, ["en", "pt-br"]);

	const bad = await put(router, "/api/v1/settings/subtitles", { languages: ["english"] });
	assert.equal(bad.status, 400);
	assert.equal((await bad.json()).field, "languages");
});

test("a group nothing knows is still stored and read back", async () => {
	const router = app();
	const saved = await put(router, "/api/v1/settings/title-defaults", { keep_up_to_date: true });
	assert.equal(saved.status, 200);
	const read = await (await call(router, "/api/v1/settings/title-defaults")).json();
	assert.equal(read.keep_up_to_date, true);
});
