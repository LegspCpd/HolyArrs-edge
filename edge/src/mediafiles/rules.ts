/** The quality ladder, low to high. A step is what a release is worth, not what it is called. */
export const LADDER = [
	"cam",
	"telesync",
	"sd_tv",
	"sd_dvd",
	"720p_tv",
	"720p_web",
	"720p_bluray",
	"1080p_tv",
	"1080p_web",
	"1080p_bluray",
	"1080p_remux",
	"2160p_web",
	"2160p_bluray",
	"2160p_remux",
] as const;

/** Music's ladder: lossy under 192, lossy to 256, lossy at its best, lossless, lossless hi-res. */
export const MUSIC_LADDER = ["lossy_low", "lossy_mid", "lossy_high", "lossless", "lossless_hires"] as const;

export type StepName = (typeof LADDER)[number] | (typeof MUSIC_LADDER)[number];

export const STEP_WORDS: Record<string, string> = {
	cam: "Filmed in a cinema",
	telesync: "Cinema copy with clean sound",
	sd_tv: "SD from TV",
	sd_dvd: "SD from disc (DVD, Blu-ray)",
	"720p_tv": "720p TV",
	"720p_web": "720p web",
	"720p_bluray": "720p Blu-ray",
	"1080p_tv": "1080p TV",
	"1080p_web": "1080p web",
	"1080p_bluray": "1080p Blu-ray",
	"1080p_remux": "1080p remux",
	"2160p_web": "4K web (2160p)",
	"2160p_bluray": "4K Blu-ray (2160p)",
	"2160p_remux": "4K remux (2160p)",
	lossy_low: "Lossy, under 192 kbps",
	lossy_mid: "Lossy, 192 to 256 kbps",
	lossy_high: "Lossy at its best (MP3 320 or V0)",
	lossless: "Lossless (CD quality)",
	lossless_hires: "Lossless hi-res",
};

/** A step as a person reads it; an unknown step comes back as it is. */
export function stepWord(step: string): string {
	return STEP_WORDS[step] ?? step;
}

export interface Step {
	quality: string;
	allowed: boolean;
}

export interface TraitPoints {
	trait: string;
	points: number;
}

export interface SizeLimit {
	min: number;
	max: number;
	preferred?: number;
	per_minute: boolean;
}

export interface ProtocolRule {
	prefer: "torrent" | "usenet" | "either";
	wait_minutes_torrent: number;
	wait_minutes_usenet: number;
	skip_wait_at_good_enough: boolean;
	first?: boolean;
}

export interface LanguageRule {
	wanted: string[];
	original_ok: boolean;
	wait_days?: number;
	french_versions?: string[];
	spanish_versions?: string[];
}

export interface ProperPolicy {
	mode: "take_any" | "same_group_only" | "prefer_only" | "ignore";
	max_age_days?: number;
}

export interface SyncedProfile {
	from: "trash" | "import" | "arrapi";
	app: "sonarr" | "radarr";
	profile_id: string;
	name: string;
	at: string;
}

export interface PickRulesBody {
	steps: Step[];
	good_enough_at: string;
	traits: TraitPoints[];
	must_have: string[];
	never: string[];
	keep?: string[];
	blocked_groups?: string[];
	min_points: number;
	good_enough_points?: number;
	size_limits: Record<string, SizeLimit>;
	protocol: ProtocolRule;
	language: LanguageRule;
	order: "quality_then_points" | "points_then_quality";
	upgrade_min_points: number;
	replace_under_min?: boolean;
	proper_policy: ProperPolicy;
	tags?: string[];
	synced?: SyncedProfile;
	equal_steps?: string[][];
	devices?: string[];
	release_policy?: string;
}

const GB = 1024 ** 3;
const MB = 1024 ** 2;

/**
 * A step's place when steps are compared: a step in one of `equal_steps` ranks
 * as that group's best, so points decide between them.
 */
export function rankStep(rules: PickRulesBody, index: number): number {
	if (index < 0 || index >= rules.steps.length) return index;
	const quality = rules.steps[index]?.quality ?? "";
	let best = index;
	for (const group of rules.equal_steps ?? []) {
		if (!group.includes(quality)) continue;
		for (const member of group) {
			const at = rules.steps.findIndex((step) => step.quality === member);
			if (at >= 0) best = Math.max(best, at);
		}
	}
	return best;
}

function stepsFrom(ladder: readonly string[], allowed: string[]): Step[] {
	return ladder.map((quality) => ({ quality, allowed: allowed.includes(quality) }));
}

