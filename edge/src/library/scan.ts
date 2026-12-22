import type { StoredObject } from "../storage/types";

/** Words that end a title in a release name; everything from the first one on is noise. */
const QUALITY_WORDS = [
	"1080p",
	"720p",
	"2160p",
	"480p",
	"576p",
	"4k",
	"uhd",
	"web",
	"webrip",
	"web-dl",
	"webdl",
	"bluray",
	"blu-ray",
	"brrip",
	"bdrip",
	"remux",
	"hdtv",
	"dvdrip",
	"dvd",
	"x264",
	"x265",
	"h264",
	"h265",
	"hevc",
	"avc",
	"aac",
	"ac3",
	"ddp",
	"dts",
	"truehd",
	"atmos",
	"hdr",
	"hdr10",
	"dv",
	"10bit",
	"8bit",
	"proper",
	"repack",
	"extended",
	"remastered",
	"internal",
	"multi",
	"dual",
	"subs",
	"subbed",
	"dubbed",
];

const VIDEO = /\.(mkv|mp4|avi|m4v|mov|ts|m2ts|wmv|flv|webm|mpg|mpeg|iso)$/i;

export interface ParsedTitle {
	name: string;
	year: number | null;
}

/**
 * A title and its year out of a folder or file name, the way a person reads
 * one: `流浪地球 (2019)` and `The.Wandering.Earth.2019.1080p.BluRay` both give
 * the same name, and everything from the first quality word on is dropped.
 */
export function parseTitle(raw: string): ParsedTitle {
	let text = raw.replace(VIDEO, "");
	text = text.replace(/[\[\](){}]/g, (mark) => (mark === "(" || mark === ")" ? mark : " "));
	text = text.replace(/[._]+/g, " ").replace(/\s+/g, " ").trim();

	let year: number | null = null;
	const bracketed = /\((\d{4})\)/.exec(text);
	if (bracketed) {
		year = Number(bracketed[1]);
		text = text.replace(bracketed[0], " ");
	} else {
		const trailing = /(?:^|\s)((?:19|20)\d{2})(?:\s|$)/.exec(text);
		if (trailing) {
			year = Number(trailing[1]);
			text = text.replace(trailing[0], " ");
		}
	}

	const words = text.split(" ").filter(Boolean);
	const kept: string[] = [];
	for (const word of words) {
		if (QUALITY_WORDS.includes(word.toLowerCase())) break;
		kept.push(word);
	}
	const name = (kept.join(" ") || words.join(" ")).replace(/\s+/g, " ").trim();
	return { name, year };
}

export interface FoundTitle extends ParsedTitle {
	/** The folder the files sit in, as a key in the store. */
	folder: string;
	files: number;
	size: number;
}

/**
 * The titles a library folder holds: one per folder, or one per loose video
 * file when the folder itself is flat.
 */
export function foundTitles(entries: StoredObject[]): FoundTitle[] {
	const found: FoundTitle[] = [];
	for (const entry of entries) {
		if (entry.dir) {
			const parsed = parseTitle(entry.name);
			if (parsed.name) found.push({ ...parsed, folder: entry.key, files: 0, size: 0 });
			continue;
		}
		if (!VIDEO.test(entry.name)) continue;
		const parsed = parseTitle(entry.name);
		if (parsed.name) found.push({ ...parsed, folder: entry.key, files: 1, size: entry.size });
	}
	return found;
}

export interface Match {
	found: FoundTitle;
	hit: { id: number; title: string; year: number | null; poster_path: string; backdrop_path: string; overview: string; language: string; score: number } | null;
	/** Why nothing matched, in the words a person reads. */
	reason: string;
}

/** Letters, digits and CJK kept; punctuation and spacing become one space on each side. */
function plain(text: string): string {
	return text
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
}

/** How close a search answer is to the name on disk: the same name wins, a shared start comes next. */
export function closeness(name: string, hit: { title: string; original_title?: string }): number {
	const wanted = plain(name);
	const titles = [hit.title, hit.original_title ?? ""].map(plain).filter(Boolean);
	if (titles.some((title) => title === wanted)) return 3;
	if (titles.some((title) => title.includes(wanted) || wanted.includes(title))) return 2;
	const first = wanted.split(" ")[0] ?? "";
	if (first.length >= 2 && titles.some((title) => title.split(" ")[0] === first)) return 1;
	return 0;
}

/** The best answer a search gave, and why it was or was not good enough. */
export function bestMatch(found: FoundTitle, hits: Array<{ id: number; title: string; original_title: string; year: number | null; poster_path: string; backdrop_path: string; overview: string; language: string; score: number }>): { hit: Match["hit"]; reason: string } {
	if (hits.length === 0) return { hit: null, reason: "no film with that name" };
	const sameYear = found.year ? hits.filter((hit) => hit.year === found.year) : hits;
	const pool = sameYear.length > 0 ? sameYear : hits;
	const scored = pool
		.map((hit) => ({ hit, close: closeness(found.name, hit) }))
		.filter((entry) => entry.close > 0)
		.sort((a, b) => b.close - a.close || b.hit.score - a.hit.score);
	const first = scored[0];
	if (!first) return { hit: null, reason: "the search answers were for other films" };
	return { hit: first.hit, reason: "" };
}
