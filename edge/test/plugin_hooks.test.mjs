import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { pathToFileURL, fileURLToPath } from "node:url";

import { Router, stubDb } from "../dist/lib.mjs";

// The hook bridge is tested on its own router, the way the plugin routes are,
// so a test needs no app wiring and no database. esbuild makes the same
// bundle the build does, one module at a time.
const routes = await (async () => {
	const outfile = fileURLToPath(new URL("../dist/plugin_hooks.mjs", import.meta.url));
	await build({
		entryPoints: [fileURLToPath(new URL("../src/plugins/hooks.ts", import.meta.url))],
		outfile,
		bundle: true,
		format: "esm",
		platform: "node",
		target: "node20",
		logLevel: "warning",
	});
	return import(pathToFileURL(outfile).href);
})();

/** The `plugin_hooks` and `plugin_jobs` tables, as the store queries them. */
function makeDb() {
	const tokens = new Map();
	const jobs = new Map();
	let nextId = 1;
	const copy = (row) => ({ ...row, payload: structuredClone(row.payload), answered: structuredClone(row.answered) });
	const one = (row) => (row ? [copy(row)] : []);
	const db = stubDb((sql, params) => {
		const text = sql.replace(/\s+/g, " ").trim();
		if (text.startsWith("insert into plugin_hooks")) {
			const row = { plugin_id: params[0], hook: params[1], token: params[2], created_at: new Date().toISOString(), last_seen_at: null };
			tokens.set(`${row.plugin_id}:${row.hook}`, row);
			return [{ created_at: row.created_at }];
		}
		if (text.startsWith("select plugin_id, token from plugin_hooks")) {
			return [...tokens.values()].filter((row) => row.hook === params[0]).map((row) => ({ plugin_id: row.plugin_id, token: row.token }));
		}
		if (text.startsWith("update plugin_hooks set last_seen_at")) {
			const row = tokens.get(`${params[0]}:${params[1]}`);
			if (row) row.last_seen_at = new Date().toISOString();
			return [];
		}
		if (text.startsWith("insert into plugin_jobs")) {
			const row = { id: nextId++, plugin_id: params[1], hook: params[0], payload: JSON.parse(String(params[2])), state: "pending", claimed_at: null, answered: null, created_at: new Date().toISOString() };
			jobs.set(row.id, row);
			return one(row);
		}
		if (text.startsWith("update plugin_jobs set state = 'claimed'")) {
			const [hook, pluginId, token] = params;
			for (const row of [...jobs.values()].sort((a, b) => a.id - b.id)) {
				if (row.hook !== hook) continue;
				const stale = row.state === "claimed" && Date.now() - Date.parse(row.claimed_at) > 90_000;
				const open = row.state === "pending" && (row.plugin_id === "" || row.plugin_id === pluginId);
				if (!stale && !open) continue;
				row.state = "claimed";
				row.claimed_at = new Date().toISOString();
				row.plugin_id = pluginId;
				row.token = token;
				return one(row);
			}
			return [];
		}
		if (text.startsWith("update plugin_jobs set state = $1, answered")) {
			const [state, answered, id, hook, pluginId] = params;
			const row = jobs.get(Number(id));
			if (!row || row.hook !== hook || row.plugin_id !== pluginId || row.state !== "claimed") return [];
			row.state = state;
			row.answered = JSON.parse(String(answered));
			return [{ id: row.id }];
		}
		if (text.startsWith("select id, plugin_id, hook, payload, state, claimed_at, answered, created_at from plugin_jobs")) {
			const many = [...jobs.values()].filter((row) => row.hook === params[0]);
			const filtered = text.includes("and state = $2") ? many.filter((row) => row.state === params[1]) : many;
			const limit = Number(text.includes("and state = $2") ? params[2] : params[1]);
			return filtered
				.sort((a, b) => b.id - a.id)
				.slice(0, limit)
				.map(copy);
		}
		return [];
	});
	return { db, tokens, jobs };
}

const guard = async (req) =>
	req.headers.get("cookie") === "holyarrs_session=owner"
		? null
		: new Response(JSON.stringify({ error: "sign in first" }), { status: 401, headers: { "content-type": "application/json" } });

function makeApp(db, { signIn = true } = {}) {
	const stopped = [];
	const pluginGuard = async (req) => {
		const note = req.headers.get("x-test-stop");
		if (note) stopped.push(note);
		return null;
	};
	const router = new Router();
	routes.registerPluginHookRoutes(router, db, guard, pluginGuard);
	const app = (path, init = {}) => {
		const headers = new Headers(init.headers ?? {});
		if (init.body !== undefined) headers.set("content-type", "application/json");
		if (signIn) headers.set("cookie", "holyarrs_session=owner");
		return router.handle(new Request(`http://edge.test${path}`, { ...init, headers }));
	};
	return { app, stopped };
}

