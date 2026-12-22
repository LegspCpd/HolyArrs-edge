import { createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";

const SCRYPT_KEY_LENGTH = 64;
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 } as const;

function derive(password: string, salt: Buffer, params: { N: number; r: number; p: number }): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		scrypt(password, salt, SCRYPT_KEY_LENGTH, { ...params, maxmem: 64 * 1024 * 1024 }, (err, key) => {
			if (err) reject(err);
			else resolve(key);
		});
	});
}

/** `scrypt$N$r$p$salt$key`, all base64url: the format stored in `users.password_hash`. */
export async function hashPassword(password: string): Promise<string> {
	const salt = randomBytes(16);
	const key = await derive(password, salt, SCRYPT_PARAMS);
	return ["scrypt", SCRYPT_PARAMS.N, SCRYPT_PARAMS.r, SCRYPT_PARAMS.p, salt.toString("base64url"), key.toString("base64url")].join("$");
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
	const parts = stored.split("$");
	if (parts.length !== 6 || parts[0] !== "scrypt") return false;
	const [, n, r, p, salt, key] = parts as [string, string, string, string, string, string];
	const params = { N: Number(n), r: Number(r), p: Number(p) };
	if (!Number.isFinite(params.N) || !Number.isFinite(params.r) || !Number.isFinite(params.p)) return false;
	const want = Buffer.from(key, "base64url");
	const got = await derive(password, Buffer.from(salt, "base64url"), params);
	return want.length === got.length && timingSafeEqual(want, got);
}

/** The session secret: what a token is stored as, so a leaked table row is not a usable cookie. */
export function sessionSecret(token: string, secret: string): string {
	return createHmac("sha256", secret).update(token).digest("base64url");
}

export function newSessionToken(): string {
	return randomBytes(32).toString("base64url");
}

/** The rules HolyArrs already ships, kept so the same passwords are accepted. */
export const DEFAULT_MIN_PASSWORD_LENGTH = 10;

export function passwordProblem(password: string, minLength = DEFAULT_MIN_PASSWORD_LENGTH): string {
	if (password.length < minLength) return `use at least ${minLength} characters`;
	if (password.length > 200) return "use at most 200 characters";
	return "";
}

export function nameProblem(name: string): string {
	if (!name) return "pick a name";
	if (name.length > 64) return "use at most 64 characters";
	if (!/^[A-Za-z0-9._@+-]+$/.test(name)) return "letters, numbers and . _ @ + - only";
	return "";
}
