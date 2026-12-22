import test from "node:test";
import assert from "node:assert/strict";

import { hashPassword, verifyPassword, passwordProblem, nameProblem, sessionSecret } from "../dist/lib.mjs";
import { compareVersions, pluginCatalog, themeCatalog, languageCatalog, siteCards } from "../dist/lib.mjs";
import { Router } from "../dist/lib.mjs";

test("passwords hash and check, and a wrong one is refused", async () => {
	const hash = await hashPassword("correct horse battery");
	assert.match(hash, /^scrypt\$/);
	assert.equal(await verifyPassword("correct horse battery", hash), true);
	assert.equal(await verifyPassword("correct horse batteru", hash), false);
	assert.equal(await verifyPassword("anything", "not-a-hash"), false);
});

test("password and name rules match what the app accepts", () => {
	assert.equal(passwordProblem("short"), "use at least 10 characters");
	assert.equal(passwordProblem("longenough1"), "");
	assert.equal(nameProblem(""), "pick a name");
	assert.equal(nameProblem("a/b"), "letters, numbers and . _ @ + - only");
	assert.equal(nameProblem("owner"), "");
});

test("a session secret is not the token", () => {
	assert.notEqual(sessionSecret("token", "secret"), "token");
	assert.equal(sessionSecret("token", "secret"), sessionSecret("token", "secret"));
	assert.notEqual(sessionSecret("token", "secret"), sessionSecret("token", "other"));
});

test("versions sort releases above test builds", () => {
	assert.equal(compareVersions("1.4.0", "1.3.9"), 1);
	assert.equal(compareVersions("1.4.0-test.1", "1.4.0"), -1);
	assert.equal(compareVersions("1.10.0", "1.9.9"), 1);
	assert.equal(compareVersions("1.0.0", "1.0.0"), 0);
});

test("the built-in plugin list keeps the newest version of each plugin", () => {
	const plugins = pluginCatalog();
	assert.ok(plugins.length >= 10, `expected the published plugins, got ${plugins.length}`);
	const whisper = plugins.find((p) => p.id === "whisper-subtitles");
	assert.ok(whisper, "whisper-subtitles is in the list");
	assert.ok(whisper.versions.length > 1, "it has more than one published version");
	assert.equal(whisper.version, whisper.versions[0]);
});

test("the bundled themes and site cards load", () => {
	const themes = themeCatalog();
	assert.ok(themes.length >= 5);
	for (const theme of themes) assert.match(theme.id, /^[a-z0-9-]+$/);
	assert.equal(themeCatalog()[0].file.format, 1);

	const cards = siteCards();
	assert.ok(cards.length >= 11);
	assert.ok(cards.every((card) => card.addresses.every((address) => address.startsWith("https://"))));
});

test("the language list covers the published packs", () => {
	const languages = languageCatalog();
	assert.ok(languages.length >= 70, `expected the published languages, got ${languages.length}`);
	assert.ok(languages.some((l) => l.code === "zh-cn"));
});

test("the router matches a segment, a tail and refuses a wrong method", async () => {
	const router = new Router();
	router.get("/api/v1/plugins", () => new Response("list"));
	router.get("/api/v1/plugins/:id", (_req, params) => new Response(`one ${params["id"]}`));
	router.get("/tail/*", (_req, params) => new Response(`tail ${params["*"]}`));

	assert.equal(await (await router.handle(new Request("http://x/api/v1/plugins"))).text(), "list");
	assert.equal(await (await router.handle(new Request("http://x/api/v1/plugins/tailscale"))).text(), "one tailscale");
	assert.equal(await (await router.handle(new Request("http://x/tail/a/b"))).text(), "tail a/b");
	assert.equal((await router.handle(new Request("http://x/api/v1/plugins", { method: "POST" }))).status, 405);
	assert.equal((await router.handle(new Request("http://x/nope"))).status, 404);
});
