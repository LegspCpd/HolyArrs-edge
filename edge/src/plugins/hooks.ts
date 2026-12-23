import type { Router } from "../router";
import type { Db } from "../db";
import { fail, json, readJson } from "../http";
import { PluginHooksStore, type JobState } from "../stores/plugin_hooks";

/** A gate in front of a route: a Response refuses, null lets the request through. */
export type HookGuard = (req: Request) => Promise<Response | null>;

/** How long one poll may wait for work, and how often it looks again meanwhile. */
const MAX_WAIT_SECONDS = 25;
const POLL_EVERY_MS = 250;

const HOOK_RE = /^[a-z][a-z0-9-]{0,40}$/;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const STATES: JobState[] = ["pending", "claimed", "answered", "failed"];

/**
 * The bridge for a plugin that runs somewhere else. This deployment starts no
 * plugin program, so a plugin asks for work with a bearer token and answers
 * it: the owner queues a job, the plugin long-polls for one, and the answer is
 * recorded for the owner to read. The work itself is never done here.
 *
 * `ownerGuard` protects the routes the owner calls. `pluginGuard` runs in
 * front of every plugin-facing route before the token is checked; the default
 * lets requests through, because the token is the check.
 */
export function registerPluginHookRoutes(router: Router, db: Db, ownerGuard: HookGuard, pluginGuard: HookGuard = async () => null): void {
	const store = new PluginHooksStore(db);

	// --- the owner's side ---------------------------------------------------

	// A token per plugin and hook. Sending the same pair again replaces the
	// token, and the old one stops answering at once.
	router.post("/api/v1/plugins/:id/tokens", async (req, params) => {
		const refused = await ownerGuard(req);
		if (refused) return refused;
		const id = params["id"] ?? "";
		if (!ID_RE.test(id)) return fail(400, "a plugin id is lowercase letters, digits and dashes");
		const body = await optionalJson(req);
		if (body instanceof Response) return body;
		const asked = readHooks(body);
		if ("problem" in asked) return fail(400, asked.problem);
		const made: Array<{ hook: string; token: string; created_at: string }> = [];
		for (const hook of asked.hooks) made.push({ hook, ...(await store.issue(id, hook)) });
		const first = made[0] as { hook: string; token: string; created_at: string };
		if (made.length === 1) return json({ plugin_id: id, ...first });
		return json({ plugin_id: id, tokens: made });
	});

	// One job in the queue, for any plugin serving the hook or the one the
	// owner names.
	router.post("/api/v1/plugin-hooks/:hook/enqueue", async (req, params) => {
		const refused = await ownerGuard(req);
		if (refused) return refused;
		const hook = params["hook"] ?? "";
		if (!HOOK_RE.test(hook)) return fail(400, "a hook name is lowercase letters, digits and dashes");
		const body = await optionalJson(req);
		if (body instanceof Response) return body;
		const target = typeof body["plugin_id"] === "string" ? body["plugin_id"].trim() : "";
		if (target && !ID_RE.test(target)) return fail(400, "a plugin id is lowercase letters, digits and dashes");
		const job = await store.enqueue({ hook, pluginId: target, payload: body["payload"] ?? null });
		return json({ ...job }, 201);
	});

	// What the owner queued and what came back.
	router.get("/api/v1/plugin-hooks/:hook/jobs", async (req, params) => {
		const refused = await ownerGuard(req);
		if (refused) return refused;
		const hook = params["hook"] ?? "";
		if (!HOOK_RE.test(hook)) return fail(400, "a hook name is lowercase letters, digits and dashes");
		const url = new URL(req.url);
		const asked = url.searchParams.get("state") ?? "";
		if (asked && !STATES.includes(asked as JobState)) return fail(400, `state is one of ${STATES.join(", ")}`);
		const limit = Number(url.searchParams.get("limit") ?? "");
		const jobs = await store.jobs(hook, { state: asked as JobState | "", limit: Number.isFinite(limit) ? limit : 0 });
		return json({ jobs: jobs.map((job) => ({ ...job })), count: jobs.length });
	});

	// --- the plugin's side --------------------------------------------------

	// A long poll: the oldest job waiting, or 204 once the wait is over. The
	// plugin simply asks again; nothing is thrown away by a 204.
	router.get("/api/v1/plugin-hooks/:hook", async (req, params) => {
		const refused = await pluginGuard(req);
		if (refused) return refused;
		const hook = params["hook"] ?? "";
		if (!HOOK_RE.test(hook)) return fail(400, "a hook name is lowercase letters, digits and dashes");
		const caller = await callerOf(store, req, hook);
		if (caller instanceof Response) return caller;
		const seconds = waitOf(new URL(req.url).searchParams.get("wait"));
		const deadline = Date.now() + seconds * 1000;
		await store.touch(caller.pluginId, hook);
		for (;;) {
			const job = await store.claim({ hook, pluginId: caller.pluginId, token: caller.token });
			if (job) return json({ ...job });
			if (req.signal.aborted || Date.now() >= deadline) return noContent();
			await pause(POLL_EVERY_MS);
		}
	});

	// The answer to one job. Only the plugin holding it may answer it.
	router.post("/api/v1/plugin-hooks/:hook/:id", async (req, params) => {
		const refused = await pluginGuard(req);
		if (refused) return refused;
		const hook = params["hook"] ?? "";
		if (!HOOK_RE.test(hook)) return fail(400, "a hook name is lowercase letters, digits and dashes");
		const id = Number(params["id"] ?? "");
		if (!Number.isSafeInteger(id) || id <= 0) return fail(400, "a job id is a number");
		const caller = await callerOf(store, req, hook);
		if (caller instanceof Response) return caller;
		const body = await optionalJson(req);
		if (body instanceof Response) return body;
		const why = body["error"];
		if (why !== undefined && typeof why !== "string") return fail(400, `send {"data": ...} or {"error": "..."}`);
		const error = typeof why === "string" ? why.trim().slice(0, 300) : "";
		if (!error && body["data"] === undefined) return fail(400, `send {"data": ...} or {"error": "..."}`);
		const state = await store.answer({ hook, id, pluginId: caller.pluginId, data: body["data"], error });
		if (!state) return fail(404, "no such job is waiting for this plugin");
		return json({ ok: true, id, state });
	});
}

