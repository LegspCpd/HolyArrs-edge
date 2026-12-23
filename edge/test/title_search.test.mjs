import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { Router, stubDb, checkCard } from "../dist/lib.mjs";

// The title search routes are bundled on their own, so the test does not wait
// on the port's wiring in app.ts.
async function load() {
	const lib = await import("../dist/lib.mjs");
	if (typeof lib.registerTitleSearchRoutes === "function") return lib;
	const { build } = await import("esbuild");
	const entry = fileURLToPath(new URL("../src/titles/search_routes.ts", import.meta.url));
	const bundled = await build({ entryPoints: [entry], bundle: true, format: "esm", platform: "node", target: "node20", write: false, logLevel: "silent" });
	return import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString("base64")}`);
}

const { registerTitleSearchRoutes, searchReleases } = await load();

const fixture = (name) => readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), "utf8");
const nyaa = checkCard(JSON.parse(fixture("nyaa-card.json")));
const yts = checkCard(JSON.parse(fixture("yts-card.json")));

/** The two saved answers, served by the address each card asks. */
const answerFor = (url) => {
	const host = new URL(url).host;
	if (host === new URL(nyaa.addresses[0]).host) return new Response(fixture("nyaa-sample.xml"), { status: 200 });
	if (host === new URL(yts.addresses[0]).host) return new Response(fixture("yts-sample.json"), { status: 200 });
	return new Response("no", { status: 404 });
};

const TITLE = { id: 7, kind: "movie", name: "Frieren", year: 2023, imdb: "tt25539604", tmdb: "", tvdb: "" };
const DOWNLOADER = { id: 3, kind: "qbit", name: "Living room", url: "http://dl.test", username: "", password: "", category: "films" };

/** A store that answers the rows the routes ask for and keeps every call. */
function store({ title = TITLE, downloader = null, rules = [] } = {}) {
	return stubDb((sql) => {
		if (/from titles where id/.test(sql)) return title ? [title] : [];
		if (/from pick_rules/.test(sql)) return rules;
		if (/from downloaders where id/.test(sql)) return downloader ? [downloader] : [];
		if (/insert into downloads/.test(sql)) return [{ id: 11 }];
		return [];
	});
}

function registered(options = {}) {
	const router = new Router();
	registerTitleSearchRoutes(router, {
		db: options.db ?? store(),
		secret: "s",
		guard: options.guard ?? (async () => null),
		fetchImpl: options.fetchImpl ?? (async (url) => answerFor(url)),
		sleep: async () => {},
	});
	return router;
}

const post = (router, path, body) =>
	router.handle(
		new Request(`http://app.test${path}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body ?? {}),
		}),
	);

test("the search, the choose and the turn-down all need a signed-in owner", async () => {
	const router = registered({ guard: async () => new Response(JSON.stringify({ error: "sign in first" }), { status: 401 }) });
	assert.equal((await post(router, "/api/v1/titles/7/search", {})).status, 401);
	assert.equal((await post(router, "/api/v1/releases/choose", { title_id: 7, link: "magnet:?xt=x", downloader_id: 3 })).status, 401);
	assert.equal((await post(router, "/api/v1/releases/turn-down", { title_id: 7, link: "magnet:?xt=x" })).status, 401);
});

test("a search lists every release the cards offered, with its score or its refusal", async () => {
	const db = store();
	const response = await post(registered({ db }), "/api/v1/titles/7/search", { card_ids: ["nyaa", "yts"] });
	assert.equal(response.status, 200);
	const answer = await response.json();

	assert.ok(answer.releases.length > 10, "the releases came back");
	assert.equal(answer.considered, answer.releases.length, "every release was counted");
	assert.deepEqual(answer.reasons, [], "nothing went wrong");

	const passed = answer.releases.filter((release) => release.refused === "");
	assert.ok(passed.length > 0, "some releases pass the rules");
	assert.ok(passed.every((release) => release.step !== "" && release.score > 0), "a passing release has a step and a score");
	assert.ok(passed.every((release) => release.link.startsWith("magnet:") || release.link.startsWith("http")), "each one can be sent");
	assert.ok(
		answer.releases.some((release) => release.refused.includes("do not take")),
		"a release the rules refuse says so instead of a score",
	);
	assert.equal(answer.releases[0].refused, "", "the ones the rules take come first");
	assert.deepEqual(Object.keys(answer.releases[0]).sort(), ["card", "link", "refused", "score", "size", "step", "title"]);
	assert.ok(db.calls.every((call) => !/insert |update /.test(call.sql)), "a search sends nothing and writes nothing");
});

test("a search with no title, no card or nothing taken says why", async () => {
	const missing = await post(registered({ db: store({ title: null }) }), "/api/v1/titles/999/search", {});
	assert.equal(missing.status, 404);

	const unknownCard = await post(registered(), "/api/v1/titles/7/search", { card_ids: ["nope"] });
	assert.equal(unknownCard.status, 400);
	assert.match((await unknownCard.json()).error, /no site cards/);

	const strict = { preset: "Standard", is_preset: true, body: { ...(await import("../dist/lib.mjs")).goodEveryday() } };
	strict.body.steps = strict.body.steps.map((step) => ({ ...step, allowed: false }));
	const refused = await post(registered({ db: store({ rules: [strict] }) }), "/api/v1/titles/7/search", { card_ids: ["nyaa", "yts"] });
	assert.equal(refused.status, 200);
	const answer = await refused.json();
	assert.ok(answer.releases.length > 0, "the releases are still listed");
	assert.ok(answer.releases.every((release) => release.refused !== ""), "every one is refused");
	assert.ok(answer.reasons.includes("no release passed the rules"), "the answer says why nothing was picked");
});

