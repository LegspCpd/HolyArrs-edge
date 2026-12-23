import type { Router } from "../router";
import type { Db } from "../db";
import { fail, json, readJson } from "../http";
import { LADDER, MUSIC_LADDER, PRESETS, STEP_WORDS, allowedSteps, isMusicRules, stepsEdited, stopsAt, type PickRulesBody } from "./rules";
import { PickRulesStore, type PickRule } from "../stores/pick_rules";

/** Refuses a request the person may not make, or null to carry on. */
export type PickRuleGuard = (req: Request) => Promise<Response | null>;

/** A check failure on one field, shaped as the server build answers one. */
export interface RuleProblem {
	field: string;
	error: string;
}

/** One set of Pick rules as a chooser shows it. */
export interface PickRuleView {
	id: number;
	name: string;
	kinds: string[];
	/** A ready-made set: its name and kinds are kept, and it cannot be removed. */
	preset: boolean;
	revision: number;
	/** The steps the set may pick, lowest first. */
	allowed: string[];
	/** The lowest step it stops looking for better at. */
	stops_at: string;
	steps_edited: boolean;
	/** What uses the set; this deployment keeps no Version rows, so 0. */
	in_use: number;
	body?: PickRulesBody;
}

/**
 * The ready-made sets, by name: id -1 is the first, so a chooser can ask for a
 * preset by id without one being stored.
 */
const READY_MADE = Object.keys(PRESETS) as Array<keyof typeof PRESETS>;

export const IN_USE_REASON = "this deployment keeps no Version, library-folder or outside-list rows, so no set shows what uses it";

const MAX_POINTS = 2147483647;
const MAX_TRAITS = 256;
const MAX_NESTED = 64;
const MAX_WAIT = 10080;
const MAX_DUB_WAIT = 90;
const MAX_AGE = 36500;
const MAX_SIZE = 2 ** 50;
const MAX_TEXT = 200;

const TRAIT_KEY = /^[a-z0-9][a-z0-9_]{0,63}$/;
const POLICY_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const LANGUAGE = /^[a-z]{2,3}(-[a-z0-9]{1,8})?$/;
const FRENCH_VERSIONS = ["VFF", "VFQ", "VFI", "VF2"];
const SPANISH_VERSIONS = ["CAST", "LAT"];
const ORDERS = ["quality_then_points", "points_then_quality"];
const PROPER_MODES = ["take_any", "same_group_only", "prefer_only", "ignore"];
const PROTOCOLS = ["torrent", "usenet", "either"];

function problem(field: string, error: string): RuleProblem {
	return { field, error };
}

