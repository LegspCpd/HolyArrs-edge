import type { Router } from "../router";
import { fail, json, readJson, str } from "../http";
import type { Db } from "../db";
import { open, seal } from "../secrets";
import { cards, cardById } from "../catalogs";
import { SourcesStore, isBridgeKind, type BridgeKind, type SourceKind, type SourceRecord, type SourceView } from "../stores/sources";
import type { Card } from "./card";
import { rssRows, type Item } from "./reader";
import { searchCard } from "./search";
import { count, date, infoHash, size } from "./values";

/** A bridge said something the person has to read. */
export class BridgeError extends Error {
	constructor(
		message: string,
		readonly status = 502,
	) {
		super(message);
		this.name = "BridgeError";
	}
}

export type SourceManageGuard = (req: Request) => Promise<Response | null>;

export interface SourceManageOptions {
	db: Db;
	secret: string;
	guard: SourceManageGuard;
	fetchImpl?: typeof fetch;
}

/** One result, saying which source it came from. */
export interface SourceItem extends Item {
	source_id: number;
	source: string;
	kind: SourceKind;
}

interface Asked {
	id: number;
	name: string;
	kind: SourceKind;
	ok: boolean;
	count: number;
	error: string;
}

function cardList(): Card[] {
	return cards();
}

/**
 * A built-in card sits in the same list as the bridges under a negative id, so
 * it never meets a stored row's own id and nothing has to be written for it.
 */
export function builtinSources(): SourceView[] {
	return cardList().map((card, index) => ({
		id: -(index + 1),
		kind: "builtin" as const,
		name: card.name,
		url: card.addresses[0] ?? "",
		category: "",
		enabled: true,
		has_api_key: false,
		last_test_at: null,
		last_test_version: "",
		last_test_error: "",
		added_at: null,
		removable: false,
		about: card.about,
		languages: card.languages,
	}));
}

export function builtinCard(id: number): Card | null {
	if (!Number.isInteger(id) || id >= 0) return null;
	return cardList()[-id - 1] ?? null;
}

export function builtinIdOf(card: Card): number {
	return -(cardList().findIndex((one) => one.id === card.id) + 1);
}

function bridgeAddress(raw: unknown): string {
	const url = str(raw).trim().replace(/\/+$/, "");
	if (!/^https?:\/\/[^\s/]+/.test(url)) throw new BridgeError("the address must start with http:// or https://", 400);
	return url;
}

/** Reads a bridge's answer within a timeout, so a search never waits forever. */
async function ask(url: string, fetchImpl: typeof fetch, name: string, timeoutMs = 15_000): Promise<{ body: string; headers: Headers }> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await fetchImpl(url, { method: "GET", signal: controller.signal, headers: { accept: "*/*" } });
		const body = await response.text();
		if (response.status === 401 || response.status === 403) throw new BridgeError(`${name} turned down the key`);
		if (!response.ok) throw new BridgeError(`${name} answered ${response.status}`);
		return { body, headers: response.headers };
	} catch (err) {
		if (err instanceof BridgeError) throw err;
		throw new BridgeError(`${name} did not answer within ${Math.round(timeoutMs / 1000)} s`);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * What a test asks: Jackett's caps through one site id, or Prowlarr's health
 * list. Jackett answers a wrong key with status 200 and an error element, so
 * the body decides either way.
 */
async function testBridge(record: SourceRecord, apiKey: string, fetchImpl: typeof fetch): Promise<string> {
	const key = encodeURIComponent(apiKey);
	if (record.kind === "jackett") {
		const asked = `${record.url}/api/v2.0/indexers/all/results/torznab/api?t=caps&apikey=${key}`;
		const { body } = await ask(asked, fetchImpl, record.name);
		if (/<error\b/i.test(body)) {
			const said = /description="([^"]*)"/i.exec(body)?.[1] ?? "";
			throw new BridgeError(said ? `${record.name} answered an error: ${said}` : `${record.name} answered an error`);
		}
		const named = /<server[^>]*\btitle="([^"]*)"/i.exec(body)?.[1]?.trim() ?? "";
		const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(body)?.[1]?.trim() ?? "";
		if (!/<caps\b/i.test(body) && !title) throw new BridgeError("that address answers, but not like Jackett");
		return named || title || "Jackett";
	}
	const asked = `${record.url}/api/v1/health?apikey=${key}`;
	const { body, headers } = await ask(asked, fetchImpl, record.name);
	let list: unknown;
	try {
		list = JSON.parse(body) as unknown;
	} catch {
		throw new BridgeError(`that address answers, but not like Prowlarr`);
	}
	if (!Array.isArray(list)) throw new BridgeError(`that address answers, but not like Prowlarr`);
	return headers.get("x-application-version") ?? "";
}

