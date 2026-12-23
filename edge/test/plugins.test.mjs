import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";

import { Router, pluginCatalog, stubDb } from "../dist/lib.mjs";

// The plugin routes are tested on their own router rather than through
// createApp, so the test does not depend on the app's wiring. esbuild makes the
// same bundle the build does, one module at a time.
const routes = await (async () => {
	const outfile = fileURLToPath(new URL("../dist/plugins.mjs", import.meta.url));
	await build({
		entryPoints: [fileURLToPath(new URL("../src/plugins/routes.ts", import.meta.url))],
		outfile,
		bundle: true,
		format: "esm",
		platform: "node",
		target: "node20",
		logLevel: "warning",
	});
	return import(pathToFileURL(outfile).href);
})();

const entry = pluginCatalog().find((one) => one.id === "discord") ?? pluginCatalog()[0];
const id = entry.id;

/** The `plugins` table, as the store queries it. */
function makeDb() {
	const rows = new Map();
	const view = (row) => (row ? [{ ...row, manifest: { ...row.manifest }, access: structuredClone(row.access) }] : []);
	const db = stubDb((sql, params) => {
		const text = sql.replace(/\s+/g, " ").trim();
		if (text.startsWith("insert into plugins")) {
			const row = {
				plugin_id: params[0],
				version: params[1],
				manifest: JSON.parse(String(params[2])),
				state: "installed",
				access: JSON.parse(String(params[3])),
				installed_at: new Date().toISOString(),
				updated_at: new Date().toISOString(),
			};
			rows.set(row.plugin_id, row);
			return view(row);
		}
		if (text.startsWith("update plugins set state = 'approved', access")) {
			const row = rows.get(params[0]);
			if (!row) return [];
			row.state = "approved";
			row.access = JSON.parse(String(params[1]));
			return view(row);
		}
		if (text.startsWith("update plugins set state = $2")) {
			const row = rows.get(params[0]);
			if (!row) return [];
			row.state = params[1];
			return view(row);
		}
		if (text.startsWith("delete from plugins")) {
			const row = rows.get(params[0]);
			if (!row) return [];
			rows.delete(params[0]);
			return [{ plugin_id: params[0] }];
		}
		if (text.includes("from plugins order by")) return [...rows.values()].sort((a, b) => a.plugin_id.localeCompare(b.plugin_id)).map((row) => ({ ...row }));
		if (text.includes("from plugins where plugin_id = $1")) return view(rows.get(params[0]));
		return [];
	});
	return { db, rows };
}

const guard = async (req) => (req.headers.get("cookie") === "holyarrs_session=owner" ? null : new Response(JSON.stringify({ error: "sign in first" }), { status: 401, headers: { "content-type": "application/json" } }));

function makeApp(db, { signIn = true } = {}) {
	const router = new Router();
	routes.registerPluginRoutes(router, db, guard);
	return (path, init = {}) => {
		const headers = new Headers(init.headers ?? {});
		headers.set("content-type", "application/json");
		if (signIn) headers.set("cookie", "holyarrs_session=owner");
		return router.handle(new Request(`http://edge.test${path}`, { ...init, headers }));
	};
}

const post = (app, body) => app(`/api/v1/plugins/${id}/install`, { method: "POST", body: JSON.stringify(body) });
const approve = (app, body) => app(`/api/v1/plugins/${id}/approve`, { method: "POST", body: JSON.stringify(body) });
const list = async (app) => {
	const response = await app("/api/v1/plugins");
	assert.equal(response.status, 200);
	return response.json();
};
const rowOf = async (app) => (await list(app)).plugins.find((one) => one.id === id);

test("a visit with no session is refused", async () => {
	const { db } = makeDb();
	const app = makeApp(db, { signIn: false });
	assert.equal((await app("/api/v1/plugins")).status, 401);
	assert.equal((await app(`/api/v1/plugins/${id}/install`, { method: "POST", body: "{}" })).status, 401);
	assert.equal((await app(`/api/v1/plugins/${id}/start`, { method: "POST" })).status, 401);
});

test("the list carries the built-in catalogue and nothing installed", async () => {
	const app = makeApp(makeDb().db);
	const body = await list(app);
	assert.equal(body.plugins.length, pluginCatalog().length);
	assert.equal(body.can_run, false);
	const listed = body.plugins.find((one) => one.id === id);
	assert.equal(listed.installed, false);
	assert.equal(listed.version, entry.version);
});

