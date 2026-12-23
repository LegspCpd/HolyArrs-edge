/**
 * The subtitle sites a search can ask. Nothing comes built in: an edge
 * deployment has no site of its own, and naming one is not enough to ask it,
 * because every site needs an adapter that reads its answers. A caller hands
 * its adapters in, so a deployment without one says so instead of pretending.
 */

/** What one search asks a site for. */
export interface SubtitleQuery {
	title: string;
	year?: number;
	imdb?: string;
	language?: string;
	/** The fetch a provider makes its own requests with, so a test can stand in for the network. */
	fetchImpl?: typeof fetch;
}

/** One subtitle a site offers. */
export interface SubtitleHit {
	provider: string;
	title: string;
	language: string;
	downloads: number;
	url: string;
}

/** One site: a name to show, and the search that reads its answers. */
export interface SubtitleProvider {
	id: string;
	name: string;
	search(query: SubtitleQuery): Promise<SubtitleHit[]>;
}

/** Said when a search had no site to ask, so an empty answer is not read as "nothing exists". */
export const NO_PROVIDER_REASON = "no subtitle site is configured on this deployment";

/** Built into every deployment: no site, because an adapter for each would have to ship with it. */
export const BUILTIN_SUBTITLE_PROVIDERS: readonly SubtitleProvider[] = [];

const ALIASES: Record<string, string> = {
	eng: "en",
	english: "en",
	fre: "fr",
	fra: "fr",
	french: "fr",
	ger: "de",
	deu: "de",
	german: "de",
	spa: "es",
	spanish: "es",
	por: "pt",
	portuguese: "pt",
	ita: "it",
	italian: "it",
	jpn: "ja",
	japanese: "ja",
	kor: "ko",
	korean: "ko",
	chi: "zh",
	zho: "zh",
	chinese: "zh",
	rus: "ru",
	russian: "ru",
	ara: "ar",
	arabic: "ar",
	tur: "tr",
	turkish: "tr",
	pol: "pl",
	polish: "pl",
	dut: "nl",
	nld: "nl",
	swe: "sv",
	nor: "no",
	dan: "da",
	fin: "fi",
	ell: "el",
	gre: "el",
	heb: "he",
	iw: "he",
	hin: "hi",
	ces: "cs",
	cze: "cs",
	hun: "hu",
	ron: "ro",
	rum: "ro",
	tha: "th",
	vie: "vi",
	ind: "id",
	in: "id",
	ukr: "uk",
};

/** The codes the app writes its films' subtitle files under, kept as they are. */
const KEPT_REGIONS = new Set(["pt-br", "zh-hans", "zh-hant", "zh-tw", "es-419", "sr-latn"]);

/**
 * A site's or a person's language as one code, so "eng", "en-US" and "English"
 * all give "en". A region is dropped unless it names a kind this app keeps
 * (zh-hant, pt-br), which is how subtitle files are named.
 */
export function normLanguage(value: string): string {
	const text = value.trim().toLowerCase().replace(/_/g, "-");
	if (!text || text.length > 40) return "";
	const at = text.indexOf("-");
	const head = at < 0 ? text : text.slice(0, at);
	const base = ALIASES[head] ?? head;
	if (!base) return "";
	if (at < 0) return base;
	const sub = text.slice(at + 1);
	if (KEPT_REGIONS.has(`${base}-${sub}`)) return `${base}-${sub}`;
	if (base === "zh") return sub === "hant" || sub === "tw" || sub === "hk" ? "zh-tw" : "zh";
	if (base === "pt" && sub === "br") return "pt-br";
	if (base === "es" && (sub === "419" || sub === "mx" || sub === "ar" || sub === "cl")) return "es-419";
	return base;
}

function baseOf(code: string): string {
	const at = code.indexOf("-");
	return at < 0 ? code : code.slice(0, at);
}

/** Whether a subtitle in language `got` meets a wish for `want`; a base wish takes its regions. */
export function languageMatches(want: string, got: string): boolean {
	if (!want || !got) return false;
	return want === got || (!want.includes("-") && baseOf(got) === want);
}

export interface ProviderSource {
	/** Adapters this deployment was started with; they replace the built-in list. */
	providers?: SubtitleProvider[];
	/** What the deployment has written down, so a named site with no adapter can be reported. */
	env?: Record<string, string | undefined>;
}

/** Names a deployment wrote down for itself: SUBTITLE_PROVIDERS, a JSON list or a comma list. */
export function namedSites(source: ProviderSource = {}): string[] {
	const raw = (source.env?.["SUBTITLE_PROVIDERS"] ?? "").trim();
	if (!raw) return [];
	const out: string[] = [];
	const push = (value: unknown): void => {
		if (typeof value === "string") {
			const name = value.trim();
			if (name && !out.includes(name)) out.push(name);
			return;
		}
		if (value && typeof value === "object") {
			const entry = value as Record<string, unknown>;
			const name = typeof entry["name"] === "string" ? entry["name"] : typeof entry["id"] === "string" ? entry["id"] : "";
			const trimmed = name.trim();
			if (trimmed && !out.includes(trimmed)) out.push(trimmed);
		}
	};
	if (raw.startsWith("[")) {
		try {
			const list = JSON.parse(raw) as unknown;
			if (Array.isArray(list)) for (const one of list) push(one);
		} catch {
			return [];
		}
		return out;
	}
	for (const part of raw.split(",")) push(part);
	return out;
}

/**
 * The adapters a search may use, one per site id. The built-in list is empty,
 * so a deployment reaches a site only by handing its adapter in.
 */
export function subtitleProviders(source: ProviderSource = {}): SubtitleProvider[] {
	const wanted = source.providers && source.providers.length > 0 ? source.providers : BUILTIN_SUBTITLE_PROVIDERS;
	const out: SubtitleProvider[] = [];
	for (const one of wanted) {
		if (!one || !one.id || !one.name || typeof one.search !== "function") continue;
		if (out.some((kept) => kept.id === one.id)) continue;
		out.push(one);
	}
	return out;
}

/**
 * Why a search has nothing to ask, or "" when it does. A deployment that named
 * a site but shipped no adapter is told which name it was, so the empty answer
 * points at the missing half rather than at the site.
 */
export function noProviderReason(providers: SubtitleProvider[], env: Record<string, string | undefined> = {}): string {
	if (providers.length > 0) return "";
	const named = namedSites({ env }).filter((name) => !providers.some((one) => one.name === name || one.id === name));
	if (named.length > 0) return `the site ${named.join(", ")} is named on this deployment but has no adapter to ask`;
	return NO_PROVIDER_REASON;
}
