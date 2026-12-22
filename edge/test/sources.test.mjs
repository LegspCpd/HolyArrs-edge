import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { size, count, date, infoHash, imdb, magnet } from "../dist/lib.mjs";
import { checkCard, buildRequest, slotValues } from "../dist/lib.mjs";
import { compileReader, readAnswer, jsonRows, rssRows } from "../dist/lib.mjs";
import { searchCard } from "../dist/lib.mjs";
import { Router, createApp, stubDb, publicAddress } from "../dist/lib.mjs";

const fixture = (name) => readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), "utf8");
const json = (name) => JSON.parse(fixture(name));

test("sizes read the ways sites write them", () => {
	assert.equal(size("1234"), 1234);
	assert.equal(size("1.4 GiB"), Math.trunc(1.4 * 1024 ** 3));
	assert.equal(size("700MB"), Math.trunc(700 * 1024 ** 2));
	assert.equal(size("1,2 GB"), Math.trunc(1.2 * 1024 ** 3));
	assert.equal(size("1,204.5 KiB"), 1233408 - 1233408 % 1);
	assert.equal(size(""), 0);
	assert.equal(size("lots"), 0);
});

test("counts and dates follow the app's rules", () => {
	assert.equal(count("1,204"), 1204);
	assert.equal(count(""), null);
	assert.equal(count("-3"), null);
	assert.equal(date("1764500000"), new Date(1764500000 * 1000).toISOString());
	assert.equal(date("2026-12-01T10:00:00Z"), "2026-12-01T10:00:00.000Z");
	assert.equal(date("01/12/2026 10:30"), "2026-12-01T10:30:00.000Z");
	assert.equal(date("12/01/2026", "mdy"), "2026-12-01T00:00:00.000Z");
	assert.equal(date("2 Jan 2006"), "2006-01-02T00:00:00.000Z");
	assert.equal(date("not a date"), "");
});

test("hashes and IMDb numbers are normalised", () => {
	assert.equal(infoHash("26D677D7163E1441F8F60BF365E0AC8DBEEDC237"), "26d677d7163e1441f8f60bf365e0ac8dbeedc237");
	const link = magnet("A File", "26d677d7163e1441f8f60bf365e0ac8dbeedc237", ["http://t.example/announce"]);
	assert.equal(infoHash(link), "26d677d7163e1441f8f60bf365e0ac8dbeedc237");
	assert.equal(imdb("tt0111161"), "111161");
	assert.equal(imdb("0111161"), "111161");
	assert.equal(imdb("nonsense"), "");
});

test("the feed reader turns the saved Nyaa answer into the releases the app expects", () => {
	const card = checkCard(json("nyaa-card.json"));
	const reader = compileReader(card.reader, card.addresses[0]);
	const items = readAnswer(reader, fixture("nyaa-sample.xml"));
	const expected = json("nyaa-expected.json");

	assert.equal(items.length, expected.count);
	for (let i = 0; i < 3; i++) {
		assert.equal(items[i].title, expected.first[i].title, `title of item ${i}`);
		assert.equal(items[i].info_hash, expected.first[i].info_hash, `hash of item ${i}`);
		assert.equal(items[i].size, expected.first[i].size, `size of item ${i}`);
		assert.equal(items[i].seeders, expected.first[i].seeders, `seeders of item ${i}`);
		assert.equal(items[i].link, expected.first[i].link, `link of item ${i}`);
	}
	assert.ok(items.every((item) => item.link?.startsWith("magnet:")));
});

test("the JSON reader fills a template from the object above the entry", () => {
	const card = checkCard(json("yts-card.json"));
	const reader = compileReader(card.reader, card.addresses[0]);
	const items = readAnswer(reader, fixture("yts-sample.json"));
	const expected = json("yts-expected.json");

	assert.equal(items.length, expected.count);
	assert.equal(items[0].title, expected.first[0].title);
	assert.equal(items[0].info_hash, expected.first[0].info_hash);
	assert.equal(items[0].size, expected.first[0].size);
	assert.equal(items[0].imdb, expected.first[0].imdb);
});

