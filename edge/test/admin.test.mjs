import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { build } from "esbuild";
import { pathToFileURL, fileURLToPath } from "node:url";

import { Router } from "../dist/lib.mjs";

// The management routes are bundled on their own, the way the collections
// routes are, so a test needs no app wiring and no database. The password
// helpers come from the same source the app hashes with, so a password made
// here is checked the way a sign-in checks it.
const routes = await (async () => {
	const outfile = fileURLToPath(new URL("../dist/admin.mjs", import.meta.url));
	await build({
		entryPoints: [fileURLToPath(new URL("../src/accounts/admin_routes.ts", import.meta.url))],
		outfile,
		bundle: true,
		format: "esm",
		platform: "node",
		target: "node20",
		logLevel: "warning",
	});
	return import(pathToFileURL(outfile).href);
})();

const auth = await (async () => {
	const outfile = fileURLToPath(new URL("../dist/admin-auth.mjs", import.meta.url));
	await build({
		entryPoints: [fileURLToPath(new URL("../src/auth.ts", import.meta.url))],
		outfile,
		bundle: true,
		format: "esm",
		platform: "node",
		target: "node20",
		logLevel: "warning",
	});
	return import(pathToFileURL(outfile).href);
})();

const { registerAdminRoutes, deviceWords } = routes;
const { verifyPassword } = auth;

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/**
 * The four tables these routes read and write, answering the statements the
 * store sends: people, keys, sessions and invites. A name is unique, as the
 * database makes it, and one owner row is kept the way the unique index keeps it.
 */
function makeDb() {
	const users = new Map();
	const keys = new Map();
	const sessions = [];
	const invites = new Map();
	let nextUser = 1;
	let nextKey = 1;

	const view = (one) => ({
		id: one.id,
		name: one.name,
		display_name: one.display_name,
		role: one.role,
		state: one.state,
		created_at: one.created_at,
		has_password: one.password_hash !== "",
	});
	const addUser = (one) => {
		const row = { state: "active", display_name: "", password_hash: "", created_at: new Date(2026, 0, one.id).toISOString(), ...one };
		users.set(row.id, row);
		return row;
	};

	const db = {
		users,
		keys,
		sessions,
		invites,
		addUser,
		async query(sql, params = []) {
			const text = sql.replace(/\s+/g, " ").trim();

			if (text.startsWith("select id, name, display_name, role, state, created_at,")) {
				const all = [...users.values()].sort((a, b) => a.id - b.id);
				const only = text.includes("where id = $1") ? all.filter((one) => one.id === Number(params[0])) : all;
				return only.map(view);
			}

			if (text.startsWith("select count(*) as n from users where role = 'owner'")) {
				return [{ n: [...users.values()].filter((one) => one.role === "owner").length }];
			}

			if (text.startsWith("insert into users")) {
				const [name, display, hash, role] = params;
				if ([...users.values()].some((one) => one.name.toLowerCase() === String(name).toLowerCase())) {
					throw new Error('duplicate key value violates unique constraint "users_name_lower_key"');
				}
				const row = addUser({ id: nextUser++, name, display_name: display, password_hash: hash, role });
				return [{ id: row.id }];
			}

			if (text.startsWith("update users set display_name = coalesce")) {
				const [id, display, role, state] = params;
				const row = users.get(Number(id));
				if (!row) return [];
				if (display !== null) row.display_name = display;
				if (role !== null) row.role = role;
				if (state !== null) row.state = state;
				return [{ id: row.id }];
			}

			if (text.startsWith("delete from users where id = $1")) {
				const row = users.get(Number(params[0]));
				if (!row) return [];
				if (row.role === "owner" && [...users.values()].filter((one) => one.role === "owner").length <= 1) return [];
				users.delete(row.id);
				for (const key of [...keys.values()]) if (key.user_id === row.id) keys.delete(key.id);
				for (let i = sessions.length - 1; i >= 0; i--) if (sessions[i].user_id === row.id) sessions.splice(i, 1);
				return [{ id: row.id }];
			}

			if (text.startsWith("insert into api_keys")) {
				const [userId, name, prefix, hash] = params;
				const row = { id: nextKey++, user_id: Number(userId), name, prefix, hash, created_at: "2026-01-02T00:00:00Z", last_used_at: null };
				keys.set(row.id, row);
				return [{ id: row.id, created_at: row.created_at }];
			}

			if (text.startsWith("select id, user_id, name, prefix, created_at, last_used_at from api_keys")) {
				const all = [...keys.values()].sort((a, b) => a.id - b.id);
				return text.includes("where user_id = $1") ? all.filter((one) => one.user_id === Number(params[0])) : all;
			}

			if (text.startsWith("delete from api_keys")) {
				const [id, all, userId] = params;
				const row = keys.get(Number(id));
				if (!row) return [];
				if (!all && row.user_id !== Number(userId)) return [];
				keys.delete(row.id);
				return [{ id: row.id }];
			}

			if (text.startsWith("select id, user_agent, ip, created_at, last_seen_at, expires_at from sessions")) {
				return sessions
					.filter((one) => one.user_id === Number(params[0]))
					.sort((a, b) => b.last_seen_at.localeCompare(a.last_seen_at))
					.map(({ user_id, ...rest }) => rest);
			}

			if (text.startsWith("delete from sessions where user_id = $1 and id = $2")) {
				const index = sessions.findIndex((one) => one.user_id === Number(params[0]) && one.id === params[1]);
				if (index < 0) return [];
				const [row] = sessions.splice(index, 1);
				return [{ id: row.id }];
			}

			if (text.startsWith("delete from sessions where user_id = $1 and id <> $2")) {
				const ended = sessions.filter((one) => one.user_id === Number(params[0]) && one.id !== params[1]);
				for (const one of ended) sessions.splice(sessions.indexOf(one), 1);
				return ended.map((one) => ({ id: one.id }));
			}

			if (text.startsWith("select i.id, i.role, i.note")) {
				const present = new Set(sessions.map((one) => one.id));
				void present;
				return [...invites.values()]
					.sort((a, b) => b.created_at.localeCompare(a.created_at))
					.map((one) => ({ ...one, created_by: users.get(one.created_by)?.name ?? "" }));
			}

			if (text.startsWith("insert into invites")) {
				const [id, role, note, createdBy, expiresAt] = params;
				invites.set(id, { id, role, note, created_by: Number(createdBy), created_at: "2026-01-03T00:00:00Z", expires_at: expiresAt, used_at: null });
				return [];
			}

			if (text.startsWith("delete from invites")) {
				if (!invites.has(params[0])) return [];
				invites.delete(params[0]);
				return [{ id: params[0] }];
			}

			throw new Error(`the test database does not answer: ${text}`);
		},
	};
	return db;
}

