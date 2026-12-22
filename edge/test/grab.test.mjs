import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { grab, checkCard, goodEveryday, allowedSteps, createApp, stubDb } from "../dist/lib.mjs";

const fixture = (name) => readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), "utf8");
const json = (name) => JSON.parse(fixture(name));

const nyaa = checkCard(json("nyaa-card.json"));
const yts = checkCard(json("yts-card.json"));

/** The two saved answers, served by the address the card asks. */
const answerFor = (url) => {
	const host = new URL(url).host;
	if (host === new URL(nyaa.addresses[0]).host) return new Response(fixture("nyaa-sample.xml"), { status: 200 });
	if (host === new URL(yts.addresses[0]).host) return new Response(fixture("yts-sample.json"), { status: 200 });
	return new Response("no", { status: 404 });
};

test("a grab searches the cards, lets the rules choose, and sends one release", async () => {
	const sent = [];
	const outcome = await grab({
		cards: [nyaa, yts],
		rules: goodEveryday(),
		query: { text: "frieren", kind: "movie" },
		sleep: async () => {},
		fetchImpl: async (url) => answerFor(url),
		add: async (choice) => sent.push(choice),
	});

	assert.ok(outcome.grabbed, "something was grabbed");
	assert.equal(sent.length, 1, "exactly one release is sent");
	assert.equal(sent[0].link, outcome.grabbed.link);
	assert.ok(allowedSteps(goodEveryday()).includes(outcome.grabbed.step), `step ${outcome.grabbed.step} is allowed`);
	assert.ok(outcome.considered.length > 10, "the other releases were looked at");
	assert.ok(
		outcome.considered.some((entry) => entry.refused.includes("do not take")),
		"a 2160p release was refused rather than grabbed",
	);
	assert.ok(
		outcome.considered.some((entry) => entry.refused === ""),
		"releases that passed are recorded too",
	);
});

test("a grab that finds nothing says why, and sends nothing", async () => {
	const strict = goodEveryday();
	strict.steps = strict.steps.map((step) => ({ ...step, allowed: false }));
	const sent = [];
	const outcome = await grab({
		cards: [nyaa],
		rules: strict,
		query: { text: "frieren" },
		sleep: async () => {},
		fetchImpl: async (url) => answerFor(url),
		add: async (choice) => sent.push(choice),
	});
	assert.equal(outcome.grabbed, null);
	assert.equal(sent.length, 0);
	assert.ok(outcome.reasons.length > 0);
});

test("a card that cannot be read does not stop the others", async () => {
	const outcome = await grab({
		cards: [yts, nyaa],
		rules: goodEveryday(),
		query: { text: "frieren" },
		sleep: async () => {},
		fetchImpl: async (url) => (new URL(url).host === new URL(yts.addresses[0]).host ? new Response("no", { status: 503 }) : answerFor(url)),
		add: async () => {},
	});
	assert.ok(outcome.grabbed, "the readable site still gave a release");
	assert.ok(outcome.reasons.some((reason) => reason.includes("answered 503")), "the refusal is reported");
});

test("the grab route needs a signed-in owner", async () => {
	const app = createApp({ db: stubDb(), secret: "s" });
	const response = await app(
		new Request("http://edge.test/api/v1/grab", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ name: "Arrival", downloader_id: 1 }),
		}),
	);
	assert.equal(response.status, 401);
	// The title list belongs to the library, which needs a store: without one only
	// the POST that saves a title is left, so a read of that path is not allowed.
	const titles = await app(new Request("http://edge.test/api/v1/titles"));
	assert.equal(titles.status, 405);
});
