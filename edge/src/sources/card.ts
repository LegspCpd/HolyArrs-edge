import { imdb as imdbNumber } from "./values";
import type { Spec } from "./reader";

export interface CardRequest {
	method?: string;
	path: string;
	body?: unknown;
	headers?: Record<string, string>;
}

export interface Card {
	format: number;
	id: string;
	name: string;
	about: string;
	languages: string[];
	kinds: string[];
	private: boolean;
	addresses: string[];
	sign_in: { type: string };
	pacing: { gap_ms: number; per_hour: number; timeout_ms: number };
	search: CardRequest;
	latest?: CardRequest;
	search_text?: "title" | "episode_number" | "imdb" | "";
	categories?: Record<string, string[]>;
	reader: Spec;
	maintainers: string[];
}

export interface Query {
	text?: string;
	imdb?: string;
	tmdb?: string;
	tvdb?: string;
	season?: number;
	episode?: number;
	kind?: string;
	kinds?: string[];
	page?: number;
	limit?: number;
	key?: string;
	cookie?: string;
}

export class CardError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CardError";
	}
}

const ID = /^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$/;
const SLOT = /\{([a-z_]+)\}/g;

/** Checks a card the way the site list does, and names every problem it finds. */
export function checkCard(raw: unknown): Card {
	const problems: string[] = [];
	const card = raw as Partial<Card> | null;
	if (!card || typeof card !== "object") throw new CardError("not a card");
	if (card.format !== 1) problems.push("format must be 1");
	if (!card.id || !ID.test(card.id)) problems.push(`id "${String(card.id)}": use 1-40 lowercase letters, numbers and dashes`);
	if (!card.name || !card.name.trim() || card.name.length > 60) problems.push("name: 1-60 characters");
	if (!card.about || card.about.length > 160) problems.push("about: 1-160 characters");
	if (!Array.isArray(card.addresses) || card.addresses.length === 0) problems.push("addresses: at least one");
	for (const address of card.addresses ?? []) {
		if (!/^https:\/\/[^/]+$/.test(address)) problems.push(`address "${address}": https:// and no path`);
	}
	const pacing = card.pacing;
	if (!pacing || !Number.isFinite(pacing.gap_ms) || pacing.gap_ms < 500 || pacing.gap_ms > 600_000) problems.push("pacing.gap_ms: 500 to 600000");
	if (!pacing || !Number.isFinite(pacing.per_hour) || pacing.per_hour < 1 || pacing.per_hour > 3600) problems.push("pacing.per_hour: 1 to 3600");
	if (!pacing || !Number.isFinite(pacing.timeout_ms) || pacing.timeout_ms < 2000 || pacing.timeout_ms > 60_000) problems.push("pacing.timeout_ms: 2000 to 60000");
	if (!card.search || typeof card.search.path !== "string" || !card.search.path) problems.push("search.path is required");
	if (!card.reader) problems.push("reader is required");
	if (!Array.isArray(card.kinds) || card.kinds.length === 0) problems.push("kinds: at least one of movie, tv, music, book");
	for (const kind of card.kinds ?? []) {
		if (!["movie", "tv", "music", "book"].includes(kind)) problems.push(`kinds: "${kind}" is not movie, tv, music or book`);
	}
	if (problems.length > 0) throw new CardError(problems.join("; "));
	return card as Card;
}

export interface Built {
	method: string;
	url: string;
	headers: Record<string, string>;
	body?: string;
}