const caller = (over = {}) => ({ userId: 1, role: "owner", sessionId: "device-owner", ...over });

/** A router wired as the app wires it, with the caller the guard names. */
function app(db, who = caller()) {
	const router = new Router();
	registerAdminRoutes(router, db, async () => (who === null ? new Response(JSON.stringify({ error: "sign in first" }), { status: 401, headers: { "content-type": "application/json" } }) : who));
	return (path, init) => router.handle(new Request(`http://edge.test${path}`, init));
}

const send = (handler, method, path, body) =>
	handler(path, {
		method,
		headers: { "content-type": "application/json" },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});

/** A database with the owner signed in, and one member with a live session. */
function seeded() {
	const db = makeDb();
	db.addUser({ id: 1, name: "owner", display_name: "Owner", role: "owner", password_hash: "scrypt$1$1$1$a$b" });
	db.addUser({ id: 2, name: "ana", display_name: "Ana", role: "member", password_hash: "scrypt$1$1$1$a$b" });
	db.sessions.push(
		{ id: "device-owner", user_id: 1, user_agent: "Mozilla/5.0 (Windows NT 10.0) Firefox/121.0", ip: "10.0.0.2", created_at: "2026-01-01T00:00:00Z", last_seen_at: "2026-01-05T00:00:00Z", expires_at: "2099-01-01T00:00:00Z" },
		{ id: "device-phone", user_id: 1, user_agent: "Mozilla/5.0 (iPhone) Edg/120", ip: "10.0.0.3", created_at: "2026-01-02T00:00:00Z", last_seen_at: "2026-01-04T00:00:00Z", expires_at: "2099-01-01T00:00:00Z" },
		{ id: "device-ana", user_id: 2, user_agent: "curl/8.4.0", ip: "10.0.0.4", created_at: "2026-01-03T00:00:00Z", last_seen_at: "2026-01-03T08:00:00Z", expires_at: "2099-01-01T00:00:00Z" },
	);
	return db;
}

