import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { parseTitle, foundTitles, closeness, bestMatch } from "../dist/lib.mjs";
import { MetadataClient } from "../dist/lib.mjs";
import { createApp, sessionSecret, stubDb } from "../dist/lib.mjs";

const token = "owner-token";
const id = createHash("sha256").update(token).digest("hex");

test("a film on disk is read as its name and year", () => {
	assert.deepEqual(parseTitle("流浪地球 (2019)"), { name: "流浪地球", year: 2019 });
	assert.deepEqual(parseTitle("The.Wandering.Earth.2019.1080p.BluRay.x264-GRP"), { name: "The Wandering Earth", year: 2019 });
	assert.deepEqual(parseTitle("Dune Part Two 2024 2160p WEB-DL DDP5.1 Atmos HDR HEVC"), { name: "Dune Part Two", year: 2024 });
	assert.deepEqual(parseTitle("Severance"), { name: "Severance", year: null });
	assert.deepEqual(parseTitle("流浪地球2.2023.1080p.mkv"), { name: "流浪地球2", year: 2023 });
	assert.equal(parseTitle("Arrival.2016.1080p.BluRay.mkv").name, "Arrival");
});

test("a library folder becomes one title per folder, or one per loose film", () => {
	const found = foundTitles([
		{ key: "library/流浪地球 (2019)", name: "流浪地球 (2019)", size: 0, modified: "", dir: true },
		{ key: "library/Dune Part Two (2024).mkv", name: "Dune Part Two (2024).mkv", size: 100, modified: "", dir: false },
		{ key: "library/notes.txt", name: "notes.txt", size: 10, modified: "", dir: false },
	]);
	assert.equal(found.length, 2);
	assert.equal(found[0].name, "流浪地球");
	assert.equal(found[1].year, 2024);
});

test("the closest search answer wins, and the year settles a tie", () => {
	const hits = [
		{ id: 1, title: "Dune", original_title: "Dune", year: 1984, poster_path: "/a.jpg", backdrop_path: "", overview: "", language: "en", score: 7.9 },
		{ id: 2, title: "Dune", original_title: "Dune", year: 2021, poster_path: "/b.jpg", backdrop_path: "", overview: "", language: "en", score: 8.0 },
	];
	const found = { name: "Dune", year: 2021, folder: "library/Dune (2021)", files: 1, size: 0 };
	assert.equal(bestMatch(found, hits).hit.id, 2);
	assert.equal(closeness("dune", { title: "Dune" }), 3);
	assert.equal(closeness("dune part two", { title: "Dune: Part Two" }), 3, "punctuation does not make two names different");
	assert.equal(closeness("dune", { title: "Dune: Part Two" }), 2);
	assert.equal(closeness("arrival", { title: "Contact" }), 0);
	const none = bestMatch(found, []);
	assert.equal(none.hit, null);
	assert.match(none.reason, /no film with that name/);
});

test("the metadata client registers itself and reads TMDB-shaped answers", async () => {
	const log = [];
	const fetchImpl = async (url, init = {}) => {
		const path = new URL(String(url)).pathname;
		log.push({ path, url: String(url), headers: init.headers ?? {} });
		if (path === "/metadata/v1/installations") return new Response(JSON.stringify({ schema_version: 1, token: "hai_test_token_1234567890" }), { status: 201 });
		if (path === "/metadata/v1/tmdb/search/movie")
			return new Response(
				JSON.stringify({
					results: [{ id: 535167, title: "流浪地球", original_title: "流浪地球", release_date: "2019-02-05", poster_path: "/p.jpg", backdrop_path: "/b.jpg", overview: "近未来…", original_language: "zh", vote_average: 7.1 }],
				}),
				{ status: 200 },
			);
		if (path === "/metadata/v1/tmdb/movie/535167")
			return new Response(JSON.stringify({ id: 535167, title: "流浪地球", release_date: "2019-02-05", poster_path: "/p.jpg", genre_ids: [], genres: [{ name: "科幻" }], runtime: 125, vote_average: 7.1, vote_count: 1200, tagline: "希望" }), { status: 200 });
		return new Response("not found", { status: 404 });
	};

	const client = new MetadataClient({ fetchImpl });
	const hits = await client.searchMovie("流浪地球", 2019);
	assert.equal(log[0].path, "/metadata/v1/installations");
	assert.equal(log[1].headers.authorization, "Bearer hai_test_token_1234567890");
	assert.match(log[1].url, /query=%E6%B5%81%E6%B5%AA%E5%9C%B0%E7%90%83/);
	assert.equal(hits[0].title, "流浪地球");
	assert.equal(hits[0].year, 2019);

	const detail = await client.movie(535167);
	assert.equal(detail.runtime, 125);
	assert.deepEqual(detail.genres, ["科幻"]);
	assert.equal(client.imageUrl("/p.jpg", "w500"), "https://api.holyarrs.com/metadata/v1/img/tmdb/w500/p.jpg");
});

