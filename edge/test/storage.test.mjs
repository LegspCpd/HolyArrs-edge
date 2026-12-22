import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { OpenListStorage, BlobStorage, createApp, sessionSecret, stubDb, cleanKey, underRoot, withoutRoot } from "../dist/lib.mjs";

/** A fetch that records what the OpenList client sent and answers from a table. */
function fakeFetch(answers, log = []) {
	return async (url, init = {}) => {
		const path = new URL(String(url)).pathname;
		const body = init.body && typeof init.body === "string" ? JSON.parse(init.body) : undefined;
		log.push({ path, method: init.method ?? "GET", headers: init.headers ?? {}, body });
		const answer = answers(path, body, log.filter((c) => c.path === path).length);
		if (answer instanceof Response) return answer;
		return new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } });
	};
}

test("paths join the store root without doubling or escaping", () => {
	assert.equal(cleanKey("/a//b/./c"), "a/b/c");
	assert.throws(() => cleanKey("../etc/passwd"), /not allowed/);
	assert.equal(underRoot("holyarrs", "artwork/a.jpg"), "/holyarrs/artwork/a.jpg");
	assert.equal(underRoot("", "a.jpg"), "/a.jpg");
	assert.equal(withoutRoot("holyarrs", "/holyarrs/artwork/a.jpg"), "artwork/a.jpg");
});

test("OpenList lists a folder and sends the token the way OpenList expects", async () => {
	const log = [];
	const client = new OpenListStorage({
		url: "https://ol.example.com",
		token: "ol-token",
		root: "holyarrs",
		fetchImpl: fakeFetch(
			(path) =>
				path === "/api/fs/list"
					? { code: 200, message: "success", data: { content: [{ name: "arrival.mkv", size: 42, is_dir: false, modified: "2026-12-01T00:00:00Z" }, { name: "extras", size: 0, is_dir: true }] } }
					: { code: 200, message: "success", data: null },
			log,
		),
	});

	const objects = await client.list("movies");
	assert.equal(log[0].path, "/api/fs/list");
	assert.equal(log[0].body.path, "/holyarrs/movies");
	assert.equal(log[0].headers.authorization, "ol-token");
	assert.deepEqual(
		objects.map((o) => [o.key, o.dir, o.size]),
		[
			["movies/arrival.mkv", false, 42],
			["movies/extras", true, 0],
		],
	);
});

test("OpenList uploads with File-Path and deletes by dir and name", async () => {
	const log = [];
	const calls = [];
	const client = new OpenListStorage({
		url: "https://ol.example.com",
		token: "t",
		root: "holyarrs",
		fetchImpl: fakeFetch(() => ({ code: 200, message: "success", data: null }), log),
	});

	await client.put("movies/arrival.mkv", new Uint8Array([1, 2, 3]));
	assert.equal(log[0].method, "PUT");
	assert.equal(log[0].path, "/api/fs/put");
	assert.equal(decodeURIComponent(log[0].headers["file-path"]), "/holyarrs/movies/arrival.mkv");

	await client.del("movies/arrival.mkv");
	const remove = log[1];
	assert.equal(remove.path, "/api/fs/remove");
	assert.deepEqual(remove.body, { dir: "/holyarrs/movies", names: ["arrival.mkv"] });

	await client.move("movies/arrival.mkv", "shows/arrival.mkv");
	const move = log[2];
	assert.equal(move.path, "/api/fs/move");
	assert.deepEqual(move.body, { src_dir: "/holyarrs/movies", dst_dir: "/holyarrs/shows", names: ["arrival.mkv"] });

	await client.move("shows/arrival.mkv", "shows/arrival-2016.mkv");
	const rename = log[3];
	assert.equal(rename.path, "/api/fs/rename");
	assert.deepEqual(rename.body, { path: "/holyarrs/shows/arrival.mkv", name: "arrival-2016.mkv" });
	void calls;
});

