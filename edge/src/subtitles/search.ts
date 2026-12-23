import type { Router } from "../router";
import { fail, json, readJson, str } from "../http";
import {
	BUILTIN_SUBTITLE_PROVIDERS,
	languageMatches,
	normLanguage,
	noProviderReason,
	subtitleProviders,
	type SubtitleHit,
	type SubtitleProvider,
} from "./providers";

/** The site types and the reason an empty answer gives, for whoever calls a search. */
export * from "./providers";

/** How many subtitles one search answers with, newest sites first come last. */
const LIMIT = 50;

export interface SubtitleSearchOptions {
	providers?: SubtitleProvider[];
	title: string;
	year?: number;
	imdb?: string;
	language?: string;
	/** The fetch a provider makes its own requests with, so a test can stand in for the network. */
	fetchImpl?: typeof fetch;
	env?: Record<string, string | undefined>;
}

export interface SubtitleSearchResult {
	results: SubtitleHit[];
	/** The names of the sites that answered the search. */
	providers: string[];
	/** The names of the sites that failed; one failing site does not hide the others. */
	failed: string[];
	/** Why there is nothing to show, when there was no site to ask. */
	reason?: string;
}

function byBest(a: SubtitleHit, b: SubtitleHit): number {
	if (a.downloads !== b.downloads) return b.downloads - a.downloads;
	const title = a.title.localeCompare(b.title);
	if (title !== 0) return title;
	return a.provider.localeCompare(b.provider);
}

/**
 * Asks every site in turn for the title, keeps the subtitles in a language the
 * search asked for, and answers best first. A site that fails is named and
 * left out; the others still answer. No site at all is said out loud, because
 * an empty list would otherwise read as "this title has no subtitles".
 */
export async function searchSubtitles(options: SubtitleSearchOptions): Promise<SubtitleSearchResult> {
	const providers = subtitleProviders({ providers: options.providers ?? [...BUILTIN_SUBTITLE_PROVIDERS] });
	const reason = noProviderReason(providers, options.env ?? {});
	if (providers.length === 0) return { results: [], providers: [], failed: [], ...(reason ? { reason } : {}) };

	const title = options.title.trim();
	const want = normLanguage(options.language ?? "");
	const query = {
		title,
		...(options.year ? { year: options.year } : {}),
		...(options.imdb ? { imdb: options.imdb } : {}),
		...(options.language ? { language: options.language } : {}),
		...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
	};

	const asked: string[] = [];
	const failed: string[] = [];
	const hits: SubtitleHit[] = [];
	for (const site of providers) {
		asked.push(site.name);
		let found: SubtitleHit[];
		try {
			found = await site.search(query);
		} catch {
			failed.push(site.name);
			continue;
		}
		for (const one of Array.isArray(found) ? found : []) {
			if (!one || typeof one.url !== "string" || !one.url.trim()) continue;
			const language = normLanguage(str(one.language));
			if (want && !languageMatches(want, language)) continue;
			hits.push({
				provider: site.name,
				title: str(one.title).trim(),
				language,
				downloads: Number.isFinite(one.downloads) ? Math.max(0, Math.trunc(one.downloads)) : 0,
				url: one.url.trim(),
			});
		}
	}
	hits.sort(byBest);
	return { results: hits.slice(0, LIMIT), providers: asked, failed };
}

export type SubtitleSearchGuard = (req: Request) => Promise<Response | null>;

export interface SubtitleSearchRouteOptions {
	providers?: SubtitleProvider[];
	guard: SubtitleSearchGuard;
	env?: Record<string, string | undefined>;
	fetchImpl?: typeof fetch;
}

/**
 * Searching the sites for a subtitle, and listing the sites this deployment can
 * ask. Both answer honestly when no site is configured: the search says why it
 * is empty and the list is empty.
 */
export function registerSubtitleSearchRoutes(router: Router, options: SubtitleSearchRouteOptions): void {
	const route = (handler: (req: Request) => Promise<Response>) => async (req: Request): Promise<Response> => {
		const refused = await options.guard(req);
		if (refused) return refused;
		try {
			return await handler(req);
		} catch {
			return fail(502, "the subtitle sites could not be read");
		}
	};

	router.post(
		"/api/v1/subtitles/search",
		route(async (req) => {
			const body = await readJson(req);
			const title = str(body?.["title"]).trim();
			if (!title) return fail(400, "a search needs a title");
			const yearRaw = body?.["year"];
			const year = typeof yearRaw === "number" && Number.isFinite(yearRaw) ? Math.trunc(yearRaw) : Number.parseInt(str(yearRaw), 10);
			const out = await searchSubtitles({
				...(options.providers ? { providers: options.providers } : {}),
				title,
				...(Number.isFinite(year) && year > 0 ? { year } : {}),
				imdb: str(body?.["imdb"]).trim(),
				language: str(body?.["language"]).trim(),
				...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
				...(options.env ? { env: options.env } : {}),
			});
			return json({
				results: out.results,
				providers: out.providers,
				...(out.failed.length > 0 ? { failed: out.failed } : {}),
				...(out.reason ? { reason: out.reason } : {}),
			});
		}),
	);

	router.get(
		"/api/v1/subtitles/providers",
		route(async () => {
			const providers = subtitleProviders({ ...(options.providers ? { providers: options.providers } : {}) });
			return json({ providers: providers.map((one) => one.name) });
		}),
	);
}
