import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Router, stubDb } from "../dist/lib.mjs";

// The health routes are tested on their own router rather than through
// createApp, so the test does not depend on the app's wiring. esbuild makes the
// same bundle the build does, one module at a time.
const routes = await (async () => {
	const outfile = fileURLToPath(new URL("../dist/health.mjs", import.meta.url));
	await build({
		entryPoints: [fileURLToPath(new URL("../src/health/routes.ts", import.meta.url))],
		outfile,
		bundle: true,
		format: "esm",
		platform: "node",
		target: "node20",
		logLevel: "warning",
	});
	return import(pathToFileURL(outfile).href);
})();

const COOKIE = { cookie: "holyarrs_session=owner" };

const guard = async (req) => (req.headers.get("cookie") === COOKIE.cookie ? null : new Response(JSON.stringify({ error: "sign in first" }), { status: 401, headers: { "content-type": "application/json" } }));

const EVENTS = [
	{
		id: 2,
		kind: "backup",
		subject: "Scheduled backup",
		text: "the backup ran after a token=abc123 was renewed",
		data: { token: "abc123", user: "owner" },
		created_at: "2026-12-20T10:00:00Z",
	},
	{ id: 1, kind: "download_failed", subject: "Arrival", text: "the download failed", data: { downloader: "SABnzbd" }, created_at: "2026-12-19T09:00:00Z" },
];

/** The tables the checks and the support bundle query, answered by hand. */
function makeDb({ events = EVENTS, tables = ["users", "events"], fail = null } = {}) {
	return stubDb((sql, params) => {
		if (fail && sql.includes(fail)) throw new Error("connection refused");
		const text = sql.replace(/\s+/g, " ").trim();
		if (text === "select 1 as ok") return [{ ok: 1 }];
		if (text.startsWith("select count(*)::int as tables")) return [{ tables: 9 }];
		if (text.startsWith("select count(*)::int as installed")) return [{ installed: 2 }];
		if (text.startsWith("select table_schema, table_name")) return tables.map((table) => ({ table_schema: "public", table_name: table }));
		if (/^select count\(\*\)::int as rows from/.test(text)) return [{ rows: text.includes('"events"') ? 12 : 3 }];
		if (text.startsWith("select id, kind, subject, text, data, created_at from events")) return events.slice(0, Number(params[0] ?? 50));
		if (text.startsWith("select group_name, key from settings")) {
			return [
				{ group_name: "this_app", key: "health_flap_guard" },
				{ group_name: "integrations", key: "discord_token" },
			];
		}
		if (text.startsWith("select value from settings")) return [];
		return [];
	});
}