function ownerApp(extra) {
	const db = stubDb((sql, params) => {
		if (sql.includes("from sessions where id")) return [{ id, user_id: 1, secret: sessionSecret(token, "s"), expires_at: new Date(Date.now() + 86_400_000).toISOString() }];
		if (sql.includes("from users where id")) return [{ id: 1, name: "owner", display_name: "Owner", role: "owner", state: "active" }];
		return extra(sql, params);
	});
	return db;
}

const signed = (app, path, init = {}) => {
	const headers = new Headers(init.headers ?? {});
	headers.set("cookie", `holyarrs_session=${token}`);
	return app(new Request(`http://edge.test${path}`, { ...init, headers }));
};

const store = (files) => ({
	kind: "openlist",
	root: "holyarrs",
	async list(prefix) {
		// One level only, as a real store answers.
		return files
			.filter((file) => file.key.startsWith(`${prefix}/`))
			.filter((file) => !file.key.slice(prefix.length + 1).includes("/"))
			.map((file) => ({ key: file.key, name: file.key.split("/").pop() ?? "", size: file.size ?? 0, modified: "", dir: Boolean(file.dir) }));
	},
	async stat() {
		return null;
	},
	async put() {},
	async get() {
		return new Response("");
	},
	async del() {},
	async move() {},
	async mkdir() {},
});

test("a scan reads the drive, matches each title and keeps the poster", async () => {
	const written = [];
	const db = ownerApp((sql, params) => {
		if (sql.includes("from titles where folder")) return written.filter((entry) => entry.kind === "title" && entry.folder === params[0]).map((entry) => ({ id: entry.id }));
		if (sql.startsWith("insert into titles")) {
			const entry = { kind: "title", id: written.length + 1, folder: params[3] };
			written.push(entry);
			return [{ id: entry.id }];
		}
		if (sql.includes("insert into title_metadata")) {
			written.push({ kind: "meta", params });
			return [];
		}
		if (sql.includes("left join title_metadata")) return [];
		return [];
	});

	const fetchImpl = async (url) => {
		const path = new URL(String(url)).pathname;
		if (path === "/metadata/v1/installations") return new Response(JSON.stringify({ schema_version: 1, token: "hai_token_abcdefghijklmnop" }), { status: 201 });
		if (path === "/metadata/v1/tmdb/search/movie")
			return new Response(JSON.stringify({ results: [{ id: 535167, title: "流浪地球", original_title: "流浪地球", release_date: "2019-02-05", poster_path: "/p.jpg", backdrop_path: "/b.jpg", overview: "近未来…", vote_average: 7.1 }] }), { status: 200 });
		if (path === "/metadata/v1/tmdb/movie/535167")
			return new Response(
				JSON.stringify({ id: 535167, title: "流浪地球", release_date: "2019-02-05", poster_path: "/p.jpg", backdrop_path: "/b.jpg", overview: "近未来…", original_language: "zh", genres: [{ name: "科幻" }], runtime: 125, vote_average: 7.1, vote_count: 1200 }),
				{ status: 200 },
			);
		return new Response("no", { status: 404 });
	};

	const app = createApp({
		db,
		secret: "s",
		storage: store([
			{ key: "library/流浪地球 (2019)", dir: true },
			{ key: "library/流浪地球 (2019)/流浪地球.2019.1080p.mkv", size: 8_000_000_000 },
		]),
		fetchImpl,
	});

	const anonymous = await app(new Request("http://edge.test/api/v1/library/scan", { method: "POST" }));
	assert.equal(anonymous.status, 401);

	const scanned = await (await signed(app, "/api/v1/library/scan", { method: "POST" })).json();
	assert.equal(scanned.found, 1);
	assert.equal(scanned.matched, 1);
	const meta = written.find((entry) => entry.kind === "meta");
	assert.equal(meta.params[1], 535167, "the TMDB id was kept");
	assert.equal(meta.params[3], "/p.jpg", "the poster path was kept");
});

