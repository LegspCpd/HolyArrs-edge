import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Router, CoreStore, stubDb } from "../dist/lib.mjs";

// The module is bundled on its own, as the other modules' tests do, so its
// routes need no app wiring. esbuild makes the same module the build does.
const routes = await (async () => {
	const outfile = fileURLToPath(new URL("../dist/settings_status.mjs", import.meta.url));
	await build({
		entryPoints: [fileURLToPath(new URL("../src/settings/status.ts", import.meta.url))],
		outfile,
		bundle: true,
		format: "esm",
		platform: "node",
		target: "node20",
		logLevel: "warning",
	});
	return import(pathToFileURL(outfile).href);
})();

const { registerSettingsStatusRoutes } = routes;

/**
 * A database kept in an object: settings rows in a Map and the four counts the
 * status reads answered from the flags a test sets.
 */
const statusDb = (data = {}) => {
	const settings = new Map(Object.entries(data.settings ?? {}));
	return stubDb((sql, params) => {
		if (sql.includes("from settings where")) {
			const value = settings.get(`${params[0]}\u0000${params[1]}`);
			return value === undefined ? [] : [{ value }];
		}
		if (sql.includes("from downloaders")) return [{ n: data.downloader ? 1 : 0 }];
		if (sql.includes("from media_servers")) return [{ n: data.media_server ? 1 : 0 }];
		if (sql.includes("from sources")) return [{ n: data.sources ? 1 : 0 }];
		if (sql.includes("from users")) return [{ n: data.owner ? 1 : 0 }];
		if (sql.includes("select 1 as ok")) return [{ ok: 1 }];
		return [];
	});
};

const guard = async (req) => (req.headers.get("cookie") === "holyarrs_session=owner" ? null : new Response(JSON.stringify({ error: "sign in first" }), { status: 401, headers: { "content-type": "application/json" } }));

const store = { kind: "blob", root: "holyarrs", list: async () => [], stat: async () => null, put: async () => {}, get: async () => new Response(""), del: async () => {}, move: async () => {}, mkdir: async () => {} };

const app = (data = {}, storage) => {
	const db = statusDb(data);
	const router = new Router();
	registerSettingsStatusRoutes(router, { db, core: new CoreStore(db), ...(storage ? { storage } : {}), guard });
	return router;
};

const call = (router, path) => router.handle(new Request(`http://edge.test${path}`, { headers: { cookie: "holyarrs_session=owner" } }));

test("the status routes need a signed-in person", async () => {
	const router = app();
	for (const path of ["/api/v1/settings/status", "/api/v1/app/storage", "/api/v1/setup/status"]) {
		const response = await router.handle(new Request(`http://edge.test${path}`));
		assert.equal(response.status, 401, path);
	}
});

test("a deployment with nothing set up says so, and every part is on", async () => {
	const body = await (await call(app(), "/api/v1/settings/status")).json();
	assert.deepEqual(body, {
		status: { database: true, metadata: false, store: false, downloader: false, media_server: false, subtitles: false },
		parts: [
			{ part: "movies", on: true },
			{ part: "shows", on: true },
			{ part: "music", on: true },
			{ part: "subtitles", on: true },
			{ part: "wishlist", on: true },
			{ part: "sources", on: true },
		],
		setup_open: false,
		ready: false,
	});
});

test("each flag follows the rows behind it", async () => {
	const router = app({
		owner: true,
		downloader: true,
		media_server: true,
		settings: {
			"metadata\u0000installation": "tok-1",
			"settings\u0000subtitles": JSON.stringify({ languages: ["en", "zh"], auto_download: true }),
			"this_app\u0000first_run_done": "1",
		},
	});
	const body = await (await call(router, "/api/v1/settings/status")).json();
	assert.deepEqual(body.status, { database: true, metadata: true, store: false, downloader: true, media_server: true, subtitles: true });
	assert.equal(body.ready, false, "a deployment with no store is not ready");
	assert.equal(body.setup_open, false, "a finished wizard is not open");
});

test("a store makes the deployment ready", async () => {
	const router = app(
		{
			owner: true,
			downloader: true,
			media_server: true,
			settings: {
				"metadata\u0000installation": "tok-1",
				"settings\u0000subtitles": JSON.stringify({ languages: ["en"] }),
			},
		},
		store,
	);
	const body = await (await call(router, "/api/v1/settings/status")).json();
	assert.deepEqual(body.status, { database: true, metadata: true, store: true, downloader: true, media_server: true, subtitles: true });
	assert.equal(body.ready, true);
});

test("picked subtitle languages are what turn subtitles on, not an empty group", async () => {
	const router = app({ settings: { "settings\u0000subtitles": JSON.stringify({ languages: [], auto_download: true }) } });
	const body = await (await call(router, "/api/v1/settings/status")).json();
	assert.equal(body.status.subtitles, false);
});

test("first-run setup stays open until the wizard records it", async () => {
	const open = await (await call(app({ owner: true }), "/api/v1/settings/status")).json();
	assert.equal(open.setup_open, true);
	const done = await (await call(app({ owner: true, settings: { "this_app\u0000first_run_done": "1" } }), "/api/v1/settings/status")).json();
	assert.equal(done.setup_open, false);
});

test("a few parts turned off are the only ones off", async () => {
	const router = app({ settings: { "this_app\u0000parts_off": JSON.stringify(["music", "wishlist"]) } });
	const body = await (await call(router, "/api/v1/settings/status")).json();
	assert.deepEqual(
		body.parts.filter((one) => !one.on).map((one) => one.part),
		["music", "wishlist"],
	);
});

test("part switches that cannot be read leave every part on", async () => {
	const router = app({ settings: { "this_app\u0000parts_off": "not json" } });
	const body = await (await call(router, "/api/v1/settings/status")).json();
	assert.equal(body.parts.every((one) => one.on), true);
});

test("the Storage page lists the store, and nothing when there is none", async () => {
	const withStore = await (await call(app({}, store), "/api/v1/app/storage")).json();
	assert.deepEqual(withStore, { app: [{ name: "blob · holyarrs", path: "/holyarrs", free_bytes: -1, kind: "blob" }], library_folders: [], save_path: "/holyarrs" });
	const without = await (await call(app(), "/api/v1/app/storage")).json();
	assert.deepEqual(without, { app: [], library_folders: [], save_path: "" });
});

test("setup status asks for an owner and walks the wizard's steps", async () => {
	const fresh = await (await call(app(), "/api/v1/setup/status")).json();
	assert.equal(fresh.needs_setup, true);
	assert.deepEqual(fresh.steps, [
		{ step: "server", done: false },
		{ step: "folders", done: false },
		{ step: "sources", done: false },
		{ step: "downloads", done: false },
		{ step: "subtitles", done: false },
		{ step: "access", done: false },
	]);
	assert.equal(fresh.ready, false);
});

test("setup status is ready once every step has its rows", async () => {
	const router = app(
		{
			owner: true,
			downloader: true,
			media_server: true,
			sources: true,
			settings: { "settings\u0000subtitles": JSON.stringify({ languages: ["en"] }) },
		},
		store,
	);
	const body = await (await call(router, "/api/v1/setup/status")).json();
	assert.equal(body.needs_setup, false);
	assert.equal(
		body.steps.every((one) => one.done),
		true,
	);
	assert.equal(body.ready, true);
});
