import { buildRequest, type Card, type Query } from "./card";
import { compileReader, readAnswer, ReaderError, type Item } from "./reader";

const PRIVATE_NAMES = [".local", ".internal", ".lan", ".home", ".localhost", ".test", ".invalid"];

/** A bare IPv4 in any spelling, or an IPv6, is refused: site cards name hosts. */
function isAddressLiteral(host: string): boolean {
	if (host.includes(":")) return true;
	if (/^\d+$/.test(host)) return true;
	return /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
}

/**
 * Refuses an address the server must not fetch: anything but https, a name in
 * a local namespace, or an IP literal (which is how loopback and a cloud
 * metadata endpoint would otherwise be reached through a card).
 */
export function publicAddress(address: string): URL {
	let url: URL;
	try {
		url = new URL(address);
	} catch {
		throw new SearchError("that address is not a web address", 400, "spec");
	}
	if (url.protocol !== "https:") throw new SearchError("a site must be reached over https", 400, "spec");
	// A trailing dot is the same name to DNS and a different string to every check.
	const host = url.hostname.toLowerCase().replace(/\.+$/, "");
	if (!host || host === "localhost" || PRIVATE_NAMES.some((suffix) => host === suffix.slice(1) || host.endsWith(suffix))) {
		throw new SearchError("that address is not a public site", 400, "spec");
	}
	if (isAddressLiteral(host)) throw new SearchError("a site is named, not an address", 400, "spec");
	// A public site's name always has a dot; a single word is an internal host.
	if (!host.includes(".")) throw new SearchError("that address is not a public site", 400, "spec");
	return url;
}

export class SearchError extends Error {
	constructor(
		message: string,
		readonly status = 502,
		readonly kind: "not_list" | "signed_out" | "blocked" | "too_big" | "spec" | "network" | "http" = "network",
	) {
		super(message);
		this.name = "SearchError";
	}
}

/** When each host was last asked, so one card never floods a site. */
const lastAsked = new Map<string, number>();

async function pace(host: string, gapMs: number, sleep: (ms: number) => Promise<void>): Promise<void> {
	const last = lastAsked.get(host) ?? 0;
	const wait = last + gapMs - Date.now();
	if (wait > 0) await sleep(wait);
	lastAsked.set(host, Date.now());
}

/** What {text} carries, as the card asks for it. */
export function shapeQuery(card: Card, query: Query): Query {
	const mode = card.search_text ?? "";
	const text = (query.text ?? "").trim();
	if (mode === "imdb") {
		// The id goes in {imdb}; the words are only a fallback for a card without one.
		return { ...query, text: query.imdb ? "" : text };
	}
	if (mode === "episode_number" && query.season && query.episode) {
		return { ...query, text: `${text} ${String(query.episode).padStart(2, "0")}`.trim() };
	}
	if (mode === "title" && text) return { ...query, text };
	return query;
}

export interface SearchOptions {
	card: Card;
	query: Query;
	fetchImpl?: typeof fetch;
	sleep?: (ms: number) => Promise<void>;
	timeoutMs?: number;
}

export interface SearchResult {
	address: string;
	url: string;
	items: Item[];
}

/**
 * One search against one card: build the request, keep to the card's pacing,
 * read the answer. The first address a card lists is the one it uses.
 */
export async function searchCard(options: SearchOptions): Promise<SearchResult> {
	const { card, query } = options;
	const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
	const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const address = card.addresses[0];
	if (!address) throw new SearchError("the card has no address", 400, "spec");
	let reader;
	try {
		reader = compileReader(card.reader, address);
	} catch (err) {
		if (err instanceof ReaderError) throw new SearchError(err.message, 400, "spec");
		throw err;
	}
	publicAddress(address);
	// A card says what its {text} holds: the title, an episode number, or an IMDb id.
	// With nothing to search for and a latest feed, the feed is what gets asked.
	const shaped = shapeQuery(card, query);
	const request = shaped.text || shaped.imdb ? card.search : (card.latest ?? card.search);
	const built = buildRequest(card, request, address, shaped);
	publicAddress(built.url);
	await pace(new URL(address).host, card.pacing.gap_ms, sleep);
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? card.pacing.timeout_ms);
	let response: Response;
	let text: string;
	try {
		response = await fetchImpl(built.url, {
			method: built.method,
			headers: built.headers,
			body: built.body,
			signal: controller.signal,
			// A redirect is followed by hand, so its address passes the same check.
			redirect: "manual",
		});
		let hops = 0;
		while (response.status >= 300 && response.status < 400 && hops < 2) {
			const where = response.headers.get("location") ?? "";
			const next = new URL(where, built.url);
			publicAddress(next.toString());
			hops += 1;
			response = await fetchImpl(next.toString(), { method: built.method, headers: built.headers, body: built.body, signal: controller.signal, redirect: "manual" });
		}
		if (!response.ok) throw new SearchError(`the site answered ${response.status}`, 502, "http");
		// The body is read inside the timeout, not after it.
		text = await response.text();
	} catch (err) {
		if (err instanceof SearchError) throw err;
		throw new SearchError(`the site did not answer within ${Math.round((options.timeoutMs ?? card.pacing.timeout_ms) / 1000)} s`, 504, "network");
	} finally {
		clearTimeout(timer);
	}
	try {
		return { address, url: built.url, items: readAnswer(reader, text) };
	} catch (err) {
		if (err instanceof ReaderError) throw new SearchError(err.message, 502, err.kind);
		throw err;
	}
}
