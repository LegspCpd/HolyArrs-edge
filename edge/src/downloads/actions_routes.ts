import type { Router } from "../router";
import { fail, json, readJson, str } from "../http";
import type { Db } from "../db";
import { clientFor, DownloadError, type Client } from "./clients";
import { DownloadersStore } from "../stores/downloaders";
import { open } from "../secrets";

export type DownloadActionGuard = (req: Request) => Promise<Response | null>;

/** Where a torrent goes in the client's queue. */
export const PRIORITIES = ["up", "down", "top", "bottom"] as const;
export type Priority = (typeof PRIORITIES)[number];

/** What a bulk call asks of every item it names. */
export const BULK_ACTIONS = ["pause", "resume", "remove"] as const;
export type BulkAction = (typeof BULK_ACTIONS)[number];

export type ItemActionName = "priority" | "recheck" | "reannounce";

export interface ItemActionArgs {
	direction?: Priority;
}

/**
 * Whether the Downloader's client offers the action at all. A client that does
 * not gets a reason the route answers as a 400, so the page can say why.
 */
export type ItemActionResult = { supported: true } | { supported: false; reason: string };

const QBIT_PRIORITY: Record<Priority, string> = {
	up: "/api/v2/torrents/increasePrio",
	down: "/api/v2/torrents/decreasePrio",
	top: "/api/v2/torrents/topPrio",
	bottom: "/api/v2/torrents/bottomPrio",
};

/**
 * qBittorrent and Transmission hold the queue verbs on their own transport, not
 * on the `Client` surface every Downloader shares, so the helper reaches that
 * transport through the methods each class already keeps for its own calls.
 */
interface QbitTransport {
	call(path: string, init?: RequestInit): Promise<Response>;
	hashCall(path: string, id: string): Promise<void>;
}

interface TransmissionTransport {
	rpc<T>(method: string, args?: Record<string, unknown>): Promise<T>;
}

function priority(value: unknown): Priority | null {
	const text = str(value).toLowerCase();
	return (PRIORITIES as readonly string[]).includes(text) ? (text as Priority) : null;
}

function bulkAction(value: unknown): BulkAction | null {
	const text = str(value).toLowerCase();
	return (BULK_ACTIONS as readonly string[]).includes(text) ? (text as BulkAction) : null;
}

async function qbitPriority(client: Client, item: string, direction: Priority): Promise<void> {
	const transport = client as unknown as QbitTransport;
	try {
		await transport.hashCall(QBIT_PRIORITY[direction], item);
	} catch (err) {
		// qBittorrent answers 409 while its queue is turned off: there is no order to change.
		if (err instanceof DownloadError && err.message.includes("409")) {
			throw new DownloadError("qBittorrent has its queue turned off, so there is no order to change", 400);
		}
		throw err;
	}
}

/** Transmission orders by an absolute `queuePosition`, so the neighbours are read first. */
async function transmissionPriority(client: Client, item: string, direction: Priority): Promise<void> {
	const transport = client as unknown as TransmissionTransport;
	const answer = await transport.rpc<{ torrents?: Array<Record<string, unknown>> }>("torrent-get", { fields: ["id", "queuePosition"] });
	const queue = (answer.torrents ?? [])
		.map((row) => ({ id: Number(row["id"] ?? 0), position: Number(row["queuePosition"] ?? 0) }))
		.sort((a, b) => a.position - b.position || a.id - b.id);
	const at = queue.findIndex((row) => String(row.id) === item);
	if (at < 0) throw new DownloadError("Transmission has no such torrent", 404);
	const last = queue.length - 1;
	const target =
		direction === "top" ? 0 : direction === "bottom" ? last : direction === "up" ? Math.max(0, at - 1) : Math.min(last, at + 1);
	await transport.rpc("torrent-set", { ids: [Number(item)], queuePosition: target });
}

/**
 * One action on one queue item. A client that does not offer it says so instead
 * of pretending, and the route turns that into a 400 with the reason.
 */
export async function itemAction(client: Client, item: string, action: ItemActionName, args: ItemActionArgs = {}): Promise<ItemActionResult> {
	if (!item) return { supported: false, reason: "the item is missing" };

	if (client.kind === "qbit") {
		if (action === "priority") {
			const direction = priority(args.direction);
			if (!direction) return { supported: false, reason: `direction must be one of ${PRIORITIES.join(", ")}` };
			await qbitPriority(client, item, direction);
			return { supported: true };
		}
		const path = action === "recheck" ? "/api/v2/torrents/recheck" : "/api/v2/torrents/reannounce";
		await (client as unknown as QbitTransport).hashCall(path, item);
		return { supported: true };
	}

	if (client.kind === "transmission") {
		const transport = client as unknown as TransmissionTransport;
		if (action === "priority") {
			const direction = priority(args.direction);
			if (!direction) return { supported: false, reason: `direction must be one of ${PRIORITIES.join(", ")}` };
			await transmissionPriority(client, item, direction);
			return { supported: true };
		}
		if (action === "recheck") {
			await transport.rpc("torrent-verify", { ids: [Number(item)] });
			return { supported: true };
		}
		return { supported: false, reason: "reannounce is only offered for qBittorrent; Transmission would need restarting the torrent" };
	}

	if (action === "priority") return { supported: false, reason: `${client.kind} has no queue order to change` };
	if (action === "recheck") return { supported: false, reason: `${client.kind} has no way to check a download again` };
	return { supported: false, reason: `${client.kind} has no trackers to reannounce to` };
}

