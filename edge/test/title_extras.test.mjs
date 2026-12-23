import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { Router } from "../dist/lib.mjs";

// A title's extras are read through the metadata server; the routes are bundled
// on their own so the test does not wait on the port's wiring in index.ts.
async function load() {
	const lib = await import("../dist/lib.mjs");
	if (typeof lib.registerTitleExtrasRoutes === "function") return lib;
	const { build } = await import("esbuild");
	const entry = fileURLToPath(new URL("../src/titles/extras.ts", import.meta.url));
	const bundled = await build({ entryPoints: [entry], bundle: true, format: "esm", platform: "node", target: "node20", write: false, logLevel: "silent" });
	return import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString("base64")}`);
}

const { registerTitleExtrasRoutes } = await load();

const MOVIE = {
	id: 603,
	title: "The Matrix",
	vote_average: 8.2,
	vote_count: 26000,
	credits: {
		cast: [
			{ name: "Keanu Reeves", character: "Neo", order: 0, profile_path: "/keanu.jpg" },
			{ name: "Carrie-Anne Moss", character: "Trinity", order: 1, profile_path: null },
		],
		crew: [
			{ name: "Lana Wachowski", job: "Director" },
			{ name: "Lilly Wachowski", job: "Director" },
			{ name: "Lana Wachowski", job: "Writer" },
			{ name: "Lana Wachowski", job: "Writer" },
		],
	},
	images: {
		posters: [{ file_path: "/p603.jpg" }, { file_path: "/p603.jpg" }, { file_path: "/p603-en.jpg" }],
		backdrops: [{ file_path: "/b603.jpg" }],
	},
	videos: {
		results: [
			{ key: "clip1", site: "YouTube", type: "Clip", name: "A scene" },
			{ key: "abc123", site: "YouTube", type: "Trailer", name: "Official Trailer" },
			{ key: "def456", site: "YouTube", type: "Trailer", name: "Second Trailer" },
			{ key: "vimeo1", site: "Vimeo", type: "Trailer", name: "Elsewhere" },
		],
	},
};

/** A stub of the metadata server: it answers the movie the test asks for. */
function metadataServer(movie = MOVIE) {
	const state = { calls: [], registrations: 0, movie };
	const answer = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
	const fetchImpl = async (input, init = {}) => {
		const url = new URL(String(input));
		state.calls.push({ url, headers: init.headers ?? {} });
		if (url.pathname === "/metadata/v1/installations") {
			state.registrations += 1;
			return answer({ schema_version: 1, token: "inst-1" });
		}
		const at = url.pathname.replace("/metadata/v1/tmdb", "");
		if (at === `/movie/${state.movie.id}`) return answer(state.movie);
		return new Response(JSON.stringify({ error: { code: "not_found" } }), { status: 404 });
	};
	return { state, fetchImpl };
}

function registered(server, extra = {}) {
	const router = new Router();
	registerTitleExtrasRoutes(router, {
		db: {},
		metadata: { base: "https://meta.example", fetchImpl: server.fetchImpl, language: "en-US" },
		token: async () => "",
		...extra,
	});
	return router;
}

const get = (router, path) => router.handle(new Request(`http://app.test${path}`));

test("a guard that refuses stops both extras routes", async () => {
	const server = metadataServer();
	const refused = registered(server, { guard: async () => new Response(JSON.stringify({ error: "sign in first" }), { status: 401 }) });
	assert.equal((await get(refused, "/api/v1/titles/603/extras")).status, 401);
	assert.equal((await get(refused, "/api/v1/trailer/movie/603")).status, 401);
});

