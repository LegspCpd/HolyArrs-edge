import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { pathToFileURL, fileURLToPath } from "node:url";

import { Router, fail } from "../dist/lib.mjs";

// These routes are bundled on their own, the way the other extra route files
// are, so a test needs no app wiring and no database.
const routes = await (async () => {
	const outfile = fileURLToPath(new URL("../dist/download_actions.mjs", import.meta.url));
	await build({
		entryPoints: [fileURLToPath(new URL("../src/downloads/actions_routes.ts", import.meta.url))],
		outfile,
		bundle: true,
		format: "esm",
		platform: "node",
		target: "node20",
		logLevel: "warning",
	});
	return import(pathToFileURL(outfile).href);
})();

const { registerDownloadActionRoutes, itemAction } = routes;

const SECRET = "a-test-session-secret";
const COOKIE = "holyarrs_session=owner";

/** A guard that answers like the owner-only guard the app builds. */
const guard = async (req) => (req.headers.get("cookie") === COOKIE ? null : fail(401, "sign in as the owner"));

/** The one row these routes read, with the kind under test. */
function makeDb(kind) {
	const row = { id: 1, kind, name: "Box", url: "https://downloader.example.com", username: "owner", password: "", category: "" };
	return {
		async query() {
			return [row];
		},
		async exec() {},
	};
}

/** A fetch that answers by path and records what was sent. */
function fakeFetch(routes, log = []) {
	return async (url, init = {}) => {
		const parsed = new URL(String(url));
		const body = typeof init.body === "string" ? init.body : "";
		log.push({ path: parsed.pathname, query: parsed.search, method: init.method ?? "GET", body, headers: init.headers ?? {} });
		const answer = routes(parsed.pathname, parsed, init, log);
		if (answer instanceof Response) return answer;
		return new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } });
	};
}

/** The qBittorrent sign-in every fresh client makes, then whatever the routes asked for. */
function qbitFetch(extra, log = []) {
	return fakeFetch((path, url, init, seen) => {
		if (path === "/api/v2/auth/login") return new Response("Ok.", { status: 200, headers: { "set-cookie": "SID=abc; path=/" } });
		if (path === "/api/v2/torrents/categories") return { movies: { savePath: "/media/movies" }, tv: { savePath: "/media/tv" } };
		return extra ? extra(path, url, init, seen) : new Response("", { status: 200 });
	}, log);
}

function app(kind, fetchImpl, db = makeDb(kind)) {
	const router = new Router();
	registerDownloadActionRoutes(router, { db, secret: SECRET, guard, fetchImpl });
	return router;
}

const post = (path, body, headers = { cookie: COOKIE }) =>
	new Request(`http://edge.test${path}`, {
		method: "POST",
		headers: { "content-type": "application/json", ...headers },
		body: JSON.stringify(body ?? {}),
	});

test("the item routes need the owner", async () => {
	const log = [];
	const router = app("qbit", qbitFetch(null, log));
	const calls = [
		new Request("http://edge.test/api/v1/downloaders/1/items/aaa/priority", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ direction: "top" }) }),
		new Request("http://edge.test/api/v1/downloaders/1/items/aaa/recheck", { method: "POST" }),
		new Request("http://edge.test/api/v1/downloaders/1/items/aaa/reannounce", { method: "POST" }),
		new Request("http://edge.test/api/v1/downloaders/1/bulk", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "pause", ids: ["aaa"] }) }),
		new Request("http://edge.test/api/v1/downloaders/1/categories"),
	];
	for (const request of calls) {
		assert.equal((await router.handle(request)).status, 401, `${request.method} ${new URL(request.url).pathname} must be owner-only`);
	}
	assert.equal(log.length, 0, "a refused request never reaches the client");
});

test("qBittorrent priority, recheck and reannounce go to the right torrents path", async () => {
	const log = [];
	const router = app("qbit", qbitFetch(null, log));

	for (const [direction, path] of [
		["up", "/api/v2/torrents/increasePrio"],
		["down", "/api/v2/torrents/decreasePrio"],
		["top", "/api/v2/torrents/topPrio"],
		["bottom", "/api/v2/torrents/bottomPrio"],
	]) {
		const response = await router.handle(post("/api/v1/downloaders/1/items/aaa/priority", { direction }));
		assert.equal(response.status, 200, `${direction} is a priority the client knows`);
		const sent = log.at(-1);
		assert.equal(sent.path, path);
		assert.equal(sent.method, "POST");
		assert.match(sent.body, /hashes=aaa/);
	}

	assert.equal((await router.handle(post("/api/v1/downloaders/1/items/aaa/recheck"))).status, 200);
	assert.equal(log.at(-1).path, "/api/v2/torrents/recheck");
	assert.match(log.at(-1).body, /hashes=aaa/);

	assert.equal((await router.handle(post("/api/v1/downloaders/1/items/aaa/reannounce"))).status, 200);
	assert.equal(log.at(-1).path, "/api/v2/torrents/reannounce");

	const missing = await router.handle(post("/api/v1/downloaders/1/items/aaa/priority", { direction: "sideways" }));
	assert.equal(missing.status, 400);
	assert.match((await missing.json()).error, /direction must be one of/);
});

