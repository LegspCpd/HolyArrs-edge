import { count, date, imdb, infoHash, magnet, size } from "./values";

export interface Item {
	title: string;
	link?: string;
	info_hash?: string;
	info_url?: string;
	category?: string;
	size?: number;
	seeders?: number;
	leechers?: number;
	grabs?: number;
	published?: string;
	imdb?: string;
	id?: string;
	language?: string;
}

/** One value in an answer: a path, a template, or an object that says more. */
export type Field = string | { from?: string; attr?: string; else?: string; template?: string; re?: string; map?: Record<string, string> };

export interface Spec {
	type: "json" | "rss" | "html";
	items?: string;
	fields: Record<string, Field>;
	signed_out_if?: string[];
	blocked_if?: string[];
	date_order?: "dmy" | "mdy";
	trackers?: string[];
	magnet_name?: boolean;
	skip_categories?: string[];
}

export const FIELD_NAMES = ["title", "link", "hash", "info", "size", "seeders", "leechers", "grabs", "date", "category", "imdb", "id", "language"];
export const MAX_ANSWER = 8 << 20;

export class ReaderError extends Error {
	constructor(
		message: string,
		readonly kind: "not_list" | "signed_out" | "blocked" | "too_big" | "spec",
	) {
		super(message);
		this.name = "ReaderError";
	}
}

interface CompiledField {
	path?: string;
	attr?: string;
	other?: string;
	template?: Array<{ lit?: string; path?: string; map?: Record<string, string> }>;
	re?: RegExp;
	map?: Record<string, string>;
}

/** A row of an answer: a JSON entry, or one `<item>` of a feed. */
export interface Row {
	/** The entry and the objects above it, for a JSON answer's `^` paths. */
	ups?: unknown[];
	get(path: string, attr?: string): string;
}

export interface Reader {
	spec: Spec;
	base: string;
	fields: Map<string, CompiledField>;
	jsonPath: string[] | null;
}