function holds(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pointsWithin(value: unknown): boolean {
	return typeof value === "number" && Number.isInteger(value) && Math.abs(value) <= MAX_POINTS;
}

/** A list of trait keys, or the problem with it. */
function traitList(value: unknown, field: string): RuleProblem | null {
	if (value === undefined || value === null) return null;
	if (!Array.isArray(value) || value.length > MAX_TRAITS) return problem(field, "List at most 256 traits.");
	const seen = new Set<string>();
	for (const trait of value) {
		if (typeof trait !== "string" || !TRAIT_KEY.test(trait) || seen.has(trait)) return problem(field, `Unknown or repeated trait ${JSON.stringify(trait)}.`);
		seen.add(trait);
	}
	return null;
}

function choiceList(value: unknown, field: string, choices: string[]): RuleProblem | null {
	if (value === undefined || value === null) return null;
	if (!Array.isArray(value)) return problem(field, "Send a list.");
	const seen = new Set<string>();
	for (const one of value) {
		if (typeof one !== "string" || !choices.includes(one) || seen.has(one)) return problem(field, `Unknown or repeated choice ${JSON.stringify(one)}.`);
		seen.add(one);
	}
	return null;
}

/**
 * The checks the rules of `edge/src/mediafiles/rules.ts` imply for one set:
 * its name, the kinds it serves and its body. Mirrors CheckPickRules in the
 * server build, over the fields this port's rules carry.
 */
export function checkPickRules(name: string, kinds: string[], body: PickRulesBody): RuleProblem | null {
	const trimmed = name.trim();
	if (!trimmed || trimmed.length > MAX_TEXT) return problem("name", "The name must hold 1 to 200 characters.");
	if (!Array.isArray(kinds) || kinds.length === 0 || kinds.length > 3) return problem("kinds", "Pick one to three kinds: movie, show or music.");
	const seenKinds = new Set<string>();
	let music = false;
	for (const kind of kinds) {
		if (kind !== "movie" && kind !== "show" && kind !== "music") return problem("kinds", `Unknown kind ${JSON.stringify(kind)}; kinds are movie, show and music.`);
		if (seenKinds.has(kind)) return problem("kinds", `Repeated kind ${JSON.stringify(kind)}.`);
		seenKinds.add(kind);
		music = music || kind === "music";
	}
	if (music && kinds.length !== 1) return problem("kinds", "Music Pick rules cannot also be for movies or shows.");

	const rules = (holds(body) ? body : {}) as unknown as Record<string, unknown>;
	const ladder: readonly string[] = music ? MUSIC_LADDER : LADDER;
	const steps = rules["steps"];
	if (!Array.isArray(steps) || steps.length === 0 || steps.length > MAX_NESTED) return problem("body.steps", "List 1 to 64 quality steps.");
	const listed = new Set<string>();
	let allowed = false;
	let goodEnoughAllowed = false;
	const goodEnoughAt = rules["good_enough_at"];
	for (const step of steps) {
		if (!holds(step)) return problem("body.steps", "Each step says its quality and whether it is allowed.");
		const quality = step["quality"];
		if (typeof quality !== "string" || !ladder.includes(quality) || listed.has(quality)) return problem("body.steps", `Unknown or repeated quality step ${JSON.stringify(quality)}.`);
		if (typeof step["allowed"] !== "boolean") return problem("body.steps", `Say whether ${JSON.stringify(quality)} is allowed: true or false.`);
		listed.add(quality);
		if (step["allowed"] !== true) continue;
		allowed = true;
		if (quality === goodEnoughAt) goodEnoughAllowed = true;
	}
	if (!allowed) return problem("body.steps", "Allow at least one quality step.");
	if (typeof goodEnoughAt !== "string" || !listed.has(goodEnoughAt) || !goodEnoughAllowed) return problem("body.good_enough_at", "Good enough must be one of the allowed quality steps.");

	const traits = rules["traits"];
	if (traits !== undefined && traits !== null) {
		if (!Array.isArray(traits) || traits.length > MAX_TRAITS) return problem("body.traits", "List at most 256 traits.");
		const seen = new Set<string>();
		for (const entry of traits) {
			if (!holds(entry) || typeof entry["trait"] !== "string" || !TRAIT_KEY.test(entry["trait"])) return problem("body.traits", `Unknown trait ${JSON.stringify(holds(entry) ? entry["trait"] : entry)}.`);
			const trait = entry["trait"] as string;
			if (seen.has(trait)) return problem("body.traits", `Repeated trait ${JSON.stringify(trait)}.`);
			if (!pointsWithin(entry["points"])) return problem("body.traits", `Points for ${JSON.stringify(trait)} must be from ${-MAX_POINTS} to ${MAX_POINTS}.`);
			seen.add(trait);
		}
	}

	const mustHave = rules["must_have"];
	const never = rules["never"];
	const keep = rules["keep"];
	for (const [field, values] of [
		["body.must_have", mustHave],
		["body.never", never],
		["body.keep", keep],
	] as const) {
		const bad = traitList(values, field);
		if (bad) return bad;
	}
	const kept = new Set(Array.isArray(keep) ? (keep as string[]) : []);
	for (const trait of Array.isArray(never) ? (never as string[]) : []) {
		if (kept.has(trait)) return problem("body.keep", `Trait ${JSON.stringify(trait)} cannot be in both Never and Keep.`);
	}

	const releasePolicy = rules["release_policy"];
	if (releasePolicy !== undefined && releasePolicy !== null && releasePolicy !== "") {
		if (typeof releasePolicy !== "string" || !POLICY_ID.test(releasePolicy)) return problem("body.release_policy", "The release policy must be a plugin ID: lower-case letters, digits and dashes, up to 64 characters.");
	}

	const blockedGroups = rules["blocked_groups"];
	if (blockedGroups !== undefined && blockedGroups !== null) {
		if (!Array.isArray(blockedGroups) || blockedGroups.length > MAX_TRAITS) return problem("body.blocked_groups", "List at most 256 release groups.");
		for (const group of blockedGroups) {
			if (typeof group !== "string" || group.trim() === "" || group.length > MAX_TEXT) return problem("body.blocked_groups", "Each release group holds 1 to 200 characters.");
		}
	}

	const devices = rules["devices"];
	if (devices !== undefined && devices !== null) {
		if (!Array.isArray(devices)) return problem("body.devices", "Send the device families as a list.");
		for (const device of devices) {
			if (typeof device !== "string" || !TRAIT_KEY.test(device)) return problem("body.devices", `Unknown device ${JSON.stringify(device)}.`);
		}
	}

	const tags = rules["tags"];
	if (tags !== undefined && tags !== null) {
		if (!Array.isArray(tags) || tags.length > MAX_NESTED) return problem("body.tags", "List at most 64 tags.");
		for (const tag of tags) {
			if (typeof tag !== "string" || tag.trim() === "" || tag.length > MAX_TEXT) return problem("body.tags", "Each tag holds 1 to 200 characters.");
		}
	}

	for (const [field, value] of [
		["body.min_points", rules["min_points"]],
		["body.upgrade_min_points", rules["upgrade_min_points"]],
	] as const) {
		if (value !== undefined && !pointsWithin(value)) return problem(field, `Points must be from ${-MAX_POINTS} to ${MAX_POINTS}.`);
	}
	const goodEnoughPoints = rules["good_enough_points"];
	if (goodEnoughPoints !== undefined && goodEnoughPoints !== null && !pointsWithin(goodEnoughPoints)) {
		return problem("body.good_enough_points", `Good enough points must be from ${-MAX_POINTS} to ${MAX_POINTS}.`);
	}

	const sizes = rules["size_limits"];
	if (!holds(sizes) || Object.keys(sizes).length > MAX_NESTED) return problem("body.size_limits", "Send the size limits per step as {\"*\": {\"min\": 0, \"max\": 0, \"per_minute\": true}}.");
	for (const [step, limit] of Object.entries(sizes)) {
		if (step !== "*" && !listed.has(step)) return problem("body.size_limits", `A size limit names ${JSON.stringify(step)}, which is not a listed quality step.`);
		if (!holds(limit)) return problem("body.size_limits", `The size limit for ${JSON.stringify(step)} needs smallest, largest and per_minute.`);
		const min = limit["min"];
		const max = limit["max"];
		if (typeof min !== "number" || typeof max !== "number" || !Number.isFinite(min) || !Number.isFinite(max) || min < 0 || max < min || max > MAX_SIZE) {
			return problem("body.size_limits", `The size limit for ${JSON.stringify(step)} needs 0 <= smallest <= largest <= 1 PiB.`);
		}
		const preferred = limit["preferred"];
		if (preferred !== undefined && preferred !== null && (typeof preferred !== "number" || preferred < 0 || (preferred > 0 && (preferred < min || (max > 0 && preferred > max))))) {
			return problem("body.size_limits", `The preferred size for ${JSON.stringify(step)} must sit between its smallest and largest.`);
		}
		if (typeof limit["per_minute"] !== "boolean") return problem("body.size_limits", `Say whether the size limit for ${JSON.stringify(step)} is per minute.`);
	}

	const protocol = rules["protocol"];
	if (!holds(protocol)) return problem("body.protocol", "Send the protocol preference: {\"prefer\": \"either\", \"wait_minutes_torrent\": 0, \"wait_minutes_usenet\": 0, \"skip_wait_at_good_enough\": false}.");
	const prefer = protocol["prefer"];
	if (typeof prefer !== "string" || !PROTOCOLS.includes(prefer)) return problem("body.protocol.prefer", "Prefer must be torrent, usenet or either.");
	for (const [field, value] of [
		["body.protocol.wait_minutes_torrent", protocol["wait_minutes_torrent"]],
		["body.protocol.wait_minutes_usenet", protocol["wait_minutes_usenet"]],
	] as const) {
		if (value !== undefined && (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_WAIT)) return problem(field, "The wait must be from 0 to 10080 minutes.");
	}
	if (protocol["skip_wait_at_good_enough"] !== undefined && typeof protocol["skip_wait_at_good_enough"] !== "boolean") return problem("body.protocol.skip_wait_at_good_enough", "Say whether the wait is skipped at good enough: true or false.");

	const language = rules["language"];
	if (!holds(language)) return problem("body.language", "Send the wanted languages: {\"wanted\": [], \"original_ok\": true}.");
	const wanted = language["wanted"];
	if (wanted !== undefined && wanted !== null) {
		if (!Array.isArray(wanted) || wanted.length > MAX_NESTED) return problem("body.language.wanted", "List at most 64 languages.");
		const seen = new Set<string>();
		for (const code of wanted) {
			if (typeof code !== "string" || !LANGUAGE.test(code) || seen.has(code)) return problem("body.language.wanted", `Unknown or repeated language ${JSON.stringify(code)}.`);
			seen.add(code);
		}
	}
	if (language["original_ok"] !== undefined && typeof language["original_ok"] !== "boolean") return problem("body.language.original_ok", "Say whether the original language is wanted: true or false.");
	const waitDays = language["wait_days"];
	if (waitDays !== undefined && waitDays !== null && (typeof waitDays !== "number" || !Number.isInteger(waitDays) || waitDays < 0 || waitDays > MAX_DUB_WAIT)) {
		return problem("body.language.wait_days", "The language wait must be from 0 to 90 days.");
	}
	for (const [field, value, choices] of [
		["body.language.french_versions", language["french_versions"], FRENCH_VERSIONS],
		["body.language.spanish_versions", language["spanish_versions"], SPANISH_VERSIONS],
	] as const) {
		const bad = choiceList(value, field, choices);
		if (bad) return bad;
	}

	const order = rules["order"];
	if (typeof order !== "string" || !ORDERS.includes(order)) return problem("body.order", "Order must be quality_then_points or points_then_quality.");

	const proper = rules["proper_policy"];
	if (!holds(proper) || typeof proper["mode"] !== "string" || !PROPER_MODES.includes(proper["mode"])) {
		return problem("body.proper_policy.mode", "The fixed re-release mode must be take_any, same_group_only, prefer_only or ignore.");
	}
	const maxAge = proper["max_age_days"];
	if (maxAge !== undefined && maxAge !== null && (typeof maxAge !== "number" || !Number.isInteger(maxAge) || maxAge < 0 || maxAge > MAX_AGE)) {
		return problem("body.proper_policy.max_age_days", "The fixed re-release age must be from 0 to 36500 days.");
	}

	if (rules["replace_under_min"] !== undefined && typeof rules["replace_under_min"] !== "boolean") return problem("body.replace_under_min", "Say whether a file under its smallest size is replaced: true or false.");

	const equalSteps = rules["equal_steps"];
	if (equalSteps !== undefined && equalSteps !== null) {
		if (!Array.isArray(equalSteps) || equalSteps.length > MAX_NESTED) return problem("body.equal_steps", "List at most 64 groups of equal steps.");
		for (const group of equalSteps) {
			const bad = choiceList(group, "body.equal_steps", [...ladder]);
			if (bad) return bad;
			if (!Array.isArray(group) || group.length === 0) return problem("body.equal_steps", "Each group of equal steps names at least one step.");
		}
	}

	const synced = rules["synced"];
	if (synced !== undefined && synced !== null) {
		if (!holds(synced)) return problem("body.synced", "Send what the profile was synced from: {\"from\": \"trash\", \"app\": \"radarr\", \"profile_id\": \"\", \"name\": \"\", \"at\": \"\"}.");
		if (!["trash", "import", "arrapi"].includes(String(synced["from"]))) return problem("body.synced.from", "A synced profile comes from trash, import or arrapi.");
		if (!["sonarr", "radarr"].includes(String(synced["app"]))) return problem("body.synced.app", "A synced profile comes from sonarr or radarr.");
		for (const key of ["profile_id", "name", "at"]) {
			if (typeof synced[key] !== "string") return problem(`body.synced.${key}`, "Send the profile as text.");
		}
	}

	return null;
}

/** A ready-made set with its id and what its body picks. */
function readyMadeView(id: number): PickRuleView {
	const name = READY_MADE[-id - 1] as keyof typeof PRESETS;
	const body = PRESETS[name]();
	return {
		id,
		name,
		kinds: isMusicRules(body) ? ["music"] : ["movie", "show"],
		preset: true,
		revision: 1,
		allowed: allowedSteps(body),
		stops_at: stopsAt(body),
		steps_edited: false,
		in_use: 0,
		body,
	};
}

function storedView(rule: PickRule): PickRuleView {
	return {
		id: rule.id,
		name: rule.name,
		kinds: rule.kinds,
		preset: false,
		revision: rule.revision,
		allowed: allowedSteps(rule.body),
		stops_at: stopsAt(rule.body),
		steps_edited: stepsEdited(rule.preset_name, rule.preset_name !== "", rule.body),
		in_use: 0,
		body: rule.body,
	};
}

/** The traits the ready-made sets score, and the steps they can pick. */
function ownTraitCatalog(): { traits: Array<{ trait: string; kind: "video" | "music"; presets: string[] }>; steps: Array<{ step: string; word: string; ladder: "video" | "music" }> } {
	const traits = new Map<string, { music: boolean; video: boolean; presets: string[] }>();
	for (const name of READY_MADE) {
		const body = PRESETS[name]();
		const music = isMusicRules(body);
		for (const entry of body.traits) {
			const found = traits.get(entry.trait) ?? { music: false, video: false, presets: [] };
			found.music = found.music || music;
			found.video = found.video || !music;
			if (!found.presets.includes(name)) found.presets.push(name);
			traits.set(entry.trait, found);
		}
	}
	return {
		traits: [...traits.entries()]
			.map(([trait, found]) => ({ trait, kind: found.video ? ("video" as const) : ("music" as const), presets: found.presets }))
			.sort((a, b) => a.trait.localeCompare(b.trait)),
		steps: [
			...LADDER.map((step) => ({ step, word: STEP_WORDS[step] ?? step, ladder: "video" as const })),
			...MUSIC_LADDER.map((step) => ({ step, word: STEP_WORDS[step] ?? step, ladder: "music" as const })),
		],
	};
}

function idOf(params: Record<string, string>): number | null {
	const value = Number(params["id"]);
	return Number.isInteger(value) && value !== 0 ? value : null;
}

const CREATE_HELP = 'send {"name": "...", "kinds": ["movie"], "body": {...}}, or {"preset": "Standard"} for a copy of a ready-made set';

/**
 * Pick rules: the sets this deployment ships, the sets a person made, and the
 * traits and steps a set may name. A title's own rules stay with the title.
 */
export function registerPickRuleRoutes(router: Router, db: Db, guard: PickRuleGuard): void {
	const store = new PickRulesStore(db);
	const route = (handler: (req: Request, params: Record<string, string>) => Promise<Response>) => async (req: Request, params: Record<string, string>) => {
		const refused = await guard(req);
		if (refused) return refused;
		try {
			return await handler(req, params);
		} catch {
			return fail(500, "the Pick rules could not be read or saved");
		}
	};

	router.get(
		"/api/v1/pick-rules",
		route(async () => {
			const stored = await store.list();
			const out: PickRuleView[] = READY_MADE.map((_, index) => {
				const view = readyMadeView(-(index + 1));
				delete view.body;
				return view;
			});
			for (const rule of stored) {
				const view = storedView(rule);
				delete view.body;
				out.push(view);
			}
			return json({ pick_rules: out, in_use_known: false, in_use_reason: IN_USE_REASON });
		}),
	);

	router.get(
		"/api/v1/pick-rules/:id",
		route(async (_req, params) => {
			const id = idOf(params);
			if (id === null) return fail(400, "the Pick rules id must be a number");
			if (id < 0) {
				if (-id > READY_MADE.length) return fail(404, "no such Pick rules");
				return json(readyMadeView(id));
			}
			const rule = await store.byId(id);
			if (!rule) return fail(404, "no such Pick rules");
			return json(storedView(rule));
		}),
	);

	router.post(
		"/api/v1/pick-rules",
		route(async (req) => {
			const sent = await readJson(req);
			if (!sent) return fail(400, CREATE_HELP);

			const presetName = typeof sent["preset"] === "string" ? sent["preset"].trim() : "";
			let base: PickRulesBody | null = null;
			if (presetName) {
				const factory = (PRESETS as Record<string, (() => PickRulesBody) | undefined>)[presetName];
				if (!factory) return json({ error: `no ready-made set is called ${JSON.stringify(presetName)}`, field: "preset" }, 400);
				base = factory();
			}
			const wanted = sent["body"];
			if (!base && !holds(wanted)) return fail(400, CREATE_HELP);
			const rules = (holds(wanted) ? wanted : base) as unknown as PickRulesBody;
			const music = (() => {
				const steps = (rules as unknown as Record<string, unknown>)["steps"];
				return Array.isArray(steps) && steps.some((step) => holds(step) && step["quality"] === "lossless");
			})();

			const askedKinds = sent["kinds"];
			const kinds = Array.isArray(askedKinds) ? askedKinds.map((kind) => String(kind)) : music ? ["music"] : ["movie", "show"];
			const name = (typeof sent["name"] === "string" ? sent["name"] : "").trim() || presetName;
			if (!name) return json({ error: "say what the rules are called", field: "name" }, 400);

			const bad = checkPickRules(name, kinds, rules);
			if (bad) return json(bad, 400);

			const written = await store.create({ name, kinds, preset: presetName, body: rules });
			if ("problem" in written) return json({ error: "Other Pick rules already have this name.", field: "name" }, 409);
			return json(storedView(written.rule), 201);
		}),
	);

	router.put(
		"/api/v1/pick-rules/:id",
		route(async (req, params) => {
			const id = idOf(params);
			if (id === null) return fail(400, "the Pick rules id must be a number");
			if (id < 0) return fail(409, "These are ready-made Pick rules: their rules may be changed, or make a copy to change the name and kinds.");
			const existing = await store.byId(id);
			if (!existing) return fail(404, "no such Pick rules");
			const sent = await readJson(req);
			if (!sent) return json({ error: 'send {"name": "...", "kinds": ["movie"], "body": {...}}', field: "" }, 400);

			const askedKinds = sent["kinds"];
			const kinds = Array.isArray(askedKinds) ? askedKinds.map((kind) => String(kind)) : existing.kinds;
			const name = (typeof sent["name"] === "string" ? sent["name"] : existing.name).trim();
			if (sent["body"] !== undefined && !holds(sent["body"])) return json({ error: "send the rules as a body: {\"steps\": [...]}", field: "body" }, 400);
			const rules = holds(sent["body"]) ? (sent["body"] as unknown as PickRulesBody) : existing.body;

			const bad = checkPickRules(name, kinds, rules);
			if (bad) return json(bad, 400);

			const written = await store.update(id, { name, kinds, body: rules });
			if ("problem" in written) {
				if (written.problem === "name") return json({ error: "Other Pick rules already have this name.", field: "name" }, 409);
				return fail(404, "no such Pick rules");
			}
			return json(storedView(written.rule));
		}),
	);

	router.del(
		"/api/v1/pick-rules/:id",
		route(async (_req, params) => {
			const id = idOf(params);
			if (id === null) return fail(400, "the Pick rules id must be a number");
			if (id < 0) return fail(409, "These are ready-made Pick rules: they cannot be removed. Their rules may be changed, or make a copy.");
			const gone = await store.remove(id);
			if (!gone) return fail(404, "no such Pick rules");
			return new Response(null, { status: 204 });
		}),
	);

	router.get(
		"/api/v1/own-traits",
		route(async () => {
			const catalog = ownTraitCatalog();
			return json({
				// This deployment keeps no traits of your own: what it can score is
				// what the ready-made sets name.
				own_traits: [],
				reason: "this deployment keeps no traits of your own; the traits below are the ones its ready-made sets score",
				traits: catalog.traits,
				steps: catalog.steps,
			});
		}),
	);
}
