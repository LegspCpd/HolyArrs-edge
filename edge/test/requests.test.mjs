import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { createApp, sessionSecret, stubDb } from "../dist/lib.mjs";

const token = "owner-token";
const id = createHash("sha256").update(token).digest("hex");

/** A database that answers the few queries the ask routes make. */
function fakeDb(answers = {}) {
	const written = [];
	const db = stubDb((sql, params) => {
		if (sql.includes("from sessions where id")) return [{ id, user_id: 1, secret: sessionSecret(token, "s"), expires_at: new Date(Date.now() + 86_400_000).toISOString() }];
		if (sql.includes("from users where id")) return [{ id: 1, name: "owner", display_name: "Owner", role: "owner", state: "active" }];
		if (sql.includes("insert into asks")) {
			written.push({ kind: "ask", params });
			return [{ id: 5 }];
		}
		if (sql.includes("update asks")) {
			written.push({ kind: "move", params });
			return answers["move"] === false ? [] : [{ id: 5 }];
		}
		if (sql.includes("from asks where id")) return answers["ask"] ?? [];
		return [];
	});
	return { db, written };
}

const signed = (app, path, init = {}) => {
	const headers = new Headers(init.headers ?? {});
	headers.set("cookie", `holyarrs_session=${token}`);
	return app(new Request(`http://edge.test${path}`, { ...init, headers }));
};

test("an ask needs a signed-in person", async () => {
	const app = createApp({ db: stubDb(), secret: "s" });
	assert.equal((await app(new Request("http://edge.test/api/v1/requests"))).status, 401);
	assert.equal(
		(await app(new Request("http://edge.test/api/v1/requests", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Arrival" }) }))).status,
		401,
	);
});

test("a person can ask for a title, and the ask starts waiting", async () => {
	const { db, written } = fakeDb();
	const app = createApp({ db, secret: "s" });
	const response = await signed(app, "/api/v1/requests", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ name: "Arrival", year: 2016, kind: "movie", note: "movie night" }),
	});
	assert.equal(response.status, 201);
	assert.equal((await response.json()).id, 5);
	const ask = written.find((entry) => entry.kind === "ask");
	assert.deepEqual(ask.params.slice(1, 4), ["movie", "Arrival", 2016]);
});

test("an ask with no name is refused", async () => {
	const { db } = fakeDb();
	const app = createApp({ db, secret: "s" });
	const response = await signed(app, "/api/v1/requests", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "movie" }) });
	assert.equal(response.status, 400);
});

test("the owner approves an ask and the state moves", async () => {
	const { db, written } = fakeDb();
	const app = createApp({ db, secret: "s" });
	const response = await signed(app, "/api/v1/requests/5/approve", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ note: "yes" }) });
	assert.equal(response.status, 200);
	const move = written.find((entry) => entry.kind === "move");
	assert.equal(move.params[1], "approved");
	assert.deepEqual(move.params[4], ["asked", "approved"]);
});

test("a state the app does not know is refused when listing", async () => {
	const { db } = fakeDb();
	const app = createApp({ db, secret: "s" });
	assert.equal((await signed(app, "/api/v1/requests?state=nonsense")).status, 400);
	const ok = await signed(app, "/api/v1/requests?state=approved");
	assert.equal(ok.status, 200);
	assert.deepEqual((await ok.json()).states, ["asked", "approved", "turned_down", "available"]);
});

test("removing an ask that was already decided is refused", async () => {
	const { db } = fakeDb({ ask: [] });
	const app = createApp({ db, secret: "s" });
	assert.equal((await signed(app, "/api/v1/requests/9", { method: "DELETE" })).status, 404);
});
