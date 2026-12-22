/**
 * The translations this deployment carries. Each one is a pack built by the web
 * build from HolyArrs-Languages and shipped as a static file, so a language is
 * installed without downloading anything from outside.
 */
export const BUNDLED_LANGUAGES = ["zh-cn", "zh-tw", "ja", "ko", "es", "fr", "de", "ru"] as const;

export type BundledLanguage = (typeof BUNDLED_LANGUAGES)[number];

export function isBundled(code: string): boolean {
	return (BUNDLED_LANGUAGES as readonly string[]).includes(code.toLowerCase());
}

/** Where the pack for a language sits in the site, which the API redirects to. */
export function packPath(code: string): string {
	return `/languages/${code.toLowerCase()}.json`;
}
