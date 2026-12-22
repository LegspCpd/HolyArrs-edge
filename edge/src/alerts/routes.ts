import type { Router } from "../router";
import { fail, json, readJson, str } from "../http";
import type { Db } from "../db";
import { ALERT_KINDS, sendAlert, AlertError, type AlertKind } from "./channels";
import { IntegrationsStore } from "../stores/integrations";
import { open, seal } from "../secrets";
import type { ImportGuard } from "../importer/routes";

function kindOf(value: unknown): AlertKind | null {
	const text = str(value).toLowerCase();
	return (ALERT_KINDS as string[]).includes(text) ? (text as AlertKind) : null;
}

/** The channels a message can go out on, and the message itself. */
export function registerAlertRoutes(router: Router, db: Db, secret: string, guard: ImportGuard, options: { fetchImpl?: typeof fetch } = {}): void {
	const store = new IntegrationsStore(db);
	const route = (handler: (req: Request, params: Record<string, string>) => Promise<Response>) => async (req: Request, params: Record<string, string>) => {
		const refused = await guard(req);
		if (refused) return refused;
		try {
			return await handler(req, params);
		} catch (err) {
			if (err instanceof AlertError) return fail(err.status, err.message);
			return fail(502, "the channel could not be reached");
		}
	};

	const idOf = (params: Record<string, string>): number => Number(params["id"] ?? 0);

	router.get(
		"/api/v1/alerts",
		route(async () => json({ channels: await store.channels(), kinds: ALERT_KINDS })),
	);

	router.post(
		"/api/v1/alerts",
		route(async (req) => {
			const body = await readJson(req);
			const kind = kindOf(body?.["kind"]);
			if (!kind) return fail(400, `kind is one of ${ALERT_KINDS.join(", ")}`);
			const name = str(body?.["name"]).trim();
			if (!name) return fail(400, "give the channel a name");
			const url = str(body?.["url"]).trim();
			if ((kind === "discord" || kind === "webhook") && !/^https:\/\/[^\s/]+/.test(url)) return fail(400, "a Discord or webhook channel needs an https address");
			const id = await store.createChannel({
				kind,
				name,
				url,
				token: seal(str(body?.["token"]), secret),
				target: str(body?.["target"]),
				enabled: body?.["enabled"] !== false,
			});
			return json({ id }, 201);
		}),
	);

	router.put(
		"/api/v1/alerts/:id",
		route(async (req, params) => {
			const body = await readJson(req);
			const kind = kindOf(body?.["kind"]);
			if (!kind) return fail(400, `kind is one of ${ALERT_KINDS.join(", ")}`);
			const token = typeof body?.["token"] === "string" && str(body["token"]) !== "" ? seal(str(body["token"]), secret) : undefined;
			const changed = await store.updateChannel(idOf(params), {
				kind,
				name: str(body?.["name"]).trim(),
				url: str(body?.["url"]).trim(),
				token,
				target: str(body?.["target"]),
				enabled: body?.["enabled"] !== false,
			});
			return changed ? json({ ok: true }) : fail(404, "no such channel");
		}),
	);

	router.del(
		"/api/v1/alerts/:id",
		route(async (_req, params) => ((await store.deleteChannel(idOf(params))) ? json({ ok: true }) : fail(404, "no such channel"))),
	);

	router.post(
		"/api/v1/alerts/:id/test",
		route(async (_req, params) => {
			const id = idOf(params);
			const channel = await store.channel(id);
			if (!channel) return fail(404, "no such channel");
			try {
				await sendAlert({ ...channel, token: open(channel.token, secret) }, "HolyArrs: this is a test message.", options);
				await store.noteChannelSend(id, "");
				return json({ ok: true });
			} catch (err) {
				const message = err instanceof AlertError ? err.message : "the channel did not answer";
				await store.noteChannelSend(id, message);
				return fail(502, message);
			}
		}),
	);

	/** One message to every channel that is on, or only to the ones named. */
	router.post(
		"/api/v1/alerts/notify",
		route(async (req) => {
			const body = await readJson(req);
			const message = str(body?.["message"]).trim();
			if (!message) return fail(400, "say what the message is");
			const wanted = Array.isArray(body?.["channel_ids"]) ? (body["channel_ids"] as unknown[]).map((entry) => Number(entry)) : null;
			const all = await store.enabledChannels();
			const channels = wanted ? all.filter((channel) => wanted.includes(channel.id)) : all;
			if (channels.length === 0) return fail(409, "no channel is switched on");
			const failed: string[] = [];
			for (const channel of channels) {
				try {
					await sendAlert({ ...channel, token: open(channel.token, secret) }, message, options);
					await store.noteChannelSend(channel.id, "");
				} catch (err) {
					failed.push(`${channel.name}: ${err instanceof Error ? err.message : "failed"}`);
					await store.noteChannelSend(channel.id, err instanceof Error ? err.message : "failed");
				}
			}
			return json({ sent: channels.length - failed.length, failed });
		}),
	);
}
