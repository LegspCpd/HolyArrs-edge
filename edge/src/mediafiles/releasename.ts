/**
 * What a release name says about a release: its source, its resolution, the
 * traits the rules score, and the ladder step all of that adds up to.
 *
 * This is the quality half of the app's release-name reader. Episode numbers,
 * titles, groups and languages are not read here yet, so nothing in this
 * module claims to know who made a release.
 */

interface SourceRule {
	source: string;
	words: string[];
}

/** Sources, best first: a word earlier in the table wins over one later. */
const SOURCE_RULES: SourceRule[] = [
	{ source: "disc_image", words: ["iso", "bdmv", "video_ts", "brdisk", "bd25", "bd50", "bd66", "bd100", "bdiso"] },
	{ source: "remux", words: ["remux", "bdremux", "uhdremux"] },
	{ source: "screener", words: ["dvdscr", "dvdscreener", "bdscr", "screener", "scr"] },
	{
		source: "bluray",
		words: ["bluray", "blu-ray", "bdrip", "brrip", "bd", "uhdbd", "uhd-bd", "uhdbdrip", "uhdrip", "bdlight", "bdmux", "hddvd", "hd-dvd", "hddvdrip"],
	},
	{
		source: "web_dl",
		words: ["web-dl", "webdl", "webhd", "web-hd", "ituneshd", "amazonhd", "amazonsd", "amazonuhd", "netflixhd", "netflixuhd", "disneyhd", "hbomaxhd", "maxdomehd"],
	},
	{ source: "web_rip", words: ["webrip", "web-rip", "webmux", "hdrip"] },
	{ source: "web_dl", words: ["web"] },
	{
		source: "tv",
		words: ["hdtv", "pdtv", "sdtv", "ahdtv", "uhdtv", "hdtvrip", "tvrip", "dsr", "dsrip", "dthrip", "dvbrip", "satrip", "dvb", "dvb-s", "dvb-s2", "dvb-t", "dvb-t2", "dvb-c", "rawhd", "ppv", "tbs", "at-x"],
	},
	{ source: "dvd", words: ["dvdrip", "dvdip", "dvd", "dvdr", "dvd-r", "dvd5", "dvd9", "ntsc", "pal", "vhsrip", "vhs", "ldrip", "laserdisc"] },
	{ source: "workprint", words: ["workprint", "wp"] },
	{ source: "cam", words: ["hdcam", "cam", "camrip"] },
	{ source: "telesync", words: ["hdts", "ts", "telesync", "pdvd"] },
	{ source: "telecine", words: ["hdtc", "tc", "telecine"] },
	{ source: "regional", words: ["r5", "r6"] },
];

const SOURCE_RANK = new Map<string, number>();
SOURCE_RULES.forEach((rule, index) => {
	for (const word of rule.words) if (!SOURCE_RANK.has(word)) SOURCE_RANK.set(word, index);
});

const RES_WORDS: Record<string, number> = {
	"8k": 4320,
	"4k": 2160,
	uhd: 2160,
	uhdbd: 2160,
	"uhd-bd": 2160,
	uhdbdrip: 2160,
	uhdremux: 2160,
	uhdtv: 2160,
	amazonuhd: 2160,
	netflixuhd: 2160,
	fhd: 1080,
	hd: 720,
};

const RES_NUMBER = /^(\d{3,4})[pi]$/;
const RES_PIXELS = /^(\d{3,4})[xх](\d{3,4})$/;
const RES_BARE = /^(720|1080|2160|4320)$/;
const RES_GLUED = /^(bd|bluray|web|webrip|webdl|hdtv)(\d{3,4}[pi])$/;

/** A frame size read by its width, as a crop of a wide film is. */
function pixelRes(width: number, height: number): number {
	if (width >= 7000) return 4320;
	if (width >= 3500) return 2160;
	if (width >= 2400) return 1440;
	if (width >= 1800) return 1080;
	if (width >= 1200) return 720;
	if (width >= 900) return 540;
	if (height > 480) return 576;
	return 480;
}

export interface ReleaseName {
	source: string;
	resolution: number;
	codec: string;
	audio: string;
	traits: string[];
}

/** Splits a name into lowercase words, keeping a hyphenated word whole. */
export function words(name: string): string[] {
	return name
		.toLowerCase()
		.replace(/[\[\](){}]/g, " ")
		.split(/[\s._+]+/)
		.map((word) => word.replace(/^[-–]+|[-–]+$/g, ""))
		.filter((word) => word !== "");
}

