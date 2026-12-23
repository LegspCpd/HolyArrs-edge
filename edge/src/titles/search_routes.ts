// A title's search as a list, and what a person does with one release on it:
// send it to a Downloader, or turn it down with a reason in the event log.
// Nothing is grabbed by the search itself.

import type { Router } from "../router";
import type { Db } from "../db";
import { fail, json, readJson, str } from "../http";
import { cardById, cards } from "../catalogs";
import type { Card } from "../sources/card";
import type { Item } from "../sources/reader";
import { searchCard, SearchError } from "../sources/search";
import { goodEveryday, refuse, score, type PickRulesBody, type ReleaseView } from "../mediafiles/rules";
import { readName, stepFor } from "../mediafiles/releasename";
import { clientFor, DownloadError } from "../downloads/clients";
import { CoreStore } from "../stores/core";
import { DownloadersStore } from "../stores/downloaders";
import { TitlesStore, knownKind } from "../stores/titles";
import { open } from "../secrets";

/** One release a card offered, as the rules judged it. */
export interface ReleaseOption {
	card: string;
	title: string;
	size: number;
	/** The quality ladder step the name reads as, empty when it says nothing. */
	step: string;
	/** What the release is worth when the rules take it; 0 when they refuse it. */
	score: number;
	/** Why the rules pass it over, in the words a person reads; empty when they take it. */
	refused: string;
	link: string;
}

export interface ReleaseSearchOutcome {
	/** The releases, the ones the rules take first and best first; refused ones follow. */
	releases: ReleaseOption[];
	/** How many releases the cards offered, refused ones included. */
	considered: number;
	/** Why nothing was found or taken, in the words a person reads. */
	reasons: string[];
}

export interface ReleaseSearchOptions {
	cards: Card[];
	rules: PickRulesBody;
	query: { text: string; imdb?: string; season?: number; episode?: number; kind?: string };
	fetchImpl?: typeof fetch;
	sleep?: (ms: number) => Promise<void>;
	/** Cards asked at most, so one search never fans out over every site. */
	maxCards?: number;
	/** Releases returned at most; `considered` still counts every one judged. */
	limit?: number;
}

/**
 * One search: ask the cards, read each answer, turn every name into a step, let
 * the rules judge it, and list what came back. Nothing is sent anywhere.
 */
export async function searchReleases(options: ReleaseSearchOptions): Promise<ReleaseSearchOutcome> {
	const reasons: string[] = [];
	const found: ReleaseOption[] = [];
	let considered = 0;

	for (const card of options.cards.slice(0, options.maxCards ?? 6)) {
		let items: Item[] = [];
		try {
			const answer = await searchCard({ card, query: options.query, fetchImpl: options.fetchImpl, sleep: options.sleep });
			items = answer.items;
		} catch (err) {
			reasons.push(`${card.name}: ${err instanceof Error ? err.message : "the site could not be read"}`);
			continue;
		}
		if (items.length === 0) reasons.push(`${card.name}: nothing matched`);
		for (const item of items) {
			if (!item.link) continue;
			considered += 1;
			const step = stepFor(item.title);
			const view: ReleaseView = {
				title: item.title,
				step,
				protocol: item.link.startsWith("magnet:") ? "torrent" : "usenet",
				size: item.size ?? 0,
				traits: step ? readName(item.title).traits : [],
			};
			const release: ReleaseOption = { card: card.id, title: item.title, size: item.size ?? 0, step, score: 0, refused: "", link: item.link };
			if (!step) {
				release.refused = "the name does not say what quality it is";
			} else {
				const verdict = refuse(options.rules, view);
				if (verdict.ok) release.score = score(options.rules, view);
				else release.refused = verdict.reason;
			}
			found.push(release);
		}
	}

	if (!found.some((release) => release.refused === "")) reasons.push("no release passed the rules");
	found.sort((a, b) => Number(a.refused !== "") - Number(b.refused !== "") || b.score - a.score || a.size - b.size);
	return { releases: found.slice(0, options.limit ?? 100), considered, reasons };
}

export type TitleSearchGuard = (req: Request) => Promise<Response | null>;

export interface TitleSearchOptions {
	db: Db;
	/** The session secret, which opens a Downloader's sealed password. */
	secret: string;
	/** Called before a route runs; a Response it returns is sent instead. */
	guard: TitleSearchGuard;
	fetchImpl?: typeof fetch;
	/** The wait between two calls to one site; tests pass a no-op. */
	sleep?: (ms: number) => Promise<void>;
}

const LINK = /^(magnet:|https?:\/\/|nzb:\/\/)/i;

