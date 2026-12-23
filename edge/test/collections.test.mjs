import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { pathToFileURL, fileURLToPath } from "node:url";

import { Router } from "../dist/lib.mjs";

// The collections and tags routes are bundled on their own, the way the
// plugin bridge is, so a test needs no app wiring and no database. esbuild
// makes the same single module the build does.
const routes = await (async () => {
	const outfile = fileURLToPath(new URL("../dist/collections.mjs", import.meta.url));
	await build({
		entryPoints: [fileURLToPath(new URL("../src/collections/routes.ts", import.meta.url))],
		outfile,
		bundle: true,
		format: "esm",
		platform: "node",
		target: "node20",
		logLevel: "warning",
	});
	return import(pathToFileURL(outfile).href);
})();

const { registerCollectionRoutes } = routes;

/**
 * The five tables these routes read and write, answering the statements the
 * stores send. A title id in `titles` is one this deployment has; a collection
 * or tag name is unique, as the database makes it.
 */
function makeDb(titleIds = [1, 2, 3]) {
	const titles = new Set(titleIds);
	const collections = new Map();
	const membership = new Set();
	const tags = new Map();
	const labelled = new Set();
	let nextCollection = 1;
	let nextTag = 1;

	const tagNamed = (name) => [...tags.values()].find((one) => one.name === name);
	// SQL's `order by lower(name)` on ASCII words: a plain comparison, not a locale's.
	const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id - b.id);
	const titlesOf = (collectionId) =>
		[...membership]
			.filter((one) => one.startsWith(`${collectionId}:`))
			.map((one) => Number(one.split(":")[1]))
			.filter((id) => titles.has(id))
			.sort((a, b) => a - b);
	const countOf = (tagId) => [...labelled].filter((one) => one.endsWith(`:${tagId}`) && titles.has(Number(one.split(":")[0]))).length;
	const joined = (one) => {
		const ids = titlesOf(one.id);
		if (ids.length === 0) return [{ id: one.id, name: one.name, tmdb_id: one.tmdb_id, sort_name: one.sort_name, title_id: null }];
		return ids.map((title_id) => ({ id: one.id, name: one.name, tmdb_id: one.tmdb_id, sort_name: one.sort_name, title_id }));
	};

	return {
		titles,
		collections,
		membership,
		tags,
		labelled,
		async query(sql, params = []) {
			const text = sql.replace(/\s+/g, " ").trim();

			if (text.startsWith("select id, kind, name, year, imdb, tmdb, tvdb from titles where id = $1")) {
				const id = Number(params[0]);
				return titles.has(id) ? [{ id, kind: "movie", name: `Title ${id}`, year: 2000, imdb: "", tmdb: "", tvdb: "" }] : [];
			}

			if (text.startsWith("select c.id, c.name, c.tmdb_id, c.sort_name, ct.title_id")) {
				const all = [...collections.values()].sort(byName);
				const only = text.includes("where c.id = $1") ? all.filter((one) => one.id === Number(params[0])) : all;
				return only.flatMap(joined);
			}

			if (text.startsWith("insert into collections")) {
				const [name, tmdb, sortName] = params;
				const existing = [...collections.values()].find((one) => one.name === name);
				if (existing) {
					if (tmdb) existing.tmdb_id = tmdb;
					if (sortName) existing.sort_name = sortName;
					return [{ id: existing.id }];
				}
				const row = { id: nextCollection++, name, tmdb_id: tmdb, sort_name: sortName };
				collections.set(row.id, row);
				return [{ id: row.id }];
			}

			if (text.startsWith("delete from collections where id = $1")) {
				const id = Number(params[0]);
				if (!collections.delete(id)) return [];
				for (const one of [...membership]) if (one.startsWith(`${id}:`)) membership.delete(one);
				return [{ id }];
			}

			if (text.startsWith("insert into title_collections")) {
				const collectionId = Number(params[0]);
				for (const id of params[1]) if (titles.has(Number(id))) membership.add(`${collectionId}:${Number(id)}`);
				return [];
			}

			if (text.startsWith("delete from title_collections")) {
				const collectionId = Number(params[0]);
				for (const id of params[1]) membership.delete(`${collectionId}:${Number(id)}`);
				return [];
			}

			if (text.startsWith("select g.id, g.name, g.colour, count(tt.title_id) as titles")) {
				return [...tags.values()]
					.sort(byName)
					.map((one) => ({ id: one.id, name: one.name, colour: one.colour, titles: String(countOf(one.id)) }));
			}

			if (text.startsWith("insert into tags (name, colour)")) {
				const [name, colour] = params;
				const existing = tagNamed(name);
				if (existing) {
					if (colour) existing.colour = colour;
					return [{ id: existing.id, name: existing.name, colour: existing.colour }];
				}
				const row = { id: nextTag++, name, colour };
				tags.set(row.id, row);
				return [{ ...row }];
			}

			if (text.startsWith("insert into tags (name) select unnest")) {
				for (const name of params[0]) {
					if (tagNamed(name)) continue;
					tags.set(nextTag, { id: nextTag, name, colour: "" });
					nextTag += 1;
				}
				return [];
			}

			if (text.startsWith("update tags set name = coalesce")) {
				const id = Number(params[0]);
				const row = tags.get(id);
				if (!row) return [];
				const name = params[1] ?? row.name;
				const other = tagNamed(name);
				if (other && other.id !== id) throw new Error('duplicate key value violates unique constraint "tags_name_key"');
				row.name = name;
				if (params[2] !== null) row.colour = params[2];
				return [{ id: row.id, name: row.name, colour: row.colour }];
			}

			if (text.startsWith("delete from tags where id = $1")) {
				const id = Number(params[0]);
				if (!tags.delete(id)) return [];
				for (const one of [...labelled]) if (one.endsWith(`:${id}`)) labelled.delete(one);
				return [{ id }];
			}

			if (text.startsWith("select count(*) as n from title_tags")) return [{ n: String(countOf(Number(params[0]))) }];

			if (text.startsWith("select g.name from tags g join title_tags tt")) {
				const titleId = Number(params[0]);
				if (!titles.has(titleId)) return [];
				return [...tags.values()]
					.filter((one) => labelled.has(`${titleId}:${one.id}`))
					.sort(byName)
					.map((one) => ({ name: one.name }));
			}

			if (text.startsWith("delete from title_tags where title_id = $1")) {
				const titleId = Number(params[0]);
				for (const one of [...labelled]) if (one.startsWith(`${titleId}:`)) labelled.delete(one);
				return [];
			}

			if (text.startsWith("insert into title_tags (title_id, tag_id) select")) {
				const titleId = Number(params[0]);
				for (const name of params[1]) {
					const tag = tagNamed(name);
					if (tag && titles.has(titleId)) labelled.add(`${titleId}:${tag.id}`);
				}
				return [];
			}

			throw new Error(`the test database does not know this statement: ${text.slice(0, 80)}`);
		},
		async exec() {},
	};
}

