const UNITS: Record<string, number> = {
	b: 1,
	bytes: 1,
	byte: 1,
	kb: 1e3,
	mb: 1e6,
	gb: 1e9,
	tb: 1e12,
	kib: 1024,
	mib: 1024 ** 2,
	gib: 1024 ** 3,
	tib: 1024 ** 4,
};

/**
 * `1234`, `1.4 GiB`, `700MB`, `1,2 GB` as bytes. A site that writes GB almost
 * always means GiB, so the decimal and binary spellings of kb/mb/gb/tb agree.
 */
export function size(raw: string): number {
	const s = raw.trim().replace(/\u00a0/g, " ");
	if (!s) return 0;
	const at = s.search(/[^0-9.,]/);
	const num = at < 0 ? s : s.slice(0, at).trim();
	let unit = at < 0 ? "" : s.slice(at).trim().toLowerCase();
	const value = Number(plainNumber(num));
	if (!Number.isFinite(value) || value < 0) return 0;
	if (unit === "kb" || unit === "mb" || unit === "gb" || unit === "tb") unit = `${unit[0]}ib`;
	const factor = unit ? UNITS[unit] : 1;
	if (!factor) return 0;
	return Math.trunc(value * factor);
}

/** `1,204.5`, `1.204,5`, `1,5` and `1.234.567`; with both marks the last one is the point. */
export function plainNumber(num: string): string {
	const comma = num.lastIndexOf(",");
	const dot = num.lastIndexOf(".");
	if (comma >= 0 && dot >= 0 && comma > dot) return num.replace(/\./g, "").replace(",", ".");
	if (comma >= 0 && dot >= 0) return num.replace(/,/g, "");
	if ((num.match(/\./g) ?? []).length > 1) return num.replace(/\./g, "");
	if ((num.match(/,/g) ?? []).length === 1 && num.length - comma !== 4) return num.replace(",", ".");
	return num.replace(/,/g, "");
}

/** A whole number such as `1,204`, or null when the site wrote none. */
export function count(raw: string): number | null {
	const s = raw.trim().replace(/,/g, "");
	if (!s) return null;
	const value = Number(s);
	if (!Number.isFinite(value) || value < 0 || value >= 1e9) return null;
	return Math.trunc(value);
}

const SLASHED = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:,? (\d{1,2}):(\d{2})(?::(\d{2}))?)?$/;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/**
 * Unix seconds, milliseconds or a written date, as an ISO string in UTC, or
 * `""` when nothing reads as a date. `order` is `mdy` for a site that puts the
 * month first in slashed dates; a part above 12 settles it either way.
 */
