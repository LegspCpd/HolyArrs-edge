export const SESSION_COOKIE = "holyarrs_session";

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
	});
}

export function text(body: string, status = 200): Response {
	return new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
}

export function fail(status: number, message: string, headers: Record<string, string> = {}): Response {
	return json({ error: message }, status, headers);
}

/** The largest JSON body any route here takes; the server build's guard is 1 MiB too. */
export const MAX_JSON_BYTES = 1 << 20;

export async function readJson(req: Request): Promise<Record<string, unknown> | null> {
	const type = req.headers.get("content-type") ?? "";
	if (!type.includes("application/json")) return null;
	const declared = Number(req.headers.get("content-length") ?? "");
	if (Number.isFinite(declared) && declared > MAX_JSON_BYTES) return null;
	try {
		const body = (await req.json()) as unknown;
		return body && typeof body === "object" ? (body as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

export function str(value: unknown): string {
	return typeof value === "string" ? value : "";
}

export function cookieValue(req: Request, name: string): string | null {
	const header = req.headers.get("cookie");
	if (!header) return null;
	for (const part of header.split(";")) {
		const at = part.indexOf("=");
		if (at < 0) continue;
		if (part.slice(0, at).trim() !== name) continue;
		return decodeURIComponent(part.slice(at + 1).trim());
	}
	return null;
}

export function setCookie(name: string, value: string, maxAgeSeconds: number, secure: boolean): string {
	const bits = [`${name}=${encodeURIComponent(value)}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${maxAgeSeconds}`];
	if (secure) bits.push("Secure");
	return bits.join("; ");
}

export function clearCookie(name: string, secure: boolean): string {
	const bits = [`${name}=`, "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0"];
	if (secure) bits.push("Secure");
	return bits.join("; ");
}

/** The per-request clock, so tests can freeze it. */
export type Clock = () => Date;
export const realClock: Clock = () => new Date();
