import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { Router } from "../dist/lib.mjs";

// A show's seasons are read through the metadata server and matched to the
// files already held, so the routes are bundled on their own: index.ts does
// not export this module yet.
async function load() {
	const { build } = await import("esbuild");
	const entry = fileURLToPath(new URL("../src/shows/routes.ts", import.meta.url));
	const bundled = await build({ entryPoints: [entry], bundle: true, format: "esm", platform: "node", target: "node20", write: false, logLevel: "silent" });
	return import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString("base64")}`);
}

const { registerShowRoutes, episodeOfPath, groupBySeason } = await load();

/** A Db over fixed rows: the shows route reads titles, library files and nothing else. */
function stubDb({ titles = [], files = [] } = {}) {
	const calls = [];
	return {
		calls,
		async query(sql, params = []) {
			calls.push({ sql, params });
			if (/from titles t/.test(sql) && /t\.id = \$1/.test(sql)) return titles.filter((row) => Number(row.id) === Number(params[0]));
			if (/from titles t/.test(sql)) return titles.filter((row) => ["show", "tv"].includes(row.kind)).sort((a, b) => (a.name < b.name ? -1 : 1));
			if (/from library_files/.test(sql)) return files.filter((row) => Number(row.title_id) === Number(params[0]));
			return [];
		},
		async exec() {},
	};
}

function titleRow(over = {}) {
	return { id: 7, kind: "show", name: "Severance", year: 2022, imdb: "tt11280740", tmdb: "95396", tvdb: "", overview: null, tmdb_id: null, ...over };
}

function libFile(id, path, over = {}) {
	return { id, title_id: 7, kind: "show", path, size_bytes: 1000 + id, step: "1080p", download_id: null, imported_at: "2026-01-01T00:00:00Z", moved_from: "", ...over };
}

/** A stub of the metadata server: the show, its seasons and their episodes. */
function metadataServer() {
	const state = { calls: [], registrations: 0 };
	const answer = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
	const fetchImpl = async (input, init = {}) => {
		const url = new URL(String(input));
		state.calls.push({ url, headers: init.headers ?? {} });
		if (url.pathname === "/metadata/v1/installations") {
			state.registrations += 1;
			return answer({ schema_version: 1, token: "inst-made" }, 201);
		}
		const at = url.pathname.replace("/metadata/v1/tmdb", "");
		if (at === "/tv/95396")
			return answer({
				id: 95396,
				name: "Severance",
				seasons: [
					{ season_number: 0, name: "Specials", episode_count: 2, air_date: "", poster_path: "/specials.jpg" },
					{ season_number: 1, name: "Season 1", episode_count: 3, air_date: "2022-02-18", poster_path: "/s1.jpg" },
					{ season_number: 2, name: "Season 2", episode_count: 1, air_date: "2025-01-17", poster_path: "/s2.jpg" },
				],
			});
		if (at === "/tv/95396/season/1")
			return answer({
				season_number: 1,
				episodes: [
					{ episode_number: 1, name: "Good News About Hell", overview: "Mark is promoted.", air_date: "2022-02-18", still_path: "/e1.jpg", runtime: 57 },
					{ episode_number: 2, name: "Half Loop", overview: "The team is split.", air_date: "2022-02-25", still_path: "/e2.jpg", runtime: 48 },
					{ episode_number: 3, name: "In Perpetuity", overview: "A visit.", air_date: "2022-03-04", still_path: "", runtime: 55 },
				],
			});
		if (at === "/tv/95396/season/2")
			return answer({ season_number: 2, episodes: [{ episode_number: 1, name: "Hello, Ms. Cobel", overview: "", air_date: "2025-01-17", still_path: "", runtime: 51 }] });
		return answer({ success: false, status_message: "not found" }, 404);
	};
	return { state, fetchImpl };
}

function app(db, options = {}) {
	const router = new Router();
	registerShowRoutes(router, db, options);
	return (path) => router.handle(new Request(`http://edge.test${path}`));
}

