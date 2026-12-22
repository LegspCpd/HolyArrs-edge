import type { Db } from "../db";

/** The shared tables of the original core module: settings, events and jobs. */
export class CoreStore {
	constructor(private readonly db: Db) {}

	async setting(group: string, key: string): Promise<string> {
		const rows = await this.db.query<{ value: string }>("select value from settings where group_name = $1 and key = $2", [group, key]);
		return rows[0]?.value ?? "";
	}

	async putSetting(group: string, key: string, value: string): Promise<void> {
		await this.db.query(
			`insert into settings (group_name, key, value) values ($1, $2, $3)
			 on conflict (group_name, key) do update set value = excluded.value, updated_at = now()`,
			[group, key, value],
		);
	}

	async event(kind: string, subject: string, text: string, data: Record<string, unknown> = {}): Promise<void> {
		await this.db.query("insert into events (kind, subject, text, data) values ($1, $2, $3, $4::jsonb)", [kind, subject, text, JSON.stringify(data)]);
	}

	async heartbeat(name: string): Promise<void> {
		await this.db.query(
			`insert into jobs (name, last_run_at, updated_at) values ($1, now(), now())
			 on conflict (name) do update set last_run_at = now(), updated_at = now()`,
			[name],
		);
	}
}