/** A torznab entry, whose seeders and hash ride in `torznab:attr` elements. */
function torznabItems(raw: string): Item[] {
	const items: Item[] = [];
	for (const row of rssRows(raw)) {
		const title = row.get("title").replace(/\s+/g, " ").trim();
		if (!title) continue;
		const link = row.get("link") || row.get("enclosure@url");
		const seeders = count(row.get("attr:seeders"));
		const leechers = count(row.get("attr:peers"));
		const published = date(row.get("pubDate") || row.get("published"));
		const bytes = size(row.get("size")) || size(row.get("enclosure@length"));
		items.push({
			title,
			link,
			info_hash: infoHash(row.get("attr:infohash") || link),
			size: bytes,
			seeders: seeders ?? undefined,
			leechers: leechers ?? undefined,
			published: published || undefined,
		});
	}
	return items;
}

/** Prowlarr's own search answer: a list of releases rather than a feed. */
function prowlarrItems(raw: string): Item[] {
	let list: unknown;
	try {
		list = JSON.parse(raw) as unknown;
	} catch {
		throw new BridgeError("Prowlarr answered with something that is not its result list");
	}
	if (!Array.isArray(list)) throw new BridgeError("Prowlarr answered with something that is not its result list");
	const items: Item[] = [];
	for (const entry of list as Array<Record<string, unknown>>) {
		if (!entry || typeof entry !== "object") continue;
		const title = str(entry["title"]).replace(/\s+/g, " ").trim();
		if (!title) continue;
		const link = str(entry["magnetUrl"]) || str(entry["downloadUrl"]) || str(entry["guid"]);
		const seeders = typeof entry["seeders"] === "number" ? (entry["seeders"] as number) : count(str(entry["seeders"]));
		const leechers = typeof entry["leechers"] === "number" ? (entry["leechers"] as number) : count(str(entry["leechers"]));
		const bytes = typeof entry["size"] === "number" ? (entry["size"] as number) : size(str(entry["size"]));
		items.push({
			title,
			link,
			info_hash: infoHash(str(entry["infoHash"]) || link),
			size: bytes,
			seeders: seeders ?? undefined,
			leechers: leechers ?? undefined,
			published: date(str(entry["publishDate"])) || undefined,
		});
	}
	return items;
}

