import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { mediaServerClient, sendAlert, seal, open, createApp, sessionSecret, stubDb } from "../dist/lib.mjs";

const token = "owner-token";
const id = createHash("sha256").update(token).digest("hex");

function fakeFetch(routes, log = []) {
	return async (url, init = {}) => {
		const parsed = new URL(String(url));
		log.push({ url: `${parsed.origin}${parsed.pathname}`, method: init.method ?? "GET", headers: init.headers ?? {}, body: typeof init.body === "string" ? init.body : "" });
		return routes(parsed.pathname, parsed, init);
	};
}

const ownerDb = (extra = () =>
	[]) =>
	stubDb((sql, params) => {
		if (sql.includes("from sessions where id")) return [{ id, user_id: 1, secret: sessionSecret(token, "s"), expires_at: new Date(Date.now() + 86_400_000).toISOString() }];
		if (sql.includes("from users where id")) return [{ id: 1, name: "owner", display_name: "Owner", role: "owner", state: "active" }];
		return extra(sql, params);
	});

const signed = (app, path, init = {}) => {
	const headers = new Headers(init.headers ?? {});
	headers.set("cookie", `holyarrs_session=${token}`);
	return app(new Request(`http://edge.test${path}`, { ...init, headers }));
};

test("Plex is asked who it is with its token, and told to look again", async () => {
	const log = [];
	const client = mediaServerClient(
		{ id: 1, kind: "plex", name: "Plex", url: "https://plex.example.com", token: "plex-token", sections: ["2"] },
		{
			fetchImpl: fakeFetch((path) => {
				if (path === "/identity") return new Response('<MediaContainer version="1.40.2" />', { status: 200 });
				if (path === "/library/sections") return new Response('<MediaContainer><Directory key="2" title="Films" type="movie"/></MediaContainer>', { status: 200 });
				return new Response("", { status: 200 });
			}, log),
		},
	);

	assert.equal(await client.test(), "Plex 1.40.2");
	assert.equal(log[0].headers["x-plex-token"], "plex-token");

	const sections = await client.sections();
	assert.deepEqual(sections, [{ key: "2", name: "Films", kind: "movie" }]);

	await client.refresh();
	assert.equal(log.at(-1).url, "https://plex.example.com/library/sections/2/refresh");
	assert.equal(log.at(-1).method, "GET");
});

test("Jellyfin signs with its own header and refreshes the whole library", async () => {
	const log = [];
	const client = mediaServerClient(
		{ id: 2, kind: "jellyfin", name: "Jellyfin", url: "https://jf.example.com/", token: "jf-token", sections: [] },
		{
			fetchImpl: fakeFetch((path) => {
				if (path === "/System/Info") return new Response(JSON.stringify({ Version: "10.9.11" }), { status: 200 });
				return new Response(null, { status: 204 });
			}, log),
		},
	);

	assert.equal(await client.test(), "Jellyfin 10.9.11");
	assert.match(String(log[0].headers.authorization), /Token="jf-token"/);
	await client.refresh();
	assert.equal(log.at(-1).url, "https://jf.example.com/Library/Refresh");
	assert.equal(log.at(-1).method, "POST");
});

test("a media server that refuses its token says so", async () => {
	const client = mediaServerClient(
		{ id: 3, kind: "plex", name: "Plex", url: "https://plex.example.com", token: "wrong", sections: [] },
		{ fetchImpl: async () => new Response("no", { status: 401 }) },
	);
	await assert.rejects(() => client.test(), /refused the token/);
});

test("each alert channel sends what its service expects", async () => {
	const log = [];
	const fetchImpl = fakeFetch(() => new Response(null, { status: 204 }), log);

	await sendAlert({ id: 1, kind: "discord", name: "Discord", url: "https://discord.example/api/webhooks/x", token: "", target: "" }, "Added Arrival", { fetchImpl });
	assert.equal(log[0].url, "https://discord.example/api/webhooks/x");
	assert.equal(JSON.parse(log[0].body).content, "Added Arrival");

	await sendAlert({ id: 2, kind: "telegram", name: "Telegram", url: "", token: "bot-token", target: "123" }, "Added Arrival", { fetchImpl });
	assert.equal(log[1].url, "https://api.telegram.org/botbot-token/sendMessage");
	assert.equal(JSON.parse(log[1].body).chat_id, "123");

	await sendAlert({ id: 3, kind: "pushover", name: "Pushover", url: "", token: "app", target: "user" }, "Added Arrival", { fetchImpl });
	assert.equal(log[2].url, "https://api.pushover.net/1/messages.json");
	assert.match(log[2].body, /token=app/);

	await sendAlert({ id: 4, kind: "webhook", name: "Hook", url: "https://hook.example/x", token: "bearer", target: "" }, "Added Arrival", { fetchImpl });
	assert.equal(log[3].headers.authorization, "Bearer bearer");
	assert.equal(JSON.parse(log[3].body).text, "Added Arrival");
});

test("a channel that answers an error is reported, not swallowed", async () => {
	await assert.rejects(
		() =>
			sendAlert({ id: 1, kind: "discord", name: "Discord", url: "https://discord.example/x", token: "", target: "" }, "hi", {
				fetchImpl: async () => new Response("nope", { status: 500 }),
			}),
		/discord answered 500/,
	);
});

test("the media server and alert routes need the owner and hide their tokens", async () => {
	const db = ownerDb((sql) => {
		if (sql.includes("from media_servers order by id")) return [{ id: 1, kind: "plex", name: "Plex", url: "https://p", token: "enc:v1:a:b:c", sections: "2,3", last_test_at: null, last_test_version: "", last_test_error: "" }];
		if (sql.includes("from alert_channels order by id")) return [{ id: 1, kind: "discord", name: "Discord", url: "https://d", token: "enc:v1:a:b:c", target: "", enabled: true, last_sent_at: null, last_error: "" }];
		return [];
	});
	const app = createApp({ db, secret: "s" });

	assert.equal((await app(new Request("http://edge.test/api/v1/media-servers"))).status, 401);

	const servers = await (await signed(app, "/api/v1/media-servers")).json();
	assert.equal(servers.servers[0].has_token, true);
	assert.equal(servers.servers[0].token, undefined);
	assert.deepEqual(servers.servers[0].sections, ["2", "3"]);

	const channels = await (await signed(app, "/api/v1/alerts")).json();
	assert.equal(channels.channels[0].has_token, true);
	assert.equal(channels.channels[0].token, undefined);
});

test("a saved media server token is sealed, so the row alone is not a key", () => {
	const sealed = seal("plex-token", "secret");
	assert.ok(!sealed.includes("plex-token"));
	assert.equal(open(sealed, "secret"), "plex-token");
});
