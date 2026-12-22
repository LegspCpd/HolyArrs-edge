/**
 * A ZIP reader with no dependency: it walks the central directory, then
 * decompresses each entry with the platform's own inflate (`deflate-raw`) or
 * copies a stored one. A rar or 7z archive is not read here and says so.
 */
export interface ZipEntry {
	name: string;
	size: number;
	compressedSize: number;
	method: number;
	localOffset: number;
}

export class ZipError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ZipError";
	}
}

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

/** The entries of an archive, read from its central directory. */
export function listZip(bytes: Uint8Array): ZipEntry[] {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	// The end-of-central-directory record sits in the last 64 KiB.
	let eocd = -1;
	for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 65558); at--) {
		if (view.getUint32(at, true) === EOCD) {
			eocd = at;
			break;
		}
	}
	if (eocd < 0) throw new ZipError("this is not a zip archive this deployment can read");
	const count = view.getUint16(eocd + 10, true);
	let at = view.getUint32(eocd + 16, true);
	const entries: ZipEntry[] = [];
	for (let i = 0; i < count; i++) {
		if (view.getUint32(at, true) !== CENTRAL) break;
		const method = view.getUint16(at + 10, true);
		const compressedSize = view.getUint32(at + 20, true);
		const size = view.getUint32(at + 24, true);
		const nameLength = view.getUint16(at + 28, true);
		const extraLength = view.getUint16(at + 30, true);
		const commentLength = view.getUint16(at + 32, true);
		const localOffset = view.getUint32(at + 42, true);
		const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength));
		entries.push({ name, size, compressedSize, method, localOffset });
		at += 46 + nameLength + extraLength + commentLength;
	}
	return entries;
}

/** One entry's bytes, decompressed. */
export async function readZipEntry(bytes: Uint8Array, entry: ZipEntry): Promise<Uint8Array> {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (view.getUint32(entry.localOffset, true) !== LOCAL) throw new ZipError(`${entry.name} does not sit where the archive says`);
	const nameLength = view.getUint16(entry.localOffset + 26, true);
	const extraLength = view.getUint16(entry.localOffset + 28, true);
	const start = entry.localOffset + 30 + nameLength + extraLength;
	const body = bytes.subarray(start, start + entry.compressedSize);
	if (entry.method === 0) return body;
	if (entry.method !== 8) throw new ZipError(`${entry.name} is compressed in a way this deployment cannot open`);
	const copy = new Uint8Array(body.byteLength);
	copy.set(body);
	const stream = new Blob([copy.buffer]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** A path inside the archive that is safe to write: no absolute path, no `..`. */
export function safeEntryName(name: string): string | null {
	const parts = name.replace(/\\/g, "/").split("/").filter((part) => part !== "" && part !== ".");
	if (parts.some((part) => part === "..")) return null;
	if (parts.length === 0) return null;
	if (parts[parts.length - 1] === "") return null;
	return parts.join("/");
}

export function isArchive(name: string): boolean {
	return /\.zip$/i.test(name);
}

export function unsupportedArchive(name: string): boolean {
	return /\.(rar|7z|cbr|cbz)$/i.test(name) && !/\.zip$/i.test(name);
}
