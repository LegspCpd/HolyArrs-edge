import { createHash, randomBytes } from "node:crypto";
import type { Db } from "../db";
import type { Router } from "../router";
import { fail, json, readJson, str } from "../http";
import { hashPassword, nameProblem, passwordProblem } from "../auth";
import { AdminStore, ALL_PERMS, isRole, isState, permsFor, type AdminUser, type InviteRow, type KeyRow, type Role, type State } from "../stores/admin";

/** Who is asking, or the Response that refuses them. */
export interface AdminCaller {
	userId: number;
	role: string;
	/** The session this request came with, so a device list can mark it. */
	sessionId: string;
}

export type AdminGuard = (req: Request) => Promise<AdminCaller | Response>;

/** The first characters a key is remembered by; the rest is only ever hashed. */
const KEY_PREFIX = "hka_";
const KEY_SHOWN = 12;
const MAX_KEY_NAME = 64;
const MAX_NOTE = 200;
const INVITE_DAYS = 7;
const MAX_INVITE_DAYS = 30;

function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

/** A new key: 32 random bytes, so 43 characters after `hka_`, as the server build makes them. */
function newKey(): string {
	return KEY_PREFIX + randomBytes(32).toString("base64url");
}

function newInviteToken(): string {
	return randomBytes(24).toString("base64url");
}

/**
 * A browser and system from a User-Agent in a few words, never the raw text;
 * the same words the server build sends, so the page translates them.
 */
export function deviceWords(ua: string): string {
	const text = ua.toLowerCase();
	if (!text) return "Unknown device";
	const browser: Array<[string, string]> = [
		["edg/", "Edge"],
		["opr/", "Opera"],
		["firefox/", "Firefox"],
		["fxios/", "Firefox"],
		["chrome/", "Chrome"],
		["crios/", "Chrome"],
		["safari/", "Safari"],
		["curl/", "curl"],
	];
	let name = "";
	for (const [mark, word] of browser) {
		if (text.includes(mark)) {
			name = word;
			break;
		}
	}
	if (!name && text.includes("python")) name = "Python script";
	if (!name && text.startsWith("go-http-client")) name = "Go program";
	const system = ["iphone", "ipad", "android", "windows", "cros", "linux"].find((word) => text.includes(word)) ?? (text.includes("mac os x") ? "mac" : "");
	const named: Record<string, string> = { iphone: "iPhone", ipad: "iPad", android: "Android", windows: "Windows", cros: "ChromeOS", linux: "Linux", mac: "Mac" };
	const place = named[system] ?? "";
	if (name && place) return `${name} on ${place}`;
	if (name) return name;
	if (place) return `A browser on ${place}`;
	return "Unknown device";
}

function userView(user: AdminUser) {
	return {
		id: user.id,
		name: user.name,
		display_name: user.display_name,
		role: user.role,
		state: user.state,
		perms: permsFor(user.role),
		two_factor: false,
		password: user.has_password,
		// No outside account and no single sign-on here, so both lists stay empty.
		links: [],
		sso_links: [],
		created_at: user.created_at,
		avatar: null,
		max_rating: "",
		rating_country: "",
		hidden_parts: [],
		personal_view: false,
		off_reason: "",
	};
}

function keyView(key: KeyRow, names: Map<number, string>) {
	return {
		id: key.id,
		user_id: key.user_id,
		// `name` and `label` are the same word: one page reads each.
		name: key.name,
		label: key.name,
		hint: `…${key.prefix.replace(KEY_PREFIX, "")}`,
		prefix: key.prefix,
		created_at: key.created_at,
		last_used_at: key.last_used_at,
		scopes: ["all"],
		user_name: names.get(key.user_id) ?? "",
	};
}

function inviteView(invite: InviteRow) {
	return {
		id: invite.id,
		role: invite.role,
		perms: permsFor(invite.role),
		note: invite.note,
		created_by: invite.created_by,
		created_at: invite.created_at,
		expires_at: invite.expires_at ?? "",
		never_expires: invite.expires_at === null,
		used_at: invite.used_at ?? undefined,
		// A link here takes one person, so it either joined or it has not.
		max_uses: 1,
		uses: invite.used_at ? 1 : 0,
		joined: [],
		max_rating: "",
		rating_country: "",
		hidden_parts: [],
	};
}

function idOf(value: string | undefined): number {
	const id = Number(value ?? "");
	return Number.isSafeInteger(id) && id > 0 ? id : 0;
}

