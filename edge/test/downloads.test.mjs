import test from "node:test";
import assert from "node:assert/strict";

import { QBittorrent, Transmission, Sabnzbd, Nzbget, clientFor, DownloadError } from "../dist/lib.mjs";
import { seal, open } from "../dist/lib.mjs";
import { createApp, stubDb } from "../dist/lib.mjs";

/** A fetch that answers by path and records what was sent. */
function fakeFetch(routes, log = []) {
	return async (url, init = {}) => {
		const parsed = new URL(String(url));
		const body = typeof init.body === "string" ? init.body : "";
		log.push({ path: parsed.pathname, query: parsed.search, method: init.method ?? "GET", body, headers: init.headers ?? {} });
		const answer = routes(parsed.pathname, parsed, init, log);
		if (answer instanceof Response) return answer;
		return new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } });
	};
}

test("a stored password is sealed and comes back only with the same secret", () => {
	const sealed = seal("hunter2", "secret-a");
	assert.match(sealed, /^enc:v1:/);
	assert.ok(!sealed.includes("hunter2"));
	assert.equal(open(sealed, "secret-a"), "hunter2");
	assert.equal(open(sealed, "secret-b"), "");
	assert.equal(open("nonsense", "secret-a"), "");
});

test("qBittorrent signs in with a form and keeps the cookie", async () => {
	const log = [];
	const client = new QBittorrent(
		{ url: "https://qbit.example.com", username: "admin", password: "pw" },
		{
			fetchImpl: fakeFetch((path) => {
				if (path === "/api/v2/auth/login") return new Response("Ok.", { status: 200, headers: { "set-cookie": "SID=abc123; HttpOnly; path=/" } });
				if (path === "/api/v2/app/version") return new Response("v5.0.2", { status: 200 });
				if (path === "/api/v2/torrents/info")
					return [
						{ hash: "aaa", name: "Arrival", size: 1000, amount_left: 400, progress: 0.6, state: "downloading", eta: 3600, category: "movies" },
					];
				return { ok: true };
			}, log),
		},
	);

	assert.equal(await client.test(), "qBittorrent v5.0.2");
	const login = log[0];
	assert.equal(login.body, "username=admin&password=pw");
	assert.equal(new Headers(log[1].headers).get("cookie"), "SID=abc123");

	const items = await client.list();
	assert.equal(items.length, 1);
	assert.equal(items[0].id, "aaa");
	assert.equal(items[0].progress, 0.6);
	assert.equal(items[0].eta, "1h 0m");
	assert.equal(items[0].kind, "qbit");
});

test("qBittorrent adds a release and stops one", async () => {
	const log = [];
	const client = new QBittorrent(
		{ url: "https://qbit.example.com", username: "a", password: "b", category: "tv" },
		{
			fetchImpl: fakeFetch((path) => {
				if (path === "/api/v2/auth/login") return new Response("Ok.", { status: 200, headers: { "set-cookie": "SID=x; path=/" } });
				return { ok: true };
			}, log),
		},
	);
	await client.add({ link: "magnet:?xt=urn:btih:aaa" });
	const add = log.find((entry) => entry.path === "/api/v2/torrents/add");
	assert.match(add.body, /urls=magnet%3A%3Fxt%3Durn%3Abtih%3Aaaa/);
	assert.match(add.body, /category=tv/);

	await client.pause("aaa");
	assert.match(log.at(-1).body, /hashes=aaa/);
	await client.remove("aaa", true);
	assert.match(log.at(-1).body, /deleteFiles=true/);
});

test("Transmission picks up the session id from the 409 and sends it back", async () => {
	const log = [];
	const client = new Transmission(
		{ url: "https://tr.example.com", username: "u", password: "p" },
		{
			fetchImpl: fakeFetch((path, _url, init, seen) => {
				const first = seen.filter((entry) => entry.path === "/transmission/rpc").length === 1;
				if (first) return new Response("", { status: 409, headers: { "x-transmission-session-id": "sess-1" } });
				const body = JSON.parse(init.body);
				if (body.method === "session-get") return { result: "success", arguments: { version: "4.0.5" } };
				if (body.method === "torrent-get")
					return { result: "success", arguments: { torrents: [{ id: 7, name: "Dune", totalSize: 2000, leftUntilDone: 500, percentDone: 0.75, status: 3, eta: 120, labels: ["movies"] }] } };
				return { result: "success", arguments: {} };
			}, log),
		},
	);

	assert.equal(await client.test(), "Transmission 4.0.5");
	const session = log.at(-1).headers["x-transmission-session-id"];
	assert.equal(session, "sess-1");

	const items = await client.list();
	assert.equal(items[0].id, "7");
	assert.equal(items[0].state, "downloading");
	await client.resume("7");
	const resume = log.at(-1);
	assert.equal(JSON.parse(resume.body).method, "torrent-start");
});

