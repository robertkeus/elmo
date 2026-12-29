const API_URL = "https://api.openai.com/v1";

export const PLAN_USAGE_URL = "https://chatgpt.com/settings/usage";

export class PlanRequestError extends Error {
	constructor(
		readonly status: number | null,
		readonly code: string | null,
		detail: string,
	) {
		super(`ChatGPT plan request failed (${code ?? status ?? "stream"}): ${detail}`);
	}

	get isUsageLimit(): boolean {
		return this.code === "subscription_sharing_usage_limit_exceeded";
	}
}

/** Before a stream opens the body may be `{detail}` instead of the usual error object. */
async function requestError(res: Response): Promise<PlanRequestError> {
	const text = await res.text();
	let body: any = null;
	try {
		body = JSON.parse(text);
	} catch {}
	const detail = body?.error?.message ?? body?.detail ?? text.slice(0, 500);
	return new PlanRequestError(
		res.status,
		body?.error?.code ?? null,
		typeof detail === "string" ? detail : JSON.stringify(detail),
	);
}

async function* serverEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<any> {
	const decoder = new TextDecoder();
	let buffer = "";
	for await (const chunk of body) {
		buffer += decoder.decode(chunk, { stream: true });
		const blocks = buffer.split(/\r?\n\r?\n/);
		buffer = blocks.pop() ?? "";
		for (const block of blocks) {
			const data = block
				.split(/\r?\n/)
				.filter((line) => line.startsWith("data:"))
				.map((line) => line.slice(5).trimStart())
				.join("\n");
			if (data && data !== "[DONE]") yield JSON.parse(data);
		}
	}
}

/** Plan requests must stream, so this reads the stream to its end and returns the finished response. */
export async function createPlanResponse(accessToken: string, request: object, signal?: AbortSignal): Promise<any> {
	const res = await fetch(`${API_URL}/responses`, {
		method: "POST",
		headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
		body: JSON.stringify({ ...request, store: false, stream: true }),
		signal,
	});
	if (!res.ok || !res.body) throw await requestError(res);

	const items: unknown[] = [];
	for await (const event of serverEvents(res.body)) {
		switch (event.type) {
			case "response.output_item.done":
				items.push(event.item);
				break;
			case "response.completed":
				return event.response.output?.length ? event.response : { ...event.response, output: items };
			case "response.incomplete":
				throw new PlanRequestError(null, "incomplete", event.response?.incomplete_details?.reason ?? "no reason given");
			case "response.failed":
			case "error": {
				const error = event.response?.error ?? event.error ?? event;
				throw new PlanRequestError(null, error?.code ?? null, error?.message ?? "no reason given");
			}
		}
	}
	throw new PlanRequestError(null, "stream_ended", "the answer stopped before it was complete");
}

export async function listPlanModels(accessToken: string): Promise<{ slug: string; name: string }[]> {
	const res = await fetch(`${API_URL}/models`, {
		headers: { Authorization: `Bearer ${accessToken}` },
		signal: AbortSignal.timeout(15_000),
	});
	if (!res.ok) throw await requestError(res);
	const body: any = await res.json();
	return (body?.models ?? [])
		.filter((model: any) => model?.visibility === "list" && typeof model.slug === "string")
		.map((model: any) => ({ slug: model.slug, name: model.display_name ?? model.slug }));
}