test("OpenList downloads through the link it is given", async () => {
	const log = [];
	const client = new OpenListStorage({
		url: "https://ol.example.com",
		token: "t",
		fetchImpl: fakeFetch(
			(path, _body, seen) => {
				if (path === "/api/fs/get") return { code: 200, message: "success", data: { name: "a.mkv", size: 3, is_dir: false, raw_url: "https://drive.example.com/a.mkv" } };
				if (path === "/a.mkv" && seen > 1) return new Response("abc", { status: 200 });
				return new Response("abc", { status: 200 });
			},
			log,
		),
	});

	const response = await client.get("movies/a.mkv");
	assert.equal(await response.text(), "abc");
	assert.equal(log[0].path, "/api/fs/get");
	assert.equal(log[1].path, "/a.mkv");
});

test("OpenList signs in with an account and signs in again when the token expires", async () => {
	const log = [];
	let logins = 0;
	const client = new OpenListStorage({
		url: "https://ol.example.com",
		username: "holyarrs",
		password: "secret",
		fetchImpl: fakeFetch((path) => {
			if (path === "/api/auth/login") {
				logins += 1;
				return { code: 200, message: "success", data: { token: `tok-${logins}` } };
			}
			if (path === "/api/fs/list") {
				if (logins === 1) return { code: 401, message: "token is expired", data: null };
				return { code: 200, message: "success", data: { content: [] } };
			}
			return { code: 200, message: "success", data: null };
		}, log),
	});

	assert.deepEqual(await client.list(""), []);
	assert.equal(logins, 2, "it signs in again after the token expires");
});

test("a refused OpenList call is reported, not swallowed", async () => {
	const client = new OpenListStorage({
		url: "https://ol.example.com",
		token: "t",
		fetchImpl: fakeFetch(() => ({ code: 500, message: "storage not found", data: null })),
	});
	await assert.rejects(() => client.list(""), /storage not found/);
});

test("Blob stores, reads, moves and deletes by key", async () => {
	const objects = new Map();
	const store = {
		async set(key, value) {
			objects.set(key, value);
		},
		async get(key) {
			return objects.get(key) ?? null;
		},
		async delete(key) {
			objects.delete(key);
		},
		async list({ prefix }) {
			return { blobs: [...objects.keys()].filter((key) => key.startsWith(prefix ?? "")).map((key) => ({ key })) };
		},
	};
	const blob = new BlobStorage(store, "holyarrs");

	await blob.put("artwork/poster.jpg", new Uint8Array([1, 2, 3, 4]));
	assert.ok(objects.has("holyarrs/artwork/poster.jpg"));
	assert.deepEqual(
		(await blob.list("artwork")).map((o) => o.key),
		["artwork/poster.jpg"],
	);

	await blob.move("artwork/poster.jpg", "artwork/backdrop.jpg");
	assert.ok(objects.has("holyarrs/artwork/backdrop.jpg"));
	assert.ok(!objects.has("holyarrs/artwork/poster.jpg"));

	const response = await blob.get("artwork/backdrop.jpg");
	assert.equal((await response.arrayBuffer()).byteLength, 4);

	await blob.del("artwork/backdrop.jpg");
	assert.equal(objects.size, 0);
});

test("the store routes need the owner and answer a signed-in one", async () => {
	const token = "session-token";
	const id = createHash("sha256").update(token).digest("hex");
	const db = stubDb((sql) => {
		if (sql.includes("from sessions where id")) return [{ id, user_id: 1, secret: sessionSecret(token, "s"), expires_at: new Date(Date.now() + 86_400_000).toISOString() }];
		if (sql.includes("from users where id")) return [{ id: 1, name: "owner", display_name: "Owner", role: "owner", state: "active" }];
		return [];
	});
	const put = [];
	const storage = {
		kind: "openlist",
		root: "holyarrs",
		async list(prefix) {
			return [{ key: `${prefix}/a.mkv`, name: "a.mkv", size: 3, modified: "", dir: false }];
		},
		async stat(key) {
			return { key, name: "a.mkv", size: 3, modified: "", dir: false };
		},
		async put(key, body) {
			put.push([key, body]);
		},
		async get() {
			return new Response("bytes");
		},
		async del() {},
		async move() {},
		async mkdir() {},
	};
	const app = createApp({ db, secret: "s", storage, secureCookies: false });
	const signed = (path, init = {}) => {
		const headers = new Headers(init.headers ?? {});
		headers.set("cookie", `holyarrs_session=${token}`);
		return app(new Request(`http://edge.test${path}`, { ...init, headers }));
	};

	assert.equal((await app(new Request("http://edge.test/api/v1/storage"))).status, 401);

	const info = await (await signed("/api/v1/storage")).json();
	assert.equal(info.driver, "openlist");

	const list = await (await signed("/api/v1/storage/list?path=movies")).json();
	assert.equal(list.objects[0].key, "movies/a.mkv");

	const upload = await signed("/api/v1/storage/upload?path=movies&name=a.mkv", { method: "POST", body: new Uint8Array([1, 2, 3]) });
	assert.equal(upload.status, 200);
	assert.equal((await upload.json()).key, "movies/a.mkv");
	assert.equal(put.length, 1);

	const file = await signed("/api/v1/storage/file?path=movies/a.mkv");
	assert.equal(await file.text(), "bytes");

	assert.equal((await signed("/api/v1/storage/move", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ from: "a", to: "b" }) })).status, 200);
	assert.equal((await signed("/api/v1/storage/upload", { method: "POST", body: new Uint8Array([1]) })).status, 400, "a raw upload needs a name");
});