test("the extras carry the cast, the crew, the pictures, the trailer and the score", async () => {
	const server = metadataServer();
	const router = registered(server);
	const response = await get(router, "/api/v1/titles/603/extras");
	assert.equal(response.status, 200);
	const extras = await response.json();

	assert.deepEqual(
		extras.cast.map((one) => one.name),
		["Keanu Reeves", "Carrie-Anne Moss"],
	);
	assert.deepEqual(extras.cast[0], { name: "Keanu Reeves", character: "Neo", order: 0, profile: "/api/v1/artwork/tmdb/w185/keanu.jpg" });
	assert.equal(extras.cast[1].profile, "", "a person without a picture has none");

	assert.deepEqual(extras.crew, [
		{ name: "Lana Wachowski", job: "Director" },
		{ name: "Lilly Wachowski", job: "Director" },
		{ name: "Lana Wachowski", job: "Writer" },
	], "each person and job is listed once");

	assert.deepEqual(extras.trailer, { key: "abc123", site: "YouTube", name: "Official Trailer" });
	assert.deepEqual(extras.images.posters, ["/api/v1/artwork/tmdb/w500/p603.jpg", "/api/v1/artwork/tmdb/w500/p603-en.jpg"]);
	assert.deepEqual(extras.images.backdrops, ["/api/v1/artwork/tmdb/w780/b603.jpg"]);
	assert.deepEqual(extras.ratings, { tmdb: { value: 8.2, votes: 26000 }, raw: {} });

	const asked = server.state.calls.find((call) => call.url.pathname === "/metadata/v1/tmdb/movie/603");
	assert.ok(asked, "the movie was asked for");
	assert.equal(asked.url.searchParams.get("append_to_response"), "credits,images,videos");
	assert.equal(asked.url.searchParams.get("language"), "en-US");
	assert.equal(asked.headers.authorization, "Bearer inst-1");
	assert.equal(server.state.registrations, 1, "one installation is enough");
});

test("a movie with no YouTube trailer answers with no trailer", async () => {
	const server = metadataServer({ ...MOVIE, videos: { results: [{ key: "clip1", site: "YouTube", type: "Clip", name: "A scene" }] } });
	const extras = await (await get(registered(server), "/api/v1/titles/603/extras")).json();
	assert.equal(extras.trailer, null);
	assert.equal((await get(registered(metadataServer({ ...MOVIE, videos: {} })), "/api/v1/titles/603/extras")).status, 200);
});

test("the trailer route answers the trailer, or an empty one with a reason", async () => {
	const server = metadataServer();
	const router = registered(server);
	const trailer = await get(router, "/api/v1/trailer/movie/603");
	assert.equal(trailer.status, 200);
	assert.deepEqual(await trailer.json(), { key: "abc123", site: "YouTube", name: "Official Trailer" });
	const asked = server.state.calls.find((call) => call.url.pathname === "/metadata/v1/tmdb/movie/603");
	assert.equal(asked.url.searchParams.get("append_to_response"), "videos");

	const bare = registered(metadataServer({ ...MOVIE, videos: { results: [] } }));
	const empty = await (await get(bare, "/api/v1/trailer/movie/603")).json();
	assert.equal(empty.key, "");
	assert.equal(empty.site, "");
	assert.equal(empty.name, "");
	assert.ok(empty.reason, "the empty answer says why");

	assert.equal((await get(router, "/api/v1/trailer/artist/603")).status, 400, "only films and shows have trailers");
	assert.equal((await get(router, "/api/v1/trailer/movie/abc")).status, 400);
	assert.equal((await get(router, "/api/v1/titles/abc/extras")).status, 400);
});

test("a movie the metadata server does not know is a 404, and an outage is an empty answer", async () => {
	const missing = await get(registered(metadataServer()), "/api/v1/titles/999/extras");
	assert.equal(missing.status, 404);

	const broken = new Router();
	registerTitleExtrasRoutes(broken, {
		db: {},
		token: async () => "inst-1",
		metadata: {
			base: "https://meta.example",
			fetchImpl: async (input) => (new URL(String(input)).pathname.endsWith("/movie/603") ? new Response("boom", { status: 500 }) : new Response(JSON.stringify({ schema_version: 1, token: "inst-1" }))),
		},
	});
	const empty = await (await get(broken, "/api/v1/titles/603/extras")).json();
	assert.deepEqual(empty.cast, []);
	assert.equal(empty.trailer, null);
	assert.ok(empty.reason, "the page is told why its credits are empty");
});
