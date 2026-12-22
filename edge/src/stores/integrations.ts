import type { Db } from "../db";
import type { MediaServerKind, MediaServerRecord } from "../mediaservers/client";
import type { AlertChannel, AlertKind } from "../alerts/channels";

interface ServerRow extends Record<string, unknown> {
	id: number | string;
	kind: string;
	name: string;
	url: string;
	token: string;
	sections: string;
	last_test_at: string | null;
	last_test_version: string;
	last_test_error: string;
}

interface ChannelRow extends Record<string, unknown> {
	id: number | string;
	kind: string;
	name: string;
	url: string;
	token: string;
	target: string;
	enabled: boolean;
	last_sent_at: string | null;
	last_error: string;
}

export interface MediaServerView {
	id: number;
	kind: MediaServerKind;
	name: string;
	url: string;
	sections: string[];
	has_token: boolean;
	last_test_at: string | null;
	last_test_version: string;
	last_test_error: string;
}

export interface AlertChannelView {
	id: number;
	kind: AlertKind;
	name: string;
	url: string;
	target: string;
	enabled: boolean;
	has_token: boolean;
	last_sent_at: string | null;
	last_error: string;
}

/** The rows behind the media servers and the alert channels, and nothing else. */
export class IntegrationsStore {
	constructor(private readonly db: Db) {}

	private static serverView(row: ServerRow): MediaServerView {
		return {
			id: Number(row.id),
			kind: row.kind as MediaServerKind,
			name: row.name,
			url: row.url,
			sections: row.sections ? row.sections.split(",").filter(Boolean) : [],
			has_token: Boolean(row.token),
			last_test_at: row.last_test_at,
			last_test_version: row.last_test_version,
			last_test_error: row.last_test_error,
		};
	}

	private static channelView(row: ChannelRow): AlertChannelView {
		return {
			id: Number(row.id),
			kind: row.kind as AlertKind,
			name: row.name,
			url: row.url,
			target: row.target,
			enabled: row.enabled,
			has_token: Boolean(row.token),
			last_sent_at: row.last_sent_at,
			last_error: row.last_error,
		};
	}

	async servers(): Promise<MediaServerView[]> {
		const rows = await this.db.query<ServerRow>("select id, kind, name, url, token, sections, last_test_at, last_test_version, last_test_error from media_servers order by id");
		return rows.map((row) => IntegrationsStore.serverView(row));
	}

	async server(id: number): Promise<MediaServerRecord | null> {
		const rows = await this.db.query<ServerRow>("select id, kind, name, url, token, sections, last_test_at, last_test_version, last_test_error from media_servers where id = $1", [id]);
		const row = rows[0];
		if (!row) return null;
		return { id: Number(row.id), kind: row.kind as MediaServerKind, name: row.name, url: row.url, token: row.token, sections: row.sections ? row.sections.split(",").filter(Boolean) : [] };
	}

	async createServer(entry: { kind: MediaServerKind; name: string; url: string; token: string; sections: string[] }): Promise<number> {
		const rows = await this.db.query<{ id: number | string }>(
			"insert into media_servers (kind, name, url, token, sections) values ($1, $2, $3, $4, $5) returning id",
			[entry.kind, entry.name, entry.url, entry.token, entry.sections.join(",")],
		);
		return Number(rows[0]?.id ?? 0);
	}

	async updateServer(id: number, entry: { kind: MediaServerKind; name: string; url: string; token?: string; sections: string[] }): Promise<boolean> {
		const rows = await this.db.query(
			`update media_servers set kind = $2, name = $3, url = $4, sections = $5${entry.token === undefined ? "" : ", token = $6"} where id = $1 returning id`,
			entry.token === undefined ? [id, entry.kind, entry.name, entry.url, entry.sections.join(",")] : [id, entry.kind, entry.name, entry.url, entry.sections.join(","), entry.token],
		);
		return rows.length > 0;
	}

	async deleteServer(id: number): Promise<boolean> {
		const rows = await this.db.query("delete from media_servers where id = $1 returning id", [id]);
		return rows.length > 0;
	}

	async noteServerTest(id: number, version: string, error: string): Promise<void> {
		await this.db.query("update media_servers set last_test_at = now(), last_test_version = $2, last_test_error = $3 where id = $1", [id, version, error.slice(0, 300)]);
	}

	async channels(): Promise<AlertChannelView[]> {
		const rows = await this.db.query<ChannelRow>("select id, kind, name, url, token, target, enabled, last_sent_at, last_error from alert_channels order by id");
		return rows.map((row) => IntegrationsStore.channelView(row));
	}

	async channel(id: number): Promise<AlertChannel | null> {
		const rows = await this.db.query<ChannelRow>("select id, kind, name, url, token, target, enabled, last_sent_at, last_error from alert_channels where id = $1", [id]);
		const row = rows[0];
		if (!row) return null;
		return { id: Number(row.id), kind: row.kind as AlertKind, name: row.name, url: row.url, token: row.token, target: row.target };
	}

	/** Every channel that is switched on, for a message that has to go out. */
	async enabledChannels(): Promise<AlertChannel[]> {
		const rows = await this.db.query<ChannelRow>("select id, kind, name, url, token, target, enabled, last_sent_at, last_error from alert_channels where enabled order by id");
		return rows.map((row) => ({ id: Number(row.id), kind: row.kind as AlertKind, name: row.name, url: row.url, token: row.token, target: row.target }));
	}

	async createChannel(entry: { kind: AlertKind; name: string; url: string; token: string; target: string; enabled: boolean }): Promise<number> {
		const rows = await this.db.query<{ id: number | string }>(
			"insert into alert_channels (kind, name, url, token, target, enabled) values ($1, $2, $3, $4, $5, $6) returning id",
			[entry.kind, entry.name, entry.url, entry.token, entry.target, entry.enabled],
		);
		return Number(rows[0]?.id ?? 0);
	}

	async updateChannel(id: number, entry: { kind: AlertKind; name: string; url: string; token?: string; target: string; enabled: boolean }): Promise<boolean> {
		const rows = await this.db.query(
			`update alert_channels set kind = $2, name = $3, url = $4, target = $5, enabled = $6${entry.token === undefined ? "" : ", token = $7"} where id = $1 returning id`,
			entry.token === undefined ? [id, entry.kind, entry.name, entry.url, entry.target, entry.enabled] : [id, entry.kind, entry.name, entry.url, entry.target, entry.enabled, entry.token],
		);
		return rows.length > 0;
	}

	async deleteChannel(id: number): Promise<boolean> {
		const rows = await this.db.query("delete from alert_channels where id = $1 returning id", [id]);
		return rows.length > 0;
	}

	async noteChannelSend(id: number, error: string): Promise<void> {
		await this.db.query("update alert_channels set last_sent_at = case when $2 = '' then now() else last_sent_at end, last_error = $2 where id = $1", [id, error.slice(0, 300)]);
	}
}
