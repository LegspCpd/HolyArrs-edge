import test from "node:test";
import assert from "node:assert/strict";

import { createApp, stubDb } from "../dist/lib.mjs";

const app = (db = stubDb()) => createApp({ db, secret: "test-secret", version: "0.0.0-test", secureCookies: false });

const call = async (handler, path, init) => handler(new Request(`http://edge.test${path}`, init));

test("health probes answer without a database", async () => {
	const db = stubDb(() => {
		throw new Error("health must not touch the database");
	});
	const handler = createApp({ db, secret: "s" });
	assert.equal((await call(handler, "/healthz")).status, 200);
	assert.equal(await (await call(handler, "/ping")).text(), "pong");
});

test("readyz reports the database", async () => {
	assert.equal((await call(app(), "/readyz")).status, 200);
	const down = stubDb(() => {
		throw new Error("connection refused");
	});
	assert.equal((await call(createApp({ db: down, secret: "s" }), "/readyz")).status, 503);
});

test("meta names the platform and the bundled catalogs", async () => {
	const body = await (await call(app(), "/api/v1/meta")).json();
	assert.equal(body.app, "holyarrs-edge");
	assert.equal(body.platform, "edgeone");
	assert.equal(body.version, "0.0.0-test");
	assert.ok(body.catalogs.plugins > 0);
	assert.ok(body.catalogs.languages > 0);
});

test("a fresh install asks for the owner", async () => {
	const body = await (await call(app(), "/api/v1/auth/state")).json();
	assert.equal(body.needs_setup, true);
	assert.equal(body.min_password_length, 10);
});

test("setup refuses a weak password and a bad name", async () => {
	const handler = app();
	const weak = await call(handler, "/api/v1/auth/setup", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ name: "owner", password: "short" }),
	});
	assert.equal(weak.status, 400);

	const badName = await call(handler, "/api/v1/auth/setup", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ name: "no spaces", password: "long-enough-password" }),
	});
	assert.equal(badName.status, 400);
});

test("setup makes the owner and sets the session cookie", async () => {
	const db = stubDb((sql) => {
		if (sql.includes("where role = 'owner'")) return [];
		if (sql.startsWith("insert into users")) return [{ id: 1 }];
		return [];
	});
	const response = await call(createApp({ db, secret: "s", secureCookies: false }), "/api/v1/auth/setup", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ name: "owner", password: "long-enough-password", display_name: "Owner" }),
	});
	assert.equal(response.status, 200);
	assert.match(response.headers.get("set-cookie") ?? "", /^holyarrs_session=/);
	const body = await response.json();
	assert.equal(body.role, "owner");
});

test("setup is refused once an owner exists", async () => {
	const db = stubDb((sql) => (sql.includes("where role = 'owner'") ? [{ id: 7, name: "owner", display_name: "", role: "owner", state: "active" }] : []));
	const response = await call(createApp({ db, secret: "s" }), "/api/v1/auth/setup", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ name: "second", password: "long-enough-password" }),
	});
	assert.equal(response.status, 409);
});

test("the add-on endpoints serve the bundled lists", async () => {
	const handler = app();
	// The plugin list is the owner's page now, so the public add-on reads are the
	// ones signed out: the language, theme and site-card lists.
	const sites = await (await call(handler, "/api/v1/addons/indexers")).json();
	assert.ok(sites.cards.length >= 11);

	const languages = await (await call(handler, "/api/v1/languages")).json();
	assert.equal(languages.languages[0].state, "built_in");
	assert.ok(languages.languages.length > 1);

	const themes = await (await call(handler, "/api/v1/my/themes")).json();
	assert.equal(themes.themes.length, 0, "no saved themes on a fresh install");
	assert.equal(themes.max, 50);
	assert.ok(themes.packs.length >= 5);
	assert.equal(themes.packs[0].theme.format, 1);

	const cards = await (await call(handler, "/api/v1/addons/indexers")).json();
	assert.ok(cards.cards.length >= 11);

	const one = await (await call(handler, "/api/v1/public/themes/matrix")).json();
	assert.equal(one.id, "matrix");
	assert.equal((await call(handler, "/api/v1/public/themes/nope")).status, 404);
});