/** The values a request may use, each escaped on its own and joined with a plain comma. */
export function slotValues(card: Card, query: Query): Map<string, string[]> {
	const values = new Map<string, string[]>([
		["text", [query.text ?? ""]],
		["key", [query.key ?? ""]],
		["cookie", [query.cookie ?? ""]],
		["tmdb", [query.tmdb ?? ""]],
		["tvdb", [query.tvdb ?? ""]],
	]);
	const number = imdbNumber(query.imdb ?? "");
	if (number) {
		values.set("imdb_number", [number.padStart(7, "0")]);
		values.set("imdb", [`tt${number.padStart(7, "0")}`]);
	}
	if (query.season && query.season > 0) values.set("season", [String(query.season)]);
	if (query.episode && query.episode > 0) values.set("episode", [String(query.episode)]);
	if (query.page && query.page > 0) values.set("page", [String(query.page)]);
	if (query.limit && query.limit > 0) values.set("limit", [String(query.limit)]);
	const categories: string[] = [];
	for (const kind of [query.kind, ...(query.kinds ?? [])]) {
		for (const id of (kind && card.categories?.[kind]) || []) if (!categories.includes(id)) categories.push(id);
	}
	if (categories.length > 0) {
		values.set("categories", categories);
		values.set("category", [categories[0] as string]);
	}
	return values;
}

/** Fills a card's request for one address. */
export function buildRequest(card: Card, request: CardRequest, address: string, query: Query): Built {
	const values = slotValues(card, query);
	const fill = (text: string, escape: (value: string) => string): string =>
		text.replace(SLOT, (_whole, name: string) => (values.get(name) ?? [""]).map(escape).join(","));

	const [path, search] = splitOnce(request.path, "?");
	const filledPath = dropEmpty(fill(path ?? "", encodeURIComponent));
	const filledQuery = search ? dropEmpty(fill(search, encodeURIComponent)) : "";
	const url = `${address}${filledPath}${filledQuery ? `?${filledQuery}` : ""}`;

	const headers: Record<string, string> = {};
	for (const [name, value] of Object.entries(request.headers ?? {})) headings(headers, name, value, values);
	let body: string | undefined;
	if (request.body !== undefined) {
		body = JSON.stringify(fillJson(request.body, values));
		headers["content-type"] = "application/json";
	}
	return { method: (request.method ?? "GET").toUpperCase(), url, headers, body };
}

function headings(headers: Record<string, string>, name: string, value: string, values: Map<string, string[]>): void {
	headers[name.toLowerCase()] = value.replace(SLOT, (_whole, slot: string) => (values.get(slot) ?? []).join(","));
}

function splitOnce(text: string, mark: string): [string, string?] {
	const at = text.indexOf(mark);
	return at < 0 ? [text] : [text.slice(0, at), text.slice(at + 1)];
}

/** `?a=&b=1` → `?b=1`, so an unused slot never sends an empty parameter. */
function dropEmpty(query: string): string {
	const kept = query
		.split("&")
		.filter((pair) => pair !== "")
		.filter((pair) => {
			const at = pair.indexOf("=");
			return at < 0 || pair.slice(at + 1) !== "";
		});
	return kept.join("&");
}

/** The slots whose value is a number, so a name that happens to be digits stays a name. */
const NUMERIC_SLOTS = new Set(["season", "episode", "page", "limit", "imdb_number", "tmdb", "tvdb"]);

/** A bare `{slot}` in a JSON body keeps the value's own type: a list stays a list, a number a number. */
function fillJson(value: unknown, values: Map<string, string[]>): unknown {
	if (typeof value === "string") {
		const only = /^\{([a-z_]+)\}$/.exec(value);
		if (only?.[1]) {
			const slot = only[1];
			const list = values.get(slot) ?? [];
			if (list.length === 0) return undefined;
			if (slot === "categories" || slot === "category") return list;
			if (list.length > 1) return list;
			const single = list[0] as string;
			return NUMERIC_SLOTS.has(slot) && /^\d+$/.test(single) ? Number(single) : single;
		}
		return value.replace(SLOT, (_whole, slot: string) => (values.get(slot) ?? []).join(","));
	}
	if (Array.isArray(value)) return value.map((entry) => fillJson(entry, values)).filter((entry) => entry !== undefined);
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
			const filled = fillJson(entry, values);
			if (filled !== undefined) out[key] = filled;
		}
		return out;
	}
	return value;
}