export function date(raw: string, order: "dmy" | "mdy" = "dmy"): string {
	const s = raw.trim();
	if (!s) return "";
	if (/^\d+$/.test(s)) {
		let n = Number(s);
		if (n <= 0) return "";
		if (n > 1e12) n = Math.trunc(n / 1000);
		const at = new Date(n * 1000);
		return Number.isNaN(at.getTime()) ? "" : at.toISOString();
	}
	// 2026-12-01T10:00:00Z, 2026-12-01 10:00:00+02:00, 2026-12-01, 2026/12/01 10:00
	const iso = /^(\d{4})[-/](\d{2})[-/](\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(s);
	if (iso) {
		const [, y, mo, d, h = "0", mi = "0", sec = "0", zone = "Z"] = iso;
		const base = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(sec));
		if (zone === "Z" || zone === undefined) return new Date(base).toISOString();
		const sign = zone.startsWith("-") ? -1 : 1;
		const clean = zone.replace(":", "");
		const offset = sign * (Number(clean.slice(1, 3)) * 60 + Number(clean.slice(3, 5))) * 60_000;
		return new Date(base - offset).toISOString();
	}
	// Mon, 02 Jan 2006 15:04:05 +0000 and Mon, 2 Jan 2006 15:04:05 GMT
	const rfc = /^(?:[A-Za-z]{3},\s*)?(\d{1,2})\s+([A-Za-z]{3})[a-z]*\s+(\d{4})\s+(\d{2}):(\d{2})(?::(\d{2}))?\s*([+-]\d{4}|[A-Z]{1,5})?$/.exec(s);
	if (rfc) {
		const [, d, mon, y, h, mi, sec = "0", zone = "+0000"] = rfc;
		const m = MONTHS.indexOf((mon ?? "").toLowerCase());
		if (m >= 0) {
			const base = Date.UTC(Number(y), m, Number(d), Number(h), Number(mi), Number(sec));
			const signed = /^([+-])(\d{2})(\d{2})$/.exec(zone);
			const offset = signed ? (signed[1] === "-" ? -1 : 1) * (Number(signed[2]) * 60 + Number(signed[3])) * 60_000 : 0;
			return new Date(base - offset).toISOString();
		}
	}
	// Jan 2, 2006 and 2 Jan 2006
	const written = /^([A-Za-z]{3})[a-z]*\s+(\d{1,2}),?\s+(\d{4})$/.exec(s) ?? /^(\d{1,2})\s+([A-Za-z]{3})[a-z]*\s+(\d{4})$/.exec(s);
	if (written) {
		const firstIsMonth = MONTHS.includes((written[1] ?? "").toLowerCase());
		const month = firstIsMonth ? MONTHS.indexOf((written[1] ?? "").toLowerCase()) : MONTHS.indexOf((written[2] ?? "").toLowerCase());
		const day = firstIsMonth ? Number(written[2]) : Number(written[1]);
		if (month >= 0) return new Date(Date.UTC(Number(written[3]), month, day)).toISOString();
	}
	// 01/12/2026 10:00
	const slashed = SLASHED.exec(s);
	if (slashed) {
		const n = slashed.slice(1, 7).map((part) => Number(part ?? 0));
		let [day, month] = [n[0] as number, n[1] as number];
		if ((order === "mdy" && day <= 12) || month > 12) [day, month] = [month, day];
		const at = new Date(Date.UTC(n[2] as number, month - 1, day, n[3] as number, n[4] as number, n[5] as number));
		if (at.getUTCDate() !== day || at.getUTCMonth() !== month - 1) return "";
		return at.toISOString();
	}
	return "";
}

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** A lowercase 40-character hex hash from hex, base32 or a magnet link. */
export function infoHash(raw: string): string {
	const s = raw.trim().toLowerCase();
	if (!s) return "";
	if (s.startsWith("magnet:")) return magnetHash(s);
	if (s.length === 40 && /^[0-9a-f]{40}$/.test(s)) return s;
	if (s.length === 32) return base32Hash(s);
	return "";
}

export function magnetHash(magnet: string): string {
	let url: URL;
	try {
		url = new URL(magnet);
	} catch {
		return "";
	}
	for (const xt of url.searchParams.getAll("xt")) {
		const lower = xt.toLowerCase();
		if (!lower.startsWith("urn:btih:")) continue;
		const hash = infoHash(lower.slice("urn:btih:".length));
		if (hash) return hash;
	}
	return "";
}

function base32Hash(s: string): string {
	let bits = 0;
	let n = 0;
	const out: number[] = [];
	for (const char of s) {
		const index = BASE32.indexOf(char);
		if (index < 0) return "";
		bits = (bits << 5) | index;
		n += 5;
		if (n >= 8) {
			out.push((bits >>> (n - 8)) & 0xff);
			n -= 8;
		}
	}
	return out.map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** `tt0111161` → `111161`: the number part of an IMDb id. */
export function imdb(raw: string): string {
	const s = raw.trim().toLowerCase().replace(/^tt/, "").replace(/^0+/, "");
	return s && /^\d+$/.test(s) ? s : "";
}

/** What Go's url.QueryEscape writes, so a link built here matches the app's own. */
function queryEscape(text: string): string {
	return encodeURIComponent(text)
		.replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
		.replace(/%20/g, "+");
}

/** A magnet link for a hash, with the card's trackers. The `xt` part stays readable, as sites write it. */
export function magnet(title: string, hash: string, trackers: string[] = []): string {
	let link = `magnet:?xt=urn:btih:${hash}&dn=${queryEscape(title)}`;
	for (const tracker of trackers) link += `&tr=${queryEscape(tracker)}`;
	return link;
}
