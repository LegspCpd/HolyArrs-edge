import type { Db } from "../db";
import { fail, json, readJson } from "../http";
import type { Router } from "../router";
import { ALERT_KINDS, alertKindOf, MyStore } from "../stores/my";

/** Who is asking, the same shape the requests routes take. */
export interface WhoAmI {
	userId: number;
	owner: boolean;
}

export type MyWho = (req: Request) => Promise<WhoAmI | Response>;

/** What this deployment cannot do is answered in the page's own shape, with the reason. */
const NO_ALERT_SENDER = "this deployment runs no alert sender, so these preferences are kept and nothing is sent from them";
const NO_CALENDAR = "this deployment serves no calendar feed, so there is no address for a calendar app to read";
const NO_DECISIONS = "nothing waits for a decision here: this deployment keeps no import conflicts to choose between";

/** A title id from a body or a path, or 0 when it is not one. */
function titleIdOf(value: unknown): number {
	const id = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
	return Number.isSafeInteger(id) && id > 0 ? id : 0;
}

/**
 * A person's own side of the app: the titles they follow or have watched, the
 * Alerts they want, and the two panels this deployment answers empty.
 */
export function registerMyRoutes(router: Router, db: Db, who: MyWho): void {
	const my = new MyStore(db);

	const route = (handler: (req: Request, params: Record<string, string>, me: WhoAmI) => Promise<Response>) => async (req: Request, params: Record<string, string>) => {
		const answer = await who(req);
		if (answer instanceof Response) return answer;
		return handler(req, params, answer);
	};

	router.get(
		"/api/v1/my/follows",
		route(async (_req, _params, me) => json({ follows: await my.follows(me.userId) })),
	);

	router.post(
		"/api/v1/my/follows",
		route(async (req, _params, me) => {
			const body = await readJson(req);
			if (!body) return fail(400, "send json");
			const titleId = titleIdOf(body["title_id"]);
			if (!titleId) return fail(400, "title_id is a title's number");
			if (!(await my.follow(me.userId, titleId))) return fail(404, "no title with that id");
			return json({ ok: true, title_id: titleId }, 201);
		}),
	);

	router.del(
		"/api/v1/my/follows/:title_id",
		route(async (_req, params, me) => {
			const titleId = titleIdOf(params["title_id"]);
			if (!titleId) return fail(400, "title_id is a title's number");
			if (!(await my.unfollow(me.userId, titleId))) return fail(404, "not following that title");
			return json({ ok: true, title_id: titleId });
		}),
	);

	router.get(
		"/api/v1/my/watched",
		route(async (_req, _params, me) => json({ watched: await my.watched(me.userId) })),
	);

	router.post(
		"/api/v1/my/watched",
		route(async (req, _params, me) => {
			const body = await readJson(req);
			if (!body) return fail(400, "send json");
			const titleId = titleIdOf(body["title_id"]);
			if (!titleId) return fail(400, "title_id is a title's number");
			if (!(await my.markWatched(me.userId, titleId))) return fail(404, "no title with that id");
			return json({ ok: true, title_id: titleId }, 201);
		}),
	);

	router.del(
		"/api/v1/my/watched/:title_id",
		route(async (_req, params, me) => {
			const titleId = titleIdOf(params["title_id"]);
			if (!titleId) return fail(400, "title_id is a title's number");
			if (!(await my.unmarkWatched(me.userId, titleId))) return fail(404, "that title is not marked watched");
			return json({ ok: true, title_id: titleId });
		}),
	);

	const alerts = async (userId: number) => ({
		prefs: await my.prefs(userId),
		kinds: ALERT_KINDS,
		sending: false,
		reason: NO_ALERT_SENDER,
	});

	router.get(
		"/api/v1/my/alerts",
		route(async (_req, _params, me) => json(await alerts(me.userId))),
	);

	router.put(
		"/api/v1/my/alerts",
		route(async (req, _params, me) => {
			const body = await readJson(req);
			if (!body) return fail(400, "send json");
			const kind = alertKindOf(String(body["kind"] ?? ""));
			if (!kind) return fail(400, `kind is one of ${ALERT_KINDS.join(", ")}`);
			if (typeof body["on"] !== "boolean") return fail(400, "on is true or false");
			await my.setPref(me.userId, kind, body["on"]);
			return json(await alerts(me.userId));
		}),
	);

	router.get(
		"/api/v1/my/calendar-feed",
		route(async () => json({ url: "", on: false, reason: NO_CALENDAR })),
	);

	router.get(
		"/api/v1/needs-decision",
		route(async () => json({ items: [], count: 0, reason: NO_DECISIONS })),
	);
}