/** Source, resolution, codec, audio and the traits the rules know, from a name. */
export function readName(name: string): ReleaseName {
	const tokens = words(name);
	let source = "";
	let best = SOURCE_RULES.length;
	let resolution = 0;
	let codec = "";
	let audio = "";

	for (let index = 0; index < tokens.length; index++) {
		let token = tokens[index] as string;
		if (token === "hd" && tokens[index + 1] === "tv") token = "hdtv";
		const glued = RES_GLUED.exec(token);
		const sourceWord = glued ? (glued[1] as string) : token;
		const rank = SOURCE_RANK.get(sourceWord);
		if (rank !== undefined && rank < best) {
			best = rank;
			source = SOURCE_RULES[rank]?.source ?? "";
		}
		if (glued) {
			const digits = RES_NUMBER.exec(glued[2] ?? "");
			if (digits) resolution = Math.max(resolution, Number(digits[1]));
		}
		const number = RES_NUMBER.exec(token);
		if (number) resolution = Math.max(resolution, Number(number[1]));
		const bare = RES_BARE.exec(token);
		if (bare) resolution = Math.max(resolution, Number(bare[1]));
		const pixels = RES_PIXELS.exec(token);
		if (pixels) resolution = Math.max(resolution, pixelRes(Number(pixels[1]), Number(pixels[2])));
		if (RES_WORDS[token]) resolution = Math.max(resolution, RES_WORDS[token] as number);

		if (!codec) {
			if (/^(hevc|h\.?265|x265|h265|ma10p)$/.test(token)) codec = "h265";
			else if (/^(avc|h\.?264|x264|h264)$/.test(token)) codec = "h264";
			else if (token === "av1") codec = "av1";
			else if (token === "vp9") codec = "vp9";
		}
		if (!audio) {
			if (/^(truehd|atmos)$/.test(token)) audio = "truehd";
			else if (/^(ddp|dd\+|eac3|ddpa|dts|dts-hd|dts-ma|flac|aac|ac3|opus|mp3|lpcm|pcm|dts-x)$/.test(token)) audio = token;
		}
	}
	// 1440p is read as 1080p by the ladder, 4320p as 2160p: bands, not exact sizes.
	const traits = new Set<string>();
	if (codec === "h265") traits.add("hevc");
	if (codec === "h264") traits.add("h264");
	if (source === "web_dl" || source === "web_rip") traits.add("web_dl");
	if (/^(ddp|dd\+|eac3|ddpa|dts|dts-hd|dts-ma|truehd|atmos)$/.test(audio)) traits.add("ddp_audio");
	if (audio === "truehd" || tokens.includes("atmos")) traits.add("atmos");
	// The HDR family, one trait each: the rules weigh them apart.
	const hdr = tokens.some((token) => token === "hdr" || token === "hdr10" || token === "hdr10+" || token === "dv" || token === "dolbyvision");
	if (hdr) traits.add("hdr");
	// A "+" separates words here, so HDR10+ is read from the name itself.
	const raw = name.toLowerCase();
	if (tokens.includes("hdr10")) traits.add("hdr10");
	if (raw.includes("hdr10+") || tokens.includes("hdr10plus")) traits.add("hdr10plus");
	if (tokens.some((token) => token === "dv" || token === "dolbyvision" || token === "dovi")) traits.add("dv");
	// A 4K release with no HDR word at all is the case the 4K rules refuse.
	if (resolution >= 2160 && !hdr) traits.add("sdr_4k");
	if (tokens.some((token) => token === "upscaled" || token === "upscale" || token === "upr" || token === "hs")) traits.add("upscaled");
	if (tokens.includes("dubbed") && !tokens.includes("multi") && !tokens.includes("dual")) traits.add("dubbed_only");
	return { source, resolution, codec, audio, traits: [...traits].sort() };
}

/**
 * The ladder step a name adds up to, or `""` when the name says nothing about
 * quality. Sizes between the bands fall to the band below, as the app does.
 */
export function stepFor(name: string): string {
	const read = readName(name);
	return stepForRead(read);
}

export function stepForRead(read: ReleaseName): string {
	const band = read.resolution >= 2160 ? "2160p" : read.resolution >= 1080 ? "1080p" : read.resolution >= 720 ? "720p" : "";
	switch (read.source) {
		case "cam":
		case "workprint":
			return "cam";
		case "telesync":
		case "telecine":
		case "screener":
		case "regional":
			return "telesync";
		case "dvd":
			return "sd_dvd";
		case "tv":
			if (band === "720p" || band === "1080p") return `${band}_tv`;
			// The ladder has no 2160p TV step; a 2160p TV copy is the lowest 2160p step.
			if (band === "2160p") return "2160p_web";
			return "sd_tv";
		case "web_dl":
		case "web_rip":
			return band === "" ? "sd_tv" : `${band}_web`;
		case "bluray":
		case "disc_image":
			return band === "" ? "sd_dvd" : `${band}_bluray`;
		case "remux":
			return band === "720p" || band === "" ? "1080p_remux" : `${band}_remux`;
		default:
			break;
	}
	// No source but a size: the TV step for that size, as the old apps guess.
	if (read.source === "" && read.resolution > 0) {
		if (band === "") return "sd_tv";
		if (band === "2160p") return "2160p_web";
		return `${band}_tv`;
	}
	return "";
}