const FILES = [
	libFile(1, "show/Severance (2022)/Season 1/Severance.S01E01.1080p.mkv"),
	libFile(2, "show/Severance (2022)/Season 1/Severance.s01e02.720p.mkv"),
	libFile(3, "show/Severance (2022)/Season 1/severance S01E05 WEB-DL.mkv"),
	libFile(4, "show/Severance (2022)/Season 2/Severance.S02E01.2160p.mkv"),
	libFile(5, "show/Severance (2022)/Season 3/Severance.S03E01.1080p.mkv"),
	libFile(6, "show/Severance (2022)/Severance behind the scenes.mkv"),
];

test("a file name is read as its season and episode, and grouped by season", () => {
	assert.deepEqual(episodeOfPath("Severance.S01E03.1080p.mkv"), { season: 1, episode: 3 });
	assert.deepEqual(episodeOfPath("show/Season 2/severance s2e11.mkv"), { season: 2, episode: 11 }, "a one-digit season is read");
	assert.deepEqual(episodeOfPath("show/Season 2/severance S02E11.mkv"), { season: 2, episode: 11 });
	assert.equal(episodeOfPath("Severance behind the scenes.mkv"), null);

	const grouped = groupBySeason(FILES);
	assert.deepEqual([...grouped.keys()], [1, 2, 3]);
	assert.deepEqual(
		grouped.get(1).map((file) => file.episode),
		[1, 2, 5],
	);
	assert.equal(grouped.get(3).length, 1);
});

test("no signed-in person reads nothing", async () => {
	const db = stubDb({ titles: [titleRow()], files: FILES });
	const refused = async () => new Response(JSON.stringify({ error: "sign in first" }), { status: 401 });
	const get = app(db, { guard: refused });
	for (const path of ["/api/v1/shows", "/api/v1/titles/7/seasons", "/api/v1/titles/7/seasons/1/episodes"]) {
		assert.equal((await get(path)).status, 401, path);
	}
	assert.equal(db.calls.length, 0, "nothing is read for a refused request");
});

test("a title with no show id answers empty, and says why", async () => {
	const movie = stubDb({ titles: [titleRow({ id: 3, kind: "movie", name: "Arrival", tmdb: "329865" })], files: [] });
	const getMovie = app(movie, { token: () => "kept", metadata: { fetchImpl: async () => assert.fail("a film's id is never read as a show") } });
	const seasons = await (await getMovie("/api/v1/titles/3/seasons")).json();
	assert.deepEqual(seasons, { title_id: 3, tmdb: "", seasons: [], reason: "that title is a film, so it has no seasons" });
	const episodes = await (await getMovie("/api/v1/titles/3/seasons/1/episodes")).json();
	assert.deepEqual(episodes, { title_id: 3, tmdb: "", season: 1, episodes: [], reason: "that title is a film, so it has no seasons" });

	const bare = stubDb({ titles: [titleRow({ tmdb: "" })], files: FILES });
	const getBare = app(bare, { token: () => "kept", metadata: { fetchImpl: async () => assert.fail("nothing is asked without an id") } });
	const none = await (await getBare("/api/v1/titles/7/seasons")).json();
	assert.equal(none.seasons.length, 0);
	assert.match(none.reason, /no TMDB show id/);

	assert.equal((await (await getBare("/api/v1/titles/99/seasons")).status), 404);
	assert.equal((await (await getBare("/api/v1/titles/7/seasons/x/episodes")).status), 404);
});

test("the shows list holds the shows only, as the smallest TitleView", async () => {
	const db = stubDb({
		titles: [titleRow(), titleRow({ id: 4, kind: "movie", name: "Dune", imdb: "tt1160419", tmdb: "438631" }), titleRow({ id: 9, kind: "tv", name: "Andor", tmdb: "83867", imdb: "", tvdb: "393189" })],
	});
	const body = await (await app(db)("/api/v1/shows")).json();
	assert.deepEqual(
		body.shows.map((show) => show.name),
		["Andor", "Severance"],
	);
	assert.deepEqual(body.shows[1], { id: 7, kind: "show", name: "Severance", year: 2022, overview: "", ids: { tmdb: "95396", imdb: "tt11280740" } });
	assert.deepEqual(body.shows[0].ids, { tmdb: "83867", tvdb: "393189" });
	assert.match(db.calls[0].sql, /t\.kind in \('show', 'tv'\)/);
});

