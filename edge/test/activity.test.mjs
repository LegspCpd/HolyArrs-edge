import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { pathToFileURL, fileURLToPath } from "node:url";

import { Router } from "../dist/lib.mjs";

// The activity routes are bundled on their own, so a test needs no app wiring
// and no database.
const routes = await (async () => {
	const outfile = fileURLToPath(new URL("../dist/activity.mjs", import.meta.url));
	await build({
		entryPoints: [fileURLToPath(new URL("../src/activity/routes.ts", import.meta.url))],
		outfile,
		bundle: true,
		format: "esm",
		platform: "node",
		target: "node20",
		logLevel: "warning",
	});
	return import(pathToFileURL(outfile).href);
})();

const { registerActivityRoutes } = routes;

const EVENTS = [
	{ id: 1, kind: "import_done", subject: "Arrival", text: "Imported Arrival", data: {}, created_at: "2026-10-01T10:00:00.000Z" },
	{ id: 2, kind: "import_failed", subject: "Dune", text: "Import of Dune failed", data: { actor: "system" }, created_at: "2026-10-02T10:00:00.000Z" },
	{ id: 3, kind: "auth.signed_in", subject: "Ada", text: "Ada signed in", data: { actor: "Ada" }, created_at: "2026-10-03T10:00:00.000Z" },
	{ id: 4, kind: "import_done", subject: "Dune", text: "Imported Dune", data: {}, created_at: "2026-10-04T10:00:00.000Z" },
	{ id: 5, kind: "feed_checked", subject: "Site", text: "Checked Site", data: {}, created_at: "2026-10-05T10:00:00.000Z" },
	{ id: 6, kind: "import_done", subject: "Ada", text: "Imported Ada", data: {}, created_at: "2026-10-06T10:00:00.000Z" },
];

const FILES = [
	{ id: 1, title_id: 1, kind: "movie", path: "library/Arrival (2016)/Arrival.mkv", size_bytes: 4000, step: "1080p", imported_at: "2026-10-01T10:05:00.000Z" },
	{ id: 2, title_id: 1, kind: "movie", path: "library/Arrival (2016)/sample.mkv", size_bytes: 100, step: "1080p", imported_at: "2026-10-01T10:06:00.000Z" },
	{ id: 3, title_id: 2, kind: "show", path: "library/Severance/S01E01.mkv", size_bytes: 2500, step: "2160p", imported_at: "2026-11-02T09:00:00.000Z" },
];

const USERS = [
	{ id: 1, name: "Ada" },
	{ id: 2, name: "Bo" },
];

const TITLES = [
	{ id: 1, kind: "movie" },
	{ id: 2, kind: "show" },
	{ id: 3, kind: "movie" },
];

const MARKS = [
	{ user_id: 1, title_id: 1, watched_at: "2026-11-01T20:00:00.000Z" },
	{ user_id: 1, title_id: 3, watched_at: "2026-11-05T20:00:00.000Z" },
	{ user_id: 2, title_id: 2, watched_at: "2026-11-02T20:00:00.000Z" },
];

/**
 * The tables these routes read, answering the statements they send. The Events
 * list is filtered clause by clause, so a test checks the SQL the routes build.
 */