/** Checks a reader spec and prepares it, once per card. */
export function compileReader(spec: Spec, base: string): Reader {
	if (!spec || typeof spec !== "object") throw new ReaderError("the card has no reader", "spec");
	if (!spec.fields || !spec.fields["title"]) throw new ReaderError('reader: "title" is required', "spec");
	if (!spec.fields["link"] && !spec.fields["hash"]) throw new ReaderError('reader: "link" or "hash" is required', "spec");
	const fields = new Map<string, CompiledField>();
	for (const [name, raw] of Object.entries(spec.fields)) {
		if (!FIELD_NAMES.includes(name)) throw new ReaderError(`reader: unknown field "${name}"`, "spec");
		fields.set(name, compileField(name, raw));
	}
	if (spec.date_order && spec.date_order !== "dmy" && spec.date_order !== "mdy") throw new ReaderError('reader: "date_order" is "dmy" or "mdy"', "spec");
	if (spec.type === "json" && !spec.items) throw new ReaderError('reader: json needs "items", the path to the list', "spec");
	if (spec.type === "html") throw new ReaderError("reader: html cards are not ported yet", "spec");
	if (spec.type !== "json" && spec.type !== "rss") throw new ReaderError(`reader: unknown type "${String(spec.type)}"`, "spec");
	if (!/^https?:\/\//i.test(base)) throw new ReaderError(`address "${base}" is not a full web address`, "spec");
	const jsonPath = spec.type === "json" ? String(spec.items).split(".") : null;
	return { spec, base, fields, jsonPath };
}

function compileField(name: string, raw: Field): CompiledField {
	const spec = typeof raw === "string" ? (raw.includes("{") ? { template: raw } : { from: raw }) : raw;
	const out: CompiledField = { path: spec.from, attr: spec.attr, other: spec.else, map: spec.map };
	if (spec.template) {
		if (spec.from) throw new ReaderError(`reader: field "${name}": use "from" or "template", not both`, "spec");
		out.template = parseTemplate(spec.template);
	} else if (!spec.from) {
		throw new ReaderError(`reader: field "${name}": needs "from" or "template"`, "spec");
	}
	if (spec.re) {
		const re = new RegExp(spec.re);
		if (re.source.match(/\((?!\?)/g)?.length !== 1) throw new ReaderError(`reader: field "${name}": the pattern needs exactly one ( ) group`, "spec");
		out.re = re;
	}
	return out;
}

/** `{path} text {path|a=A,b=B}` from a card's template field. */
function parseTemplate(text: string): Array<{ lit?: string; path?: string; map?: Record<string, string> }> {
	const parts: Array<{ lit?: string; path?: string; map?: Record<string, string> }> = [];
	let rest = text;
	while (rest) {
		const open = rest.indexOf("{");
		if (open < 0) {
			parts.push({ lit: rest });
			break;
		}
		if (open > 0) parts.push({ lit: rest.slice(0, open) });
		const close = rest.indexOf("}", open);
		if (close < 0) throw new ReaderError("template: a { has no }", "spec");
		const inside = rest.slice(open + 1, close);
		const bar = inside.indexOf("|");
		if (bar < 0) {
			parts.push({ path: inside });
		} else {
			const map: Record<string, string> = {};
			for (const pair of inside.slice(bar + 1).split(",")) {
				const at = pair.indexOf("=");
				if (at < 0) throw new ReaderError(`template: "${pair}" needs from=to`, "spec");
				map[pair.slice(0, at).trim()] = pair.slice(at + 1).trim();
			}
			parts.push({ path: inside.slice(0, bar), map });
		}
		rest = rest.slice(close + 1);
	}
	return parts;
}

function fieldValue(field: CompiledField, row: Row): string {
	let value: string;
	if (field.template) {
		let out = "";
		for (const part of field.template) {
			if (!part.path) {
				out += part.lit ?? "";
				continue;
			}
			let piece = row.get(part.path);
			if (part.map) piece = part.map[piece.toLowerCase()] ?? "";
			out += piece;
		}
		value = out.replace(/\s+/g, " ");
	} else {
		value = row.get(field.path ?? "", field.attr);
		if (!value.trim() && field.other) value = row.get(field.other, field.attr);
	}
	if (field.re) {
		const found = field.re.exec(value);
		if (!found?.[1]) return "";
		value = found[1];
	}
	if (field.map) value = field.map[value.toLowerCase()] ?? value;
	return value.trim();
}

export function readAnswer(reader: Reader, raw: string): Item[] {
	if (raw.length > MAX_ANSWER) throw new ReaderError("the site's answer is larger than 8 MB", "too_big");
	screen(reader.spec, raw);
	const rows = reader.spec.type === "json" ? jsonRows(raw, reader.jsonPath ?? []) : rssRows(raw);
	const items: Item[] = [];
	for (const row of rows) {
		const item = toItem(reader, row);
		if (item) items.push(item);
	}
	return items;
}

function screen(spec: Spec, raw: string): void {
	const head = raw.slice(0, 64 * 1024).toLowerCase();
	for (const phrase of spec.blocked_if ?? []) {
		if (head.includes(phrase.toLowerCase())) throw new ReaderError("the site showed a bot check or a block page", "blocked");
	}
	for (const phrase of spec.signed_out_if ?? []) {
		if (head.includes(phrase.toLowerCase())) throw new ReaderError("the site asks to sign in again", "signed_out");
	}
}

function toItem(reader: Reader, row: Row): Item | null {
	const get = (name: string): string => {
		const field = reader.fields.get(name);
		return field ? fieldValue(field, row) : "";
	};
	const item: Item = { title: get("title").replace(/\s+/g, " ") };
	item.link = absolute(reader.base, get("link"));
	const { magnet_name: magnetName, trackers = [], skip_categories: skip = [] } = reader.spec;
	if (magnetName && item.link?.startsWith("magnet:")) {
		try {
			const dn = new URL(item.link).searchParams.get("dn") ?? "";
			if (dn.trim()) item.title = dn.replace(/\s+/g, " ");
		} catch {
			// A magnet that does not parse keeps the title from the answer.
		}
	}
	item.category = get("category");
	if (!item.title || skip.includes(item.category ?? "")) return null;
	item.info_hash = infoHash(get("hash"));
	if (!item.info_hash && item.link?.startsWith("magnet:")) item.info_hash = infoHash(item.link);
	if ((!item.link || (trackers.length > 0 && !item.link.startsWith("magnet:"))) && item.info_hash) {
		item.link = magnet(item.title, item.info_hash, trackers);
	}
	if (!item.link) return null;
	item.info_url = absolute(reader.base, get("info"));
	const bytes = size(get("size"));
	if (bytes > 0) item.size = bytes;
	const seeders = count(get("seeders"));
	if (seeders !== null) item.seeders = seeders;
	const leechers = count(get("leechers"));
	if (leechers !== null) item.leechers = leechers;
	const grabs = count(get("grabs"));
	if (grabs !== null) item.grabs = grabs;
	const published = date(get("date"), reader.spec.date_order ?? "dmy");
	if (published) item.published = published;
	item.imdb = imdb(get("imdb"));
	item.id = get("id");
	item.language = get("language");
	for (const key of Object.keys(item) as Array<keyof Item>) {
		if (item[key] === "" || item[key] === undefined) delete item[key];
	}
	return item;
}

function absolute(base: string, value: string): string {
	if (!value || value.startsWith("magnet:")) return value;
	try {
		const url = new URL(value, base);
		return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : "";
	} catch {
		return "";
	}
}

// --- JSON answers -----------------------------------------------------------

/** Follows the items path; `*` goes into every entry of a list or an object. */
export function jsonRows(raw: string, path: string[]): Row[] {
	let top: unknown;
	try {
		top = JSON.parse(unescapeApostrophes(raw));
	} catch {
		throw new ReaderError("the site answered with something that is not its result list", "not_list");
	}
	if (top && typeof top === "object" && !Array.isArray(top)) {
		const keys = Object.keys(top as Record<string, unknown>);
		if (!keys.includes(path[0] ?? "") && path[0] !== "*") throw new ReaderError("the site answered with something that is not its result list", "not_list");
	}
	const rows: Row[] = [];
	if (!walk(top, path, [], rows)) throw new ReaderError("the site answered with something that is not its result list", "not_list");
	return rows;
}

function walk(value: unknown, path: string[], ups: unknown[], out: Row[]): boolean {
	if (path.length === 0) {
		if (!Array.isArray(value)) return value === null || value === undefined;
		for (const entry of value) out.push({ ups: [entry, ...ups], get: (p: string) => jsonGet([entry, ...ups], p) });
		return true;
	}
	const [head, ...rest] = path;
	if (head === "*") {
		if (Array.isArray(value)) {
			for (const entry of value) walkInto(entry, rest, ups, out);
			return true;
		}
		if (value && typeof value === "object") {
			for (const key of Object.keys(value as Record<string, unknown>).sort()) walkInto((value as Record<string, unknown>)[key], rest, ups, out);
			return true;
		}
		return false;
	}
	const next = step(value, head ?? "");
	if (!next.ok) return Boolean(value) && typeof value === "object" && !Array.isArray(value);
	return walk(next.value, rest, ups, out);
}

function walkInto(entry: unknown, rest: string[], ups: unknown[], out: Row[]): void {
	if (rest.length === 0) {
		out.push({ ups: [entry, ...ups], get: (p: string) => jsonGet([entry, ...ups], p) });
		return;
	}
	walk(entry, rest, [entry, ...ups], out);
}

function step(value: unknown, segment: string): { ok: boolean; value?: unknown } {
	if (Array.isArray(value)) {
		const index = Number(segment);
		if (!Number.isInteger(index) || index < 0 || index >= value.length) return { ok: false };
		return { ok: true, value: value[index] };
	}
	if (value && typeof value === "object") {
		const record = value as Record<string, unknown>;
		return segment in record ? { ok: true, value: record[segment] } : { ok: false };
	}
	return { ok: false };
}

/** `title`, `torrents.hash`, and `^title` for a value one list above the entry. */
function jsonGet(ups: unknown[], path: string): string {
	let level = 0;
	let rest = path;
	while (rest.startsWith("^")) {
		rest = rest.slice(1);
		level += 1;
	}
	if (level >= ups.length) return "";
	let value = ups[level];
	if (rest && rest !== ".") {
		for (const segment of rest.split(".")) {
			const found = step(value, segment);
			if (!found.ok) return "";
			value = found.value;
		}
	}
	if (typeof value === "string") return value;
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	if (typeof value === "boolean") return String(value);
	return "";
}

function unescapeApostrophes(raw: string): string {
	// Some sites write an apostrophe as \' (PHP addslashes), which JSON rejects.
	return raw.includes("\\'") ? raw.replace(/\\'/g, "'") : raw;
}

// --- RSS answers ------------------------------------------------------------

/** One `<item>`: child elements by local name, attributes as `name@attr`, Torznab `attr:name`. */
export function rssRows(raw: string): Row[] {
	if (!/<(rss|feed|channel)[\s>]/i.test(raw.slice(0, 64 * 1024))) throw new ReaderError("the site answered with something that is not its result list", "not_list");
	const rows: Row[] = [];
	const blocks = raw.match(/<(item|entry)(?:\s[^>]*)?>[\s\S]*?<\/(item|entry)>/gi) ?? [];
	for (const block of blocks) {
		const values = new Map<string, string>();
		// The row's own wrapper is dropped first, so its children pair up.
		const inner = block.replace(/^<(item|entry)(\s[^>]*)?>/i, "").replace(/<\/(item|entry)>$/i, "");
		for (const element of elements(inner)) {
			const local = element.name.split(":").pop() ?? "";
			if (element.text) values.set(local, element.text);
			for (const [attribute, value] of Object.entries(element.attrs)) {
				if (value) values.set(`${local}@${attribute}`, decodeEntities(value));
			}
			if (local === "attr") {
				const name = element.attrs["name"];
				if (name) values.set(`attr:${name}`, decodeEntities(element.attrs["value"] ?? ""));
			}
		}
		rows.push({ get: (path: string) => values.get(path) ?? "" });
	}
	return rows;
}

interface Element {
	name: string;
	attrs: Record<string, string>;
	text: string;
}

/** The elements of one item: paired tags keep their text, self-closing ones their attributes. */
function elements(block: string): Element[] {
	const out: Element[] = [];
	const paired = /<([A-Za-z_][\w.:-]*)((?:\s+[\w.:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*>([\s\S]*?)<\/\1>/g;
	for (const found of block.matchAll(paired)) {
		out.push({ name: found[1] ?? "", attrs: attributes(found[2] ?? ""), text: cleanText(found[3] ?? "") });
	}
	const self = /<([A-Za-z_][\w.:-]*)((?:\s+[\w.:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*\/>/g;
	for (const found of block.matchAll(self)) {
		out.push({ name: found[1] ?? "", attrs: attributes(found[2] ?? ""), text: "" });
	}
	return out;
}

function attributes(text: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [, name, double, single] of text.matchAll(/([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
		if (name) out[name] = double ?? single ?? "";
	}
	return out;
}

function cleanText(body: string): string {
	const cdata = /<!\[CDATA\[([\s\S]*?)\]\]>/.exec(body);
	const inner = cdata ? (cdata[1] ?? "") : body.replace(/<[^>]*>/g, "");
	return decodeEntities(inner).replace(/\s+/g, " ").trim();
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };

function decodeEntities(text: string): string {
	return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, name: string) => {
		if (name.startsWith("#")) {
			const code = name.startsWith("#x") || name.startsWith("#X") ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
			return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
		}
		return ENTITIES[name.toLowerCase()] ?? whole;
	});
}