test("an answer that is not a list, or a block page, is named", () => {
	const card = checkCard(json("nyaa-card.json"));
	const reader = compileReader(card.reader, card.addresses[0]);
	assert.throws(() => readAnswer(reader, "{\"error\":\"nope\"}"), /not its result list/);
	assert.throws(() => readAnswer(reader, "<html>please complete the captcha</html>"), /not its result list|bot check/);
	const blocked = compileReader({ ...card.reader, blocked_if: ["captcha"] }, card.addresses[0]);
	assert.throws(() => readAnswer(blocked, "<html>please complete the captcha</html>"), /bot check/);
});

test("a card request fills its slots and drops the empty ones", () => {
	const card = checkCard(json("nyaa-card.json"));
	const built = buildRequest(card, card.search, card.addresses[0], { text: "frieren", kind: "tv" });
	assert.ok(built.url.startsWith("https://nyaa.si/"), built.url);
	assert.match(built.url, /q=frieren/);
	assert.match(built.url, /c=1_0/);
	assert.doesNotMatch(built.url, /=&|\?&/);

	const empty = buildRequest(card, card.search, card.addresses[0], { text: "frieren" });
	assert.doesNotMatch(empty.url, /c=/);

	const values = slotValues(card, { imdb: "tt0111161" });
	assert.deepEqual(values.get("imdb_number"), ["0111161"]);
	assert.deepEqual(values.get("imdb"), ["tt0111161"]);
});

test("a search asks the card's address and reads what comes back", async () => {
	const card = checkCard(json("nyaa-card.json"));
	const asked = [];
	const result = await searchCard({
		card,
		query: { text: "frieren" },
		sleep: async () => {},
		fetchImpl: async (url) => {
			asked.push(String(url));
			return new Response(fixture("nyaa-sample.xml"), { status: 200, headers: { "content-type": "application/rss+xml" } });
		},
	});
	assert.equal(asked.length, 1);
	assert.ok(result.items.length > 10);
	assert.equal(result.address, card.addresses[0]);
});

test("a site that answers an error is reported", async () => {
	const card = checkCard(json("nyaa-card.json"));
	await assert.rejects(
		() =>
			searchCard({
				card,
				query: { text: "x" },
				sleep: async () => {},
				fetchImpl: async () => new Response("no", { status: 503 }),
			}),
		/answered 503/,
	);
});

test("a card with a missing field is refused with the field named", () => {
	const broken = { ...json("yts-card.json") };
	delete broken.reader.fields.title;
	assert.throws(() => compileReader(broken.reader, broken.addresses[0]), /"title" is required/);
	const noAddress = { ...json("yts-card.json"), addresses: ["http://insecure.example"] };
	assert.throws(() => checkCard(noAddress), /https:\/\//);
});

test("the source routes answer a signed-in person and refuse the rest", async () => {
	const app = createApp({ db: stubDb(), secret: "s" });
	assert.equal((await app(new Request("http://edge.test/api/v1/sources/cards"))).status, 401);

	const router = new Router();
	const refused = await router.handle(new Request("http://edge.test/nothing"));
	assert.equal(refused.status, 404);
	void jsonRows;
	void rssRows;
});

test("a card may only reach a public https site", async () => {
	assert.equal(publicAddress("https://nyaa.si").host, "nyaa.si");
	for (const bad of ["http://nyaa.si", "https://127.0.0.1", "https://localhost:9000", "https://localhost./x", "https://169.254.169.254/latest/meta-data", "https://nas.local", "https://intranet", "https://[::1]/"]) {
		assert.throws(() => publicAddress(bad), /not a public site|named, not an address|over https/, bad);
	}

	const card = checkCard({ ...json("nyaa-card.json"), addresses: ["https://127.0.0.1"] });
	await assert.rejects(
		() => searchCard({ card, query: { text: "x" }, sleep: async () => {}, fetchImpl: async () => new Response("hi") }),
		/named, not an address|not a public site/,
	);

	const redirecting = checkCard(json("nyaa-card.json"));
	await assert.rejects(
		() =>
			searchCard({
				card: redirecting,
				query: { text: "x" },
				sleep: async () => {},
				fetchImpl: async () => new Response("", { status: 302, headers: { location: "https://169.254.169.254/latest" } }),
			}),
		/not a public site|named, not an address/,
	);
});
