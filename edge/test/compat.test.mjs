import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { createApp, sessionSecret, stubDb } from "../dist/lib.mjs";

const token = "owner-token";
const id = createHash("sha256").update(token).digest("hex");
const settings = new Map();

function db(extra = () => []) {
	return stubDb((sql, params) => {
		if (sql.includes("from sessions where id")) return [{ id, user_id: 1, secret: sessionSecret(token, "s"), expires_at: new Date(Date.now() + 86_400_000).toISOString() }];
		if (sql.includes("from users where id")) return [{ id: 1, name: "owner", display_name: "Owner", role: "owner", state: "active" }];
		if (sql.includes("from settings")) return settings.has(`${params[0]}:${params[1]}`) ? [{ value: settings.get(`${params[0]}:${params[1]}`) }] : [];
		if (sql.includes("insert into settings")) {
			settings.set(`${params[0]}:${params[1]}`, String(params[2]));
			return [];
		}
		if (sql.includes("from events")) return [{ id: 3, kind: "library.add", subject: "Arrival", text: "Added", created_at: "2026-12-22T10:00:00Z" }];
		if (sql.includes("from jobs")) return [{ name: "tick", last_run_at: "2026-12-22T10:00:00Z" }];
		if (sql.includes("from users order by id")) return [{ id: 1, name: "owner", display_name: "Owner", role: "owner", state: "active" }];
		if (sql.includes("from library_files group by kind")) return [{ kind: "movie", n: 2, bytes: 1000 }];
		return extra(sql, params);
	});
}

const signed = (app, path, init = {}) => {
	const headers = new Headers(init.headers ?? {});
	headers.set("cookie", `holyarrs_session=${token}`);
	return app(new Request(`http://edge.test${path}`, { ...init, headers }));
};

test("the pages that list things get real rows or an empty list", async () => {
	const app = createApp({ db: db(), secret: "s" });
	for (const path of ["/api/v1/collections", "/api/v1/my/follows", "/api/v1/my/watched"]) {
		const body = await (await signed(app, path)).json();
		const list = body.collections ?? body.follows ?? body.watched ?? body.items;
		assert.ok(Array.isArray(list), `${path} answers a list`);
	}

	const events = await (await signed(app, "/api/v1/events")).json();
	assert.equal(events.events[0].kind, "library.add");
	assert.equal(events.events[0].at, "2026-12-22T10:00:00Z");

	const jobs = await (await signed(app, "/api/v1/jobs")).json();
	assert.equal(jobs.jobs[0].name, "tick");
	assert.equal(jobs.jobs[0].state, "idle");

	const users = await (await signed(app, "/api/v1/users")).json();
	assert.equal(users.users[0].role, "owner");

	const stats = await (await signed(app, "/api/v1/library/stats")).json();
	assert.equal(stats.kinds.movie.files, 2);
});

test("a settings group is saved and read back", async () => {
	const app = createApp({ db: db(), secret: "s" });
	const saved = await signed(app, "/api/v1/settings/ui", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ density: "compact", poster_size: "m" }) });
	assert.equal(saved.status, 200);
	const read = await (await signed(app, "/api/v1/settings/ui")).json();
	assert.equal(read.density, "compact");
	assert.equal(read.poster_size, "m");
});

test("the pages that need something this deployment has no meaning for answer plainly", async () => {
	const app = createApp({ db: db(), secret: "s" });
	assert.ok(Array.isArray((await (await signed(app, "/api/v1/sources")).json()).sources), "the source list is a list");
	assert.deepEqual((await (await signed(app, "/api/v1/auth/keys")).json()).keys, []);
	assert.deepEqual((await (await signed(app, "/api/v1/storage-groups")).json()).groups, []);
	assert.equal((await (await signed(app, "/api/v1/my/trakt")).json()).linked, false);
	assert.equal((await (await signed(app, "/api/v1/health/disks")).json()).disks.length, 0);
	assert.equal((await app(new Request("http://edge.test/api/v1/settings/ui"))).status, 401, "signing in is still needed");
});
