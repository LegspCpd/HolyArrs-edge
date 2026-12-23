import { BUNDLED_LANGUAGES } from "../languages";

/**
 * The settings groups this deployment stores, with the type and bounds of each
 * field. The original app keeps these one value per row; here a whole group is
 * one JSON object under `settings`, so the definitions are the schema both the
 * routes and any reader of a group share.
 */

export type SettingValue = string | number | boolean | string[];

export type FieldType = "enum" | "bool" | "int" | "text" | "languages";

export interface SettingField {
	key: string;
	type: FieldType;
	default: SettingValue;
	/** The words an enum may hold. */
	values?: readonly string[];
	min?: number;
	max?: number;
	maxLength?: number;
}

export interface SettingGroup {
	id: string;
	fields: readonly SettingField[];
}

/** The interface languages this build carries, English first. */
export const LANGUAGES: readonly string[] = ["en", ...BUNDLED_LANGUAGES];

export const GROUPS: readonly SettingGroup[] = [
	{
		id: "ui",
		fields: [
			{ key: "density", type: "enum", default: "comfortable", values: ["large", "comfortable", "compact"] },
			{ key: "poster_size", type: "enum", default: "m", values: ["s", "m", "l"] },
			{ key: "language", type: "enum", default: "en", values: LANGUAGES },
		],
	},
	{
		id: "files",
		fields: [
			{ key: "import_mode", type: "enum", default: "automatic", values: ["automatic", "manual"] },
			{ key: "move_or_copy", type: "enum", default: "copy", values: ["copy", "move"] },
			{ key: "recycle_bin", type: "bool", default: false },
		],
	},
	{
		id: "naming",
		fields: [
			{ key: "movie_template", type: "text", default: "{title} ({year})", maxLength: 200 },
			{ key: "show_template", type: "text", default: "{title} ({year})", maxLength: 200 },
		],
	},
	{
		id: "search",
		fields: [
			{ key: "results_per_page", type: "int", default: 50, min: 10, max: 200 },
			{ key: "min_seeders", type: "int", default: 1, min: 0, max: 100 },
		],
	},
	{
		id: "shows",
		fields: [
			{ key: "season_folders", type: "bool", default: true },
			{ key: "anime_folders", type: "bool", default: false },
		],
	},
	{
		id: "subtitles",
		fields: [
			{ key: "languages", type: "languages", default: [] },
			{ key: "auto_download", type: "bool", default: false },
		],
	},
	{
		id: "release-gate",
		fields: [
			{ key: "enabled", type: "bool", default: false },
			{ key: "delay_days", type: "int", default: 0, min: 0, max: 60 },
		],
	},
];

export function groupAt(id: string): SettingGroup | undefined {
	return GROUPS.find((group) => group.id === id);
}

function defaultValue(field: SettingField): SettingValue {
	return Array.isArray(field.default) ? [...field.default] : field.default;
}

/** Every field of a group at its default, in the order the group lists them. */
export function defaultsFor(group: SettingGroup): Record<string, SettingValue> {
	const out: Record<string, SettingValue> = {};
	for (const field of group.fields) out[field.key] = defaultValue(field);
	return out;
}

/** A language code such as `en`, `pt-br` or `zh-hans`. */
const LANGUAGE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i;

/** A template is one line naming a file or folder, never a path. */
function cleanTemplate(text: string): string | null {
	const trimmed = text.trim();
	if (!trimmed || trimmed.length > 200) return null;
	if (/[\/\\]/.test(trimmed)) return null;
	// Control characters have no place in a name.
	if (/[\u0000-\u001f]/.test(trimmed)) return null;
	return trimmed;
}

export type Checked = { ok: true; value: SettingValue } | { ok: false; reason: string };

/** Reads one field from what a caller sent, or says what is wrong with it. */
export function checkField(field: SettingField, raw: unknown): Checked {
	switch (field.type) {
		case "enum": {
			if (typeof raw !== "string") return { ok: false, reason: `${field.key} must be a word` };
			const words = field.values ?? [];
			if (!words.includes(raw)) return { ok: false, reason: `${field.key} must be one of ${words.join(", ")}` };
			return { ok: true, value: raw };
		}
		case "bool":
			if (typeof raw !== "boolean") return { ok: false, reason: `${field.key} must be true or false` };
			return { ok: true, value: raw };
		case "int": {
			if (typeof raw !== "number" || !Number.isInteger(raw)) return { ok: false, reason: `${field.key} must be a whole number` };
			const min = field.min ?? Number.MIN_SAFE_INTEGER;
			const max = field.max ?? Number.MAX_SAFE_INTEGER;
			if (raw < min || raw > max) return { ok: false, reason: `${field.key} must be from ${min} to ${max}` };
			return { ok: true, value: raw };
		}
		case "text": {
			if (typeof raw !== "string") return { ok: false, reason: `${field.key} must be text` };
			const text = cleanTemplate(raw);
			if (text === null) return { ok: false, reason: `${field.key} must be one line of at most ${field.maxLength ?? 200} characters` };
			return { ok: true, value: text };
		}
		case "languages": {
			if (!Array.isArray(raw)) return { ok: false, reason: `${field.key} must be a list of language codes` };
			if (raw.length > 20) return { ok: false, reason: `${field.key} takes at most 20 languages` };
			const codes: string[] = [];
			for (const item of raw) {
				if (typeof item !== "string" || !LANGUAGE.test(item.trim())) return { ok: false, reason: `${field.key} must hold language codes such as en or pt-br` };
				const code = item.trim().toLowerCase();
				if (!codes.includes(code)) codes.push(code);
			}
			return { ok: true, value: codes };
		}
	}
}

/** The value a stored group holds for a field, if it is one this group takes. */
export function storedValue(field: SettingField, stored: Record<string, unknown>): SettingValue {
	if (!(field.key in stored)) return defaultValue(field);
	const checked = checkField(field, stored[field.key]);
	return checked.ok ? checked.value : defaultValue(field);
}
