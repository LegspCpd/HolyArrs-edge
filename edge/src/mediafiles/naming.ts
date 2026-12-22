import { stepWord } from "./rules";

export interface NamingInput {
	kind: "movie" | "tv" | "music";
	name: string;
	year?: number | null;
	step?: string;
	extension: string;
	season?: number;
	episode?: number;
	episodeTitle?: string;
	/** A folder per title (the default) or the file alone. */
	perTitleFolder: boolean;
}

/** Cuts the characters a file name cannot hold, and keeps the words as written. */
export function safeName(name: string): string {
	return name
		.replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/^\.+|\.+$/g, "")
		.slice(0, 180);
}

function extensionOf(extension: string): string {
	const clean = extension.replace(/^\./, "").toLowerCase();
	return clean ? `.${clean}` : "";
}

/**
 * The folder and file a release is placed in. Films go under
 * `Name (Year)/Name (Year) [Step].ext`; an episode goes under
 * `Show/Season 01/Show - S01E02 - Title.ext`.
 */
export function targetPath(input: NamingInput): string {
	const name = safeName(input.name);
	const year = input.year ? ` (${input.year})` : "";
	const ext = extensionOf(input.extension);
	const step = input.step ? ` [${stepWord(input.step)}]` : "";

	if (input.kind === "tv" && input.season && input.episode) {
		const season = String(input.season).padStart(2, "0");
		const episode = String(input.episode).padStart(2, "0");
		const title = input.episodeTitle ? ` - ${safeName(input.episodeTitle)}` : "";
		const file = `${name} - S${season}E${episode}${title}${step}${ext}`;
		return input.perTitleFolder ? `${name}/Season ${season}/${file}` : file;
	}
	const file = `${name}${year}${step}${ext}`;
	return input.perTitleFolder ? `${name}${year}/${file}` : file;
}

const VIDEO = new Set(["mkv", "mp4", "avi", "m4v", "mov", "ts", "m2ts", "wmv", "flv", "webm", "mpg", "mpeg", "iso"]);
const SIDECAR = new Set(["srt", "ass", "ssa", "vtt", "sub", "idx"]);

export function isVideo(name: string): boolean {
	const at = name.lastIndexOf(".");
	return at > 0 && VIDEO.has(name.slice(at + 1).toLowerCase());
}

export function isSidecar(name: string): boolean {
	const at = name.lastIndexOf(".");
	return at > 0 && SIDECAR.has(name.slice(at + 1).toLowerCase());
}

/** A file that is never part of the release a person wants: samples, junk, a disc's own notes. */
export function isJunk(name: string): boolean {
	const lower = name.toLowerCase();
	if (lower.startsWith(".")) return true;
	if (/(^|[\s._-])sample([\s._-]|$)/.test(lower)) return true;
	return /\.(txt|nfo|exe|bat|cmd|sh|url|lnk|jpg|jpeg|png|gif|webp|sfv|md5|torrent|part)$/i.test(lower);
}
