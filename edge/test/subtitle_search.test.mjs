import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { pathToFileURL, fileURLToPath } from "node:url";

import { Router, fail } from "../dist/lib.mjs";

// The search is tested on its own router, so a test needs no app wiring and no
// database. esbuild makes the same bundle the build does, module by module.
const search = await (async () => {
	const outfile = fileURLToPath(new URL("../dist/subtitles_search.mjs", import.meta.url));
	await build({
		entryPoints: [fileURLToPath(new URL("../src/subtitles/search.ts", import.meta.url))],
		outfile,
		bundle: true,
		format: "esm",
		platform: "node",
		target: "node20",
		logLevel: "warning",
	});
	return import(pathToFileURL(outfile).href);
})();

const token = "owner-token";

/** A guard that refuses anyone without the owner's cookie, the way the app's does. */
const guard = async (req) =>
	(req.headers.get("cookie") ?? "").split(";").some((part) => part.trim() === `holyarrs_session=${token}`) ? null : fail(401, "sign in first");

const app = (options = {}) => {
	const router = new Router();
	search.registerSubtitleSearchRoutes(router, { guard, ...options });
	return (path, init = {}) => router.handle(new Request(`http://edge.test${path}`, init));
};

const signed = (call, path, init = {}) => {
	const headers = new Headers(init.headers ?? {});
	headers.set("cookie", `holyarrs_session=${token}`);
	return call(path, { ...init, headers });
};

const ask = (call, body) =>
	signed(call, "/api/v1/subtitles/search", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});

/** A site that answers with a fixed list, and remembers what it was asked. */
const site = (id, name, hits, asked = []) => ({
	id,
	name,
	async search(query) {
		asked.push(query);
		return hits;
	},
});

test("a search without a session is refused", async () => {
	const call = app();
	const refused = await call("/api/v1/subtitles/search", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ title: "Arrival" }),
	});
	assert.equal(refused.status, 401);
	const listed = await call("/api/v1/subtitles/providers");
	assert.equal(listed.status, 401);
});

test("a deployment with no subtitle site answers empty and says why", async () => {
	const call = app();
	const body = await (await ask(call, { title: "Arrival", year: 2016 })).json();
	assert.deepEqual(body.results, []);
	assert.deepEqual(body.providers, []);
	assert.equal(body.reason, search.NO_PROVIDER_REASON);

	const listed = await (await signed(call, "/api/v1/subtitles/providers")).json();
	assert.deepEqual(listed, { providers: [] });
});

test("a site named in the deployment's settings with no adapter is reported", async () => {
	const call = app({ env: { SUBTITLE_PROVIDERS: "opensubtitles, addic7ed" } });
	const body = await (await ask(call, { title: "Arrival" })).json();
	assert.deepEqual(body.results, []);
	assert.match(body.reason, /opensubtitles, addic7ed/);
	assert.match(body.reason, /no adapter/);
});

test("two sites are asked, the language is filtered and the best come first", async () => {
	const asked = [];
	const alpha = site(
		"alpha",
		"Alpha Subs",
		[
			{ provider: "", title: "Arrival", language: "en", downloads: 90, url: "https://alpha.test/1" },
			{ provider: "", title: "Arrival", language: "zh", downloads: 12, url: "https://alpha.test/2" },
			{ provider: "", title: "Arrival", language: "zh-CN", downloads: 40, url: "https://alpha.test/3" },
		],
		asked,
	);
	const beta = site("beta", "Beta Subs", [
		{ provider: "", title: "Arrival", language: "zho", downloads: 200, url: "https://beta.test/1" },
		{ provider: "", title: "Arrival", language: "pt-BR", downloads: 300, url: "https://beta.test/2" },
		{ provider: "", title: "Arrival", language: "zh", downloads: 5, url: "" },
	]);

	const call = app({ providers: [alpha, beta] });
	const response = await ask(call, { title: "Arrival", year: 2016, imdb: "tt2543164", language: "zh" });
	assert.equal(response.status, 200);
	const body = await response.json();

	assert.deepEqual(body.providers, ["Alpha Subs", "Beta Subs"]);
	assert.equal(body.failed, undefined);
	assert.deepEqual(
		body.results.map((one) => [one.provider, one.language, one.downloads, one.url]),
		[
			["Beta Subs", "zh", 200, "https://beta.test/1"],
			["Alpha Subs", "zh", 40, "https://alpha.test/3"],
			["Alpha Subs", "zh", 12, "https://alpha.test/2"],
		],
	);
	// The empty url is dropped, and a site is asked once with what the search knew.
	assert.equal(asked.length, 1);
	assert.equal(asked[0].title, "Arrival");
	assert.equal(asked[0].year, 2016);
	assert.equal(asked[0].imdb, "tt2543164");

	const listed = await (await signed(call, "/api/v1/subtitles/providers")).json();
	assert.deepEqual(listed, { providers: ["Alpha Subs", "Beta Subs"] });
});

test("a site that fails is named and does not hide the site that answers", async () => {
	const broken = {
		id: "broken",
		name: "Broken Subs",
		async search() {
			throw new Error("site is down");
		},
	};
	const working = site("working", "Working Subs", [{ provider: "", title: "Arrival", language: "en", downloads: 3, url: "https://working.test/1" }]);

	const call = app({ providers: [broken, working] });
	const response = await ask(call, { title: "Arrival", language: "en" });
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.deepEqual(body.failed, ["Broken Subs"]);
	assert.equal(body.results.length, 1);
	assert.equal(body.results[0].provider, "Working Subs");
	assert.equal(body.reason, undefined);
});

test("a search without a title is refused and the answer stops at fifty", async () => {
	const many = site(
		"many",
		"Many Subs",
		Array.from({ length: 80 }, (_, i) => ({ provider: "", title: "Arrival", language: "en", downloads: i, url: `https://many.test/${i}` })),
	);
	const call = app({ providers: [many] });
	assert.equal((await ask(call, { title: "   " })).status, 400);

	const body = await (await ask(call, { title: "Arrival" })).json();
	assert.equal(body.results.length, 50);
	assert.equal(body.results[0].downloads, 79);
	assert.equal(body.results[49].downloads, 30);
});
