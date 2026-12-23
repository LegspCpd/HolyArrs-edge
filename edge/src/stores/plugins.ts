import type { Db } from "../db";

/** Where an installed plugin stands: recorded, approved by the owner, or stopped. */
export type PluginState = "installed" | "approved" | "stopped";

export interface PluginFolderRequest {
	name: string;
	mode: "read" | "read_write";
	why?: string;
	required?: boolean;
}

export interface PluginFolderGrant {
	path: string;
	mode: "read" | "read_write";
}

/** What a plugin asks for, as its manifest lists it and the owner sees it before install. */
export interface PluginAccess {
	hosts: string[];
	folders: PluginFolderRequest[];
	actions: string[];
	events: string[];
}

/** What the owner approved, and the folder each asked-for name was given. */
export interface PluginApproval {
	hosts: string[];
	folders: string[];
	actions: string[];
	events: string[];
	grants: Record<string, PluginFolderGrant>;
	approved_at: string;
}

/** The access column: what was asked for, and the owner's answer once given. */
export interface PluginAccessRecord {
	requested: PluginAccess;
	approved: PluginApproval | null;
}

export interface PluginRecord {
	plugin_id: string;
	version: string;
	manifest: Record<string, unknown>;
	state: PluginState;
	access: PluginAccessRecord;
	installed_at: string;
	updated_at: string;
}

interface Row extends Record<string, unknown> {
	plugin_id: string;
	version: string;
	manifest: unknown;
	state: string;
	access: unknown;
	installed_at: string | Date;
	updated_at: string | Date;
}

/** A jsonb column arrives as an object from the driver and as a string from a test stub. */
function objectOf(value: unknown): Record<string, unknown> {
	if (typeof value === "string") {
		try {
			const parsed = (JSON.parse(value) as unknown) ?? {};
			return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
		} catch {
			return {};
		}
	}
	return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function stringsOf(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((one): one is string => typeof one === "string") : [];
}

function accessOf(raw: unknown): PluginAccessRecord {
	const obj = objectOf(raw);
	const asked = objectOf(obj["requested"]);
	const approved = obj["approved"] && typeof obj["approved"] === "object" ? objectOf(obj["approved"]) : null;
	return {
		requested: {
			hosts: stringsOf(asked["hosts"]),
			folders: Array.isArray(asked["folders"]) ? (asked["folders"] as PluginFolderRequest[]) : [],
			actions: stringsOf(asked["actions"]),
			events: stringsOf(asked["events"]),
		},
		approved: approved
			? {
					hosts: stringsOf(approved["hosts"]),
					folders: stringsOf(approved["folders"]),
					actions: stringsOf(approved["actions"]),
					events: stringsOf(approved["events"]),
					grants: (approved["grants"] ?? {}) as Record<string, PluginFolderGrant>,
					approved_at: typeof approved["approved_at"] === "string" ? approved["approved_at"] : "",
				}
			: null,
	};
}

function recordOf(row: Row): PluginRecord {
	return {
		plugin_id: row.plugin_id,
		version: row.version,
		manifest: objectOf(row.manifest),
		state: (["installed", "approved", "stopped"] as const).includes(row.state as PluginState) ? (row.state as PluginState) : "installed",
		access: accessOf(row.access),
		installed_at: String(row.installed_at),
		updated_at: String(row.updated_at),
	};
}

const COLUMNS = "plugin_id, version, manifest, state, access, installed_at, updated_at";

/** Every query over `plugins` lives here. Nothing is started: this deployment only records installs. */
export class PluginsStore {
	constructor(private readonly db: Db) {}

	async list(): Promise<PluginRecord[]> {
		const rows = await this.db.query<Row>(`select ${COLUMNS} from plugins order by plugin_id`);
		return rows.map(recordOf);
	}

	async find(pluginId: string): Promise<PluginRecord | null> {
		const rows = await this.db.query<Row>(`select ${COLUMNS} from plugins where plugin_id = $1`, [pluginId]);
		const row = rows[0];
		return row ? recordOf(row) : null;
	}

	/**
	 * Records a first install or a newer version. Either way it starts again at
	 * `installed`, because a new version asks for its access afresh.
	 */
	async install(entry: { pluginId: string; version: string; manifest: Record<string, unknown>; access: PluginAccess }): Promise<PluginRecord> {
		const access: PluginAccessRecord = { requested: entry.access, approved: null };
		const rows = await this.db.query<Row>(
			`insert into plugins (plugin_id, version, manifest, access)
			 values ($1, $2, $3::jsonb, $4::jsonb)
			 on conflict (plugin_id) do update
			 set version = excluded.version, manifest = excluded.manifest, access = excluded.access, state = 'installed', updated_at = now()
			 returning ${COLUMNS}`,
			[entry.pluginId, entry.version, JSON.stringify(entry.manifest), JSON.stringify(access)],
		);
		const row = rows[0];
		if (row) return recordOf(row);
		const found = await this.find(entry.pluginId);
		if (!found) throw new Error("the plugin row was not written");
		return found;
	}

	/** Stores the owner's approval and marks the plugin approved. */
	async approve(pluginId: string, approval: PluginApproval, requested: PluginAccess): Promise<PluginRecord | null> {
		const access: PluginAccessRecord = { requested, approved: approval };
		const rows = await this.db.query<Row>(`update plugins set state = 'approved', access = $2::jsonb, updated_at = now() where plugin_id = $1 returning ${COLUMNS}`, [
			pluginId,
			JSON.stringify(access),
		]);
		const row = rows[0];
		return row ? recordOf(row) : null;
	}

	async setState(pluginId: string, state: PluginState): Promise<PluginRecord | null> {
		const rows = await this.db.query<Row>(`update plugins set state = $2, updated_at = now() where plugin_id = $1 returning ${COLUMNS}`, [pluginId, state]);
		const row = rows[0];
		return row ? recordOf(row) : null;
	}

	async remove(pluginId: string): Promise<boolean> {
		const rows = await this.db.query("delete from plugins where plugin_id = $1 returning plugin_id", [pluginId]);
		return rows.length > 0;
	}
}