interface TokenCaller {
	pluginId: string;
	token: string;
}

/**
 * The plugin behind the bearer token, or the response that refuses it. A
 * missing token is 401 so a plugin knows to send one; a token that is not
 * for this hook is 403, in constant time.
 */
async function callerOf(store: PluginHooksStore, req: Request, hook: string): Promise<TokenCaller | Response> {
	const token = bearerOf(req);
	if (!token) return fail(401, "send the plugin token as a Bearer token", { "www-authenticate": "Bearer" });
	const pluginId = await store.authenticate(hook, token);
	if (!pluginId) return fail(403, `that token is not a token for the ${hook} hook`);
	return { pluginId, token };
}

function bearerOf(req: Request): string {
	const header = req.headers.get("authorization") ?? "";
	const found = /^bearer\s+(.+)$/i.exec(header.trim());
	return found ? (found[1] as string).trim() : "";
}

/** The wait a poll asked for, kept inside what a request may hold open. */
function waitOf(raw: string | null): number {
	if (raw === null || raw.trim() === "") return MAX_WAIT_SECONDS;
	const asked = Number(raw);
	if (!Number.isFinite(asked)) return MAX_WAIT_SECONDS;
	return Math.min(Math.max(Math.trunc(asked), 0), MAX_WAIT_SECONDS);
}

function noContent(): Response {
	return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}

function pause(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

const ID_EMPTY = `send {"hook": "botcheck"} or {"hooks": ["botcheck", "subtitles"]}`;

/** The hooks a token is asked for: one, or several. */
function readHooks(body: Record<string, unknown>): { hooks: string[] } | { problem: string } {
	const single = body["hook"];
	const many = body["hooks"];
	const asked: unknown[] = [];
	if (single !== undefined) asked.push(single);
	if (many !== undefined) {
		if (!Array.isArray(many)) return { problem: ID_EMPTY };
		asked.push(...many);
	}
	if (asked.length === 0) return { problem: ID_EMPTY };
	const hooks: string[] = [];
	for (const one of asked) {
		const hook = typeof one === "string" ? one.trim() : "";
		if (!HOOK_RE.test(hook)) return { problem: `unknown hook ${JSON.stringify(one)}` };
		if (!hooks.includes(hook)) hooks.push(hook);
	}
	return { hooks };
}

/** The body as an object, or an empty one when the caller sent none. */
async function optionalJson(req: Request): Promise<Record<string, unknown> | Response> {
	if (!(req.headers.get("content-type") ?? "").includes("application/json")) return {};
	const body = await readJson(req);
	return body ?? fail(400, "send json, or nothing at all");
}
