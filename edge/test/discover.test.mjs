import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { Router } from "../dist/lib.mjs";

// Explore's lists are read through the metadata server; the routes are bundled
// on their own so the test does not wait on the port's wiring in index.ts.
async function load() {
	const lib = await import("../dist/lib.mjs");
	if (typeof lib.registerDiscoverRoutes === "function") return lib;
	const { build } = await import("esbuild");
	const entry = fileURLToPath(new URL("../src/discover/routes.ts", import.meta.url));
	const bundled = await build({ entryPoints: [entry], bundle: true, format: "esm", platform: "node", target: "node20", write: false, logLevel: "silent" });
	return import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString("base64")}`);
}

const { registerDiscoverRoutes } = await load();

const MOVIE_GENRES = [
	{ id: 28, name: "Action" },
	{ id: 12, name: "Adventure" },
	{ id: 16, name: "Animation" },
	{ id: 35, name: "Comedy" },
	{ id: 18, name: "Drama" },
	{ id: 878, name: "Science Fiction" },
	{ id: 14, name: "Fantasy" },
	{ id: 53, name: "Thriller" },
];

const SHOW_GENRES = [
	{ id: 10759, name: "Action & Adventure" },
	{ id: 16, name: "Animation" },
	{ id: 35, name: "Comedy" },
	{ id: 10765, name: "Sci-Fi & Fantasy" },
	{ id: 18, name: "Drama" },
];

/** One film or show as a TMDB list row. */
function row(id, kind, genreIDs, popularity, extra = {}) {
	const date = { ...{ year: 2020 + (id % 5) }, ...extra };
	return {
		id,
		...(kind === "show" ? { name: `Show ${id}`, first_air_date: `${date.year}-04-02` } : { title: `Film ${id}`, release_date: `${date.year}-04-02` }),
		overview: `About ${id}`,
		poster_path: `/p${id}.jpg`,
		backdrop_path: `/b${id}.jpg`,
		genre_ids: genreIDs,
		popularity,
		vote_average: extra.vote_average ?? 7.4,
		vote_count: extra.vote_count ?? 800,
		original_language: extra.language ?? "en",
		adult: false,
		...extra,
	};
}

/** A stub of the metadata server: it answers the paths the port reads. */
function metadataServer() {
	const state = { calls: [], registrations: 0, movies: [], shows: [], pages: 3 };
	const answer = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
	const fetchImpl = async (input, init = {}) => {
		const url = new URL(String(input));
		state.calls.push({ url, headers: init.headers ?? {} });
		if (url.pathname === "/metadata/v1/installations") {
			state.registrations += 1;
			return answer({ schema_version: 1, token: "inst-1" });
		}
		const at = url.pathname.replace("/metadata/v1/tmdb", "");
		if (at === "/genre/movie/list") return answer({ genres: MOVIE_GENRES });
		if (at === "/genre/tv/list") return answer({ genres: SHOW_GENRES });
		if (at.startsWith("/discover/movie")) {
			const wanted = (url.searchParams.get("with_genres") ?? "").split(",").filter(Boolean).map(Number);
			const rows = state.movies.filter((one) => wanted.every((id) => one.genre_ids.includes(id)));
			return answer({ results: rows, page: Number(url.searchParams.get("page") ?? 1), total_pages: state.pages });
		}
		if (at.startsWith("/discover/tv")) return answer({ results: state.shows, page: 1, total_pages: 1 });
		if (at.startsWith("/trending/")) return answer({ results: at.includes("/tv/") ? state.shows : state.movies, page: 1, total_pages: 1 });
		return new Response(JSON.stringify({ error: { code: "not_found" } }), { status: 404 });
	};
	return { state, fetchImpl };
}

function registered(server, extra = {}) {
	const router = new Router();
	registerDiscoverRoutes(router, {
		metadata: { base: "https://meta.example", language: "en-US", fetchImpl: server.fetchImpl },
		token: async () => "",
		remember: () => {},
		...extra,
	});
	return router;
}

const get = (router, path) => router.handle(new Request(`http://app.test${path}`));
const post = (router, path, body) =>
	router.handle(new Request(`http://app.test${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));

test("the metadata token is registered once and kept", async () => {
	const server = metadataServer();
	server.state.movies = Array.from({ length: 24 }, (_, i) => row(1000 + i, "movie", [28, 878], 100 - i));
	const kept = [];
	const router = registered(server, { remember: (token) => kept.push(token) });
	const response = await get(router, "/api/v1/explore/browse?type=movies");
	assert.equal(response.status, 200);
	assert.deepEqual(kept, ["inst-1"]);
	const tmdbCalls = server.state.calls.filter((call) => call.url.pathname.includes("/tmdb/"));
	assert.ok(tmdbCalls.length > 0);
	assert.equal(tmdbCalls[0].headers.authorization, "Bearer inst-1");
});

test("the Browse grid builds one tile per genre with its own backdrop", async () => {
	const server = metadataServer();
	server.state.movies = Array.from({ length: 24 }, (_, i) => row(1000 + i, "movie", [28, 878], 100 - i));
	server.state.shows = Array.from({ length: 24 }, (_, i) => row(2000 + i, "show", [10759, 10765], 90 - i));
	const router = registered(server);
	const response = await get(router, "/api/v1/explore/browse?type=all");
	assert.equal(response.status, 200);
	const answer = await response.json();
	assert.equal(answer.type, "all");
	const names = answer.tiles.map((tile) => tile.name).sort();
	assert.deepEqual(names, ["Action", "Adventure", "Fantasy", "Sci-Fi"]);
	const action = answer.tiles.find((tile) => tile.name === "Action");
	assert.equal(action.kind, "movie");
	assert.equal(action.genre, 28);
	assert.equal(action.genre_name, "Action");
	assert.equal(action.both, true);
	assert.match(action.backdrop, /^\/api\/v1\/artwork\/tmdb\/w780\/b\d+\.jpg$/);
	assert.match(action.from, /^movie:10\d\d$/);
	const scifi = answer.tiles.find((tile) => tile.name === "Sci-Fi");
	assert.equal(scifi.genre, 878);
	assert.equal(scifi.genre_name, "Science Fiction");
	const backdrops = answer.tiles.map((tile) => tile.backdrop);
	assert.equal(new Set(backdrops).size, backdrops.length, "no backdrop repeats");
	assert.deepEqual(answer.sections.map((section) => section.id), ["eras", "world"]);
});

test("the Shows tab leaves the combined TV genres to their split genres", async () => {
	const server = metadataServer();
	server.state.shows = Array.from({ length: 24 }, (_, i) => row(2000 + i, "show", [10759, 10765], 90 - i));
	const router = registered(server);
	const answer = await (await get(router, "/api/v1/explore/browse?type=shows")).json();
	assert.deepEqual(answer.tiles, []);
});

test("a section answers its categories, and an unknown one is refused", async () => {
	const server = metadataServer();
	server.state.movies = Array.from({ length: 24 }, (_, i) => row(1000 + i, "movie", [28], 100 - i));
	server.state.shows = [];
	const router = registered(server);
	const eras = await (await get(router, "/api/v1/explore/browse/section?type=movies&section=eras")).json();
	assert.equal(eras.type, "movies");
	assert.equal(eras.section, "eras");
	const ids = eras.tiles.map((tile) => tile.category);
	assert.ok(ids.includes("70s"));
	assert.ok(ids.includes("classics"));
	const seventies = eras.tiles.find((tile) => tile.category === "70s");
	assert.equal(seventies.section, "eras");
	assert.equal(seventies.name, "70s");
	assert.equal(seventies.count, 24);
	assert.match(seventies.backdrop, /^\/api\/v1\/artwork\/tmdb\/w780\//);
	// A section this deployment cannot fill answers with no tiles rather than an error,
	// and the genre tiles the grid already holds are not repeated as a section.
	for (const empty of ["genres", "moods", "collections"]) {
		const answer = await (await get(router, `/api/v1/explore/browse/section?type=movies&section=${empty}`)).json();
		assert.deepEqual(answer.tiles, [], `${empty} has no tiles of its own`);
	}
	const bad = await get(router, "/api/v1/explore/browse/section?type=movies&section=nonsense");
	assert.equal(bad.status, 400);
	const badType = await get(router, "/api/v1/explore/browse/section?type=music&section=eras");
	assert.equal(badType.status, 400);
});

test("a category view lists its titles, and an unknown category is not found", async () => {
	const server = metadataServer();
	server.state.movies = Array.from({ length: 30 }, (_, i) => row(1000 + i, "movie", [28], 100 - i));
	const router = registered(server);
	const response = await get(router, "/api/v1/explore/browse/category?type=movies&id=70s");
	assert.equal(response.status, 200);
	const answer = await response.json();
	assert.equal(answer.name, "70s");
	assert.equal(answer.section, "eras");
	assert.equal(answer.items.length, 30);
	assert.deepEqual(Object.keys(answer.items[0]).sort(), ["backdrop", "genres", "in_library", "kind", "name", "overview", "poster", "tmdb_id", "year"]);
	assert.equal(answer.items[0].kind, "movie");
	assert.equal(answer.items[0].in_library, false);
	assert.match(answer.items[0].poster, /^\/api\/v1\/artwork\/tmdb\/w500\//);
	assert.deepEqual(answer.items[0].genres, ["Action"]);
	assert.equal((await get(router, "/api/v1/explore/browse/category?type=movies&id=nope")).status, 404);
});

test("a genre page answers its rows and hero", async () => {
	const server = metadataServer();
	server.state.movies = Array.from({ length: 24 }, (_, i) => row(1000 + i, "movie", [28], 100 - i));
	server.state.shows = Array.from({ length: 24 }, (_, i) => row(2000 + i, "show", [10759], 90 - i));
	const router = registered(server);
	const response = await get(router, "/api/v1/explore/genre?type=movies&genre=28");
	assert.equal(response.status, 200);
	const answer = await response.json();
	assert.deepEqual(answer.genre, { id: 28, name: "Action", kind: "movie" });
	assert.deepEqual(answer.rows.map((one) => one.id), ["genre_trending", "genre_best", "genre_classics"]);
	assert.equal(answer.rows[0].title, "Trending action");
	assert.equal(answer.rows[0].type, "trending");
	assert.ok(answer.rows[0].items.length > 0);
	assert.ok(answer.hero.length > 0 && answer.hero.length <= 6);
	assert.equal(answer.partial, false);
	// Under All a merged movie genre's page holds its shows too.
	const both = await (await get(router, "/api/v1/explore/genre?type=all&genre=28")).json();
	assert.equal(both.genre.id, 28);
	assert.equal(both.rows[0].items.some((card) => card.kind === "show"), true);
	assert.equal((await get(router, "/api/v1/explore/genre?type=movies&genre=99999")).status, 400);
});

test("the catalog grid sends the filters TMDB reads and says which page follows", async () => {
	const server = metadataServer();
	server.state.movies = Array.from({ length: 40 }, (_, i) => row(1000 + i, "movie", [28], 100 - i, { vote_average: 8.2 }));
	const router = registered(server);
	const response = await get(router, "/api/v1/explore/catalog?type=movies&with=28&min=7&max=9&from=2000-01-01&lang=en&origin=us&sort=score");
	assert.equal(response.status, 200);
	const answer = await response.json();
	assert.ok(answer.items.length > 0 && answer.items.length <= 18);
	assert.equal(new Set(answer.items.map((one) => one.tmdb_id)).size, answer.items.length);
	assert.equal(answer.next, 2);
	const asked = server.state.calls.map((call) => call.url).filter((url) => url.pathname.includes("/discover/movie")).pop();
	assert.equal(asked.searchParams.get("with_genres"), "28");
	assert.equal(asked.searchParams.get("vote_average.gte"), "7");
	assert.equal(asked.searchParams.get("vote_average.lte"), "9");
	assert.equal(asked.searchParams.get("primary_release_date.gte"), "2000-01-01");
	assert.equal(asked.searchParams.get("with_original_language"), "en");
	assert.equal(asked.searchParams.get("with_origin_country"), "US");
	assert.equal(asked.searchParams.get("sort_by"), "vote_average.desc");
	assert.equal(asked.searchParams.get("vote_count.gte"), "200");
	const last = await (await get(router, "/api/v1/explore/catalog?type=movies&with=28&page=3")).json();
	assert.equal(last.next, 0, "the last page says no page follows");
});

test("counts are accepted and answered without a body", async () => {
	const server = metadataServer();
	const router = registered(server);
	const counted = await post(router, "/api/v1/explore/counts", { row_type: "trending", event: "open" });
	assert.equal(counted.status, 204);
	const bad = await post(router, "/api/v1/explore/counts", { row_type: "trending", event: "nonsense" });
	assert.equal(bad.status, 400);
	const strip = await post(router, "/api/v1/explore/strip/counts", { event: "shown", categories: ["action", "comedy"] });
	assert.equal(strip.status, 204);
	const over = await post(router, "/api/v1/explore/strip/counts", { event: "shown", categories: Array.from({ length: 41 }, (_, i) => `c${i}`) });
	assert.equal(over.status, 400);
	const reset = await router.handle(new Request("http://app.test/api/v1/explore/strip/counts", { method: "DELETE" }));
	assert.equal(reset.status, 204);
});

test("the service rows say plainly that this deployment knows of no services", async () => {
	const server = metadataServer();
	const router = registered(server);
	const services = await (await get(router, "/api/v1/explore/new/services?type=movies")).json();
	assert.equal(services.type, "movies");
	assert.equal(services.row.id, "np_services");
	assert.deepEqual(services.row.items, []);
	const one = await (await get(router, "/api/v1/explore/new/service?type=movies&id=8&row=services")).json();
	assert.equal(one.service, 8);
	assert.equal(one.building, false);
	assert.deepEqual(one.row.items, []);
	assert.equal((await get(router, "/api/v1/explore/new/service?type=movies&id=x")).status, 400);
});

test("a guard that refuses stops every route, and a metadata failure is a 502", async () => {
	const server = metadataServer();
	const refused = registered(server, { guard: async () => new Response("sign in first", { status: 401 }) });
	const response = await get(refused, "/api/v1/explore/browse?type=movies");
	assert.equal(response.status, 401);

	const broken = new Router();
	registerDiscoverRoutes(broken, {
		metadata: {
			base: "https://meta.example",
			fetchImpl: async (input) => (String(input).endsWith("/installations") ? new Response(JSON.stringify({ schema_version: 1, token: "t" })) : new Response("boom", { status: 500 })),
		},
		token: async () => "t",
	});
	const failed = await get(broken, "/api/v1/explore/browse?type=movies");
	assert.equal(failed.status, 502);
});