function app(db) {
	const router = new Router();
	registerCollectionRoutes(router, db, async (req) => (req.headers.get("x-owner") === "yes" ? null : new Response(JSON.stringify({ error: "sign in first" }), { status: 401 })));
	return (path, init = {}) => {
		const headers = new Headers(init.headers ?? {});
		headers.set("x-owner", "yes");
		if (init.body) headers.set("content-type", "application/json");
		return router.handle(new Request(`http://edge.test${path}`, { ...init, headers }));
	};
}

const send = (call, path, method, body) => call(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

test("every collections and tags route wants a signed-in owner", async () => {
	const router = new Router();
	registerCollectionRoutes(router, makeDb(), async () => new Response(JSON.stringify({ error: "sign in first" }), { status: 401 }));
	for (const [method, path] of [
		["GET", "/api/v1/collections"],
		["POST", "/api/v1/collections"],
		["DELETE", "/api/v1/collections/1"],
		["POST", "/api/v1/collections/1/titles"],
		["DELETE", "/api/v1/collections/1/titles"],
		["GET", "/api/v1/tags"],
		["POST", "/api/v1/tags"],
		["PUT", "/api/v1/tags/1"],
		["DELETE", "/api/v1/tags/1"],
		["GET", "/api/v1/titles/1/tags"],
		["POST", "/api/v1/titles/1/tags"],
	]) {
		const body = method === "GET" || method === "DELETE" ? undefined : "{}";
		const response = await router.handle(new Request(`http://edge.test${path}`, { method, headers: { "content-type": "application/json" }, ...(body ? { body } : {}) }));
		assert.equal(response.status, 401, `${method} ${path} is refused`);
	}
});

test("a collection is made, titles are put in it, and the page reads it back", async () => {
	const db = makeDb();
	const call = app(db);

	const made = await send(call, "/api/v1/collections", "POST", { name: "Dune Collection", tmdb_id: 726871 });
	assert.equal(made.status, 201);
	const created = await made.json();
	assert.equal(created.name, "Dune Collection");
	assert.equal(created.source_id, "tmdb:726871");
	assert.equal(created.tmdb_id, "726871");
	assert.deepEqual(created.title_ids, []);
	assert.equal(created.owned_titles, 0);

	const put = await send(call, `/api/v1/collections/${created.id}/titles`, "POST", { title_ids: [2, 1, 99] });
	assert.equal(put.status, 200);
	const held = await put.json();
	// Title 99 is not in the Library, so it is left out rather than saved.
	assert.deepEqual(held.title_ids, [1, 2]);
	assert.equal(held.owned_titles, 2);

	const list = await (await call("/api/v1/collections")).json();
	assert.equal(list.collections.length, 1);
	assert.equal(list.collections[0].id, created.id);
	assert.deepEqual(list.collections[0].title_ids, [1, 2]);
	assert.equal(list.collections[0].keep_complete, false);
	assert.equal(list.collections[0].sort_name, "");

	// The same name again is the same collection, so adding a movie to a series
	// that is already saved does not make a second row for it.
	const again = await send(call, "/api/v1/collections", "POST", { name: "Dune Collection", tmdb_id: 726871, title_ids: [3] });
	assert.equal(again.status, 201);
	const same = await again.json();
	assert.equal(same.id, created.id);
	assert.deepEqual(same.title_ids, [1, 2, 3]);
	assert.equal(db.collections.size, 1);

	const taken = await send(call, `/api/v1/collections/${created.id}/titles`, "DELETE", { title_ids: [1] });
	assert.equal(taken.status, 200);
	assert.deepEqual((await taken.json()).title_ids, [2, 3]);

	const gone = await call(`/api/v1/collections/${created.id}`, { method: "DELETE" });
	assert.equal(gone.status, 204);
	assert.deepEqual((await (await call("/api/v1/collections")).json()).collections, []);
	assert.equal((await call(`/api/v1/collections/${created.id}`, { method: "DELETE" })).status, 404);
	assert.equal((await send(call, "/api/v1/collections", "POST", {})).status, 400);
});

test("a tag is made for a title, listed with its count, renamed and taken away", async () => {
	const db = makeDb();
	const call = app(db);

	const made = await send(call, "/api/v1/tags", "POST", { name: "Rewatch", colour: "#334455" });
	assert.equal(made.status, 201);
	const tag = await made.json();
	assert.equal(tag.name, "rewatch");
	assert.equal(tag.colour, "#334455");
	assert.equal(tag.titles, 0);
	// A tag box reads `label`; a row reads `name`. Both are the same word here.
	assert.equal(tag.label, "rewatch");
	assert.equal(tag.downloaders, 0);
	assert.equal(tag.folders, 0);

	const second = await (await send(call, "/api/v1/tags", "POST", { name: "  cozy  films " })).json();
	assert.equal(second.name, "cozy-films");

	const tagged = await send(call, "/api/v1/titles/1/tags", "POST", { tags: ["Rewatch", "comfort", "cozy films"] });
	assert.equal(tagged.status, 200);
	const on = await tagged.json();
	assert.deepEqual(on.tags, ["comfort", "cozy-films", "rewatch"]);

	const read = await (await call("/api/v1/titles/1/tags")).json();
	assert.deepEqual(read.tags, ["comfort", "cozy-films", "rewatch"]);

	const list = await (await call("/api/v1/tags")).json();
	const rewatch = list.tags.find((one) => one.name === "rewatch");
	assert.equal(rewatch.titles, 1);
	assert.equal(rewatch.colour, "#334455");
	assert.deepEqual(list.tags.map((one) => one.name), ["comfort", "cozy-films", "rewatch"]);

	const renamed = await send(call, `/api/v1/tags/${rewatch.id}`, "PUT", { name: "Again", colour: "#000000" });
	assert.equal(renamed.status, 200);
	const after = await renamed.json();
	assert.equal(after.name, "again");
	assert.equal(after.colour, "#000000");
	assert.equal(after.titles, 1);

	const clash = await send(call, `/api/v1/tags/${rewatch.id}`, "PUT", { name: "comfort" });
	assert.equal(clash.status, 409);
	assert.equal((await send(call, "/api/v1/tags/999", "PUT", { name: "nowhere" })).status, 404);

	const gone = await call(`/api/v1/tags/${rewatch.id}`, { method: "DELETE" });
	assert.equal(gone.status, 204);
	assert.deepEqual((await (await call("/api/v1/titles/1/tags")).json()).tags, ["comfort", "cozy-films"]);
	assert.equal((await call(`/api/v1/tags/${rewatch.id}`, { method: "DELETE" })).status, 404);
});

test("setting a title's tags replaces what it had, and an unknown title or no list is refused", async () => {
	const db = makeDb();
	const call = app(db);

	const first = await (await send(call, "/api/v1/titles/1/tags", "POST", { tags: ["a", "b"] })).json();
	assert.deepEqual(first.tags, ["a", "b"]);

	// What is sent is what the title has afterwards: "a" goes, "c" arrives, and
	// "b" stays without being asked twice.
	const replaced = await (await send(call, "/api/v1/titles/1/tags", "POST", { tags: ["c", "b", "c"] })).json();
	assert.deepEqual(replaced.tags, ["b", "c"]);

	const emptied = await (await send(call, "/api/v1/titles/1/tags", "POST", { tags: [] })).json();
	assert.deepEqual(emptied.tags, []);

	assert.equal((await send(call, "/api/v1/titles/99/tags", "POST", { tags: ["a"] })).status, 404);
	assert.equal((await send(call, "/api/v1/titles/1/tags", "POST", { tags: "a,b" })).status, 400);
	assert.equal((await call("/api/v1/titles/99/tags")).status, 404);
});
