import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { pathToFileURL, fileURLToPath } from "node:url";

import { Router } from "../dist/lib.mjs";

// The person's own routes are bundled on their own, the way the collections
// routes are, so a test needs no app wiring and no database.
const routes = await (async () => {
	const outfile = fileURLToPath(new URL("../dist/my.mjs", import.meta.url));
	await build({
		entryPoints: [fileURLToPath(new URL("../src/my/routes.ts", import.meta.url))],
		outfile,
		bundle: true,
		format: "esm",
		platform: "node",
		target: "node20",
		logLevel: "warning",
	});
	return import(pathToFileURL(outfile).href);
})();

const { registerMyRoutes } = routes;

/**
 * The three tables these routes read and write, answering the statements the
 * store sends. A title in `titles` is one this deployment has, with the poster
 * its metadata row carries and "" for none.
 */
function makeDb() {
	const titles = new Map([
		[1, { kind: "movie", name: "Arrival", year: 2016, tmdb: "329865", poster_path: "/arrival.jpg" }],
		[2, { kind: "show", name: "Severance", year: 2022, tmdb: "95396", poster_path: "" }],
	]);
	const follows = [];
	const watched = [];
	const prefs = new Map();
	let seq = 0;

	const marks = (table, userId) =>
		table
			.filter((one) => one.user === userId)
			.sort((a, b) => b.seq - a.seq)
			.flatMap((one) => {
				const title = titles.get(one.title);
				return title ? [{ title_id: one.title, ...title, at: one.at }] : [];
			});

	return {
		titles,
		follows,
		watched,
		prefs,
		async query(sql, params = []) {
			const text = sql.replace(/\s+/g, " ").trim();
			const userId = Number(params[0]);
			const titleId = Number(params[1]);

			if (text.startsWith("select id from titles where id = $1")) {
				return titles.has(userId) ? [{ id: userId }] : [];
			}

			if (text.startsWith("select f.title_id")) return marks(follows, userId);
			if (text.startsWith("select w.title_id")) return marks(watched, userId);

			const changed = text.startsWith("insert into follows")
				? follows
				: text.startsWith("insert into watched")
					? watched
					: null;
			if (changed) {
				if (titles.has(titleId) && !changed.some((one) => one.user === userId && one.title === titleId)) {
					seq += 1;
					changed.push({ user: userId, title: titleId, at: `2026-12-23T04:0${seq}:00.000Z`, seq });
				}
				return [];
			}

			const cleared = text.startsWith("delete from follows") ? follows : text.startsWith("delete from watched") ? watched : null;
			if (cleared) {
				const at = cleared.findIndex((one) => one.user === userId && one.title === titleId);
				if (at < 0) return [];
				cleared.splice(at, 1);
				return [{ title_id: titleId }];
			}

			if (text.startsWith('select kind, "on" from alerts_prefs')) {
				return [...prefs]
					.filter(([key]) => key.startsWith(`${userId}:`))
					.map(([key, on]) => ({ kind: key.split(":")[1], on }));
			}

			if (text.startsWith("insert into alerts_prefs")) {
				prefs.set(`${userId}:${params[1]}`, params[2]);
				return [];
			}

			throw new Error(`the store sent a statement this fake does not answer: ${text}`);
		},
	};
}

/** Who is asking, read from a header so each test signs in as whom it likes. */
const who = async (req) => {
	const id = Number(req.headers.get("x-user") ?? 0);
	if (!id) return new Response(JSON.stringify({ error: "sign in first" }), { status: 401, headers: { "content-type": "application/json" } });
	return { userId: id, owner: false };
};

function makeApp(db = makeDb()) {
	const router = new Router();
	registerMyRoutes(router, db, who);
	const app = (path, init = {}, userId = 7) => {
		const headers = new Headers(init.headers ?? {});
		if (userId) headers.set("x-user", String(userId));
		return router.handle(new Request(`http://edge.test${path}`, { ...init, headers }));
	};
	const send = (path, body, method = "POST", userId = 7) =>
		app(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, userId);
	return { app, send, db };
}

test("every one of these routes needs a signed-in person", async () => {
	const { app } = makeApp();
	const paths = ["/api/v1/my/follows", "/api/v1/my/watched", "/api/v1/my/alerts", "/api/v1/my/calendar-feed", "/api/v1/needs-decision"];
	for (const path of paths) assert.equal((await app(path, {}, 0)).status, 401, path);
	assert.equal((await app("/api/v1/my/follows/1", { method: "DELETE" }, 0)).status, 401);
	assert.equal((await app("/api/v1/my/watched/1", { method: "DELETE" }, 0)).status, 401);
	assert.equal((await app("/api/v1/my/alerts", { method: "PUT", body: "{}" }, 0)).status, 401);
});