test("every management route refuses a caller who is not signed in", async () => {
	const handler = app(makeDb(), null);
	for (const [method, path] of [
		["GET", "/api/v1/users"],
		["POST", "/api/v1/users"],
		["PUT", "/api/v1/users/2"],
		["DELETE", "/api/v1/users/2"],
		["GET", "/api/v1/auth/keys"],
		["POST", "/api/v1/auth/keys"],
		["DELETE", "/api/v1/auth/keys/1"],
		["GET", "/api/v1/auth/sessions"],
		["DELETE", "/api/v1/auth/sessions"],
		["DELETE", "/api/v1/auth/sessions/abc"],
		["GET", "/api/v1/auth/invites"],
		["POST", "/api/v1/auth/invites"],
		["DELETE", "/api/v1/auth/invites/abc"],
	]) {
		const response = await send(handler, method, path, method === "GET" || method === "DELETE" ? undefined : {});
		assert.equal(response.status, 401, `${method} ${path}`);
	}
});

test("the people list names every field the page reads", async () => {
	const body = await (await send(app(seeded()), "GET", "/api/v1/users")).json();
	assert.deepEqual(
		body.users.map((one) => [one.id, one.name, one.display_name, one.role, one.state]),
		[
			[1, "owner", "Owner", "owner", "active"],
			[2, "ana", "Ana", "member", "active"],
		],
	);
	assert.equal(typeof body.users[1].created_at, "string");
	assert.deepEqual(body.users[1].perms, ["ask"]);
	assert.equal(body.users[1].password, true);
	assert.ok(body.perms.includes("manage_library"));
});

test("a person made here signs in with the password given", async () => {
	const db = seeded();
	const response = await send(app(db), "POST", "/api/v1/users", { name: "Bo", display_name: "Bo", role: "member", password: "long-enough-password" });
	assert.equal(response.status, 201);
	const body = await response.json();
	assert.equal(body.name, "Bo");
	assert.equal(body.role, "member");
	assert.equal(body.state, "active");

	const stored = [...db.users.values()].find((one) => one.name === "Bo");
	assert.ok(stored, "the person is in the table");
	assert.equal(await verifyPassword("long-enough-password", stored.password_hash), true);
	assert.equal(await verifyPassword("another-password", stored.password_hash), false);
	// A name already taken, and a password too short, are both refused.
	assert.equal((await send(app(db), "POST", "/api/v1/users", { name: "bo", password: "long-enough-password" })).status, 409);
	assert.equal((await send(app(db), "POST", "/api/v1/users", { name: "cy", password: "short" })).status, 400);
});

test("the last owner cannot be removed", async () => {
	const db = seeded();
	const handler = app(db);
	assert.equal((await send(handler, "DELETE", "/api/v1/users/1")).status, 409);
	assert.ok(db.users.has(1), "the owner stays");

	assert.equal((await send(handler, "DELETE", "/api/v1/users/2")).status, 204);
	assert.equal(db.users.has(2), false);
	assert.equal((await send(handler, "DELETE", "/api/v1/users/2")).status, 404);
});

test("a key is written out once and only its hash is kept", async () => {
	const db = seeded();
	const handler = app(db);
	const made = await send(handler, "POST", "/api/v1/auth/keys", { name: "script" });
	assert.equal(made.status, 201);
	const body = await made.json();
	assert.match(body.key, /^hka_[A-Za-z0-9_-]{43}$/);
	assert.equal(body.name, "script");

	const [{ hash, prefix }] = [...db.keys.values()];
	assert.equal(hash, sha256(body.key));
	assert.notEqual(hash, body.key);
	assert.equal(body.key.startsWith(prefix), true);

	const listed = await (await send(handler, "GET", "/api/v1/auth/keys")).json();
	assert.equal(listed.keys.length, 1);
	assert.equal(listed.keys[0].key, undefined, "the key itself is never listed again");
	assert.equal(listed.keys[0].prefix, prefix);
	assert.equal(listed.keys[0].last_used_at, null);

	assert.equal((await send(handler, "DELETE", `/api/v1/auth/keys/${body.id}`)).status, 204);
	assert.deepEqual((await (await send(handler, "GET", "/api/v1/auth/keys")).json()).keys, []);
	assert.equal((await send(handler, "DELETE", `/api/v1/auth/keys/${body.id}`)).status, 404);
});