function makeDb(options = {}) {
	const events = EVENTS.map((one) => ({ ...one }));
	const files = FILES.map((one) => ({ ...one }));

	const value = (params, slot) => params[Number(slot) - 1];

	const kept = (sql, params) => {
		let out = events.slice();
		for (const match of sql.matchAll(/kind in \(([^)]*)\)/g)) {
			const wanted = match[1].split(",").map((slot) => String(value(params, slot.replace("$", ""))));
			out = out.filter((row) => wanted.includes(row.kind));
		}
		for (const match of sql.matchAll(/kind like \$(\d+)/g)) {
			const prefix = String(value(params, match[1])).replace(/%$/, "");
			out = out.filter((row) => row.kind.startsWith(prefix));
		}
		for (const match of sql.matchAll(/coalesce\(data->>'actor', ''\) = \$(\d+)/g)) {
			const actor = value(params, match[1]);
			out = out.filter((row) => (row.data?.actor ?? "") === actor || row.subject === actor);
		}
		for (const match of sql.matchAll(/created_at >= \$(\d+)/g)) {
			const since = Date.parse(value(params, match[1]));
			out = out.filter((row) => Date.parse(row.created_at) >= since);
		}
		return out.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id);
	};

	return {
		events,
		files,
		async query(sql, params = []) {
			const text = sql.replace(/\s+/g, " ").trim();

			if (text.startsWith("select id, kind, subject, text, coalesce(data->>'actor', '') as actor")) {
				const limit = Number(value(params, text.match(/limit \$(\d+)/)[1]));
				const offset = Number(value(params, text.match(/offset \$(\d+)/)[1]));
				return kept(text, params)
					.slice(offset, offset + limit)
					.map((row) => ({ id: row.id, kind: row.kind, subject: row.subject, text: row.text, actor: row.data?.actor ?? "", created_at: row.created_at }));
			}

			if (text.startsWith("select id, kind, subject, text, data, created_at from events where id = $1")) {
				return events.filter((row) => row.id === Number(params[0])).map((row) => ({ ...row }));
			}

			if (text.startsWith("select count(*)::int as n from events")) return [{ n: kept(text, params).length }];

			if (text.startsWith("select distinct kind from events")) return [...new Set(events.map((row) => row.kind))].sort().map((kind) => ({ kind }));

			if (text.startsWith("delete from events where created_at < $1")) {
				const before = Date.parse(params[0]);
				const gone = events.filter((row) => Date.parse(row.created_at) < before);
				for (const row of gone) events.splice(events.indexOf(row), 1);
				return gone.map((row) => ({ id: row.id }));
			}

			if (text.startsWith("select count(*)::int as files")) {
				return [
					{
						files: files.length,
						bytes: files.reduce((sum, row) => sum + row.size_bytes, 0),
						titles: new Set(files.map((row) => row.title_id)).size,
						last_import_at: files.length ? files.map((row) => row.imported_at).sort().at(-1) : null,
					},
				];
			}

			if (text.startsWith("select step, count(*)::int as files")) {
				const steps = new Map();
				for (const row of files) {
					const one = steps.get(row.step) ?? { step: row.step, files: 0, bytes: 0 };
					one.files += 1;
					one.bytes += row.size_bytes;
					steps.set(row.step, one);
				}
				return [...steps.values()].sort((a, b) => a.step.localeCompare(b.step));
			}

			if (text.startsWith("select w.user_id")) {
				if (options.watchedMissing) throw new Error('relation "watched" does not exist');
				const people = new Map();
				for (const mark of MARKS) {
					const title = TITLES.find((row) => row.id === mark.title_id);
					if (!title) continue;
					const user = USERS.find((row) => row.id === mark.user_id);
					if (!user) continue;
					const one = people.get(mark.user_id) ?? { user_id: mark.user_id, name: user.name, watched: 0, movies: 0, shows: 0, last_watched_at: null };
					one.watched += 1;
					one.movies += title.kind === "movie" ? 1 : 0;
					one.shows += title.kind === "show" ? 1 : 0;
					if (!one.last_watched_at || mark.watched_at > one.last_watched_at) one.last_watched_at = mark.watched_at;
					people.set(mark.user_id, one);
				}
				return [...people.values()].sort((a, b) => (a.last_watched_at < b.last_watched_at ? 1 : -1));
			}

			throw new Error(`a statement this fake does not answer: ${text}`);
		},
	};
}

const refuse = (status, message) => new Response(JSON.stringify({ error: message }), { status, headers: { "content-type": "application/json" } });