test("a picture is fetched with the installation token and handed on", async () => {
	const db = ownerApp((sql) => {
		if (sql.includes("from settings")) return [{ value: "" }];
		return [];
	});
	const fetchImpl = async (url) => {
		const path = new URL(String(url)).pathname;
		if (path === "/metadata/v1/installations") return new Response(JSON.stringify({ schema_version: 1, token: "hai_token_abcdefghijklmnop" }), { status: 201 });
		if (path.startsWith("/metadata/v1/img/tmdb/w500/")) return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "image/jpeg" } });
		return new Response("no", { status: 404 });
	};
	const app = createApp({ db, secret: "s", storage: store([]), fetchImpl });
	const picture = await signed(app, "/api/v1/artwork/tmdb/w500/p.jpg");
	assert.equal(picture.status, 200);
	assert.equal(picture.headers.get("content-type"), "image/jpeg");
	assert.equal((await picture.arrayBuffer()).byteLength, 3);
});

test("the grid gets titles with the fields a card draws", async () => {
	const db = ownerApp((sql, params) => {
		if (sql.includes("left join title_metadata"))
			return [
				{
					id: 1,
					kind: "movie",
					name: "流浪地球",
					year: 2019,
					imdb: "",
					tmdb: "535167",
					tvdb: "",
					folder: "library/流浪地球 (2019)",
					tmdb_id: 535167,
					matched_name: "流浪地球",
					poster_path: "/p.jpg",
					backdrop_path: "/b.jpg",
					overview: "近未来…",
					language: "zh",
					rating: 7.1,
					votes: 1200,
					runtime: 125,
					genres: "科幻,冒险",
					released: "2019-02-05",
					tagline: "希望",
					fetched_at: "2026-12-22T13:00:00Z",
				},
			];
		if (sql.includes("from library_files where title_id"))
			return [{ id: 1, title_id: 1, kind: "movie", path: "library/流浪地球 (2019)/film.mkv", size_bytes: 8_000_000_000, step: "1080p_bluray", download_id: null, imported_at: "2026-12-22T13:00:00Z", moved_from: "downloads/x" }];
		if (sql.includes("from settings")) return [{ value: "enc:v1:a:b:c" }];
		return [];
	});
	const fetchImpl = async (url) => {
		const path = new URL(String(url)).pathname;
		if (path === "/metadata/v1/installations") return new Response(JSON.stringify({ schema_version: 1, token: "hai_token_abcdefghijklmnop" }), { status: 201 });
		if (path.startsWith("/metadata/v1/img/")) return new Response(new Uint8Array([1]), { status: 200, headers: { "content-type": "image/jpeg" } });
		return new Response("no", { status: 404 });
	};
	const app = createApp({ db, secret: "s", storage: store([]), fetchImpl });
	const body = await (await signed(app, "/api/v1/titles?grid=1&kind=movie")).json();
	assert.equal(body.titles.length, 1);
	const one = body.titles[0];
	assert.equal(one.name, "流浪地球");
	assert.equal(one.year, 2019);
	assert.equal(one.stage, "in_library", "a title with a file is in the library");
	assert.equal(one.slots.length, 1);
	assert.equal(one.slots[0].state, "in_library");
	assert.equal(one.slots[0].file.Quality.Quality.Resolution, 1080);
	assert.deepEqual(one.ids, { tmdb: "535167" });
	assert.match(one.artwork[0], /^\/api\/v1\/artwork\/tmdb\/w500\/p\.jpg$/);
	assert.deepEqual(one.genres, ["科幻", "冒险"]);

	const detail = await (await signed(app, "/api/v1/titles/1")).json();
	assert.equal(detail.id, 1, "a title page reads the title itself");
	assert.equal(detail.slots.length, 1);
	assert.equal((await signed(app, "/api/v1/titles/99")).status, 404);
});