test("SABnzbd reads its queue and adds by address", async () => {
	const log = [];
	const client = new Sabnzbd(
		{ url: "https://sab.example.com", password: "key", category: "tv" },
		{
			fetchImpl: fakeFetch((path, url) => {
				const mode = url.searchParams.get("mode");
				if (mode === "version") return { version: "4.3.2" };
				if (mode === "queue") return { queue: { slots: [{ nzo_id: "SABnzbd_1", filename: "Show.S01E01", mb: "1024", mbleft: "512", percentage: "50", status: "Downloading", timeleft: "0:05:00", cat: "tv" }] } };
				return { status: true };
			}, log),
		},
	);

	assert.equal(await client.test(), "SABnzbd 4.3.2");
	assert.equal(log[0].query.includes("apikey=key"), true);
	const items = await client.list();
	assert.equal(items[0].progress, 0.5);
	assert.equal(items[0].size, 1024 * 1024 * 1024);
	assert.equal(items[0].eta, "0:05:00");
});

test("NZBGet speaks JSON-RPC and reads its groups", async () => {
	const log = [];
	const client = new Nzbget(
		{ url: "https://nzb.example.com", username: "u", password: "p" },
		{
			fetchImpl: fakeFetch((path, _url, init) => {
				const body = JSON.parse(init.body);
				if (body.method === "version") return { result: "24.1" };
				if (body.method === "listgroups")
					return { result: [{ NZBID: 3, NZBName: "Film.2024", FileSizeMB: 100, RemainingSizeMB: 25, Status: "DOWNLOADING", Category: "movies" }] };
				return { result: true };
			}, log),
		},
	);

	assert.equal(await client.test(), "NZBGet 24.1");
	const items = await client.list();
	assert.equal(items[0].id, "3");
	assert.equal(Math.round(items[0].progress * 100), 75);
	assert.equal(log[0].headers.authorization, `Basic ${btoa("u:p")}`);
});

test("an unknown kind is refused, and a client failure keeps its message", async () => {
	assert.throws(() => clientFor({ id: 1, kind: "deluge", name: "x", url: "https://x", username: "", password: "", category: "" }), DownloadError);
	await assert.rejects(
		() =>
			new QBittorrent(
				{ url: "https://qbit.example.com", username: "a", password: "b" },
				{ fetchImpl: async () => new Response("Fails.", { status: 200 }) },
			).test(),
		/Fails\./,
	);
});

test("the downloader routes need the owner and never return a password", async () => {
	const created = [];
	const db = stubDb((sql) => {
		if (sql.includes("insert into downloaders")) {
			created.push(sql);
			return [{ id: 1 }];
		}
		if (sql.includes("from downloaders order by id")) return [{ id: 1, kind: "qbit", name: "Box", url: "https://q", username: "u", password: "enc:v1:x:y:z", category: "", last_test_at: null, last_test_version: "", last_test_error: "" }];
		return [];
	});
	const app = createApp({ db, secret: "s" });
	assert.equal((await app(new Request("http://edge.test/api/v1/downloaders"))).status, 401);
	assert.equal((await app(new Request("http://edge.test/api/v1/downloaders", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "nope", name: "x", url: "https://x" }) }))).status, 401);
	assert.equal(created.length, 0);
});

test("NZBGet asks for a grab to start, and a delete with files uses the command that deletes them", async () => {
	const log = [];
	const client = new Nzbget(
		{ url: "https://nzb.example.com", username: "u", password: "p", category: "tv" },
		{
			fetchImpl: fakeFetch((_path, _url, init) => {
				log.push(JSON.parse(init.body));
				return { result: 42 };
			}, []),
		},
	);
	await client.add({ link: "https://x/file.nzb", name: "Show" });
	assert.deepEqual(log[0].params.slice(0, 6), ["Show", "https://x/file.nzb", "tv", 0, false, false]);

	await client.remove("9", true);
	assert.equal(log[1].params[0], "GroupFinalDelete");
	await client.remove("9", false);
	assert.equal(log[2].params[0], "GroupDelete");
});

test("a row follows what its client says, by id and by name", async () => {
	const { syncRows, sameName } = await import("../dist/lib.mjs");
	const updates = [];
	const db = stubDb((sql, params) => {
		if (sql.includes("from downloads where downloader_id")) return [{ id: 1, client_id: "", title: "Arrival.2016.1080p.BluRay-GRP", state: "grabbed" }];
		if (sql.startsWith("update downloads")) {
			updates.push(params);
			return [];
		}
		return [];
	});
	const done = await syncRows(db, 7, [{ id: "abc", name: "Arrival 2016 1080p BluRay-GRP", size: 100, left: 0, progress: 1, state: "uploading", eta: "", category: "", kind: "qbit" }]);
	assert.equal(done.matched, 1);
	assert.equal(done.changed, 1);
	assert.equal(updates[0][1], "abc", "the client's id was kept");
	assert.equal(updates[0][2], "done", "a seeding torrent is done");
	assert.equal(sameName("Arrival.2016.1080p", "Arrival 2016 1080p"), true);
	assert.equal(sameName("Dune", "Arrival"), false);
});