function number(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * The three ways a person works a search: run it for one title and see every
 * release the rules judged, send one to a Downloader, or turn one down so the
 * event log says why it was passed over.
 */
export function registerTitleSearchRoutes(router: Router, options: TitleSearchOptions): void {
	const titles = new TitlesStore(options.db);
	const downloaders = new DownloadersStore(options.db);
	const core = new CoreStore(options.db);
	const route = (handler: (req: Request, params: Record<string, string>) => Promise<Response>) => async (req: Request, params: Record<string, string>) => {
		const refused = await options.guard(req);
		if (refused) return refused;
		try {
			return await handler(req, params);
		} catch (err) {
			if (err instanceof SearchError) return fail(err.status, err.message);
			if (err instanceof DownloadError) return fail(err.status, err.message);
			return fail(500, "the search failed");
		}
	};

	/** The title a write names, or null when the id is one no title has. */
	const named = async (titleId: number) => (titleId ? titles.byId(titleId) : null);

	router.post(
		"/api/v1/titles/:id/search",
		route(async (req, params) => {
			const id = Number(params["id"] ?? 0);
			if (!Number.isInteger(id) || id <= 0) return fail(400, "the title id is a number");
			const title = await titles.byId(id);
			if (!title) return fail(404, "no such Title");
			if (!knownKind(title.kind)) return fail(400, "this kind of title can't be searched");
			const body = await readJson(req);

			const wanted = Array.isArray(body?.["card_ids"]) ? (body["card_ids"] as unknown[]).map((entry) => String(entry)) : null;
			const picked: Card[] = wanted
				? wanted.map((cardId) => cardById(cardId)).filter((card): card is Card => card !== null)
				: cards().filter((card) => card.kinds.includes(title.kind));
			if (picked.length === 0) return fail(400, "no site cards take that kind");

			const saved = await titles.rulesFor(id);
			const rules = saved?.body ? (saved.body as PickRulesBody) : goodEveryday();
			const outcome = await searchReleases({
				cards: picked,
				rules,
				query: {
					text: str(body?.["text"]).trim() || [title.name, title.year ? String(title.year) : ""].filter(Boolean).join(" "),
					imdb: title.imdb,
					kind: title.kind,
				},
				fetchImpl: options.fetchImpl,
				sleep: options.sleep,
			});
			return json({ releases: outcome.releases, considered: outcome.considered, reasons: outcome.reasons });
		}),
	);

	router.post(
		"/api/v1/releases/choose",
		route(async (req) => {
			const body = await readJson(req);
			if (!body) return fail(400, "send json");
			const downloaderId = number(body["downloader_id"]);
			if (!downloaderId) return fail(400, "say which downloader to send it to");
			const link = str(body["link"]).trim();
			if (!LINK.test(link)) return fail(400, "send a magnet, an http address or an nzb:// link");

			const downloader = await downloaders.record(downloaderId);
			if (!downloader) return fail(404, "no such Downloader");
			const titleId = number(body["title_id"]);
			const title = titleId ? await named(titleId) : null;
			if (titleId && !title) return fail(404, "no such Title");

			// The name a person picked by is what the queue and the row say it is.
			const name = str(body["name"]).trim() || link;
			await clientFor({ ...downloader, password: open(downloader.password, options.secret) }, { fetchImpl: options.fetchImpl }).add({
				link,
				name,
				category: downloader.category,
			});
			await downloaders.noteGrab({ downloaderId, clientId: "", title: name, link, category: downloader.category, size: 0 });
			await core.event("release.chosen", title?.name ?? name, `Sent ${name} to ${downloader.name}`, {
				title_id: titleId ?? 0,
				downloader_id: downloaderId,
				link,
				name,
			});
			return json({ ok: true, downloader: { id: downloader.id, kind: downloader.kind, name: downloader.name } }, 201);
		}),
	);

	router.post(
		"/api/v1/releases/turn-down",
		route(async (req) => {
			const body = await readJson(req);
			if (!body) return fail(400, "send json");
			const link = str(body["link"]).trim();
			if (!link) return fail(400, "say which release to turn down");
			const reason = str(body["reason"]).trim();
			if (reason.length > 500) return fail(400, "reason is at most 500 characters");
			const titleId = number(body["title_id"]);
			const title = titleId ? await named(titleId) : null;
			if (titleId && !title) return fail(404, "no such Title");

			await core.event("release.turned_down", title?.name ?? link, reason, { title_id: titleId ?? 0, link, reason });
			return json({ ok: true });
		}),
	);
}
