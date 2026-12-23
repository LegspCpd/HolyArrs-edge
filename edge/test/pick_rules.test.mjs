import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { Router } from "../dist/lib.mjs";

// The Pick rules routes are bundled on their own so the test does not wait on
// the port's wiring in index.ts.
async function load() {
	const lib = await import("../dist/lib.mjs");
	if (typeof lib.registerPickRuleRoutes === "function") return lib;
	const { build } = await import("esbuild");
	const entry = fileURLToPath(new URL("../src/mediafiles/pick_rule_routes.ts", import.meta.url));
	const bundled = await build({ entryPoints: [entry], bundle: true, format: "esm", platform: "node", target: "node20", write: false, logLevel: "silent", absWorkingDir: fileURLToPath(new URL("..", import.meta.url)) });
	return import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString("base64")}`);
}

const { registerPickRuleRoutes, checkPickRules } = await load();

/** An in-memory pick_rules table, answering the statements the store writes. */
function memoryDb(seed = []) {
	const rows = seed.map((row) => ({ ...row }));
	let next = Math.max(0, ...rows.map((row) => Number(row.id))) + 1;
	const calls = [];
	const db = {
		calls,
		async query(sql, params = []) {
			calls.push({ sql, params });
			const one = sql.trim().toLowerCase();
			if (one.startsWith("select") && one.includes("from pick_rules")) {
				if (one.includes("lower(name)")) {
					const row = rows.find((one) => String(one.name).toLowerCase() === String(params[0]).toLowerCase());
					return row ? [{ ...row }] : [];
				}
				if (one.includes("where id = $1")) {
					const row = rows.find((one) => Number(one.id) === Number(params[0]));
					return row ? [{ ...row }] : [];
				}
				return rows
					.slice()
					.sort((a, b) => Number(a.id) - Number(b.id))
					.map((row) => ({ ...row }));
			}
			if (one.startsWith("insert into pick_rules")) {
				const row = {
					id: next++,
					name: params[0],
					kinds: JSON.parse(String(params[1])),
					preset: params[2],
					is_preset: false,
					revision: 1,
					body: JSON.parse(String(params[3])),
					title_id: null,
				};
				rows.push(row);
				return [{ ...row }];
			}
			if (one.startsWith("update pick_rules")) {
				const row = rows.find((one) => Number(one.id) === Number(params[0]));
				if (!row) return [];
				row.name = params[1];
				row.kinds = JSON.parse(String(params[2]));
				row.body = JSON.parse(String(params[3]));
				row.revision = Number(row.revision) + 1;
				return [{ ...row }];
			}
			if (one.startsWith("delete from pick_rules")) {
				const at = rows.findIndex((one) => Number(one.id) === Number(params[0]));
				if (at < 0) return [];
				const [gone] = rows.splice(at, 1);
				return [{ id: gone.id }];
			}
			return [];
		},
		async exec() {},
	};
	return db;
}

const ownerGuard = async (req) => (req.headers.get("x-owner") === "yes" ? null : new Response(JSON.stringify({ error: "sign in first" }), { status: 401 }));

function app(db) {
	const router = new Router();
	registerPickRuleRoutes(router, db, ownerGuard);
	return (path, init = {}) => {
		const headers = new Headers(init.headers ?? {});
		headers.set("x-owner", "yes");
		if (init.body) headers.set("content-type", "application/json");
		return router.handle(new Request(`http://edge.test${path}`, { ...init, headers }));
	};
}

