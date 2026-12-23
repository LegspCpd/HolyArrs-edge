import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { pathToFileURL, fileURLToPath } from "node:url";

import { Router, fail, open } from "../dist/lib.mjs";

// The bridge routes are bundled on their own, the way the admin routes are, so
// a test needs no app wiring and no database. The key is opened with the same
// helper the routes seal it with.
const routes = await (async () => {
	const outfile = fileURLToPath(new URL("../dist/sources_manage.mjs", import.meta.url));
	await build({
		entryPoints: [fileURLToPath(new URL("../src/sources/manage_routes.ts", import.meta.url))],
		outfile,
		bundle: true,
		format: "esm",
		platform: "node",
		target: "node20",
		logLevel: "warning",
	});
	return import(pathToFileURL(outfile).href);
})();

const { registerSourceManageRoutes, builtinSources } = routes;

const SECRET = "a-test-session-secret";

/** The one table these routes read and write, answering the statements the store sends. */
function makeDb() {
	const rows = new Map();
	let next = 1;
	return {
		rows,
		async query(sql, params = []) {
			const text = sql.replace(/\s+/g, " ").trim();

			if (text.startsWith("select id, kind, name, url, api_key")) {
				if (text.includes("where id = $1")) {
					const row = rows.get(Number(params[0]));
					return row ? [row] : [];
				}
				const all = [...rows.values()].sort((a, b) => a.id - b.id);
				return text.includes("where enabled") ? all.filter((one) => one.enabled) : all;
			}

			if (text.startsWith("insert into sources")) {
				const [kind, name, url, api_key, category, enabled] = params;
				if ([...rows.values()].some((one) => one.kind === kind && one.url === url)) {
					throw new Error('duplicate key value violates unique constraint "sources_kind_url"');
				}
				const row = {
					id: next++,
					kind,
					name,
					url,
					api_key,
					category,
					enabled,
					last_test_at: null,
					last_test_version: "",
					last_test_error: "",
					added_at: "2026-12-23T00:00:00.000Z",
				};
				rows.set(row.id, row);
				return [{ id: row.id }];
			}

			if (text.startsWith("update sources set kind")) {
				const [id, kind, name, url, category, enabled] = params;
				const row = rows.get(Number(id));
				if (!row) return [];
				Object.assign(row, { kind, name, url, category, enabled });
				if (params.length > 6) row.api_key = params[6];
				return [{ id: row.id }];
			}

			if (text.startsWith("update sources set last_test_at")) {
				const [id, version, error] = params;
				const row = rows.get(Number(id));
				if (!row) return [];
				row.last_test_at = "2026-12-23T00:00:00.000Z";
				row.last_test_version = version;
				row.last_test_error = error;
				return [{ id: row.id }];
			}

			if (text.startsWith("delete from sources where id = $1")) {
				const row = rows.get(Number(params[0]));
				if (!row) return [];
				rows.delete(row.id);
				return [{ id: row.id }];
			}

			throw new Error(`the test database has no answer for: ${text}`);
		},
	};
}

const guard = async (req) => (req.headers.get("authorization") === "Bearer test" ? null : fail(401, "sign in"));

