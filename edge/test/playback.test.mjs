import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Router, seal, stubDb } from "../dist/lib.mjs";

// The playback routes are tested on their own router, so the test does not
// depend on the app's wiring. esbuild makes the same bundle the build does,
// one module at a time.
const routes = await (async () => {
	const outfile = fileURLToPath(new URL("../dist/playback.mjs", import.meta.url));
	await build({
		entryPoints: [fileURLToPath(new URL("../src/mediaservers/playback.ts", import.meta.url))],
		outfile,
		bundle: true,
		format: "esm",
		platform: "node",
		target: "node20",
		logLevel: "warning",
	});
	return import(pathToFileURL(outfile).href);
})();

const SECRET = "test-secret";
const COOKIE = { cookie: "holyarrs_session=owner" };
const TOKEN = seal("plex-token", SECRET);

const guard = async (req) => (req.headers.get("cookie") === COOKIE.cookie ? null : new Response(JSON.stringify({ error: "sign in first" }), { status: 401, headers: { "content-type": "application/json" } }));

const MOVIE = { id: 7, kind: "movie", name: "Arrival", year: 2016, imdb: "", tmdb: "329865", tvdb: "" };

const PLEX = { id: 1, kind: "plex", name: "Home Plex", url: "https://plex.example.com/", token: TOKEN };

const JELLYFIN = { id: 2, kind: "jellyfin", name: "Home Jellyfin", url: "https://jf.example.com", token: seal("jf-token", SECRET) };

function makeDb({ servers = [], title = MOVIE } = {}) {
	return stubDb((sql) => {
		const text = sql.replace(/\s+/g, " ").trim();
		if (text.startsWith("select id, kind, name, year, imdb, tmdb, tvdb from titles")) return title ? [title] : [];
		if (text.startsWith("select id, kind, name, url, token from media_servers")) return servers;
		return [];
	});
}

function fakeFetch(answer, log = []) {
	return async (url, init = {}) => {
		const parsed = new URL(String(url));
		log.push({ url: `${parsed.origin}${parsed.pathname}${parsed.search}`, headers: init.headers ?? {} });
		return answer(parsed.pathname, parsed);
	};
}

/** A Plex that has Arrival in its movie library. */
function plexAnswer({ library = true } = {}) {
	return (path) => {
		if (path === "/identity") return new Response('<MediaContainer size="0" machineIdentifier="mach-1" version="1.41.0"/>', { status: 200 });
		if (path === "/library/sections") {
			return new Response('<MediaContainer size="2"><Directory key="1" type="movie" title="Films"/><Directory key="2" type="show" title="Shows"/></MediaContainer>', { status: 200 });
		}
		if (path === "/library/sections/1/all") {
			const items = library
				? '<Video ratingKey="42" type="movie" title="Arrival" year="2016" guid="plex://movie/abc"><Guid id="imdb://tt2543164"/><Guid id="tmdb://329865"/></Video>'.concat(
						'<Video ratingKey="43" type="movie" title="Other" year="2020" guid="plex://movie/def"/>',
					)
				: '<Video ratingKey="43" type="movie" title="Other" year="2020" guid="plex://movie/def"/>';
			return new Response(`<MediaContainer size="2">${items}</MediaContainer>`, { status: 200 });
		}
		return new Response("not found", { status: 404 });
	};
}

function makeApp({ db = makeDb(), fetchImpl } = {}) {
	const router = new Router();
	routes.registerPlaybackRoutes(router, { db, secret: SECRET, guard, fetchImpl });
	return async (path, init = {}) => {
		const headers = new Headers(init.headers ?? {});
		if (!headers.has("cookie")) headers.set("cookie", COOKIE.cookie);
		return router.handle(new Request(`http://edge.local${path}`, { ...init, headers }));
	};
}

test("the playback sources need a sign-in", async () => {
	const app = await makeApp({});
	const response = await app("/api/v1/media-servers/playback-sources?title_id=7", { headers: { cookie: "" } });
	assert.equal(response.status, 401);
});

