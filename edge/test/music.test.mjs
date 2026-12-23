import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

import { Router, fail, json, stubDb } from "../dist/lib.mjs";

// The music routes are bundled on their own, so this test covers them before
// and after the app registers them.
const dir = mkdtempSync(join(tmpdir(), "holyarrs-music-"));
const outfile = join(dir, "music-routes.mjs");
await build({
	entryPoints: [fileURLToPath(new URL("../src/music/routes.ts", import.meta.url))],
	outfile,
	bundle: true,
	format: "esm",
	platform: "node",
	target: "node20",
	logLevel: "silent",
});
const { registerMusicRoutes } = await import(pathToFileURL(outfile).href);
test.after(() => rmSync(dir, { recursive: true, force: true }));

const ARTIST = "5b11f4ce-a62d-471e-81fc-a69a8278c7da";
const TOKEN = "owner-token";

const rows = [
	{ id: 7, kind: "artist", name: "Radiohead", year: 1985 },
	{ id: 8, kind: "movie", name: "Arrival", year: 2016 },
	{ id: 9, kind: "artist", name: "Portishead", year: 1991 },
];

const db = () =>
	stubDb((sql, params) => {
		if (sql.includes("from titles where kind = 'artist' and id")) return rows.filter((row) => row.kind === "artist" && row.id === params[0]);
		if (sql.includes("from titles where kind = 'artist'")) return rows.filter((row) => row.kind === "artist");
		if (sql.includes("from titles where id")) return rows.filter((row) => row.id === params[0]);
		return [];
	});

/** Answers the installations call and the music suggest call the way the metadata server does. */
const metadata = (items = [{ kind: "artist", name: "Radiohead", mbid: ARTIST, p: 100 }, { kind: "album", name: "OK Computer", mbid: ARTIST, p: 90 }]) => {
	const calls = [];
	const fetchImpl = async (url, init = {}) => {
		calls.push({ url: String(url), init });
		if (String(url).endsWith("/metadata/v1/installations")) return json({ schema_version: 1, token: "install-token" });
		if (String(url).includes("/metadata/v1/music/suggest")) return json({ items });
		return new Response("not found", { status: 404 });
	};
	return { calls, fetchImpl };
};

const signedIn = async (req) => (req.headers.get("cookie") ? null : fail(401, "sign in first"));

const app = (options = {}) => {
	const router = new Router();
	registerMusicRoutes(router, db(), signedIn, options);
	return (path, init = {}) => {
		const headers = new Headers(init.headers ?? {});
		headers.set("cookie", `holyarrs_session=${TOKEN}`);
		return router.handle(new Request(`http://edge.test${path}`, { ...init, headers }));
	};
};

const paths = [
	"/api/v1/artists",
	"/api/v1/artists/lookup?q=radio",
	`/api/v1/artists/7`,
	"/api/v1/albums",
	"/api/v1/albums/1",
	"/api/v1/titles/7/albums",
	`/api/v1/music/artists/${ARTIST}`,
];

test("every music read needs a signed-in person", async () => {
	const router = new Router();
	registerMusicRoutes(router, stubDb(), signedIn, {});
	for (const path of paths) {
		const response = await router.handle(new Request(`http://edge.test${path}`));
		assert.equal(response.status, 401, path);
		assert.equal((await response.json()).error, "sign in first");
	}
});

test("the artists the Library holds are listed, and films are not among them", async () => {
	const body = await (await app()("/api/v1/artists")).json();
	assert.deepEqual(body.artists.map((a) => a.name).sort(), ["Portishead", "Radiohead"]);
	assert.deepEqual(body.artists.find((a) => a.id === 7), { id: 7, name: "Radiohead", year: 1985 });
});

test("one artist is its titles row with an empty album list, and any other id is not found", async () => {
	const body = await (await app()("/api/v1/artists/7")).json();
	assert.deepEqual(body.artist, { id: 7, name: "Radiohead", year: 1985 });
	assert.deepEqual(body.albums, []);
	assert.match(body.reason, /no album rows/);

	const film = await app()("/api/v1/artists/8");
	assert.equal(film.status, 404);
	assert.equal((await film.json()).error, "no such artist");
	assert.equal((await app()("/api/v1/artists/look")).status, 404);
});

test("there are no album rows here, so an album list is empty and one album is not found", async () => {
	const all = await (await app()("/api/v1/albums")).json();
	assert.deepEqual(all.albums, []);
	assert.match(all.reason, /no album rows/);

	const one = await app()("/api/v1/albums/1");
	assert.equal(one.status, 404);
	assert.equal((await one.json()).error, "no such album");
	assert.equal((await app()("/api/v1/albums/none")).status, 404);
});