/** The default preset: 720p to 1080p, good enough at 1080p web, 0.5 to 6 GB an hour. */
export function goodEveryday(): PickRulesBody {
	return {
		steps: stepsFrom(LADDER, ["720p_tv", "720p_web", "720p_bluray", "1080p_tv", "1080p_web", "1080p_bluray"]),
		good_enough_at: "1080p_web",
		traits: [
			{ trait: "hevc", points: 10 },
			{ trait: "ddp_audio", points: 5 },
			{ trait: "web_dl", points: 5 },
			{ trait: "upscaled", points: -50 },
			{ trait: "dubbed_only", points: -30 },
		],
		must_have: [],
		never: ["sample", "executable", "password_protected", "disc_image", "hardcoded_subs", "3d", "cam", "telesync"],
		min_points: 0,
		size_limits: { "*": { min: GB / 2 / 60, max: (6 * GB) / 60, per_minute: true } },
		protocol: { prefer: "either", wait_minutes_torrent: 0, wait_minutes_usenet: 0, skip_wait_at_good_enough: false },
		language: { wanted: [], original_ok: true },
		order: "quality_then_points",
		upgrade_min_points: 10,
		proper_policy: { mode: "take_any" },
	};
}

/** Small files, x265 worth more, 0.4 to 2.5 GB an hour. */
export function saveSpace(): PickRulesBody {
	const body = goodEveryday();
	body.steps = stepsFrom(LADDER, ["720p_tv", "720p_web", "720p_bluray", "1080p_tv", "1080p_web"]);
	body.traits = [
		{ trait: "hevc", points: 20 },
		{ trait: "web_dl", points: 5 },
		{ trait: "upscaled", points: -50 },
		{ trait: "dubbed_only", points: -30 },
	];
	body.size_limits = { "*": { min: (2 * GB) / 5 / 60, max: (5 * GB) / 2 / 60, per_minute: true } };
	return body;
}

/** 4K only, good enough at 4K web. */
export function fourK(): PickRulesBody {
	const body = goodEveryday();
	body.steps = stepsFrom(LADDER, ["2160p_web", "2160p_bluray", "2160p_remux"]);
	body.good_enough_at = "2160p_web";
	// The 4K set asks for the best picture a 4K release can have, and refuses a
	// copy that was only upscaled or that carries no HDR at all.
	body.traits = [
		{ trait: "dv", points: 20 },
		{ trait: "hdr10plus", points: 15 },
		{ trait: "hdr10", points: 10 },
		{ trait: "atmos", points: 10 },
		{ trait: "hevc", points: 5 },
		{ trait: "upscaled", points: -100 },
		{ trait: "sdr_4k", points: -100 },
	];
	body.size_limits = { "*": { min: (3 * GB) / 60, max: (60 * GB) / 60, per_minute: true } };
	return body;
}

/** The best copy: 4K first with 1080p Blu-ray behind it. */
export function best(): PickRulesBody {
	const body = fourK();
	body.steps = stepsFrom(LADDER, ["1080p_bluray", "2160p_web", "2160p_bluray", "2160p_remux"]);
	body.good_enough_at = "2160p_bluray";
	return body;
}

/** Believable album sizes a minute, by music step. */
export function musicSizes(): Record<string, SizeLimit> {
	return {
		lossy_low: { min: (MB * 3) / 10, max: (MB * 3) / 2, per_minute: true },
		lossy_mid: { min: MB, max: (MB * 5) / 2, per_minute: true },
		lossy_high: { min: (MB * 6) / 5, max: (MB * 7) / 2, per_minute: true },
		lossless: { min: 3 * MB, max: 15 * MB, per_minute: true },
		lossless_hires: { min: 6 * MB, max: 80 * MB, per_minute: true },
	};
}

function musicPreset(allowed: string[], goodEnough: string, traits: TraitPoints[]): PickRulesBody {
	return {
		steps: stepsFrom(MUSIC_LADDER, allowed),
		good_enough_at: goodEnough,
		traits,
		must_have: [],
		never: ["sample", "executable", "password_protected", "single_image", "lossy_transcode"],
		min_points: -10,
		size_limits: musicSizes(),
		protocol: { prefer: "either", wait_minutes_torrent: 0, wait_minutes_usenet: 0, skip_wait_at_good_enough: false },
		language: { wanted: [], original_ok: true },
		order: "quality_then_points",
		upgrade_min_points: 10,
		proper_policy: { mode: "take_any" },
	};
}

export function losslessFirst(): PickRulesBody {
	return musicPreset(["lossy_high", "lossless", "lossless_hires"], "lossless", [
		{ trait: "cd_source", points: 10 },
		{ trait: "log_cue", points: 5 },
		{ trait: "web_source", points: 5 },
		{ trait: "vinyl_source", points: -10 },
	]);
}

export function lossy320(): PickRulesBody {
	return musicPreset(["lossy_mid", "lossy_high"], "lossy_high", [
		{ trait: "mp3", points: 5 },
		{ trait: "web_source", points: 5 },
		{ trait: "cd_source", points: 5 },
	]);
}