test("Blob serves a suffix range, which is how a player reads an MP4 index", async () => {
	const objects = new Map([["holyarrs/films/a.mp4", new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]).buffer]]);
	const blob = new BlobStorage({ set: async () => {}, get: async (key) => objects.get(key) ?? null, delete: async () => {}, list: async () => ({ blobs: [] }) }, "holyarrs");

	const tail = await blob.get("films/a.mp4", "bytes=-3");
	assert.equal(tail.status, 206);
	assert.equal(tail.headers.get("content-range"), "bytes 7-9/10");
	assert.deepEqual([...new Uint8Array(await tail.arrayBuffer())], [8, 9, 10]);

	const head = await blob.get("films/a.mp4", "bytes=0-1");
	assert.equal(head.status, 206);
	assert.deepEqual([...new Uint8Array(await head.arrayBuffer())], [1, 2]);

	const open = await blob.get("films/a.mp4", "bytes=8-");
	assert.equal(open.headers.get("content-range"), "bytes 8-9/10");

	await assert.rejects(() => blob.get("films/a.mp4", "bytes=99-100"), /outside the object/);
});

test("Blob lists one level with folders, the same shape OpenList answers", async () => {
	const keys = ["holyarrs/artwork/top.jpg", "holyarrs/artwork/2026/poster.jpg"];
	const store = {
		async set() {},
		async get() {},
		async delete() {},
		async list({ prefix, directories }) {
			const under = keys.filter((key) => key.startsWith(prefix ?? ""));
			if (!directories) return { blobs: under.map((key) => ({ key })) };
			const folders = new Set();
			const blobs = [];
			for (const key of under) {
				const rest = key.slice((prefix ?? "").length);
				const at = rest.indexOf("/");
				if (at >= 0) folders.add(`${prefix ?? ""}${rest.slice(0, at)}`);
				else blobs.push({ key });
			}
			return { blobs, directories: [...folders] };
		},
	};
	const blob = new BlobStorage(store, "holyarrs");
	const listed = await blob.list("artwork");
	assert.deepEqual(
		listed.map((o) => [o.key, o.dir]),
		[
			["artwork/2026", true],
			["artwork/top.jpg", false],
		],
	);
});

test("OpenList signs in again when an upload meets an expired token", async () => {
	let logins = 0;
	let puts = 0;
	const client = new OpenListStorage({
		url: "https://ol.example.com",
		username: "holyarrs",
		password: "secret",
		fetchImpl: async (url, init = {}) => {
			const path = new URL(String(url)).pathname;
			if (path === "/api/auth/login") {
				logins += 1;
				return new Response(JSON.stringify({ code: 200, message: "success", data: { token: `t${logins}` } }), { status: 200 });
			}
			if (path === "/api/fs/put") {
				puts += 1;
				const expired = (init.headers ?? {})["authorization"] === "t1";
				return new Response(JSON.stringify(expired ? { code: 401, message: "token is expired" } : { code: 200, message: "success" }), { status: 200 });
			}
			return new Response(JSON.stringify({ code: 200, message: "success", data: null }), { status: 200 });
		},
	});

	await client.put("artwork/a.jpg", new Uint8Array([1, 2]));
	assert.equal(logins, 2, "it signs in again");
	assert.equal(puts, 2, "and sends the bytes once more");
});