const askToken = (app, plugin, body) => app(`/api/v1/plugins/${plugin}/tokens`, { method: "POST", body: JSON.stringify(body) });

const issue = async (app, plugin, body) => {
	const response = await askToken(app, plugin, body);
	assert.equal(response.status, 200);
	return response.json();
};

const enqueue = (app, hook, body) => app(`/api/v1/plugin-hooks/${hook}/enqueue`, { method: "POST", body: JSON.stringify(body) });

const poll = (app, hook, token, wait = 0) =>
	app(`/api/v1/plugin-hooks/${hook}?wait=${wait}`, { headers: { authorization: `Bearer ${token}` } });

const answer = (app, hook, id, token, body) =>
	app(`/api/v1/plugin-hooks/${hook}/${id}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) });

test("a visit with no session is refused", async () => {
	const { db } = makeDb();
	const { app } = makeApp(db, { signIn: false });
	assert.equal((await app("/api/v1/plugins/discord/tokens", { method: "POST", body: "{}" })).status, 401);
	assert.equal((await enqueue(app, "botcheck", { payload: {} })).status, 401);
	assert.equal((await app("/api/v1/plugin-hooks/botcheck/jobs")).status, 401);
});

test("a token is issued for one plugin and hook, and issuing again ends the old one", async () => {
	const { db, tokens } = makeDb();
	const { app } = makeApp(db);
	const made = await issue(app, "discord", { hook: "botcheck" });
	assert.equal(made.plugin_id, "discord");
	assert.equal(made.hook, "botcheck");
	assert.match(made.token, /^[A-Za-z0-9_-]{43}$/);
	assert.equal(tokens.get("discord:botcheck").token, made.token);

	const several = await issue(app, "discord", { hooks: ["botcheck", "subtitles"] });
	assert.deepEqual(several.tokens.map((one) => one.hook), ["botcheck", "subtitles"]);
	assert.notEqual(several.tokens[0].token, made.token);

	assert.equal((await askToken(app, "Not A Plugin", { hook: "botcheck" })).status, 400);
	assert.equal((await askToken(app, "discord", {})).status, 400);
	assert.equal((await askToken(app, "discord", { hook: "Bot Check" })).status, 400);
});

test("the owner queues a job, the plugin takes it, answers it, and the owner reads the answer", async () => {
	const { db, jobs } = makeDb();
	const { app } = makeApp(db);
	const { token } = await issue(app, "discord", { hook: "botcheck" });

	const queued = await enqueue(app, "botcheck", { payload: { url: "https://example.test/challenge", op: "solve" } });
	assert.equal(queued.status, 201);
	const job = await queued.json();
	assert.equal(job.state, "pending");
	assert.deepEqual(job.payload, { url: "https://example.test/challenge", op: "solve" });

	const taken = await poll(app, "botcheck", token);
	assert.equal(taken.status, 200);
	const claimed = await taken.json();
	assert.equal(claimed.id, job.id);
	assert.equal(claimed.state, "claimed");
	assert.equal(claimed.plugin_id, "discord");
	assert.deepEqual(claimed.payload, job.payload);

	// Nothing else is waiting, so a poll with no wait answers 204 at once.
	const empty = await poll(app, "botcheck", token);
	assert.equal(empty.status, 204);
	assert.equal(await empty.text(), "");

	const sent = await answer(app, "botcheck", job.id, token, { data: { cookie: "passed=1" } });
	assert.equal(sent.status, 200);
	assert.deepEqual(await sent.json(), { ok: true, id: job.id, state: "answered" });
	assert.deepEqual(jobs.get(job.id).answered, { data: { cookie: "passed=1" } });

	const listed = await app("/api/v1/plugin-hooks/botcheck/jobs");
	assert.equal(listed.status, 200);
	const body = await listed.json();
	assert.equal(body.count, 1);
	assert.equal(body.jobs[0].state, "answered");
	assert.deepEqual(body.jobs[0].answered, { data: { cookie: "passed=1" } });

	// An answer that comes too late is refused, and a second answer is too late.
	assert.equal((await answer(app, "botcheck", job.id, token, { data: {} })).status, 404);
	assert.equal((await answer(app, "botcheck", 999, token, { data: {} })).status, 404);
});

test("a plugin that cannot pass the check sends an error, and the job is marked failed", async () => {
	const { db, jobs } = makeDb();
	const { app } = makeApp(db);
	const { token } = await issue(app, "discord", { hook: "botcheck" });
	const job = await (await enqueue(app, "botcheck", { payload: {} })).json();
	assert.equal((await poll(app, "botcheck", token)).status, 200);
	const sent = await answer(app, "botcheck", job.id, token, { error: "the challenge would not load" });
	assert.equal(sent.status, 200);
	assert.equal((await sent.json()).state, "failed");
	assert.deepEqual(jobs.get(job.id).answered, { error: "the challenge would not load" });
});

test("a missing token is 401 and a token for another hook is 403", async () => {
	const { db } = makeDb();
	const { app } = makeApp(db);
	const bot = await issue(app, "discord", { hook: "botcheck" });
	await issue(app, "subtitles", { hook: "subtitles" });
	const job = await (await enqueue(app, "botcheck", { payload: {} })).json();

	const bare = await app("/api/v1/plugin-hooks/botcheck?wait=0");
	assert.equal(bare.status, 401);
	assert.equal(bare.headers.get("www-authenticate"), "Bearer");

	const wrong = await poll(app, "botcheck", "not-a-token-at-all-but-the-right-length-aaaa");
	assert.equal(wrong.status, 403);
	assert.match((await wrong.json()).error, /not a token for the botcheck hook/);

	// A token issued for another hook does not open this one.
	const elsewhere = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
	assert.equal((await poll(app, "botcheck", elsewhere)).status, 403);
	assert.equal((await poll(app, "subtitles", bot.token)).status, 403);
	assert.equal((await answer(app, "botcheck", job.id, elsewhere, { data: {} })).status, 403);

	// The right token still works after the refusals, and the job was never taken.
	const taken = await poll(app, "botcheck", bot.token);
	assert.equal(taken.status, 200);
	assert.equal((await taken.json()).id, job.id);
});

test("a job aimed at one plugin is left for it", async () => {
	const { db } = makeDb();
	const { app } = makeApp(db);
	const discord = await issue(app, "discord", { hook: "botcheck" });
	const other = await issue(app, "other-bot", { hook: "botcheck" });
	const job = await (await enqueue(app, "botcheck", { plugin_id: "discord", payload: { n: 1 } })).json();
	assert.equal(job.plugin_id, "discord");

	assert.equal((await poll(app, "botcheck", other.token)).status, 204);
	const taken = await poll(app, "botcheck", discord.token);
	assert.equal(taken.status, 200);
	assert.equal((await taken.json()).id, job.id);

	// The other plugin holds nothing, so its answer is refused.
	assert.equal((await answer(app, "botcheck", job.id, other.token, { data: {} })).status, 404);
});

test("a poll waits for work and answers as soon as the owner queues it", async () => {
	const { db } = makeDb();
	const { app } = makeApp(db);
	const { token } = await issue(app, "discord", { hook: "botcheck" });

	const waiting = poll(app, "botcheck", token, 5);
	setTimeout(() => void enqueue(app, "botcheck", { payload: { late: true } }), 100);
	const response = await waiting;
	assert.equal(response.status, 200);
	assert.deepEqual((await response.json()).payload, { late: true });
	assert.equal((await poll(app, "botcheck", token, 0)).status, 204);
});

test("the owner can list one state of a hook, and unsafe names are refused", async () => {
	const { db } = makeDb();
	const { app } = makeApp(db);
	const { token } = await issue(app, "discord", { hook: "botcheck" });
	await enqueue(app, "botcheck", { payload: { n: 1 } });
	await enqueue(app, "botcheck", { payload: { n: 2 } });
	await poll(app, "botcheck", token);

	const waitingOnly = await (await app("/api/v1/plugin-hooks/botcheck/jobs?state=pending")).json();
	assert.equal(waitingOnly.count, 1);
	assert.deepEqual(waitingOnly.jobs[0].payload, { n: 2 });
	const one = await (await app("/api/v1/plugin-hooks/botcheck/jobs?limit=1")).json();
	assert.equal(one.count, 1);

	assert.equal((await app("/api/v1/plugin-hooks/botcheck/jobs?state=sleeping")).status, 400);
	assert.equal((await enqueue(app, "Bot-Check", { payload: {} })).status, 400);
	assert.equal((await enqueue(app, "botcheck", { plugin_id: "Not An Id" })).status, 400);
	assert.equal((await answer(app, "botcheck", "abc", token, { data: {} })).status, 400);
	assert.equal((await answer(app, "botcheck", 1, token, {})).status, 400);
});

test("the plugin guard runs before the token is checked", async () => {
	const { db } = makeDb();
	const { app, stopped } = makeApp(db);
	await app("/api/v1/plugin-hooks/botcheck?wait=0", { headers: { "x-test-stop": "botcheck" } });
	assert.deepEqual(stopped, ["botcheck"]);
});
