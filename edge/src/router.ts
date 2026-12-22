export interface RouteMatch {
	params: Record<string, string>;
}

type Handler = (req: Request, params: Record<string, string>) => Promise<Response> | Response;

interface Route {
	method: string;
	parts: string[];
	handler: Handler;
}

/**
 * A router over plain Web Requests: no framework, so the same code runs in an
 * EdgeOne Cloud Function, in `node --test`, and in a local `fetch` loop.
 *
 * Patterns use `/api/v1/plugins/:id` for one segment and a trailing `*` for the
 * rest. Method `*` matches every method.
 */
export class Router {
	private routes: Route[] = [];

	on(method: string, pattern: string, handler: Handler): this {
		this.routes.push({ method: method.toUpperCase(), parts: pattern.split("/").filter(Boolean), handler });
		return this;
	}

	get(pattern: string, handler: Handler): this {
		return this.on("GET", pattern, handler);
	}

	post(pattern: string, handler: Handler): this {
		return this.on("POST", pattern, handler);
	}

	put(pattern: string, handler: Handler): this {
		return this.on("PUT", pattern, handler);
	}

	patch(pattern: string, handler: Handler): this {
		return this.on("PATCH", pattern, handler);
	}

	del(pattern: string, handler: Handler): this {
		return this.on("DELETE", pattern, handler);
	}

	async handle(req: Request): Promise<Response> {
		const url = new URL(req.url);
		const path = url.pathname.replace(/\/+$/, "") || "/";
		const segments = path.split("/").filter(Boolean);
		const method = req.method.toUpperCase();
		let methodMismatch = false;
		for (const route of this.routes) {
			const params = match(route.parts, segments);
			if (!params) continue;
			if (route.method !== "*" && route.method !== method && !(method === "HEAD" && route.method === "GET")) {
				methodMismatch = true;
				continue;
			}
			return route.handler(req, params);
		}
		if (methodMismatch) return new Response("method not allowed", { status: 405 });
		return new Response("not found", { status: 404 });
	}
}

function match(parts: string[], segments: string[]): Record<string, string> | null {
	const params: Record<string, string> = {};
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i] as string;
		if (part === "*") {
			params["*"] = segments.slice(i).join("/");
			return params;
		}
		const segment = segments[i];
		if (segment === undefined) return null;
		if (part.startsWith(":")) {
			params[part.slice(1)] = decodeURIComponent(segment);
			continue;
		}
		if (part !== decodeURIComponent(segment)) return null;
	}
	return parts.length === segments.length ? params : null;
}
