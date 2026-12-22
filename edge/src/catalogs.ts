import pluginsJson from "../assets/addons/plugins.json";
import themesJson from "../assets/addons/themes.json";
import languagesJson from "../assets/addons/languages.json";
import indexersJson from "../assets/addons/indexers.json";
import type { Card } from "./sources/card";
import christmas from "../assets/themes/christmas.json";
import glass from "../assets/themes/glass.json";
import matrix from "../assets/themes/matrix.json";
import ocean from "../assets/themes/ocean.json";
import retro from "../assets/themes/retro.json";

export interface CatalogEntry {
	id: string;
	version: string;
	sha256?: string;
	manifest_sha256?: string;
	size?: number;
	name?: string;
	min_app_version?: string;
	downloads?: number;
}

interface SignedList {
	kind?: string;
	counter?: number;
	entries?: CatalogEntry[];
}

export interface SiteCard {
	id: string;
	name: string;
	about: string;
	languages: string[];
	kinds: string[];
	private: boolean;
	addresses: string[];
	maintainers: string[];
}

export interface ThemeFile {
	format: number;
	id: string;
	name: string;
	author: string;
	version: string;
	description?: string;
	light?: Record<string, string>;
	dark?: Record<string, string>;
	[section: string]: unknown;
}

const plugins = pluginsJson as unknown as SignedList;
const themes = themesJson as unknown as SignedList;
const languages = languagesJson as unknown as SignedList;
const indexers = indexersJson as unknown as { counter?: number; cards?: SiteCard[] };

/** `1.4.0-test.1` sorts below `1.4.0`: a test version never wins over a release. */
export function compareVersions(a: string, b: string): number {
	const split = (v: string) => {
		const [core = "", pre = ""] = v.split("-", 2) as [string, string?];
		return { parts: core.split(".").map((n) => Number(n) || 0), pre: pre ?? "" };
	};
	const left = split(a);
	const right = split(b);
	for (let i = 0; i < Math.max(left.parts.length, right.parts.length); i++) {
		const diff = (left.parts[i] ?? 0) - (right.parts[i] ?? 0);
		if (diff !== 0) return diff;
	}
	if (left.pre === right.pre) return 0;
	if (!left.pre) return 1;
	if (!right.pre) return -1;
	return left.pre < right.pre ? -1 : 1;
}

/** One row per plugin: the newest published version. */
export function pluginCatalog(): Array<CatalogEntry & { versions: string[] }> {
	const byId = new Map<string, CatalogEntry[]>();
	for (const entry of plugins.entries ?? []) {
		const list = byId.get(entry.id) ?? [];
		list.push(entry);
		byId.set(entry.id, list);
	}
	return [...byId.entries()]
		.map(([id, list]) => {
			const sorted = [...list].sort((a, b) => compareVersions(a.version, b.version)).reverse();
			const newest = sorted[0] as CatalogEntry;
			return { ...newest, id, versions: sorted.map((e) => e.version) };
		})
		.sort((a, b) => a.id.localeCompare(b.id));
}

export function themeCatalog(): Array<CatalogEntry & { file: ThemeFile }> {
	const files: ThemeFile[] = [christmas, glass, matrix, ocean, retro] as unknown as ThemeFile[];
	const known = new Map(files.map((file) => [file.id, file]));
	return (themes.entries ?? [])
		.filter((entry) => known.has(entry.id))
		.map((entry) => ({ ...entry, file: known.get(entry.id) as ThemeFile }))
		.sort((a, b) => a.id.localeCompare(b.id));
}

export function themeFile(id: string): ThemeFile | null {
	const found = themeCatalog().find((entry) => entry.id === id);
	return found ? found.file : null;
}

/** `lang-zh-cn` is the pack for `zh-cn`; the app's own English is `en`. */
export function languageCatalog(): Array<CatalogEntry & { code: string }> {
	const byCode = new Map<string, CatalogEntry>();
	for (const entry of languages.entries ?? []) {
		const code = entry.id.replace(/^lang-/, "");
		const seen = byCode.get(code);
		if (!seen || compareVersions(entry.version, seen.version) > 0) byCode.set(code, entry);
	}
	return [...byCode.entries()]
		.map(([code, entry]) => ({ ...entry, code }))
		.sort((a, b) => a.code.localeCompare(b.code));
}

export function siteCards(): SiteCard[] {
	return [...(indexers.cards ?? [])].sort((a, b) => a.id.localeCompare(b.id));
}

/** Every card as it is stored, which is what a search needs. */
export function cards(): Card[] {
	return [...(indexers.cards ?? [])].sort((a, b) => a.id.localeCompare(b.id)) as unknown as Card[];
}

export function cardById(id: string): Card | null {
	return cards().find((card) => card.id === id) ?? null;
}

export function catalogCounters(): { plugins: number; themes: number; languages: number; indexers: number } {
	return {
		plugins: plugins.counter ?? 0,
		themes: themes.counter ?? 0,
		languages: languages.counter ?? 0,
		indexers: indexers.counter ?? 0,
	};
}