test("Transmission moves a torrent with torrent-set and checks it with torrent-verify", async () => {
	const log = [];
	const methods = [];
	const fetchImpl = fakeFetch((_path, _url, init, seen) => {
		const first = seen.filter((entry) => entry.path === "/transmission/rpc").length === 1;
		if (first) return new Response("", { status: 409, headers: { "x-transmission-session-id": "sess-1" } });
		const body = JSON.parse(init.body);
		methods.push({ method: body.method, args: body.arguments });
		if (body.method === "torrent-get")
			return {
				result: "success",
				arguments: {
					torrents: [
						{ id: 4, queuePosition: 0 },
						{ id: 9, queuePosition: 1 },
						{ id: 11, queuePosition: 2 },
					],
				},
			};
		return { result: "success", arguments: {} };
	}, log);
	const router = app("transmission", fetchImpl);

	const top = await router.handle(post("/api/v1/downloaders/1/items/11/priority", { direction: "top" }));
	assert.equal(top.status, 200);
	const moved = methods.filter((one) => one.method === "torrent-set").at(-1);
	assert.deepEqual(moved.args, { ids: [11], queuePosition: 0 });

	await router.handle(post("/api/v1/downloaders/1/items/4/priority", { direction: "down" }));
	assert.deepEqual(methods.filter((one) => one.method === "torrent-set").at(-1).args, { ids: [4], queuePosition: 1 });

	await router.handle(post("/api/v1/downloaders/1/items/4/priority", { direction: "bottom" }));
	assert.deepEqual(methods.filter((one) => one.method === "torrent-set").at(-1).args, { ids: [4], queuePosition: 2 });

	assert.equal((await router.handle(post("/api/v1/downloaders/1/items/9/recheck"))).status, 200);
	assert.deepEqual(methods.at(-1), { method: "torrent-verify", args: { ids: [9] } });

	const unknown = await router.handle(post("/api/v1/downloaders/1/items/99/recheck"));
	assert.equal(unknown.status, 200, "Transmission answers an unknown id, not this route");

	const reannounce = await router.handle(post("/api/v1/downloaders/1/items/9/reannounce"));
	assert.equal(reannounce.status, 400);
	assert.match((await reannounce.json()).error, /reannounce/);
});

test("SABnzbd says why it has no order, check or announce, and keeps no categories", async () => {
	const log = [];
	const router = app("sabnzbd", fakeFetch(() => ({ status: true }), log));

	for (const [path, body] of [
		["/api/v1/downloaders/1/items/SABnzbd_1/priority", { direction: "up" }],
		["/api/v1/downloaders/1/items/SABnzbd_1/recheck", {}],
		["/api/v1/downloaders/1/items/SABnzbd_1/reannounce", {}],
	]) {
		const response = await router.handle(post(path, body));
		assert.equal(response.status, 400, `${path} is not something SABnzbd can do`);
		const said = await response.json();
		assert.match(said.error, /sabnzbd/);
	}

	const categories = await router.handle(new Request("http://edge.test/api/v1/downloaders/1/categories", { headers: { cookie: COOKIE } }));
	assert.equal(categories.status, 200);
	const said = await categories.json();
	assert.deepEqual(said.categories, []);
	assert.match(said.reason, /qBittorrent/);
	assert.equal(log.length, 0, "a client with no categories is never asked for them");
});

test("qBittorrent answers its categories as names", async () => {
	const router = app("qbit", qbitFetch(null));
	const response = await router.handle(new Request("http://edge.test/api/v1/downloaders/1/categories", { headers: { cookie: COOKIE } }));
	assert.equal(response.status, 200);
	assert.deepEqual((await response.json()).categories, ["movies", "tv"]);
});

test("a bulk call reports the items it could not finish and counts the rest", async () => {
	const attempts = [];
	const router = app(
		"qbit",
		qbitFetch((path, _url, init) => {
			if (path !== "/api/v2/torrents/stop") return new Response("", { status: 200 });
			const hashes = new URLSearchParams(init.body).get("hashes");
			attempts.push(hashes);
			if (hashes === "bbb") return new Response("gone", { status: 404 });
			return new Response("", { status: 200 });
		}),
	);

	const response = await router.handle(post("/api/v1/downloaders/1/bulk", { action: "pause", ids: ["aaa", "bbb", "ccc"] }));
	assert.equal(response.status, 200);
	const said = await response.json();
	assert.equal(said.ok, false);
	assert.equal(said.done, 2);
	assert.equal(said.failed.length, 1);
	assert.equal(said.failed[0].id, "bbb");
	assert.match(said.failed[0].error, /404/);
	assert.deepEqual(attempts, ["aaa", "bbb", "ccc"]);

	const bad = await router.handle(post("/api/v1/downloaders/1/bulk", { action: "explode", ids: ["aaa"] }));
	assert.equal(bad.status, 400);
	assert.match((await bad.json()).error, /action must be one of/);

	const empty = await router.handle(post("/api/v1/downloaders/1/bulk", { action: "pause", ids: [] }));
	assert.equal(empty.status, 400);
});

test("a bulk remove keeps files unless delete_files is true", async () => {
	const sent = [];
	const router = app(
		"qbit",
		qbitFetch((path, _url, init) => {
			if (path === "/api/v2/torrents/delete") sent.push(new URLSearchParams(init.body).get("deleteFiles"));
			return new Response("", { status: 200 });
		}),
	);

	await router.handle(post("/api/v1/downloaders/1/bulk", { action: "remove", ids: ["aaa"] }));
	await router.handle(post("/api/v1/downloaders/1/bulk", { action: "remove", ids: ["aaa"], delete_files: true }));
	assert.deepEqual(sent, ["false", "true"]);
});

test("itemAction says what a client cannot do instead of calling it", async () => {
	const sab = { kind: "sabnzbd" };
	assert.deepEqual(await itemAction(sab, "SABnzbd_1", "recheck"), {
		supported: false,
		reason: "sabnzbd has no way to check a download again",
	});
	assert.equal((await itemAction(sab, "", "recheck")).supported, false);
});
