import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { createApp, sessionSecret, stubDb } from "../dist/lib.mjs";

const token = "owner-token";
const id = createHash("sha256").update(token).digest("hex");

const db = () =>
	stubDb((sql) => {
		if (sql.includes("from sessions where id")) return [{ id, user_id: 1, secret: sessionSecret(token, "s"), expires_at: new Date(Date.now() + 86_400_000).toISOString() }];
		if (sql.includes("from users where id")) return [{ id: 1, name: "owner", display_name: "Owner", role: "owner", state: "active" }];
		if (sql.includes("from library_files where title_id")) return [{ id: 1, title_id: 1, kind: "movie", path: "library/Arrival (2016)/Arrival (2016).mkv", size_bytes: 100, step: "1080p_bluray", download_id: null, imported_at: "2026-12-22T10:00:00Z", moved_from: "" }];
		return [];
	});

const store = () => {
	const files = new Map([["library/Arrival (2016)/Arrival (2016).en.srt", new Uint8Array([1, 2, 3])]]);
	return {
		files,
		kind: "openlist",
		root: "holyarrs",
		async list(prefix) {
			return [...files.keys()]
				.filter((key) => key.startsWith(`${prefix}/`) && !key.slice(prefix.length + 1).includes("/"))
				.map((key) => ({ key, name: key.split("/").pop() ?? "", size: files.get(key)?.byteLength ?? 0, modified: "", dir: false }));
		},
		async stat() {
			return null;
		},
		async put(key, body) {
			files.set(key, new Uint8Array(body));
		},
		async get() {
			return new Response("");
		},
		async del(key) {
			files.delete(key);
		},
		async move() {},
		async mkdir() {},
	};
};

const signed = (app, path, init = {}) => {
	const headers = new Headers(init.headers ?? {});
	headers.set("cookie", `holyarrs_session=${token}`);
	return app(new Request(`http://edge.test${path}`, { ...init, headers }));
};

test("the subtitles beside a title's file are listed with their language", async () => {
	const app = createApp({ db: db(), secret: "s", storage: store() });
	const body = await (await signed(app, "/api/v1/titles/1/subtitles")).json();
	assert.equal(body.subtitles.length, 1);
	assert.equal(body.subtitles[0].language, "en");
	assert.match(body.subtitles[0].path, /Arrival \(2016\)\.en\.srt$/);
});

test("a subtitle the owner brings is saved beside the film", async () => {
	const storage = store();
	const app = createApp({ db: db(), secret: "s", storage });
	const response = await signed(app, "/api/v1/titles/1/subtitles", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ language: "zh", content: "1\n00:00:01,000 --> 00:00:02,000\n你好\n" }),
	});
	assert.equal(response.status, 201);
	assert.ok([...storage.files.keys()].some((key) => key.endsWith("Arrival (2016).zh.srt")));
});

test("a bad language or an empty subtitle is refused", async () => {
	const app = createApp({ db: db(), secret: "s", storage: store() });
	const empty = await signed(app, "/api/v1/titles/1/subtitles", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ language: "en", content: "  " }) });
	assert.equal(empty.status, 400);
	const badLanguage = await signed(app, "/api/v1/titles/1/subtitles", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ language: "not a code", content: "x" }) });
	assert.equal(badLanguage.status, 400);
});

test("another title's subtitle cannot be removed through this one", async () => {
	const app = createApp({ db: db(), secret: "s", storage: store() });
	const outside = await signed(app, "/api/v1/titles/1/subtitles?path=library/Other/Film.en.srt", { method: "DELETE" });
	assert.equal(outside.status, 403);
	const own = await signed(app, "/api/v1/titles/1/subtitles?path=library/Arrival (2016)/Arrival (2016).en.srt", { method: "DELETE" });
	assert.equal(own.status, 200);
});