test("a site that cannot be read does not stop the other cards", async () => {
	const response = await post(
		registered({ fetchImpl: async (url) => (new URL(url).host === new URL(yts.addresses[0]).host ? new Response("no", { status: 503 }) : answerFor(url)) }),
		"/api/v1/titles/7/search",
		{ card_ids: ["nyaa", "yts"] },
	);
	const answer = await response.json();
	assert.ok(answer.releases.length > 0, "the readable site still answered");
	assert.ok(answer.reasons.some((reason) => reason.includes("answered 503")), "the outage is reported");
});

test("choosing a release sends it to the downloader and keeps the row", async () => {
	const db = store({ downloader: DOWNLOADER });
	const sent = [];
	const fetchImpl = async (url, init = {}) => {
		const called = new URL(String(url));
		sent.push({ path: called.pathname, body: String(init.body ?? "") });
		if (called.pathname === "/api/v2/auth/login") return new Response("Ok.", { status: 200, headers: { "set-cookie": "SID=abc; path=/" } });
		if (called.pathname === "/api/v2/torrents/add") return new Response("Ok.", { status: 200 });
		return new Response("no", { status: 404 });
	};
	const response = await post(registered({ db, fetchImpl }), "/api/v1/releases/choose", {
		title_id: 7,
		link: "magnet:?xt=urn:btih:abc",
		downloader_id: 3,
		name: "Frieren 1080p",
	});
	assert.equal(response.status, 201);
	assert.deepEqual(await response.json(), { ok: true, downloader: { id: 3, kind: "qbit", name: "Living room" } });

	const add = sent.find((call) => call.path === "/api/v2/torrents/add");
	assert.ok(add, "the client was asked to add the release");
	assert.match(add.body, /urls=magnet%3A%3Fxt%3Durn%3Abtih%3Aabc/);
	assert.match(add.body, /category=films/);

	const row = db.calls.find((call) => /insert into downloads/.test(call.sql));
	assert.ok(row, "the download is recorded");
	assert.deepEqual(row.params, [3, "", "Frieren 1080p", "magnet:?xt=urn:btih:abc", "films", 0]);
});

test("choosing refuses a downloader or link it cannot use", async () => {
	const wrong = await post(registered({ db: store() }), "/api/v1/releases/choose", { title_id: 7, link: "magnet:?xt=x", downloader_id: 99 });
	assert.equal(wrong.status, 404);

	const unsafe = await post(registered({ db: store({ downloader: DOWNLOADER }) }), "/api/v1/releases/choose", { title_id: 7, link: "javascript:alert(1)", downloader_id: 3 });
	assert.equal(unsafe.status, 400);

	const unnamed = await post(registered({ db: store({ downloader: DOWNLOADER }) }), "/api/v1/releases/choose", { title_id: 7, link: "magnet:?xt=x" });
	assert.equal(unnamed.status, 400);
});

test("turning a release down writes it in the event log with the reason", async () => {
	const db = store();
	const response = await post(registered({ db }), "/api/v1/releases/turn-down", { title_id: 7, link: "magnet:?xt=x", reason: "wrong language" });
	assert.equal(response.status, 200);
	assert.deepEqual(await response.json(), { ok: true });

	const event = db.calls.find((call) => /insert into events/.test(call.sql));
	assert.ok(event, "the event is written");
	assert.equal(event.params[0], "release.turned_down");
	assert.equal(event.params[1], "Frieren", "the note names the title");
	assert.equal(event.params[2], "wrong language");
	assert.equal(JSON.parse(String(event.params[3])).title_id, 7);
	assert.equal(JSON.parse(String(event.params[3])).link, "magnet:?xt=x");

	const bare = await post(registered(), "/api/v1/releases/turn-down", { title_id: 7, link: "magnet:?xt=y" });
	assert.equal(bare.status, 200, "a reason is optional");
	const tooLong = await post(registered(), "/api/v1/releases/turn-down", { title_id: 7, link: "magnet:?xt=y", reason: "x".repeat(501) });
	assert.equal(tooLong.status, 400);
	const noLink = await post(registered(), "/api/v1/releases/turn-down", { title_id: 7 });
	assert.equal(noLink.status, 400);
});

test("the search lists a release's step and score without a downloader", async () => {
	const outcome = await searchReleases({ cards: [nyaa, yts], rules: (await import("../dist/lib.mjs")).goodEveryday(), query: { text: "frieren" }, fetchImpl: async (url) => answerFor(url), sleep: async () => {} });
	assert.equal(outcome.considered, outcome.releases.length);
	assert.ok(outcome.releases.some((release) => release.refused === "" && release.score > 0));
	assert.ok(outcome.releases.some((release) => release.refused !== "" && release.score === 0));
});
