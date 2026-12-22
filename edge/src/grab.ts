import type { Card } from "./sources/card";
import { searchCard } from "./sources/search";
import type { Item } from "./sources/reader";
import { refuse, score, type PickRulesBody, type ReleaseView } from "./mediafiles/rules";
import { readName, stepFor } from "./mediafiles/releasename";

export interface Considered {
	card: string;
	title: string;
	step: string;
	score: number;
	refused: string;
}

export interface GrabChoice {
	card: string;
	title: string;
	link: string;
	step: string;
	score: number;
	size: number;
}

export interface GrabOutcome {
	grabbed: GrabChoice | null;
	considered: Considered[];
	/** Why nothing was grabbed, in the words a person reads. */
	reasons: string[];
}

export interface GrabOptions {
	cards: Card[];
	rules: PickRulesBody;
	/** The words to search for; IMDb and season/episode fill the card's slots. */
	query: { text: string; imdb?: string; season?: number; episode?: number; kind?: string };
	/** Sends the winner to the downloader. */
	add: (choice: GrabChoice) => Promise<void>;
	fetchImpl?: typeof fetch;
	sleep?: (ms: number) => Promise<void>;
	/** Cards asked at most, so one grab never fans out over every site. */
	maxCards?: number;
}

/**
 * One grab: ask the cards, read each answer, turn every name into a step, let
 * the rules refuse what they refuse, and pick the best of what is left.
 */
export async function grab(options: GrabOptions): Promise<GrabOutcome> {
	const considered: Considered[] = [];
	const reasons: string[] = [];
	const candidates: GrabChoice[] = [];
	const cards = options.cards.slice(0, options.maxCards ?? 6);

	for (const card of cards) {
		let items: Item[] = [];
		try {
			const found = await searchCard({ card, query: options.query, fetchImpl: options.fetchImpl, sleep: options.sleep });
			items = found.items;
		} catch (err) {
			reasons.push(`${card.name}: ${err instanceof Error ? err.message : "the site could not be read"}`);
			continue;
		}
		if (items.length === 0) reasons.push(`${card.name}: nothing matched`);
		for (const item of items) {
			if (!item.link) continue;
			const step = stepFor(item.title);
			const view: ReleaseView = {
				title: item.title,
				step,
				protocol: item.link.startsWith("magnet:") ? "torrent" : "usenet",
				size: item.size ?? 0,
				traits: step ? readName(item.title).traits : [],
			};
			if (!step) {
				considered.push({ card: card.id, title: item.title, step, score: 0, refused: "the name does not say what quality it is" });
				continue;
			}
			const verdict = refuse(options.rules, view);
			if (!verdict.ok) {
				considered.push({ card: card.id, title: item.title, step, score: 0, refused: verdict.reason });
				continue;
			}
			const points = score(options.rules, view);
			considered.push({ card: card.id, title: item.title, step, score: points, refused: "" });
			candidates.push({ card: card.id, title: item.title, link: item.link, step, score: points, size: item.size ?? 0 });
		}
	}

	if (candidates.length === 0) {
		if (reasons.length === 0) reasons.push("no release passed the rules");
		return { grabbed: null, considered, reasons };
	}
	candidates.sort((a, b) => b.score - a.score || a.size - b.size);
	const winner = candidates[0] as GrabChoice;
	await options.add(winner);
	return { grabbed: winner, considered, reasons };
}