export function anyMusic(): PickRulesBody {
	return musicPreset(["lossy_low", "lossy_mid", "lossy_high", "lossless", "lossless_hires"], "lossless", [
		{ trait: "cd_source", points: 10 },
		{ trait: "log_cue", points: 5 },
		{ trait: "web_source", points: 5 },
		{ trait: "vinyl_source", points: -10 },
	]);
}

export const PRESETS = {
	Standard: goodEveryday,
	Lite: saveSpace,
	Best: best,
	"4K": fourK,
	"Lossless first": losslessFirst,
	"Lossy 320 or V0": lossy320,
	"Any music": anyMusic,
} as const;

export const MUSIC_DEFAULT_PRESET = "Lossless first";

/** Whether these rules judge music (their ladder is the music one). */
export function isMusicRules(body: PickRulesBody): boolean {
	return body.steps.some((step) => step.quality === "lossless");
}

/** The steps the rules may pick, lowest first. */
export function allowedSteps(body: PickRulesBody): string[] {
	return body.steps.filter((step) => step.allowed).map((step) => step.quality);
}

/** The lowest allowed step the rules stop looking for better at. */
export function stopsAt(body: PickRulesBody): string {
	const need = body.steps.findIndex((step) => step.quality === body.good_enough_at);
	for (let index = 0; index < body.steps.length; index++) {
		const step = body.steps[index];
		if (step?.allowed && rankStep(body, index) >= need) return step.quality;
	}
	return body.good_enough_at;
}

/** Whether a ready-made set no longer picks the steps it shipped with. */
export function stepsEdited(preset: string | undefined, isPreset: boolean, body: PickRulesBody): boolean {
	if (!isPreset || !preset) return false;
	const shipped = PRESETS[preset as keyof typeof PRESETS];
	if (!shipped) return false;
	const base = shipped();
	return stopsAt(body) !== base.good_enough_at || allowedSteps(body).join(",") !== allowedSteps(base).join(",");
}

/** One release as the rules see it. */
export interface ReleaseView {
	title: string;
	step: string;
	protocol: "torrent" | "usenet";
	size: number;
	runtime_minutes?: number;
	traits: string[];
	group?: string;
	language?: string;
	age_minutes?: number;
	proper?: boolean;
}

export interface Verdict {
	ok: boolean;
	reason: string;
}

/** Whether the rules refuse a release outright, before any scoring. */
export function refuse(body: PickRulesBody, release: ReleaseView): Verdict {
	const traits = release.traits.map((trait) => trait.toLowerCase());
	if (!body.steps.some((step) => step.quality === release.step)) return { ok: false, reason: "that quality is not on the ladder" };
	if (!body.steps.some((step) => step.quality === release.step && step.allowed)) return { ok: false, reason: `the rules do not take ${stepWord(release.step)}` };
	for (const trait of body.never) if (traits.includes(trait.toLowerCase())) return { ok: false, reason: `the rules never take a ${trait.replace(/_/g, " ")}` };
	for (const trait of body.must_have) if (!traits.includes(trait.toLowerCase())) return { ok: false, reason: `the rules need a ${trait.replace(/_/g, " ")}` };
	const group = (release.group ?? "").toLowerCase();
	if (group && (body.blocked_groups ?? []).some((blocked) => blocked.toLowerCase() === group)) return { ok: false, reason: `the group ${release.group} is blocked` };
	const limit = body.size_limits[release.step] ?? body.size_limits["*"];
	if (limit) {
		// A per-minute band means nothing without the runtime: it is checked once the
		// runtime is known, rather than comparing a whole file with a minute's worth.
		const minutes = release.runtime_minutes && release.runtime_minutes > 0 ? release.runtime_minutes : 0;
		if (!limit.per_minute || minutes > 0) {
			const min = limit.per_minute ? limit.min * minutes : limit.min;
			const max = limit.per_minute ? limit.max * minutes : limit.max;
			if (release.size < min) return { ok: false, reason: "smaller than the rules allow" };
			if (release.size > max) return { ok: false, reason: "bigger than the rules allow" };
		}
	}
	return { ok: true, reason: "" };
}

/**
 * What a release is worth: its place on the ladder (equal steps count as their
 * best) and its trait points, in whichever order the rules ask for.
 */
export function score(body: PickRulesBody, release: ReleaseView): number {
	const at = body.steps.findIndex((step) => step.quality === release.step);
	const rank = rankStep(body, at < 0 ? 0 : at);
	const traits = release.traits.map((trait) => trait.toLowerCase());
	const points = body.traits.filter((entry) => traits.includes(entry.trait.toLowerCase())).reduce((sum, entry) => sum + entry.points, 0);
	return body.order === "points_then_quality" ? points * 1000 + rank : rank * 1000 + points;
}