test("a title id the caller did not give is refused", async () => {
	const app = await makeApp({});
	assert.equal((await app("/api/v1/media-servers/playback-sources")).status, 400);
	const unknown = await makeApp({ db: makeDb({ title: null }) });
	assert.equal((await unknown("/api/v1/media-servers/playback-sources?title_id=7")).status, 404);
});

test("no media server leaves an empty list and says why", async () => {
	const app = await makeApp({});
	const body = await (await app("/api/v1/media-servers/playback-sources?title_id=7")).json();
	assert.deepEqual(body.sources, []);
	assert.match(body.reason, /no media servers/);
});

test("Plex gives the title's page, with its machine id and the item's key", async () => {
	const log = [];
	const app = await makeApp({ db: makeDb({ servers: [PLEX] }), fetchImpl: fakeFetch(plexAnswer(), log) });
	const response = await app("/api/v1/media-servers/playback-sources?title_id=7");
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.equal(body.reason, undefined);
	assert.equal(body.sources.length, 1);
	assert.deepEqual(body.sources[0], {
		server_id: 1,
		server: "Home Plex",
		kind: "plex",
		url: "https://plex.example.com/web/index.html#!/server/mach-1/details?key=%2Flibrary%2Fmetadata%2F42",
		note: "",
	});
	// The token that was sealed into the row is the one Plex is asked with.
	assert.ok(log.every((call) => call.headers["x-plex-token"] === "plex-token"));
	assert.ok(log.some((call) => call.url.endsWith("/library/sections/1/all?type=1&includeGuids=1")));
});

test("a title with no ids is still found by its name and year", async () => {
	const title = { ...MOVIE, tmdb: "", imdb: "", tvdb: "" };
	const app = await makeApp({ db: makeDb({ servers: [PLEX], title }), fetchImpl: fakeFetch(plexAnswer()) });
	const body = await (await app("/api/v1/media-servers/playback-sources?title_id=7")).json();
	assert.equal(body.sources.length, 1);
	assert.equal(body.sources[0].url, "https://plex.example.com/web/index.html#!/server/mach-1/details?key=%2Flibrary%2Fmetadata%2F42");
});

test("a title the Plex library does not have leaves an empty list and says why", async () => {
	const app = await makeApp({ db: makeDb({ servers: [PLEX] }), fetchImpl: fakeFetch(plexAnswer({ library: false })) });
	const body = await (await app("/api/v1/media-servers/playback-sources?title_id=7")).json();
	assert.deepEqual(body.sources, []);
	assert.match(body.reason, /not in any media server/);
});

test("Jellyfin and Emby are reported with the reason no link can be built", async () => {
	let asked = false;
	const fetchImpl = async () => {
		asked = true;
		return new Response("", { status: 200 });
	};
	const emby = { id: 3, kind: "emby", name: "Home Emby", url: "https://emby.example.com", token: seal("emby-token", SECRET) };
	const app = await makeApp({ db: makeDb({ servers: [JELLYFIN, emby] }), fetchImpl });
	const body = await (await app("/api/v1/media-servers/playback-sources?title_id=7")).json();
	assert.equal(asked, false);
	assert.deepEqual(body.sources, [
		{ server_id: 2, server: "Home Jellyfin", kind: "jellyfin", url: "", note: "this deployment cannot build a Jellyfin playback link" },
		{ server_id: 3, server: "Home Emby", kind: "emby", url: "", note: "this deployment cannot build an Emby playback link" },
	]);
	assert.equal(body.reason, undefined);
});

test("a music title has no playback sources", async () => {
	const app = await makeApp({ db: makeDb({ servers: [PLEX], title: { id: 9, kind: "music", name: "An Album", year: 1999, imdb: "", tmdb: "", tvdb: "" } }) });
	const body = await (await app("/api/v1/media-servers/playback-sources?title_id=9")).json();
	assert.deepEqual(body.sources, []);
	assert.match(body.reason, /movies and shows/);
});