test("installing records the hosts, events and folders the plugin asks for", async () => {
	const { db, rows } = makeDb();
	const app = makeApp(db);
	const response = await post(app, { access: { hosts: ["discord.com"], events: ["library.add", "library.delete"], folders: [{ name: "music", mode: "read_write" }] } });
	assert.equal(response.status, 200);
	const plugin = (await response.json()).plugin;
	assert.equal(plugin.installed, true);
	assert.equal(plugin.installed_version, entry.version);
	assert.equal(plugin.enabled, false);
	assert.deepEqual(plugin.access.hosts, ["discord.com"]);
	assert.deepEqual(plugin.needs_approval, ["host:discord.com", "event:library.add", "event:library.delete", "folder:music"]);
	const row = rows.get(id);
	assert.deepEqual(row.access.requested.hosts, ["discord.com"]);
	assert.equal(row.access.requested.folders[0].mode, "read_write");
	assert.equal(row.state, "installed");
});

test("approving records what the owner allowed, and leaves the rest unasked", async () => {
	const { db, rows } = makeDb();
	const app = makeApp(db);
	await post(app, { access: { hosts: ["discord.com"], events: ["library.add"], folders: ["music"] } });
	const response = await approve(app, { folders: { music: "/data/music", photographs: "/data/photos" }, owner_hosts: ["hs.example.com:8080"] });
	assert.equal(response.status, 200);
	assert.deepEqual(await response.json(), { approved: true });
	const saved = rows.get(id).access.approved;
	assert.deepEqual(saved.hosts, ["discord.com", "hs.example.com:8080"]);
	assert.deepEqual(saved.folders, ["music"]);
	assert.deepEqual(saved.grants.music, { path: "/data/music", mode: "read" });
	// A folder the plugin never asked for is not granted by a stray key.
	assert.equal(saved.grants.photographs, undefined);
	const plugin = await rowOf(app);
	assert.equal(plugin.enabled, true);
	assert.equal(plugin.needs_approval, undefined);
	assert.equal(plugin.grants.music.path, "/data/music");
	assert.deepEqual(plugin.owner_hosts, ["hs.example.com:8080"]);
});

test("start and stop move the recorded state and say no program runs", async () => {
	const { db, rows } = makeDb();
	const app = makeApp(db);
	await post(app, { access: { events: ["library.add"] } });
	await approve(app, {});
	const started = await app(`/api/v1/plugins/${id}/start`, { method: "POST" });
	assert.equal(started.status, 200);
	const startBody = await started.json();
	assert.equal(startBody.ok, true);
	assert.match(startBody.note, /does not run plugin programs/);
	assert.equal(rows.get(id).state, "approved");
	const stopped = await app(`/api/v1/plugins/${id}/stop`, { method: "POST" });
	const stopBody = await stopped.json();
	assert.equal(stopBody.ok, true);
	assert.match(stopBody.note, /does not run plugin programs/);
	assert.equal(rows.get(id).state, "stopped");
	const plugin = await rowOf(app);
	assert.equal(plugin.enabled, false);
	assert.equal(plugin.running, false);
	assert.equal(plugin.disabled_reason, "stopped by the owner");
});

test("a plugin not on the list, an unsafe host and an unknown install are refused", async () => {
	const { db } = makeDb();
	const app = makeApp(db);
	assert.equal((await app("/api/v1/plugins/not-a-plugin/install", { method: "POST", body: "{}" })).status, 404);
	assert.equal((await post(app, { access: { hosts: ["../etc"] } })).status, 400);
	assert.equal((await post(app, { access: { events: ["library.exploded"] } })).status, 400);
	assert.equal((await app(`/api/v1/plugins/${id}/start`, { method: "POST" })).status, 404);
	assert.equal((await app(`/api/v1/plugins/${id}`, { method: "DELETE" })).status, 404);
});

test("uninstalling removes the record and the plugin is listed again", async () => {
	const { db, rows } = makeDb();
	const app = makeApp(db);
	await post(app, {});
	const removed = await app(`/api/v1/plugins/${id}`, { method: "DELETE" });
	assert.equal(removed.status, 200);
	assert.deepEqual(await removed.json(), { removed: true, ok: true });
	assert.equal(rows.size, 0);
	assert.equal((await rowOf(app)).installed, false);
});
