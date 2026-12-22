import { buildRequest, type Card, type Query } from "./card";
import { compileReader, readAnswer, ReaderError, type Item } from "./reader";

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
	const built = buildRequest(card, card.search, address, query);
	await pace(new URL(address).host, card.pacing.gap_ms, sleep);
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? card.pacing.timeout_ms);
	let response: Response;
	try {
		response = await fetchImpl(built.url, {
			method: built.method,
			headers: built.headers,
			body: built.body,
			signal: controller.signal,
			redirect: "follow",
		});
	} catch {
		throw new SearchError(`the site did not answer within ${Math.round((options.timeoutMs ?? card.pacing.timeout_ms) / 1000)} s`, 504, "network");
	} finally {
		clearTimeout(timer);
	}
	if (!response.ok) throw new SearchError(`the site answered ${response.status}`, 502, "http");
	const text = await response.text();
	try {
		return { address, url: built.url, items: readAnswer(reader, text) };
	} catch (err) {
		if (err instanceof ReaderError) throw new SearchError(err.message, 502, err.kind);
		throw err;
	}
}