function makeApp(options = {}) {
	const db = makeDb();
	const router = new Router();
	registerSourceManageRoutes(router, { db, secret: SECRET, guard, ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) });
	const call = (method, path, body) =>
		router.handle(
			new Request(`http://edge.test${path}`, {
				method,
				headers: { authorization: "Bearer test", "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
		);
	return { db, router, call };
}

const jackettCaps = `<caps><server title="Jackett" version="0.22.1"/><limits default="100"/></caps>`;

test("every bridge route refuses a caller who is not signed in", async () => {
	const { router } = makeApp();
	for (const [method, path] of [
		["GET", "/api/v1/sources"],
		["POST", "/api/v1/sources"],
		["PUT", "/api/v1/sources/1"],
		["DELETE", "/api/v1/sources/1"],
		["POST", "/api/v1/sources/1/test"],
		["POST", "/api/v1/sources/search"],
	]) {
		const res = await router.handle(new Request(`http://edge.test${path}`, { method }));
		assert.equal(res.status, 401, `${method} ${path}`);
	}
});

test("a bridge is kept with its key sealed and listed beside the built-in sites", async () => {
	const app = makeApp();
	const created = await app.call("POST", "/api/v1/sources", { kind: "jackett", name: "Home Jackett", url: "http://jackett.lan:9117/", api_key: "jackett-key-123" });
	assert.equal(created.status, 201);
	const { id } = await created.json();

	const row = app.db.rows.get(id);
	assert.match(row.api_key, /^enc:v1:/);
	assert.ok(!row.api_key.includes("jackett-key-123"), "the table never holds the plain key");
	assert.equal(open(row.api_key, SECRET), "jackett-key-123");
	assert.equal(row.url, "http://jackett.lan:9117", "a trailing slash is dropped");

	const list = await (await app.call("GET", "/api/v1/sources")).json();
	const builtin = list.sources.filter((one) => one.kind === "builtin");
	assert.ok(builtin.length > 0);
	assert.ok(builtin.every((one) => one.id < 0 && one.removable === false));
	assert.deepEqual(list.kinds, ["builtin", "jackett", "prowlarr"]);

	const bridge = list.sources.find((one) => one.id === id);
	assert.equal(bridge.kind, "jackett");
	assert.equal(bridge.name, "Home Jackett");
	assert.equal(bridge.has_api_key, true);
	assert.equal(bridge.removable, true);
	assert.equal(bridge.api_key, undefined, "the key never comes back out of the API");

	const said = await app.call("POST", "/api/v1/sources", { kind: "builtin", name: "Nope", url: "http://x.test" });
	assert.equal(said.status, 400);
	const twice = await app.call("POST", "/api/v1/sources", { kind: "jackett", name: "Again", url: "http://jackett.lan:9117", api_key: "k" });
	assert.equal(twice.status, 409);

	const edited = await app.call("PUT", `/api/v1/sources/${id}`, { name: "Renamed", enabled: false });
	assert.equal(edited.status, 200);
	assert.equal(app.db.rows.get(id).name, "Renamed");
	assert.equal(app.db.rows.get(id).enabled, false);
	assert.equal(open(app.db.rows.get(id).api_key, SECRET), "jackett-key-123", "an edit without a key keeps the old one");

	const gone = await app.call("DELETE", `/api/v1/sources/${id}`);
	assert.equal(gone.status, 200);
	assert.equal(app.db.rows.has(id), false);
	assert.equal((await app.call("DELETE", `/api/v1/sources/${id}`)).status, 404);
});

test("a built-in site cannot be changed, removed or tested", async () => {
	const app = makeApp();
	const first = builtinSources()[0];
	assert.ok(first && first.id < 0, "the cards come first, under negative ids");

	for (const [method, path] of [
		["PUT", `/api/v1/sources/${first.id}`],
		["DELETE", `/api/v1/sources/${first.id}`],
		["POST", `/api/v1/sources/${first.id}/test`],
	]) {
		const res = await app.call(method, path, method === "PUT" ? { name: "Nope" } : undefined);
		assert.equal(res.status, 409, `${method} ${path}`);
	}
	assert.equal(app.db.rows.size, 0, "nothing about a card is written to the table");
	assert.equal((await app.call("PUT", "/api/v1/sources/999", { name: "Ghost" })).status, 404);
});

test("a test records what the bridge answered, and what it refused", async () => {
	const asked = [];
	let answer = () => new Response(jackettCaps, { status: 200 });
	const app = makeApp({
		fetchImpl: async (url) => {
			asked.push(String(url));
			return answer();
		},
	});
	const { id } = await (await app.call("POST", "/api/v1/sources", { kind: "jackett", name: "Home Jackett", url: "http://jackett.lan:9117", api_key: "jackett-key-123" })).json();

	const good = await app.call("POST", `/api/v1/sources/${id}/test`);
	assert.equal(good.status, 200);
	assert.deepEqual(await good.json(), { ok: true, version: "Jackett" });
	assert.match(asked[0], /^http:\/\/jackett\.lan:9117\/api\/v2\.0\/indexers\/all\/results\/torznab\/api\?t=caps&apikey=jackett-key-123$/);
	assert.equal(app.db.rows.get(id).last_test_version, "Jackett");
	assert.equal(app.db.rows.get(id).last_test_error, "");
	assert.ok(app.db.rows.get(id).last_test_at);

	answer = () => new Response('<error code="100" description="Invalid API key" />', { status: 200 });
	const refused = await app.call("POST", `/api/v1/sources/${id}/test`);
	assert.equal(refused.status, 502);
	assert.match((await refused.json()).error, /Invalid API key/);
	assert.match(app.db.rows.get(id).last_test_error, /Invalid API key/);
	assert.equal(app.db.rows.get(id).last_test_version, "", "a failed test clears the version it had");

	answer = () => new Response("nope", { status: 500 });
	assert.equal((await app.call("POST", `/api/v1/sources/${id}/test`)).status, 502);
	assert.match(app.db.rows.get(id).last_test_error, /answered 500/);

	const prowlarr = await (await app.call("POST", "/api/v1/sources", { kind: "prowlarr", name: "Prowlarr", url: "http://prowlarr.lan:9696", api_key: "prowlarr-key" })).json();
	answer = () => new Response("[]", { status: 200, headers: { "x-application-version": "1.21.2" } });
	const health = await app.call("POST", `/api/v1/sources/${prowlarr.id}/test`);
	assert.equal(health.status, 200);
	assert.equal((await health.json()).version, "1.21.2");
	assert.match(asked.at(-1), /^http:\/\/prowlarr\.lan:9696\/api\/v1\/health\?apikey=prowlarr-key$/);
});

test("a search asks every bridge and merges what they answer", async () => {
	const atom = `<?xml version="1.0" encoding="UTF-8"?>
		<rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel><title>Jackett</title>
		<item>
			<title>Dune.2021.2160p.WEB-DL</title>
			<link>magnet:?xt=urn:btih:26d677d7163e1441f8f60bf365e0ac8dbeedc237</link>
			<size>16106127360</size>
			<pubDate>Mon, 22 Dec 2026 10:00:00 +0000</pubDate>
			<torznab:attr name="seeders" value="12"/>
			<torznab:attr name="peers" value="3"/>
		</item>
		</channel></rss>`;
	const list = [
		{ title: "Dune.2021.1080p.BluRay", size: 2147483648, seeders: 30, leechers: 2, magnetUrl: "magnet:?xt=urn:btih:aaaabbbbccccddddeeeeffff0000111122223333", publishDate: "2026-12-22T09:00:00Z" },
	];
	const asked = [];
	const app = makeApp({
		fetchImpl: async (url) => {
			asked.push(String(url));
			return String(url).includes("jackett.lan") ? new Response(atom, { status: 200 }) : new Response(JSON.stringify(list), { status: 200 });
		},
	});
	await app.call("POST", "/api/v1/sources", { kind: "jackett", name: "Home Jackett", url: "http://jackett.lan:9117", api_key: "jackett-key-123" });
	await app.call("POST", "/api/v1/sources", { kind: "prowlarr", name: "Prowlarr", url: "http://prowlarr.lan:9696", api_key: "prowlarr-key" });

	const res = await app.call("POST", "/api/v1/sources/search", { text: "Dune 2021" });
	assert.equal(res.status, 200);
	const body = await res.json();
	assert.equal(body.count, 2);
	assert.deepEqual(body.items.map((one) => one.title).sort(), ["Dune.2021.1080p.BluRay", "Dune.2021.2160p.WEB-DL"]);
	assert.equal(body.items.find((one) => one.kind === "jackett").seeders, 12);
	assert.equal(body.items.find((one) => one.kind === "jackett").info_hash, "26d677d7163e1441f8f60bf365e0ac8dbeedc237");
	assert.equal(body.items.find((one) => one.kind === "prowlarr").source, "Prowlarr");
	assert.deepEqual(body.sources.map((one) => [one.kind, one.ok, one.count]), [["jackett", true, 1], ["prowlarr", true, 1]]);
	assert.match(asked[0], /t=search&q=Dune%202021&apikey=jackett-key-123$/);
	assert.match(asked[1], /\/api\/v1\/search\?type=search&query=Dune%202021&apikey=prowlarr-key$/);
});

test("a search keeps what one bridge answered when another one fails", async () => {
	const app = makeApp({
		fetchImpl: async (url) => {
			if (String(url).includes("jackett.lan")) throw new Error("connect ECONNREFUSED");
			return new Response(JSON.stringify([{ title: "Dune.2021.1080p", size: 2048, seeders: 5, magnetUrl: "magnet:?xt=urn:btih:aaaabbbbccccddddeeeeffff0000111122223333" }]), { status: 200 });
		},
	});
	await app.call("POST", "/api/v1/sources", { kind: "jackett", name: "Home Jackett", url: "http://jackett.lan:9117", api_key: "k" });
	await app.call("POST", "/api/v1/sources", { kind: "prowlarr", name: "Prowlarr", url: "http://prowlarr.lan:9696", api_key: "k" });

	const body = await (await app.call("POST", "/api/v1/sources/search", { text: "Dune" })).json();
	assert.equal(body.count, 1);
	assert.deepEqual(body.sources.map((one) => [one.kind, one.ok]), [["jackett", false], ["prowlarr", true]]);
	assert.match(body.sources[0].error, /did not answer|ECONNREFUSED/);

	const broken = makeApp({ fetchImpl: async () => new Response("<html>no</html>", { status: 503 }) });
	await broken.call("POST", "/api/v1/sources", { kind: "prowlarr", name: "Prowlarr", url: "http://prowlarr.lan:9696", api_key: "k" });
	const none = await broken.call("POST", "/api/v1/sources/search", { text: "Dune" });
	assert.equal(none.status, 502);
	assert.match((await none.json()).error, /answered 503/);

	const quiet = makeApp();
	assert.equal((await quiet.call("POST", "/api/v1/sources/search", {})).status, 400);
	assert.deepEqual(await (await quiet.call("POST", "/api/v1/sources/search", { text: "Dune" })).json(), { text: "Dune", count: 0, items: [], sources: [] });
});
