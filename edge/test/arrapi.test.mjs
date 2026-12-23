import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { Router, PRESETS, stubDb } from "../dist/lib.mjs";

// The arr interface is its own router, so the test does not wait on the app's
// wiring: the module is bundled on its own when the port does not export it yet.
async function load() {
	const lib = await import("../dist/lib.mjs");
	if (typeof lib.registerArrApiRoutes === "function") return lib;
	const { build } = await import("esbuild");
	const entry = fileURLToPath(new URL("../src/arrapi/routes.ts", import.meta.url));
	const bundled = await build({ entryPoints: [entry], bundle: true, format: "esm", platform: "node", target: "node20", write: false, logLevel: "silent" });
	return import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString("base64")}`);
}

const { registerArrApiRoutes } = await load();

const KEY = "arr_test_key_1234567890";

const TITLES = [
	{ id: 7, name: "Dune: Part Two", year: 2024, imdb: "tt15239678", tvdb: "", tmdb: "693134", folder: "library/Dune Part Two (2024)", tmdb_id: 693134, overview: "Paul Atreides unites with Chani.", genres: "Science Fiction,Adventure", runtime: 166, language: "en" },
	{ id: 8, name: "Arrival", year: 2016, imdb: "", tvdb: "", tmdb: "329865", folder: "", tmdb_id: null, overview: null, genres: null, runtime: null, language: null },
];

const SHOWS = [{ id: 9, name: "Severance", year: 2022, imdb: "", tvdb: "371980", tmdb: "95396", folder: "library/Severance (2022)", tmdb_id: 95396, overview: "A team splits work from life.", genres: "Drama", runtime: 50, language: "en" }];

const FILES = [
	{ title_id: 7, n: 1, bytes: 15_000_000_000, first_path: "library/Dune Part Two (2024)/Dune.Part.Two.2024.mkv" },
	{ title_id: 8, n: 2, bytes: 4_000, first_path: "library/films/Arrival.2016.mkv" },
	{ title_id: 9, n: 3, bytes: 9_000_000_000, first_path: "library/Severance (2022)/s01e01.mkv" },
];

/** A database that answers the two queries the interface makes, as the real tables would. */
function db() {
	return stubDb((sql, params) => {
		if (sql.includes("from titles")) {
			const rows = params[0] === "movie" ? TITLES : SHOWS;
			if (params[1] === undefined) return rows;
			return rows.filter((row) => row.id === params[1]);
		}
		if (sql.includes("from library_files")) {
			if (params[0] === undefined) return FILES;
			return FILES.filter((row) => row.title_id === params[0]);
		}
		return [];
	});
}

function makeRouter(options = { apiKey: KEY }) {
	const router = new Router();
	registerArrApiRoutes(router, db(), options);
	return router;
}

const call = (router, path, headers = {}) => router.handle(new Request(`http://edge.test${path}`, { headers }));
const withKey = { "x-api-key": KEY };

test("a caller without the key is turned away, and with no key set the whole interface is off", async () => {
	assert.equal((await call(makeRouter(), "/api/v3/movie")).status, 401);
	assert.equal((await call(makeRouter(), "/api/v3/system/status", { "x-api-key": "wrong" })).status, 401);
	assert.equal((await call(makeRouter({}), "/api/v3/movie", withKey)).status, 401);
	const body = await (await call(makeRouter(), "/api/v3/movie")).json();
	assert.match(body.error, /X-Api-Key/);
});

test("the status answer names this deployment and its version", async () => {
	const res = await call(makeRouter(), "/api/v3/system/status", withKey);
	assert.equal(res.status, 200);
	const body = await res.json();
	assert.equal(body.appName, "HolyArrs");
	assert.equal(body.version, "5.0.99.0");
	assert.equal(body.osName, "edge");
});

test("the quality profiles are the pick rules' presets, numbered from one with no qualities", async () => {
	const body = await (await call(makeRouter(), "/api/v3/qualityprofile", withKey)).json();
	assert.deepEqual(
		body.map((profile) => profile.name),
		Object.keys(PRESETS),
	);
	assert.deepEqual(
		body.map((profile) => profile.id),
		Object.keys(PRESETS).map((_, index) => index + 1),
	);
	assert.ok(body.every((profile) => Array.isArray(profile.items) && profile.items.length === 0));
});

test("the library comes back as movies with the fields Radarr sends", async () => {
	const res = await call(makeRouter(), "/api/v3/movie", withKey);
	assert.equal(res.status, 200);
	const body = await res.json();
	assert.equal(body.length, 2);
	const dune = body.find((movie) => movie.id === 7);
	assert.equal(dune.title, "Dune: Part Two");
	assert.equal(dune.year, 2024);
	assert.equal(dune.tmdbId, 693134);
	assert.equal(dune.path, "library/Dune Part Two (2024)");
	assert.equal(dune.sizeOnDisk, 15_000_000_000);
	assert.equal(dune.monitored, true);
	assert.equal(dune.qualityProfileId, 1);
	assert.equal(dune.hasFile, true);
	assert.deepEqual(dune.genres, ["Science Fiction", "Adventure"]);
	const arrival = body.find((movie) => movie.id === 8);
	assert.equal(arrival.year, 2016);
	assert.equal(arrival.tmdbId, 329865, "the id comes from the titles row when no metadata row matched it");
	assert.equal(arrival.path, "library/films", "a film with no folder of its own sits in its file's folder");
	assert.equal(arrival.sizeOnDisk, 4_000);
	assert.equal(arrival.overview, "");
	const health = await (await call(makeRouter(), "/api/v3/health", withKey)).json();
	assert.deepEqual(health, []);
});

test("the library comes back as shows with no seasons invented", async () => {
	const body = await (await call(makeRouter(), "/api/v3/series", withKey)).json();
	assert.equal(body.length, 1);
	const show = body[0];
	assert.equal(show.title, "Severance");
	assert.equal(show.tvdbId, 371980);
	assert.equal(show.tmdbId, 95396);
	assert.equal(show.path, "library/Severance (2022)");
	assert.equal(show.sizeOnDisk, 9_000_000_000);
	assert.equal(show.qualityProfileId, 1);
	assert.deepEqual(show.seasons, []);
	assert.equal(show.statistics.episodeFileCount, 3);
});

test("one title is answered by id, and an id the library does not hold is a 404", async () => {
	const movie = await call(makeRouter(), "/api/v3/movie/7", withKey);
	assert.equal(movie.status, 200);
	assert.equal((await movie.json()).title, "Dune: Part Two");
	assert.equal((await call(makeRouter(), "/api/v3/movie/999", withKey)).status, 404);
	assert.equal((await call(makeRouter(), "/api/v3/movie/abc", withKey)).status, 404);
	const show = await call(makeRouter(), "/api/v3/series/9", withKey);
	assert.equal(show.status, 200);
	assert.equal((await show.json()).title, "Severance");
	assert.equal((await call(makeRouter(), "/api/v3/series/999", withKey)).status, 404);
	assert.equal((await call(makeRouter(), "/api/v3/movie/7")).status, 401, "one title is as guarded as the list");
});