test("a person follows a title and sees it with its poster", async () => {
	const { app, send } = makeApp();
	const made = await send("/api/v1/my/follows", { title_id: 1 });
	assert.equal(made.status, 201);
	assert.deepEqual(await made.json(), { ok: true, title_id: 1 });

	const list = await (await app("/api/v1/my/follows")).json();
	assert.equal(list.follows.length, 1);
	assert.equal(list.follows[0].title_id, 1);
	assert.equal(list.follows[0].name, "Arrival");
	assert.equal(list.follows[0].year, 2016);
	assert.equal(list.follows[0].poster, "/api/v1/artwork/tmdb/w500/arrival.jpg");

	// Following twice leaves one row, as the table's key makes it.
	assert.equal((await send("/api/v1/my/follows", { title_id: 1 })).status, 201);
	assert.equal((await app("/api/v1/my/follows")).status, 200);
	assert.equal((await (await app("/api/v1/my/follows")).json()).follows.length, 1);

	// A title this deployment does not have, or a body with no title, is refused.
	assert.equal((await send("/api/v1/my/follows", { title_id: 99 })).status, 404);
	assert.equal((await send("/api/v1/my/follows", {})).status, 400);
});

test("a title with no metadata follows without a poster", async () => {
	const { app, send } = makeApp();
	await send("/api/v1/my/follows", { title_id: 2 });
	const list = await (await app("/api/v1/my/follows")).json();
	assert.equal(list.follows[0].poster, "");
	assert.equal(list.follows[0].poster_path, "");
});

test("unfollowing takes the title out, and again is a 404", async () => {
	const { app, send } = makeApp();
	await send("/api/v1/my/follows", { title_id: 1 });
	const gone = await app("/api/v1/my/follows/1", { method: "DELETE" });
	assert.equal(gone.status, 200);
	assert.deepEqual(await gone.json(), { ok: true, title_id: 1 });
	assert.equal((await app("/api/v1/my/follows/1", { method: "DELETE" })).status, 404);
	assert.equal((await app("/api/v1/my/follows/nonsense", { method: "DELETE" })).status, 400);
	assert.deepEqual((await (await app("/api/v1/my/follows")).json()).follows, []);
});

test("one person's follows are not another's", async () => {
	const { app, send } = makeApp();
	await send("/api/v1/my/follows", { title_id: 1 }, "POST", 7);
	const other = await (await app("/api/v1/my/follows", {}, 8)).json();
	assert.deepEqual(other.follows, []);
	assert.equal((await (await app("/api/v1/my/follows", {}, 7)).json()).follows.length, 1);
});

test("a watched mark is set, read and cleared", async () => {
	const { app, send } = makeApp();
	assert.equal((await send("/api/v1/my/watched", { title_id: 2 })).status, 201);
	const list = await (await app("/api/v1/my/watched")).json();
	assert.equal(list.watched.length, 1);
	assert.equal(list.watched[0].title_id, 2);
	assert.equal(list.watched[0].kind, "show");
	assert.equal(list.watched[0].name, "Severance");
	assert.match(list.watched[0].at, /^2026-12-23T/);

	assert.equal((await send("/api/v1/my/watched", { title_id: 99 })).status, 404);
	const cleared = await app("/api/v1/my/watched/2", { method: "DELETE" });
	assert.equal(cleared.status, 200);
	assert.equal((await app("/api/v1/my/watched/2", { method: "DELETE" })).status, 404);
	assert.deepEqual((await (await app("/api/v1/my/watched")).json()).watched, []);
});

test("Alerts start all on, and a kind turns off and stays off", async () => {
	const { app, send } = makeApp();
	const start = await (await app("/api/v1/my/alerts")).json();
	assert.deepEqual(start.prefs, { new_episodes: true, title_ready: true, request_decided: true });
	assert.deepEqual(start.kinds, ["new_episodes", "title_ready", "request_decided"]);
	assert.equal(start.sending, false);
	assert.match(start.reason, /no alert sender/);

	const turned = await send("/api/v1/my/alerts", { kind: "new_episodes", on: false }, "PUT");
	assert.equal(turned.status, 200);
	const after = await turned.json();
	assert.deepEqual(after.prefs, { new_episodes: false, title_ready: true, request_decided: true });
	assert.deepEqual((await (await app("/api/v1/my/alerts")).json()).prefs, after.prefs);

	const back = await send("/api/v1/my/alerts", { kind: "new_episodes", on: true }, "PUT");
	assert.equal((await back.json()).prefs.new_episodes, true);

	// A kind this deployment does not send, or an `on` that is not a yes or no.
	assert.equal((await send("/api/v1/my/alerts", { kind: "smoke_signal", on: false }, "PUT")).status, 400);
	assert.equal((await send("/api/v1/my/alerts", { kind: "new_episodes", on: "no" }, "PUT")).status, 400);
});

test("the calendar feed and the decision list answer their shape and say why", async () => {
	const { app } = makeApp();

	const feed = await (await app("/api/v1/my/calendar-feed")).json();
	assert.equal(feed.url, "");
	assert.equal(feed.on, false);
	assert.match(feed.reason, /calendar/);

	const decisions = await (await app("/api/v1/needs-decision")).json();
	assert.deepEqual(decisions.items, []);
	assert.equal(decisions.count, 0);
	assert.match(decisions.reason, /import/);
});