function makeStorage(overrides = {}) {
	return {
		kind: "openlist",
		root: "holyarrs",
		async list() {
			return [];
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
		...overrides,
	};
}

/** A fetch that counts the metadata server's readiness calls. */
function makeFetch(status = 200) {
	const calls = [];
	const fetchImpl = async (url) => {
		calls.push(String(url));
		return new Response("{}", { status, headers: { "content-type": "application/json" } });
	};
	return { calls, fetchImpl };
}

function makeApp({ db = makeDb(), storage, fetchImpl, now } = {}) {
	const router = new Router();
	routes.registerHealthRoutes(router, {
		db,
		storage,
		guard,
		metadata: "https://metadata.example",
		version: "0.0.0-test",
		fetchImpl,
		now,
	});
	return async (path, init = {}) => {
		const headers = new Headers(init.headers ?? {});
		if (!headers.has("cookie")) headers.set("cookie", COOKIE.cookie);
		return router.handle(new Request(`http://edge.local${path}`, { ...init, headers }));
	};
}

test("every health route needs a sign-in", async () => {
	const app = makeApp();
	for (const [method, path] of [
		["GET", "/api/v1/health/checks"],
		["POST", "/api/v1/health/checks/run"],
		["GET", "/api/v1/health/states"],
		["GET", "/api/v1/health/disks"],
		["GET", "/api/v1/health/support"],
	]) {
		const response = await app(path, { method, headers: { cookie: "" } });
		assert.equal(response.status, 401, `${method} ${path}`);
	}
});

test("the checks come back as one entry per thing, worst first", async () => {
	const app = makeApp({ storage: makeStorage(), fetchImpl: makeFetch().fetchImpl });
	const response = await app("/api/v1/health/checks");
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.equal(body.worst, "ok");
	assert.deepEqual(
		body.checks.map((check) => check.kind).sort(),
		["database", "disk", "metadata", "plugins", "store"],
	);
	for (const check of body.checks) {
		assert.equal(typeof check.name, "string");
		assert.ok(["ok", "warning", "error"].includes(check.state), check.kind);
		assert.equal(typeof check.detail, "string");
	}
	assert.equal(body.cached, false);

	const states = await (await app("/api/v1/health/states")).json();
	assert.equal(states.safe_mode, false);
	assert.deepEqual(states.states, []);
	assert.equal(states.checks.length, 5);
});

test("a store that is not configured is a warning, and disks stay empty", async () => {
	const app = makeApp({ fetchImpl: makeFetch().fetchImpl });
	const body = await (await app("/api/v1/health/checks")).json();
	const store = body.checks.find((check) => check.kind === "store");
	assert.equal(store.state, "warning");
	assert.match(store.detail, /No store is configured/);
	assert.equal(body.worst, "warning");
	const disks = await (await app("/api/v1/health/disks")).json();
	assert.deepEqual(disks, { disks: [] });
});

test("a configured store draws one disk with free space unknown, and a store that fails is an error", async () => {
	const app = makeApp({ storage: makeStorage(), fetchImpl: makeFetch().fetchImpl });
	const disks = await (await app("/api/v1/health/disks")).json();
	assert.deepEqual(disks.disks, [{ name: "HolyArrs store", path: "/holyarrs", kind: "openlist", free: null, total: null }]);

	const broken = makeStorage({
		async stat() {
			throw new Error("OpenList answered 502");
		},
		async list() {
			throw new Error("OpenList answered 502");
		},
	});
	const failed = await (await makeApp({ storage: broken, fetchImpl: makeFetch().fetchImpl })("/api/v1/health/checks")).json();
	assert.equal(failed.worst, "error");
	assert.equal(failed.checks[0].kind, "store");
	assert.match(failed.checks[0].detail, /did not answer/);
});

test("the support bundle names things without carrying anything secret", async () => {
	const app = makeApp({ storage: makeStorage(), fetchImpl: makeFetch().fetchImpl });
	const response = await app("/api/v1/health/support");
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.equal(body.version, "0.0.0-test");
	assert.deepEqual(body.store, { kind: "openlist", root: "holyarrs" });
	assert.deepEqual(body.tables, [
		{ table: "public.users", rows: 3 },
		{ table: "public.events", rows: 12 },
	]);
	assert.equal(body.events.length, 2);
	assert.equal(body.events[0].kind, "backup");
	assert.deepEqual(body.settings.map((row) => row.group), ["this_app", "integrations"]);
	assert.equal(body.settings[1].key, "discord_[hidden]");

	const text = JSON.stringify(body);
	assert.doesNotMatch(text, /password|token|secret/i);
	// The value under a secret-like key is gone, while the rest of the row stays.
	assert.equal(body.events[0].data.user, "owner");
	assert.equal(body.events[0].data.token, undefined);
});

test("one run of the checks is reused for a minute, and a forced run asks again", async () => {
	let clock = 1_000_000;
	const { calls, fetchImpl } = makeFetch();
	const app = makeApp({ storage: makeStorage(), fetchImpl, now: () => clock });

	const first = await (await app("/api/v1/health/checks")).json();
	assert.equal(first.cached, false);
	assert.equal(calls.length, 1);

	clock += 30_000;
	const second = await (await app("/api/v1/health/checks")).json();
	assert.equal(second.cached, true);
	assert.equal(calls.length, 1, "the second read within a minute must not call the metadata server");
	assert.equal(second.checked_at, first.checked_at);

	const forced = await (await app("/api/v1/health/checks/run", { method: "POST" })).json();
	assert.equal(forced.cached, false);
	assert.equal(calls.length, 2, "a forced run asks the metadata server again");

	const states = await (await app("/api/v1/health/states")).json();
	assert.equal(states.cached, true);
	assert.equal(calls.length, 2);

	clock += 61_000;
	const stale = await (await app("/api/v1/health/checks")).json();
	assert.equal(stale.cached, false);
	assert.equal(calls.length, 3, "a run older than a minute is made again");
});

test("a busy metadata server counts as up, and a failing one is a warning", async () => {
	const busy = makeApp({
		fetchImpl: async () => new Response("{}", { status: 503, headers: { "retry-after": "30" } }),
	});
	const up = await (await busy("/api/v1/health/checks")).json();
	const metadata = up.checks.find((check) => check.kind === "metadata");
	assert.equal(metadata.state, "ok");
	assert.match(metadata.detail, /busy/);

	const down = makeApp({ fetchImpl: makeFetch(500).fetchImpl });
	const warned = (await (await down("/api/v1/health/checks")).json()).checks.find((check) => check.kind === "metadata");
	assert.equal(warned.state, "warning");
	assert.match(warned.detail, /answered 500/);
});

test("a database that does not answer is an error, not a silent pass", async () => {
	const app = makeApp({ db: makeDb({ fail: "select 1 as ok" }), fetchImpl: makeFetch().fetchImpl });
	const body = await (await app("/api/v1/health/checks")).json();
	assert.equal(body.worst, "error");
	assert.equal(body.checks[0].kind, "database");
	assert.match(body.checks[0].detail, /did not answer: connection refused/);
});
