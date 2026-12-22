export type AlertKind = "discord" | "telegram" | "pushover" | "webhook";

export const ALERT_KINDS: AlertKind[] = ["discord", "telegram", "pushover", "webhook"];

export interface AlertChannel {
	id: number;
	kind: AlertKind;
	name: string;
	url: string;
	/** A bot token, an app token, or a user key, sealed before it is stored. */
	token: string;
	/** Who to tell: a chat id, a user key, or nothing for a plain webhook. */
	target: string;
}

export class AlertError extends Error {
	constructor(
		message: string,
		readonly status = 502,
	) {
		super(message);
		this.name = "AlertError";
	}
}

export interface AlertOptions {
	fetchImpl?: typeof fetch;
}

/** Where a message goes. Each channel is one HTTPS call and nothing else. */
export async function sendAlert(channel: AlertChannel, message: string, options: AlertOptions = {}): Promise<void> {
	const doFetch = options.fetchImpl ?? ((input, init) => fetch(input, init));
	const body = message.slice(0, 1900);
	const send = async (url: string, init: RequestInit & { ok?: number[] } = {}): Promise<void> => {
		const response = await doFetch(url, init);
		const wanted = init.ok ?? [200, 204];
		if (!wanted.includes(response.status)) throw new AlertError(`${channel.kind} answered ${response.status}`, 502);
	};

	switch (channel.kind) {
		case "discord":
			await send(channel.url, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ content: body }),
			});
			return;
		case "telegram":
			await send(`https://api.telegram.org/bot${channel.token}/sendMessage`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ chat_id: channel.target, text: body, disable_web_page_preview: true }),
			});
			return;
		case "pushover":
			await send("https://api.pushover.net/1/messages.json", {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({ token: channel.token, user: channel.target, message: body }).toString(),
			});
			return;
		case "webhook":
			await send(channel.url, {
				method: "POST",
				headers: { "content-type": "application/json", ...(channel.token ? { authorization: `Bearer ${channel.token}` } : {}) },
				body: JSON.stringify({ text: body }),
			});
			return;
		default:
			throw new AlertError(`"${String(channel.kind)}" is not an alert channel this build knows`, 400);
	}
}