test("TMDB's seasons meet the files held here", async () => {
	const { state, fetchImpl } = metadataServer();
	const db = stubDb({ titles: [titleRow()], files: FILES });
	const get = app(db, { token: () => "kept-token", metadata: { fetchImpl } });
	const body = await (await get("/api/v1/titles/7/seasons")).json();

	assert.equal(body.reason, "");
	assert.equal(body.tmdb, "95396");
	assert.deepEqual(
		body.seasons.map((season) => season.number),
		[0, 1, 2, 3],
		"a season only held here is kept",
	);
	const first = body.seasons.find((season) => season.number === 1);
	assert.equal(first.name, "Season 1");
	assert.equal(first.episodes, 3);
	assert.equal(first.in_library, 3);
	assert.equal(first.air_date, "2022-02-18");
	assert.equal(first.poster, "/api/v1/artwork/tmdb/w342/s1.jpg");
	assert.deepEqual(
		first.files.map((file) => file.episode),
		[1, 2, 5],
	);
	const held = body.seasons.find((season) => season.number === 3);
	assert.equal(held.episodes, 1, "a season TMDB does not list counts the files held");
	assert.equal(held.name, "Season 3");
	assert.equal(held.poster, "");
	assert.equal(body.seasons.find((season) => season.number === 0).in_library, 0);

	assert.equal(state.registrations, 0, "the kept token is read, not a new registration");
	assert.equal(state.calls[0].headers.authorization, "Bearer kept-token");
	assert.equal(state.calls[0].url.pathname, "/metadata/v1/tmdb/tv/95396");
});

test("one season's episodes carry the file of each", async () => {
	const { fetchImpl } = metadataServer();
	const db = stubDb({ titles: [titleRow()], files: FILES });
	const get = app(db, { token: () => "kept-token", metadata: { fetchImpl } });
	const body = await (await get("/api/v1/titles/7/seasons/1/episodes")).json();

	assert.equal(body.reason, "");
	const byNumber = new Map(body.episodes.map((episode) => [episode.number, episode]));
	assert.deepEqual([...byNumber.keys()], [1, 2, 3, 5], "an episode held here but not on TMDB is kept");
	assert.equal(byNumber.get(1).name, "Good News About Hell");
	assert.equal(byNumber.get(1).still, "/api/v1/artwork/tmdb/w300/e1.jpg");
	assert.equal(byNumber.get(1).runtime, 57);
	assert.equal(byNumber.get(1).file.path, "show/Severance (2022)/Season 1/Severance.S01E01.1080p.mkv");
	assert.equal(byNumber.get(2).file.size, 1002);
	assert.equal(byNumber.get(3).file, null, "an episode with no file says so");
	assert.equal(byNumber.get(5).name, "");
	assert.equal(byNumber.get(5).file.id, 3);

	const second = await (await get("/api/v1/titles/7/seasons/2/episodes")).json();
	assert.deepEqual(
		second.episodes.map((episode) => [episode.number, episode.file?.id ?? null]),
		[[1, 4]],
	);

	// A season neither TMDB nor the library knows answers empty and says why.
	const none = await (await get("/api/v1/titles/7/seasons/9/episodes")).json();
	assert.deepEqual(none.episodes, []);
	assert.match(none.reason, /no such season/);
});

test("a token the server issued is kept for next time", async () => {
	const { state, fetchImpl } = metadataServer();
	const kept = [];
	const db = stubDb({ titles: [titleRow()], files: [] });
	const get = app(db, { token: () => "", remember: (token) => kept.push(token), metadata: { fetchImpl } });
	await get("/api/v1/titles/7/seasons");
	assert.equal(state.registrations, 1);
	assert.deepEqual(kept, ["inst-made"]);
	assert.equal(state.calls[1].headers.authorization, "Bearer inst-made");
});

test("a metadata server that fails is said to have failed", async () => {
	const db = stubDb({ titles: [titleRow()], files: [] });
	const broken = async (input) => {
		if (String(input).includes("/installations")) return new Response(JSON.stringify({ schema_version: 1, token: "t" }), { status: 201 });
		return new Response("nope", { status: 500 });
	};
	const answer = await app(db, { token: () => "kept", metadata: { fetchImpl: broken } })("/api/v1/titles/7/seasons");
	assert.equal(answer.status, 502);
	assert.match((await answer.json()).error, /answered 500/);
});
