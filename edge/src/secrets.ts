import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

/** A 32-byte key from the session secret, so no second secret has to be kept. */
function key(secret: string): Buffer {
	return createHash("sha256").update(`holyarrs-edge-secrets:${secret}`).digest();
}

/**
 * Seals a value that must be read back later, such as a Downloader's password.
 * `enc:v1:<iv>:<tag>:<body>`, all base64url, AES-256-GCM with the project's
 * session secret.
 */
export function seal(value: string, secret: string): string {
	if (!value) return "";
	const iv = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", key(secret), iv);
	const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
	return ["enc", "v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), body.toString("base64url")].join(":");
}

/** The plain value, or `""` when the seal belongs to another secret or was tampered with. */
export function open(sealed: string, secret: string): string {
	if (!sealed) return "";
	const parts = sealed.split(":");
	if (parts.length !== 5 || parts[0] !== "enc" || parts[1] !== "v1") return "";
	const [, , iv, tag, body] = parts as [string, string, string, string, string];
	try {
		const decipher = createDecipheriv("aes-256-gcm", key(secret), Buffer.from(iv, "base64url"));
		decipher.setAuthTag(Buffer.from(tag, "base64url"));
		return Buffer.concat([decipher.update(Buffer.from(body, "base64url")), decipher.final()]).toString("utf8");
	} catch {
		return "";
	}
}