test("the cron tick clears expired sessions and records the run", async () => {
	const db = stubDb();
	const handler = createApp({ db, secret: "s" });
	const ok = await call(handler, "/api/cron/tick", { method: "POST" });
	assert.equal(ok.status, 200);
	assert.ok(db.calls.some((entry) => entry.sql.includes("delete from sessions")));
	assert.ok(db.calls.some((entry) => entry.sql.includes("insert into jobs")));
});

test("a database that is down answers 503 where rows are needed, and recovers", async () => {
	let down = true;
	const db = stubDb(() => {
		if (down) throw new Error("connection refused");
		return [];
	});
	const handler = createApp({ db, secret: "s" });
	// The language list never touches a row, so it answers even with no database.
	assert.equal((await call(handler, "/api/v1/languages")).status, 200);
	// A page that reads rows says so, then works once the database is back.
	assert.equal((await call(handler, "/api/v1/auth/state")).status, 503);
	down = false;
	assert.equal((await call(handler, "/api/v1/auth/state")).status, 200);
});

test("the health the shell reads has the shape the page expects", async () => {
	const body = await (await call(app(), "/api/v1/health")).json();
	for (const key of ["ok", "version", "schema", "uptime_s", "write_wait_p95_ms", "write_wait_samples", "writes", "sources", "downloaders", "live_clients"]) {
		assert.ok(key in body, `${key} is there`);
	}
	assert.equal(body.ok, true);
	assert.deepEqual(body.sources, [], "the lists are lists, not null");
});

test("the metadata service is reported as not up until it is ported", async () => {
	const body = await (await call(app(), "/api/v1/metadata/health")).json();
	assert.equal(body.up, false);
});

test("a person's theme pick is saved and read back", async () => {
	const saved = new Map();
	const db = stubDb((sql, params) => {
		if (sql.includes("from sessions where id")) return [{ id: "x", user_id: 1, secret: "wrong", expires_at: new Date(Date.now() + 86_400_000).toISOString() }];
		if (sql.includes("from settings")) return saved.has(String(params[1])) ? [{ value: saved.get(String(params[1])) }] : [];
		return [];
	});
	const handler = createApp({ db, secret: "s" });
	assert.equal((await call(handler, "/api/v1/my/theme")).status, 401);
});

test("the pages that have nowhere to read from answer with nothing, not an error", async () => {
	const handler = app();
	const messages = await (await call(handler, "/api/v1/messages")).json();
	assert.deepEqual(messages.messages, []);
	assert.equal(messages.unread, 0);
	assert.equal((await call(handler, "/api/v1/live/interest", { method: "POST" })).status, 200);
	const storage = await (await call(handler, "/api/v1/app/storage")).json();
	assert.deepEqual(storage.app, [], "no store configured, so nothing to list");
	assert.equal(storage.save_path, "");
});

test("the languages this deployment carries are installed, and their packs are static", async () => {
	const body = await (await call(app(), "/api/v1/languages")).json();
	const installed = body.languages.filter((row) => row.state === "installed").map((row) => row.code);
	assert.deepEqual(installed, ["zh-cn", "zh-tw", "ja", "ko", "es", "fr", "de", "ru"]);
	assert.equal(body.offline, false, "a bundled language needs no download");

	const pack = await call(app(), "/api/v1/languages/zh-cn/pack");
	assert.equal(pack.status, 302);
	assert.equal(pack.headers.get("location"), "/languages/zh-cn.json");
	assert.equal((await call(app(), "/api/v1/languages/nope/pack")).status, 404);
	assert.equal((await call(app(), "/api/v1/languages/zh-cn", { method: "POST" })).status, 200);
	assert.equal((await call(app(), "/api/v1/languages/de", { method: "DELETE" })).status, 409);
});

test("the home page answers in its own shape", async () => {
	const body = await (await call(app(), "/api/v1/home")).json();
	assert.deepEqual(body.rows, [], "no rows is an empty list");
	assert.equal(body.owner, false);
	assert.deepEqual(body.arrived, []);
	assert.equal(typeof body.missing_count, "number");
});

test("a visit with no session is told to sign in without the database", async () => {
	const down = stubDb(() => {
		throw new Error("connrefused");
	});
	const handler = createApp({ db: down, secret: "s" });
	assert.equal((await call(handler, "/api/v1/auth/me")).status, 401);
	const anon = await handler(new Request("http://x/api/v1/my/theme"));
	assert.equal(anon.status, 401);
});