/**
 * The management screens: the people who may sign in, their keys, their live
 * sessions, and the links that let one more person join. Every route needs the
 * owner or an admin, which the guard decides; the rules about which of the two
 * may do what are kept here.
 */
export function registerAdminRoutes(router: Router, db: Db, guard: AdminGuard): void {
	const store = new AdminStore(db);

	const route = (handler: (req: Request, params: Record<string, string>, me: AdminCaller) => Promise<Response>) => async (req: Request, params: Record<string, string>) => {
		const answer = await guard(req);
		if (answer instanceof Response) return answer;
		return handler(req, params, answer);
	};

	const ownerOnly = (me: AdminCaller, what: string): Response | null => (me.role === "owner" ? null : fail(403, `only the owner may ${what}`));

	// --- people ------------------------------------------------------------

	router.get(
		"/api/v1/users",
		route(async () => {
			const list = await store.users();
			return json({ users: list.map(userView), perms: ALL_PERMS });
		}),
	);

	router.post(
		"/api/v1/users",
		route(async (req, _params, me) => {
			const body = await readJson(req);
			if (!body) return fail(400, "send json");
			const name = str(body["name"]).trim();
			const password = str(body["password"]);
			const problem = nameProblem(name) || passwordProblem(password);
			if (problem) return fail(400, problem);
			const role = str(body["role"]) || "member";
			if (!isRole(role)) return fail(400, "role is owner, admin or member");
			if (role !== "member") {
				const refused = ownerOnly(me, "make an admin or another owner");
				if (refused) return refused;
			}
			// One owner row is what the database keeps, so the role is never handed out twice.
			if (role === "owner" && (await store.ownerCount()) > 0) return fail(409, "this deployment already has an owner");
			const display = str(body["display_name"]).trim().slice(0, 64) || name;
			const id = await store.createUser(name, display, role, await hashPassword(password));
			if (id === "taken") return fail(409, "someone already has that name");
			const made = await store.user(Number(id));
			if (!made) return fail(500, "the person could not be read back");
			return json(userView(made), 201);
		}),
	);

	router.put(
		"/api/v1/users/:id",
		route(async (req, params, me) => {
			const id = idOf(params["id"]);
			if (!id) return fail(404, "no such person");
			const found = await store.user(id);
			if (!found) return fail(404, "no such person");
			const body = await readJson(req);
			if (!body) return fail(400, "send json");
			const change: { display_name?: string; role?: Role; state?: State } = {};
			if (body["display_name"] !== undefined) change.display_name = str(body["display_name"]).trim().slice(0, 64);
			if (body["state"] !== undefined) {
				const state = str(body["state"]);
				if (!isState(state)) return fail(400, "state is active or disabled");
				change.state = state;
			}
			if (body["role"] !== undefined) {
				const role = str(body["role"]);
				if (!isRole(role)) return fail(400, "role is owner, admin or member");
				if (found.role === "owner") return fail(403, "the owner's role cannot be changed");
				if (role === "owner") return fail(403, "this deployment keeps one owner; a new one is not made from here");
				if (role !== "member") {
					const refused = ownerOnly(me, "make an admin");
					if (refused) return refused;
				}
				change.role = role;
			}
			if (found.role === "owner" && me.role !== "owner") return fail(403, "only the owner may change the owner");
			if (id === me.userId && change.state === "disabled") return fail(409, "you cannot turn your own account off");
			if (!(await store.updateUser(id, change))) return fail(404, "no such person");
			const after = await store.user(id);
			return after ? json(userView(after)) : fail(404, "no such person");
		}),
	);

	router.del(
		"/api/v1/users/:id",
		route(async (_req, params, me) => {
			const id = idOf(params["id"]);
			if (!id) return fail(404, "no such person");
			const found = await store.user(id);
			if (!found) return fail(404, "no such person");
			// One owner always stays: the deployment would have nobody who may set it up again.
			if (found.role === "owner") return fail(409, "the owner cannot be removed; this deployment keeps one");
			if (id === me.userId) return fail(409, "you cannot remove your own account");
			if (!(await store.deleteUser(id))) return fail(404, "no such person");
			return new Response(null, { status: 204 });
		}),
	);

	// --- API keys ----------------------------------------------------------

	router.get(
		"/api/v1/auth/keys",
		route(async (_req, _params, me) => {
			const list = await store.keys(me.role === "owner", me.userId);
			const names = new Map((await store.users()).map((user) => [user.id, user.name] as const));
			return json({ keys: list.map((key) => keyView(key, names)) });
		}),
	);

	router.post(
		"/api/v1/auth/keys",
		route(async (req, _params, me) => {
			const body = await readJson(req);
			if (!body) return fail(400, "send json");
			// `name` is what this deployment calls it; `label` is what the page sends.
			const name = (str(body["name"]) || str(body["label"])).trim();
			if (!name || name.length > MAX_KEY_NAME) return fail(400, `give the key a name of 1 to ${MAX_KEY_NAME} characters`);
			const key = newKey();
			const made = await store.createKey(me.userId, name, key.slice(0, KEY_SHOWN), sha256(key));
			// The one time the key itself is written out; only its hash was kept.
			return json({ id: made.id, name, label: name, key, prefix: key.slice(0, KEY_SHOWN), created_at: made.created_at, hint: `…${key.slice(KEY_PREFIX.length, KEY_SHOWN)}` }, 201);
		}),
	);

	router.del(
		"/api/v1/auth/keys/:id",
		route(async (_req, params, me) => {
			const id = idOf(params["id"]);
			if (!id) return fail(404, "no such key");
			if (!(await store.deleteKey(id, me.role === "owner", me.userId))) return fail(404, "no such key");
			return new Response(null, { status: 204 });
		}),
	);

	// --- signed-in devices -------------------------------------------------

	router.get(
		"/api/v1/auth/sessions",
		route(async (_req, _params, me) => {
			const rows = await store.sessions(me.userId);
			return json({
				sessions: rows.map((row) => ({
					id: row.id,
					device: deviceWords(row.user_agent),
					user_agent: row.user_agent,
					ip: row.ip,
					created_at: row.created_at,
					last_used_at: row.last_seen_at,
					last_seen_at: row.last_seen_at,
					expires_at: row.expires_at,
					current: row.id === me.sessionId,
				})),
			});
		}),
	);

	// Every device but this one, which is what the account page's "sign out other devices" asks for.
	router.del(
		"/api/v1/auth/sessions",
		route(async (_req, _params, me) => json({ ended: await store.deleteOtherSessions(me.userId, me.sessionId) })),
	);

	router.del(
		"/api/v1/auth/sessions/:sid",
		route(async (_req, params, me) => {
			const sid = params["sid"] ?? "";
			if (!sid) return fail(404, "no such device");
			if (!(await store.deleteSession(me.userId, sid))) return fail(404, "no such device");
			return new Response(null, { status: 204 });
		}),
	);

	// --- invite links ------------------------------------------------------

	const listInvites = route(async () => json({ invites: (await store.invites()).map(inviteView) }));

	const makeInvite = route(async (req, _params, me) => {
		const body = await readJson(req);
		if (!body) return fail(400, "send json");
		const role = str(body["role"]) || "member";
		if (!isRole(role) || role === "owner") return fail(400, "role must be admin or member");
		if (role === "admin") {
			const refused = ownerOnly(me, "invite another admin");
			if (refused) return refused;
		}
		const days = body["days"] === undefined ? INVITE_DAYS : Number(body["days"]);
		if (!Number.isInteger(days) || days < 0 || days > MAX_INVITE_DAYS) return fail(400, `days is 0 for a link with no end date, or 1 to ${MAX_INVITE_DAYS}`);
		const note = str(body["note"]).trim().slice(0, MAX_NOTE);
		const token = newInviteToken();
		const id = sha256(token);
		const expiresAt = days === 0 ? null : new Date(Date.now() + days * 86400_000).toISOString();
		await store.createInvite({ id, role, note, createdBy: me.userId, expiresAt });
		const made = (await store.invites()).find((invite) => invite.id === id);
		// The token is written out here and nowhere else; the row keeps its hash.
		return json({ invite: made ? inviteView(made) : null, token, link: `/invite/${token}` }, 201);
	});

	const dropInvite = route(async (_req, params) => {
		const id = params["id"] ?? "";
		if (!id || !(await store.deleteInvite(id))) return fail(404, "no such invite");
		return new Response(null, { status: 204 });
	});

	for (const base of ["/api/v1/auth/invites", "/api/v1/users/invites"]) {
		router.get(base, listInvites);
		router.post(base, makeInvite);
		router.del(`${base}/:id`, dropInvite);
	}
}