/** Who is asking, read from headers so each test signs in as whom it likes. */
const guards = {
	userGuard: async (req) => (Number(req.headers.get("x-user") ?? 0) ? null : refuse(401, "sign in first")),
	ownerGuard: async (req) => {
		if (!Number(req.headers.get("x-user") ?? 0)) return refuse(401, "sign in first");
		return req.headers.get("x-role") === "owner" ? null : refuse(403, "only the owner may do that");
	},
};

function makeApp(db = makeDb()) {
	const router = new Router();
	registerActivityRoutes(router, db, guards);
	const app = (path, init = {}, who = { user: 7, role: "owner" }) => {
		const headers = new Headers(init.headers ?? {});
		if (who.user) headers.set("x-user", String(who.user));
		if (who.role) headers.set("x-role", who.role);
		return router.handle(new Request(`http://edge.test${path}`, { ...init, headers }));
	};
	return { app, db };
}

test("every one of these routes needs a signed-in person", async () => {
	const { app } = makeApp();
	const nobody = { user: 0 };
	const paths = ["/api/v1/activity", "/api/v1/events/1", "/api/v1/events?before=2026-10-05", "/api/v1/library/stats/check", "/api/v1/library/stats/watched"];
	for (const path of paths) {
		const method = path.startsWith("/api/v1/events?") ? "DELETE" : "GET";
		assert.equal((await app(path, { method }, nobody)).status, 401, path);
	}
	// The clean-up is the owner's, and a member is told so.
	assert.equal((await app("/api/v1/events?before=2026-10-05", { method: "DELETE" }, { user: 7, role: "member" })).status, 403);
	// Reading the history stays open to a member.
	assert.equal((await app("/api/v1/activity", {}, { user: 7, role: "member" })).status, 200);
});

test("the history filters by kind, actor and time, and names the kinds it holds", async () => {
	const { app } = makeApp();

	const one = await (await app("/api/v1/activity?kind=import_done")).json();
	assert.deepEqual(one.events.map((e) => e.id), [6, 4, 1]);
	assert.equal(one.total, 3);
	assert.deepEqual(one.kinds, ["auth.signed_in", "feed_checked", "import_done", "import_failed"]);
	assert.match(one.note, /data\.actor/);

	const row = one.events[0];
	assert.deepEqual(Object.keys(row).sort(), ["actor", "at", "id", "kind", "subject", "text"]);
	assert.equal(row.at, "2026-10-06T10:00:00.000Z");

	// `import_*` keeps every outcome of one step.
	const prefix = await (await app("/api/v1/activity?kind=import_*")).json();
	assert.deepEqual(prefix.events.map((e) => e.id), [6, 4, 2, 1]);
	assert.equal(prefix.total, 4);

	// An actor is the one the writer named, or the subject an event is about.
	const actor = await (await app("/api/v1/activity?actor=Ada")).json();
	assert.deepEqual(actor.events.map((e) => e.id), [6, 3]);
	assert.equal(actor.events[1].actor, "Ada");

	const since = await (await app("/api/v1/activity?since=2026-10-04")).json();
	assert.deepEqual(since.events.map((e) => e.id), [6, 5, 4]);

	const both = await (await app("/api/v1/activity?kind=import_done&actor=Dune")).json();
	assert.deepEqual(both.events.map((e) => e.id), [4]);
	assert.equal(both.total, 1);

	// A time the filter cannot read is refused rather than ignored.
	assert.equal((await app("/api/v1/activity?since=last-tuesday")).status, 400);
	assert.equal((await app("/api/v1/activity?offset=-1")).status, 400);
});

test("the history pages with limit and offset and counts the whole filter", async () => {
	const { app } = makeApp();

	const first = await (await app("/api/v1/activity?limit=2")).json();
	assert.deepEqual(first.events.map((e) => e.id), [6, 5]);
	assert.equal(first.total, 6);
	assert.equal(first.limit, 2);
	assert.equal(first.offset, 0);

	const second = await (await app("/api/v1/activity?limit=2&offset=2")).json();
	assert.deepEqual(second.events.map((e) => e.id), [4, 3]);
	assert.equal(second.total, 6);

	// A limit out of range reads as the usual page, the way the app's pages ask.
	const usual = await (await app("/api/v1/activity?limit=5000")).json();
	assert.equal(usual.limit, 50);
	assert.equal(usual.events.length, 6);
	assert.equal((await (await app("/api/v1/activity?limit=0")).json()).limit, 50);
});

