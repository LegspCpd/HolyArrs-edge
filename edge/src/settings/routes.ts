import type { Router } from "../router";
import { fail, json, readJson } from "../http";
import type { Db } from "../db";
import type { CoreStore } from "../stores/core";
import { GROUPS, checkField, defaultsFor, groupAt, storedValue, type SettingGroup, type SettingValue } from "./groups";

/** Answers a Response to refuse the call, or null to let it through. */
export type SettingsGuard = (req: Request) => Promise<Response | null>;

/** The table row every group lives in: one JSON object under this group name. */
export const SETTINGS_GROUP = "settings";

async function storedGroup(core: CoreStore, group: SettingGroup): Promise<Record<string, unknown>> {
	return storedByName(core, group.id);
}

/** The saved JSON of a group by name, which a group without a schema also uses. */
async function storedByName(core: CoreStore, name: string): Promise<Record<string, unknown>> {
	const raw = await core.setting(SETTINGS_GROUP, name);
	if (!raw) return {};
	try {
		const parsed = JSON.parse(raw) as unknown;
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

/** A group's saved values over its defaults, so a field never answers empty. */
async function groupSettings(core: CoreStore, group: SettingGroup): Promise<Record<string, SettingValue>> {
	const stored = await storedGroup(core, group);
	const out: Record<string, SettingValue> = defaultsFor(group);
	for (const field of group.fields) out[field.key] = storedValue(field, stored);
	return out;
}

/**
 * The settings pages' own endpoints: one group of defaults and saved values at
 * a time, or every group at once. A write is checked field by field against the
 * group's definitions, so a value the app cannot use is refused with the field's
 * name instead of being stored.
 */
export function registerSettingsRoutes(router: Router, _db: Db, core: CoreStore, guard: SettingsGuard): void {
	const route = (handler: (req: Request, params: Record<string, string>) => Promise<Response>) => async (req: Request, params: Record<string, string>) => {
		const refused = await guard(req);
		if (refused) return refused;
		try {
			return await handler(req, params);
		} catch {
			return fail(500, "the settings could not be read or saved");
		}
	};

	router.get(
		"/api/v1/settings",
		route(async () => {
			const groups: Record<string, Record<string, SettingValue>> = {};
			for (const group of GROUPS) groups[group.id] = await groupSettings(core, group);
			return json({ groups });
		}),
	);

	router.get(
		"/api/v1/settings/:group",
		route(async (_req, params) => {
			const name = params["group"] ?? "";
			const group = groupAt(name);
			// A group this deployment has no schema for is still a JSON the pages
			// read and write, so it answers from the same table without a check.
			if (!group) return json(await storedByName(core, name));
			return json(await groupSettings(core, group));
		}),
	);

	router.put(
		"/api/v1/settings/:group",
		route(async (req, params) => {
			const name = params["group"] ?? "";
			const group = groupAt(name);
			if (!group) {
				const loose = await readJson(req);
				if (!loose) return fail(400, "send a JSON object of settings");
				await core.putSetting(SETTINGS_GROUP, name, JSON.stringify(loose));
				return json({ ok: true, settings: loose });
			}
			const body = await readJson(req);
			if (!body) return fail(400, "send a JSON object of settings");

			const known = new Map(group.fields.map((field) => [field.key, field]));
			const saved = await storedGroup(core, group);
			const wanted: Record<string, SettingValue> = {};
			for (const [key, raw] of Object.entries(body)) {
				const field = known.get(key);
				if (!field) return json({ error: `unknown setting ${key}`, field: key }, 400);
				const checked = checkField(field, raw);
				if (!checked.ok) return json({ error: checked.reason, field: key }, 400);
				wanted[key] = checked.value;
			}

			// Keys another writer put in this group stay put; only known fields change.
			const merged: Record<string, unknown> = { ...saved, ...wanted };
			await core.putSetting(SETTINGS_GROUP, group.id, JSON.stringify(merged));

			const settings: Record<string, SettingValue> = defaultsFor(group);
			for (const field of group.fields) settings[field.key] = storedValue(field, merged);
			return json({ ok: true, settings });
		}),
	);
}