/** One search against one bridge, in the answer's own shape. */
async function searchBridge(record: SourceRecord, apiKey: string, text: string, fetchImpl: typeof fetch): Promise<Item[]> {
	const key = encodeURIComponent(apiKey);
	const asked =
		record.kind === "jackett"
			? `${record.url}/api/v2.0/indexers/all/results/torznab/api?t=search&q=${encodeURIComponent(text)}&apikey=${key}`
			: `${record.url}/api/v1/search?type=search&query=${encodeURIComponent(text)}&apikey=${key}`;
	const { body } = await ask(asked, fetchImpl, record.name);
	return /^\s*[[{]/.test(body) ? prowlarrItems(body) : torznabItems(body);
}

function isDuplicate(err: unknown): boolean {
	const message = err instanceof Error ? err.message : String(err);
	return /duplicate key value|unique constraint/i.test(message);
}

/**
 * The bridges the person adds: a Jackett or Prowlarr is kept here with its key
 * sealed, tested against the app it points at, and searched beside the built-in
 * site cards, whose searching this module hands to the card reader.
 */
export function registerSourceManageRoutes(router: Router, options: SourceManageOptions): void {
	const store = new SourcesStore(options.db);
	const fetchImpl = options.fetchImpl ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
	const route = (handler: (req: Request, params: Record<string, string>) => Promise<Response>) => async (req: Request, params: Record<string, string>) => {
		const refused = await options.guard(req);
		if (refused) return refused;
		try {
			return await handler(req, params);
		} catch (err) {
			if (err instanceof BridgeError) return fail(err.status, err.message);
			return fail(502, "the source could not be reached");
		}
	};

	const idOf = (params: Record<string, string>): number => Number(params["id"] ?? 0);

	router.get(
		"/api/v1/sources",
		route(async () => json({ sources: [...builtinSources(), ...(await store.list())], kinds: ["builtin", "jackett", "prowlarr"] })),
	);

	router.post(
		"/api/v1/sources",
		route(async (req) => {
			const body = await readJson(req);
			const kind = str(body?.["kind"]).toLowerCase();
			if (!isBridgeKind(kind)) return fail(400, "kind is one of jackett, prowlarr");
			const name = str(body?.["name"]).trim();
			if (!name) return fail(400, "give the source a name");
			const url = bridgeAddress(body?.["url"]);
			try {
				const id = await store.create({
					kind,
					name,
					url,
					apiKey: seal(str(body?.["api_key"]).trim(), options.secret),
					category: str(body?.["category"]).trim(),
					enabled: body?.["enabled"] !== false,
				});
				return json({ id }, 201);
			} catch (err) {
				if (isDuplicate(err)) return fail(409, "that address is already added");
				throw err;
			}
		}),
	);

	router.put(
		"/api/v1/sources/:id",
		route(async (req, params) => {
			const id = idOf(params);
			if (id < 0) return fail(409, "a built-in site cannot be changed");
			const record = await store.record(id);
			if (!record) return fail(404, "no such source");
			const body = await readJson(req);
			const kind = isBridgeKind(str(body?.["kind"]).toLowerCase()) ? (str(body?.["kind"]).toLowerCase() as BridgeKind) : record.kind;
			const key = str(body?.["api_key"]).trim();
			const changed = await store.update(id, {
				kind,
				name: str(body?.["name"]).trim() || record.name,
				url: bridgeAddress(str(body?.["url"]).trim() || record.url),
				category: typeof body?.["category"] === "string" ? str(body["category"]).trim() : record.category,
				enabled: typeof body?.["enabled"] === "boolean" ? body["enabled"] === true : record.enabled,
				...(key ? { apiKey: seal(key, options.secret) } : {}),
			});
			return changed ? json({ ok: true }) : fail(404, "no such source");
		}),
	);

	router.del(
		"/api/v1/sources/:id",
		route(async (_req, params) => {
			const id = idOf(params);
			if (id < 0) return fail(409, "a built-in site cannot be removed");
			return (await store.del(id)) ? json({ ok: true }) : fail(404, "no such source");
		}),
	);

	router.post(
		"/api/v1/sources/:id/test",
		route(async (_req, params) => {
			const id = idOf(params);
			if (id < 0) return fail(409, "a built-in site is checked by the app");
			const record = await store.record(id);
			if (!record) return fail(404, "no such source");
			try {
				const version = await testBridge(record, open(record.apiKey, options.secret), fetchImpl);
				await store.noteTest(id, version, "");
				return json({ ok: true, version });
			} catch (err) {
				const message = err instanceof BridgeError ? err.message : "the source did not answer";
				await store.noteTest(id, "", message);
				return fail(err instanceof BridgeError ? err.status : 502, message);
			}
		}),
	);

	router.post(
		"/api/v1/sources/search",
		route(async (req) => {
			const body = await readJson(req);
			const text = str(body?.["text"]).trim();

			// A card search by id: what the sites page already asks for.
			const cardId = str(body?.["id"]);
			if (cardId) {
				const card = cardById(cardId);
				if (!card) return fail(404, "no such site");
				const result = await searchCard({ card, query: { text, imdb: str(body?.["imdb"]), tmdb: str(body?.["tmdb"]), tvdb: str(body?.["tvdb"]) }, fetchImpl });
				return json({ id: cardId, address: result.address, url: result.url, count: result.items.length, items: result.items });
			}

			if (!text) return fail(400, "say what to search for");
			const kindFilter = str(body?.["kind"]).trim().toLowerCase();
			const wantedIds = Array.isArray(body?.["source_ids"])
				? (body["source_ids"] as unknown[]).map((entry) => Number(entry)).filter((entry) => Number.isInteger(entry))
				: null;

			const bridges = (await store.enabled()).filter((record) => {
				if (kindFilter === "builtin") return false;
				if (kindFilter && record.kind !== kindFilter) return false;
				return wantedIds === null || wantedIds.includes(record.id);
			});
			// A card is searched only when the person names its kind or its id;
			// asking every built-in site at once would flood the sites.
			const wantedCards: Card[] = [];
			if (kindFilter === "builtin") wantedCards.push(...cardList());
			for (const id of wantedIds ?? []) {
				if (id >= 0) continue;
				const card = builtinCard(id);
				if (card && !wantedCards.includes(card)) wantedCards.push(card);
			}

			const report: Asked[] = [];
			const found: SourceItem[] = [];
			const seen = new Set<string>();
			const keep = (items: Item[], source: { id: number; name: string; kind: SourceKind }): number => {
				let kept = 0;
				for (const item of items) {
					const key = item.info_hash || item.link || `${source.id}:${item.title}`;
					if (seen.has(key)) continue;
					seen.add(key);
					found.push({ ...item, source_id: source.id, source: source.name, kind: source.kind });
					kept += 1;
				}
				return kept;
			};

			for (const record of bridges) {
				try {
					const items = await searchBridge(record, open(record.apiKey, options.secret), text, fetchImpl);
					report.push({ id: record.id, name: record.name, kind: record.kind, ok: true, count: keep(items, record), error: "" });
				} catch (err) {
					const message = err instanceof BridgeError ? err.message : "the source did not answer";
					report.push({ id: record.id, name: record.name, kind: record.kind, ok: false, count: 0, error: message });
				}
			}
			for (const card of wantedCards) {
				const id = builtinIdOf(card);
				try {
					const result = await searchCard({ card, query: { text }, fetchImpl });
					report.push({ id, name: card.name, kind: "builtin", ok: true, count: keep(result.items, { id, name: card.name, kind: "builtin" }), error: "" });
				} catch (err) {
					const message = err instanceof Error ? err.message : "the site did not answer";
					report.push({ id, name: card.name, kind: "builtin", ok: false, count: 0, error: message });
				}
			}

			if (report.length > 0 && report.every((one) => !one.ok)) return fail(502, report[0]?.error ?? "no source answered");
			found.sort((a, b) => (b.seeders ?? -1) - (a.seeders ?? -1) || a.title.localeCompare(b.title));
			return json({ text, count: found.length, items: found, sources: report });
		}),
	);
}