/** The categories the client knows, or an empty list and the reason there are none. */
export async function itemCategories(client: Client): Promise<{ categories: string[]; reason?: string }> {
	if (client.kind !== "qbit") return { categories: [], reason: `only qBittorrent keeps a list of categories, ${client.kind} does not` };
	const response = await (client as unknown as QbitTransport).call("/api/v2/torrents/categories");
	if (!response.ok) throw new DownloadError(`qBittorrent answered ${response.status}`, 502);
	const answer = (await response.json().catch(() => ({}))) as Record<string, unknown>;
	return { categories: Object.keys(answer).sort() };
}

/**
 * Per-item verbs and a bulk switch on the queue: priority, recheck, reannounce,
 * pause/resume/remove in one call, and the client's categories.
 */
export function registerDownloadActionRoutes(
	router: Router,
	options: { db: Db; secret: string; guard: DownloadActionGuard; fetchImpl?: typeof fetch },
): void {
	const store = new DownloadersStore(options.db);
	const clientOptions = options.fetchImpl ? { fetchImpl: options.fetchImpl } : {};

	const route = (handler: (req: Request, params: Record<string, string>) => Promise<Response>) => async (req: Request, params: Record<string, string>) => {
		const refused = await options.guard(req);
		if (refused) return refused;
		try {
			return await handler(req, params);
		} catch (err) {
			if (err instanceof DownloadError) return fail(err.status, err.message);
			return fail(500, "the client call failed");
		}
	};

	const clientForId = async (params: Record<string, string>): Promise<{ client: Client } | { missing: Response }> => {
		const record = await store.record(Number(params["id"] ?? 0));
		if (!record) return { missing: fail(404, "no such Downloader") };
		return { client: clientFor({ ...record, password: open(record.password, options.secret) }, clientOptions) };
	};

	for (const action of ["priority", "recheck", "reannounce"] as const) {
		router.post(
			`/api/v1/downloaders/:id/items/:item/${action}`,
			route(async (req, params) => {
				const body = await readJson(req);
				const item = params["item"] ?? "";
				if (action === "priority" && !priority(body?.["direction"])) {
					return fail(400, `direction must be one of ${PRIORITIES.join(", ")}`);
				}
				const found = await clientForId(params);
				if ("missing" in found) return found.missing;
				const direction = priority(body?.["direction"]);
				const result = await itemAction(found.client, item, action, direction ? { direction } : {});
				if (!result.supported) return fail(400, result.reason);
				return json({ ok: true });
			}),
		);
	}

	router.post(
		"/api/v1/downloaders/:id/bulk",
		route(async (req, params) => {
			const body = await readJson(req);
			const action = bulkAction(body?.["action"]);
			if (!action) return fail(400, `action must be one of ${BULK_ACTIONS.join(", ")}`);
			const ids = Array.isArray(body?.["ids"]) ? (body["ids"] as unknown[]).map((one) => str(one).trim()).filter((one) => one !== "") : [];
			if (ids.length === 0) return fail(400, "name the items to act on");
			if (ids.length > 500) return fail(400, "act on 500 items at most in one call");
			const deleteFiles = body?.["delete_files"] === true;
			const found = await clientForId(params);
			if ("missing" in found) return found.missing;

			const failed: Array<{ id: string; error: string }> = [];
			let done = 0;
			for (const id of ids) {
				try {
					if (action === "pause") await found.client.pause(id);
					else if (action === "resume") await found.client.resume(id);
					else await found.client.remove(id, deleteFiles);
					done += 1;
				} catch (err) {
					failed.push({ id, error: err instanceof DownloadError ? err.message : "the client call failed" });
				}
			}
			return json({ ok: failed.length === 0, done, failed });
		}),
	);

	router.get(
		"/api/v1/downloaders/:id/categories",
		route(async (_req, params) => {
			const found = await clientForId(params);
			if ("missing" in found) return found.missing;
			const answer = await itemCategories(found.client);
			return json({ categories: answer.categories, ...(answer.reason ? { reason: answer.reason } : {}) });
		}),
	);
}