test("an artist's albums come back empty, and a film's albums are refused", async () => {
	const body = await (await app()("/api/v1/titles/7/albums")).json();
	assert.deepEqual(body.albums, []);
	assert.match(body.reason, /no album rows/);

	const included = await (await app()("/api/v1/titles/7/albums?included=true")).json();
	assert.deepEqual(included.albums, []);

	const film = await app()("/api/v1/titles/8/albums");
	assert.equal(film.status, 404);
	assert.equal((await film.json()).error, "that Title is not an artist");
	assert.equal((await app()("/api/v1/titles/404/albums")).status, 404);
});

test("the artist page is an honest empty page for an id it knows and for one it does not", async () => {
	const byTitle = await (await app()("/api/v1/music/artists/7")).json();
	assert.equal(byTitle.title_id, 7);
	assert.equal(byTitle.name, "Radiohead");
	assert.deepEqual(byTitle.albums, []);
	assert.deepEqual(byTitle.top, []);
	assert.deepEqual(byTitle.similar, []);
	assert.deepEqual(byTitle.missing, { count: 0, size_bytes: 0, albums: [] });
	assert.equal(byTitle.incomplete, true);
	assert.match(byTitle.gap.message, /no music source/);

	const byMBID = await (await app()(`/api/v1/music/artists/${ARTIST}`)).json();
	assert.equal(byMBID.mbid, ARTIST);
	assert.equal(byMBID.name, "");
	assert.deepEqual(byMBID.genres, []);

	assert.deepEqual(await (await app()(`/api/v1/music/artists/${ARTIST}?part=similar`)).json(), { similar: [] });
	assert.deepEqual(await (await app()(`/api/v1/music/artists/${ARTIST}?part=more`)).json(), { essential: [], appears_on: [] });
	assert.deepEqual(await (await app()(`/api/v1/music/artists/${ARTIST}?part=videos`)).json(), { videos: [] });
	assert.equal((await app()(`/api/v1/music/artists/${ARTIST}?part=video`)).status, 404);

	const bad = await app()("/api/v1/music/artists/not-an-id");
	assert.equal(bad.status, 400);
	assert.equal((await bad.json()).error, "mbid must be a MusicBrainz artist id");
	assert.equal((await app()("/api/v1/music/artists/8")).status, 404);
});

test("the artist search asks the metadata server and keeps only artists, marked when the Library holds one", async () => {
	const meta = metadata();
	const body = await (await app({ metadata: { fetchImpl: meta.fetchImpl } })("/api/v1/artists/lookup?q=rad")).json();
	assert.equal(body.source, "musicbrainz");
	assert.deepEqual(body.artists, [{ mbid: ARTIST, name: "Radiohead", score: 100, title_id: 7 }]);
	assert.ok(meta.calls.some((call) => call.url.endsWith("/metadata/v1/installations") && call.init.method === "POST"));
	const ask = meta.calls.find((call) => call.url.includes("/metadata/v1/music/suggest"));
	assert.match(ask.url, /[?&]q=rad/);
	assert.equal(ask.init.headers.authorization, "Bearer install-token");

	// ?term= is the name the server build uses, and the given token saves a registration.
	const withToken = metadata([]);
	const empty = await (await app({ metadata: { fetchImpl: withToken.fetchImpl, token: "kept" } })("/api/v1/artists/lookup?term=radio")).json();
	assert.deepEqual(empty.artists, []);
	assert.ok(!withToken.calls.some((call) => call.url.endsWith("/metadata/v1/installations")));
	assert.equal(withToken.calls.find((call) => call.url.includes("music/suggest")).init.headers.authorization, "Bearer kept");
});

test("a search with no words is refused, and one by id says why it cannot answer", async () => {
	const blank = await app()("/api/v1/artists/lookup?q=%20");
	assert.equal(blank.status, 400);
	assert.match((await blank.json()).error, /send \?term=/);
	assert.equal((await app()(`/api/v1/artists/lookup?term=${"x".repeat(201)}`)).status, 400);

	const byId = await (await app()(`/api/v1/artists/lookup?term=mbid:${ARTIST}`)).json();
	assert.deepEqual(byId.artists, []);
	assert.match(byId.reason, /cannot look an artist up by MusicBrainz id/);
});

test("a metadata server that refuses or cannot be reached leaves an empty answer with the reason", async () => {
	const down = () =>
		app({
			metadata: {
				fetchImpl: async () => {
					throw new Error("offline");
				},
			},
		});
	const unreached = await (await down()("/api/v1/artists/lookup?q=rad")).json();
	assert.deepEqual(unreached.artists, []);
	assert.equal(unreached.reason, "the metadata server could not be reached");

	const busy = await app({ metadata: { fetchImpl: async () => new Response("{}", { status: 429 }) } });
	const refused = await busy("/api/v1/artists/lookup?q=rad");
	assert.equal(refused.status, 429);
	assert.equal(refused.headers.get("retry-after"), "5");
	assert.match((await refused.json()).reason, /busy/);

	const broken = await app({ metadata: { fetchImpl: async () => new Response("{}", { status: 500 }) } });
	const answered = await broken("/api/v1/artists/lookup?q=rad");
	assert.equal(answered.status, 200);
	assert.match((await answered.json()).reason, /answered 500/);
});
