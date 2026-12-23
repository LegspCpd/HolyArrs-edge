import type { Db } from "../db";
import type { QueueItem } from "./clients";

/** What a download row says once a client has been read. */
export interface RowState {
	id: number;
	client_id: string;
	title: string;
	state: string;
}

const STATE_OF = (item: QueueItem): string => {
	const state = item.state.toLowerCase();
	if (/seed|upload|complete|finished|done|success/.test(state)) return "done";
	if (/fail|error|missing|corrupt/.test(state)) return "failed";
	if (/pause|stop|hold/.test(state)) return state.includes("pause") ? "paused" : "stopped";
	if (/queue|wait|pending/.test(state)) return "queued";
	return "downloading";
};

/** Names are compared without their release noise, so a client's title finds its row. */
export function sameName(a: string, b: string): boolean {
	const plain = (text: string) =>
		text
			.toLowerCase()
			.replace(/\.(mkv|mp4|avi|m4v|ts)$/i, "")
			.replace(/[^a-z0-9\u4e00-\u9fff]+/g, " ")
			.trim();
	const left = plain(a);
	const right = plain(b);
	if (!left || !right) return false;
	return left === right || left.includes(right) || right.includes(left);
}

/**
 * Brings the rows this deployment keeps up with what the clients say: a row is
 * matched by the id its client gave it, else by its name, and its state, size
 * and client id follow. A row the client no longer lists is left alone, because
 * a client keeps its finished items in its own history.
 */
export async function syncRows(db: Db, downloaderId: number, items: QueueItem[]): Promise<{ matched: number; changed: number }> {
	const rows = await db.query<{ id: number | string; client_id: string; title: string; state: string }>(
		"select id, client_id, title, state from downloads where downloader_id = $1 order by id desc limit 500",
		[downloaderId],
	);
	let matched = 0;
	let changed = 0;
	const taken = new Set<string>();
	for (const row of rows) {
		const item =
			items.find((entry) => entry.id !== "" && entry.id === row.client_id) ??
			items.find((entry) => !taken.has(entry.id) && sameName(entry.name, row.title));
		if (!item) continue;
		taken.add(item.id);
		matched += 1;
		const state = STATE_OF(item);
		if (state === row.state && item.id === row.client_id) continue;
		await db.query("update downloads set client_id = $2, state = $3, size_bytes = $4, updated_at = now() where id = $1", [
			Number(row.id),
			item.id,
			state,
			item.size > 0 ? item.size : 0,
		]);
		changed += 1;
	}
	return { matched, changed };
}