test("devices are listed, the current one is marked, and one can be ended", async () => {
	const db = seeded();
	const handler = app(db);
	const listed = await (await send(handler, "GET", "/api/v1/auth/sessions")).json();
	assert.deepEqual(
		listed.sessions.map((one) => [one.id, one.device, one.current]),
		[
			["device-owner", "Firefox on Windows", true],
			["device-phone", "Edge on iPhone", false],
		],
	);
	assert.equal(listed.sessions[0].ip, "10.0.0.2");
	assert.equal(listed.sessions[0].last_seen_at, "2026-01-05T00:00:00Z");

	assert.equal((await send(handler, "DELETE", "/api/v1/auth/sessions/device-phone")).status, 204);
	assert.deepEqual((await (await send(handler, "GET", "/api/v1/auth/sessions")).json()).sessions.map((one) => one.id), ["device-owner"]);
	// Someone else's device is not there to end.
	assert.equal((await send(handler, "DELETE", "/api/v1/auth/sessions/device-ana")).status, 404);
	assert.equal(db.sessions.filter((one) => one.user_id === 2).length, 1);
});

test("signing out other devices keeps this one", async () => {
	const db = seeded();
	const body = await (await send(app(db), "DELETE", "/api/v1/auth/sessions")).json();
	assert.equal(body.ended, 1);
	assert.deepEqual(db.sessions.filter((one) => one.user_id === 1).map((one) => one.id), ["device-owner"]);
});

test("an invite link is written out once and can be taken back", async () => {
	const db = seeded();
	const handler = app(db);
	const made = await send(handler, "POST", "/api/v1/auth/invites", { role: "member", note: "for Ana", days: 7 });
	assert.equal(made.status, 201);
	const body = await made.json();
	assert.match(body.token, /^[A-Za-z0-9_-]{32}$/);
	assert.equal(body.link, `/invite/${body.token}`);
	assert.equal(body.invite.id, sha256(body.token));
	assert.equal(body.invite.max_uses, 1);
	assert.equal(body.invite.created_by, "owner");

	// The page reads this list from /users/invites, the account page from /auth/invites.
	const listed = await (await send(handler, "GET", "/api/v1/users/invites")).json();
	assert.equal(listed.invites.length, 1);
	assert.equal(listed.invites[0].note, "for Ana");
	assert.equal(listed.invites[0].uses, 0);

	assert.equal((await send(handler, "DELETE", `/api/v1/auth/invites/${body.invite.id}`)).status, 204);
	assert.deepEqual((await (await send(handler, "GET", "/api/v1/auth/invites")).json()).invites, []);
	assert.equal((await send(handler, "DELETE", `/api/v1/auth/invites/${body.invite.id}`)).status, 404);
});

test("an admin may not make another admin or touch the owner", async () => {
	const db = seeded();
	const handler = app(db, caller({ userId: 3, role: "admin", sessionId: "device-admin" }));
	db.addUser({ id: 3, name: "ada", role: "admin" });
	assert.equal((await send(handler, "POST", "/api/v1/users", { name: "eve", role: "admin", password: "long-enough-password" })).status, 403);
	assert.equal((await send(handler, "POST", "/api/v1/auth/invites", { role: "admin" })).status, 403);
	assert.equal((await send(handler, "PUT", "/api/v1/users/1", { state: "disabled" })).status, 403);
	// A member is still theirs to change.
	assert.equal((await send(handler, "PUT", "/api/v1/users/2", { state: "disabled" })).status, 200);
	assert.equal(db.users.get(2).state, "disabled");
});

test("the short device words are the ones the page translates", () => {
	assert.equal(deviceWords(""), "Unknown device");
	assert.equal(deviceWords("Mozilla/5.0 (X11; Linux x86_64) Chrome/120"), "Chrome on Linux");
	assert.equal(deviceWords("Go-http-client/2.0"), "Go program");
	assert.equal(deviceWords("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605"), "Safari on Mac");
});