test("one event reads in full, and a missing one says so", async () => {
	const { app } = makeApp();

	const found = await app("/api/v1/events/3");
	assert.equal(found.status, 200);
	assert.deepEqual((await found.json()).event, {
		id: 3,
		kind: "auth.signed_in",
		subject: "Ada",
		text: "Ada signed in",
		at: "2026-10-03T10:00:00.000Z",
		actor: "Ada",
	});

	assert.equal((await app("/api/v1/events/99")).status, 404);
	assert.deepEqual(await (await app("/api/v1/events/99")).json(), { error: "no event with that id" });
	assert.equal((await app("/api/v1/events/nonsense")).status, 400);
});

test("the clean-up drops only the events older than the time it is given", async () => {
	const { app, db } = makeApp();

	const gone = await app("/api/v1/events?before=2026-10-04", { method: "DELETE" });
	assert.equal(gone.status, 200);
	assert.deepEqual(await gone.json(), { ok: true, deleted: 3, before: "2026-10-04T00:00:00.000Z" });
	assert.deepEqual(db.events.map((row) => row.id), [4, 5, 6]);

	// No time, or one it cannot read, would drop too much, so both are refused.
	assert.equal((await app("/api/v1/events", { method: "DELETE" })).status, 400);
	assert.equal((await app("/api/v1/events?before=yesterday", { method: "DELETE" })).status, 400);
	assert.equal(db.events.length, 3);
});

test("the library figures count the files, their bytes, each step and the last import", async () => {
	const { app, db } = makeApp();

	const stats = await (await app("/api/v1/library/stats/check")).json();
	assert.equal(stats.files, 3);
	assert.equal(stats.bytes, 6600);
	assert.equal(stats.titles, 2);
	assert.deepEqual(stats.by_step, [
		{ step: "1080p", files: 2, bytes: 4100 },
		{ step: "2160p", files: 1, bytes: 2500 },
	]);
	assert.equal(stats.last_import_at, "2026-11-02T09:00:00.000Z");
	assert.match(stats.read_at, /^\d{4}-\d{2}-\d{2}T/);
	assert.match(stats.reason, /counts the files it imported/);

	// A Library with nothing imported answers with zeros, not with a guess.
	db.files.length = 0;
	const empty = await (await app("/api/v1/library/stats/check")).json();
	assert.equal(empty.files, 0);
	assert.equal(empty.bytes, 0);
	assert.equal(empty.titles, 0);
	assert.deepEqual(empty.by_step, []);
	assert.equal(empty.last_import_at, null);
});

test("watched counts the marks people made, and says so when the table is gone", async () => {
	const { app } = makeApp();

	const watched = await (await app("/api/v1/library/stats/watched")).json();
	assert.equal(watched.enabled, true);
	assert.equal(watched.total, 3);
	assert.deepEqual(
		watched.people.map((one) => [one.key, one.name, one.movies, one.shows, one.episodes, one.plays]),
		[
			["user:1", "Ada", 2, 0, 0, 2],
			["user:2", "Bo", 0, 1, 0, 1],
		],
	);
	assert.equal(watched.people[0].last_watched_at, "2026-11-05T20:00:00.000Z");
	assert.match(watched.reason, /media server/);

	const missing = makeApp(makeDb({ watchedMissing: true }));
	const off = await (await missing.app("/api/v1/library/stats/watched")).json();
	assert.equal(off.enabled, false);
	assert.deepEqual(off.people, []);
	assert.equal(off.total, 0);
	assert.match(off.reason, /watched/);
});