const send = (call, path, method, body) => call(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

test("every Pick rules route wants a signed-in owner", async () => {
	const router = new Router();
	registerPickRuleRoutes(router, memoryDb(), async () => new Response(JSON.stringify({ error: "sign in first" }), { status: 401 }));
	for (const [method, path] of [
		["GET", "/api/v1/pick-rules"],
		["GET", "/api/v1/pick-rules/1"],
		["POST", "/api/v1/pick-rules"],
		["PUT", "/api/v1/pick-rules/1"],
		["DELETE", "/api/v1/pick-rules/1"],
		["GET", "/api/v1/own-traits"],
	]) {
		const response = await router.handle(new Request(`http://edge.test${path}`, { method, headers: { "content-type": "application/json" }, ...(method === "POST" || method === "PUT" ? { body: "{}" } : {}) }));
		assert.equal(response.status, 401, `${method} ${path} is refused`);
	}
});

test("the list holds the ready-made sets first, then the stored ones", async () => {
	const stored = {
		id: 40,
		name: "My quiet films",
		kinds: ["movie"],
		preset: "",
		is_preset: false,
		revision: 3,
		title_id: null,
		body: { steps: [{ quality: "1080p_web", allowed: true }], good_enough_at: "1080p_web", traits: [], must_have: [], never: [], min_points: 0, size_limits: {}, protocol: { prefer: "either" }, language: { wanted: [], original_ok: true }, order: "quality_then_points", upgrade_min_points: 0, proper_policy: { mode: "take_any" } },
	};
	const call = app(memoryDb([stored]));
	const body = await (await call("/api/v1/pick-rules")).json();
	assert.equal(body.pick_rules.length, 8);
	assert.deepEqual(body.pick_rules.slice(0, 7).map((one) => one.name), ["Standard", "Lite", "Best", "4K", "Lossless first", "Lossy 320 or V0", "Any music"]);
	assert.deepEqual(body.pick_rules.slice(0, 7).map((one) => one.id), [-1, -2, -3, -4, -5, -6, -7]);
	assert.ok(body.pick_rules.slice(0, 7).every((one) => one.preset));
	assert.equal(body.pick_rules[0].stops_at, "1080p_web");
	assert.deepEqual(body.pick_rules[0].allowed.slice(0, 2), ["720p_tv", "720p_web"]);
	assert.equal(body.pick_rules[7].name, "My quiet films");
	assert.equal(body.pick_rules[7].preset, false);
	assert.equal(body.in_use_known, false);

	const boss = await (await call("/api/v1/pick-rules/-4")).json();
	assert.equal(boss.name, "4K");
	assert.deepEqual(boss.kinds, ["movie", "show"]);
	assert.ok(boss.body.steps.length > 0);
});

test("a ready-made set is copied by name, and an unknown one is refused", async () => {
	const db = memoryDb();
	const call = app(db);
	const refused = await send(call, "/api/v1/pick-rules", "POST", { preset: "Standard-ish" });
	assert.equal(refused.status, 400);
	const problem = await refused.json();
	assert.equal(problem.field, "preset");
	assert.match(problem.error, /no ready-made set/);

	const made = await send(call, "/api/v1/pick-rules", "POST", { preset: "Lite", name: "Lite for the small TV" });
	assert.equal(made.status, 201);
	const created = await made.json();
	assert.equal(created.id, 1);
	assert.equal(created.name, "Lite for the small TV");
	assert.deepEqual(created.kinds, ["movie", "show"]);
	assert.equal(created.preset, false);
	assert.equal(created.revision, 1);
	assert.deepEqual(created.allowed, ["720p_tv", "720p_web", "720p_bluray", "1080p_tv", "1080p_web"]);
	assert.equal(created.body.good_enough_at, "1080p_web");
	assert.deepEqual(db.calls.at(-1).params.slice(0, 3), ["Lite for the small TV", '["movie","show"]', "Lite"]);
});

test("custom rules are created, read back, changed and removed", async () => {
	const db = memoryDb();
	const call = app(db);
	const made = await send(call, "/api/v1/pick-rules", "POST", {
		name: "Quiet films",
		kinds: ["movie"],
		body: {
			steps: [
				{ quality: "1080p_web", allowed: true },
				{ quality: "2160p_web", allowed: true },
			],
			good_enough_at: "1080p_web",
			traits: [{ trait: "hevc", points: 10 }],
			must_have: [],
			never: ["cam"],
			min_points: 0,
			size_limits: { "*": { min: 0, max: 6442450944, per_minute: true } },
			protocol: { prefer: "either", wait_minutes_torrent: 0, wait_minutes_usenet: 0, skip_wait_at_good_enough: false },
			language: { wanted: ["en"], original_ok: true },
			order: "quality_then_points",
			upgrade_min_points: 10,
			proper_policy: { mode: "take_any" },
		},
	});
	assert.equal(made.status, 201);
	const created = await made.json();

	const read = await call(`/api/v1/pick-rules/${created.id}`);
	assert.equal(read.status, 200);
	const one = await read.json();
	assert.equal(one.name, "Quiet films");
	assert.deepEqual(one.allowed, ["1080p_web", "2160p_web"]);
	assert.deepEqual(one.body.traits, [{ trait: "hevc", points: 10 }]);

	const changed = await send(call, `/api/v1/pick-rules/${created.id}`, "PUT", { name: "Very quiet films", body: { ...one.body, good_enough_at: "2160p_web" } });
	assert.equal(changed.status, 200);
	const edited = await changed.json();
	assert.equal(edited.name, "Very quiet films");
	assert.equal(edited.revision, 2);
	assert.equal(edited.stops_at, "2160p_web");
	assert.deepEqual(edited.kinds, ["movie"]);

	const gone = await call(`/api/v1/pick-rules/${created.id}`, { method: "DELETE" });
	assert.equal(gone.status, 204);
	assert.equal((await call(`/api/v1/pick-rules/${created.id}`)).status, 404);
	assert.equal((await send(call, `/api/v1/pick-rules/${created.id}`, "PUT", { name: "x" })).status, 404);
});

test("ready-made sets keep their name and cannot be removed", async () => {
	const call = app(memoryDb());
	const put = await send(call, "/api/v1/pick-rules/-1", "PUT", { name: "Something else" });
	assert.equal(put.status, 409);
	const del = await call("/api/v1/pick-rules/-1", { method: "DELETE" });
	assert.equal(del.status, 409);
	assert.equal((await call("/api/v1/pick-rules/-99")).status, 404);
});

test("a body the rules cannot pick with is refused, field and all", async () => {
	const call = app(memoryDb());
	const bad = await send(call, "/api/v1/pick-rules", "POST", { name: "Broken", kinds: ["movie"], body: { steps: [{ quality: "2160p_dvd", allowed: true }], good_enough_at: "2160p_dvd" } });
	assert.equal(bad.status, 400);
	const problem = await bad.json();
	assert.equal(problem.field, "body.steps");

	const music = await send(call, "/api/v1/pick-rules", "POST", { name: "Mixed", kinds: ["movie", "music"], body: { steps: [] } });
	assert.equal(music.status, 400);
	assert.equal((await music.json()).field, "kinds");

	const noName = await send(call, "/api/v1/pick-rules", "POST", { kinds: ["movie"], body: { steps: [{ quality: "1080p_web", allowed: true }], good_enough_at: "1080p_web" } });
	assert.equal(noName.status, 400);
	assert.equal((await noName.json()).field, "name");

	assert.equal(checkPickRules("Fine", ["music"], { steps: [{ quality: "lossless", allowed: true }], good_enough_at: "lossless", traits: [], must_have: [], never: [], min_points: 0, size_limits: {}, protocol: { prefer: "either", wait_minutes_torrent: 0, wait_minutes_usenet: 0, skip_wait_at_good_enough: false }, language: { wanted: [], original_ok: true }, order: "quality_then_points", upgrade_min_points: 0, proper_policy: { mode: "take_any" } }), null);
	// A video set cannot name a music step, and the other way round.
	assert.equal(checkPickRules("Wrong ladder", ["movie"], { steps: [{ quality: "lossless", allowed: true }], good_enough_at: "lossless", traits: [], must_have: [], never: [], min_points: 0, size_limits: {}, protocol: { prefer: "either", wait_minutes_torrent: 0, wait_minutes_usenet: 0, skip_wait_at_good_enough: false }, language: { wanted: [], original_ok: true }, order: "quality_then_points", upgrade_min_points: 0, proper_policy: { mode: "take_any" } }).field, "body.steps");
});

test("two sets cannot share a name", async () => {
	const call = app(memoryDb([{ id: 3, name: "Quiet films", kinds: [], preset: "", is_preset: false, revision: 1, title_id: null, body: {} }]));
	const clash = await send(call, "/api/v1/pick-rules", "POST", { preset: "Lite", name: "quiet FILMS" });
	assert.equal(clash.status, 409);
	assert.equal((await clash.json()).field, "name");
});

test("own traits name what the ready-made sets score, with the steps they can pick", async () => {
	const call = app(memoryDb());
	const body = await (await call("/api/v1/own-traits")).json();
	assert.deepEqual(body.own_traits, []);
	assert.match(body.reason, /no traits of your own/);
	const hevc = body.traits.find((one) => one.trait === "hevc");
	assert.equal(hevc.kind, "video");
	assert.ok(hevc.presets.includes("Standard"));
	const cd = body.traits.find((one) => one.trait === "cd_source");
	assert.equal(cd.kind, "music");
	assert.deepEqual(cd.presets, ["Lossless first", "Lossy 320 or V0", "Any music"]);
	assert.equal(body.traits.some((one) => one.trait === "sample"), false);
	assert.equal(body.steps.length, 19);
	assert.deepEqual(body.steps[0], { step: "cam", word: "Filmed in a cinema", ladder: "video" });
	assert.deepEqual(body.steps.at(-1), { step: "lossless_hires", word: "Lossless hi-res", ladder: "music" });
});
