import {
	createPlanResponse,
	getPlanAccessToken,
	isPlanUseAvailable,
	PLAN_USAGE_URL,
	PlanRequestError,
} from "../../chatgpt-plan";
import { OPENAI_WEB_SEARCH_CONTEXT_SIZE, reportedWebQueries } from "../config";
import type { Provider, ProviderOptions, ScrapeResult } from "../types";
import { nonEmptyStrings } from "./scrape-shared";

const REQUEST_TIMEOUT_MS = 5 * 60_000;
const RETRY_DELAYS_MS = [2_000, 10_000];
const LIMIT_PAUSE_MS = 15 * 60_000;

let pausedUntil = 0;

/** OpenAI asks apps to stop sending for a while once the plan's limit is reached. */
function assertNotPaused(): void {
	if (Date.now() < pausedUntil) {
		throw new PlanRequestError(429, "paused", `the plan's usage limit was reached. See ${PLAN_USAGE_URL}`);
	}
}

async function send(request: object): Promise<any> {
	for (let attempt = 0; ; attempt++) {
		assertNotPaused();
		try {
			return await createPlanResponse(await getPlanAccessToken(), request, AbortSignal.timeout(REQUEST_TIMEOUT_MS));
		} catch (error) {
			if (!(error instanceof PlanRequestError)) throw error;
			if (error.isUsageLimit) pausedUntil = Date.now() + LIMIT_PAUSE_MS;
			if (error.status !== 503 || attempt >= RETRY_DELAYS_MS.length) throw error;
			await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt]));
		}
	}
}

function searchedQueries(response: any): string[] {
	return (response?.output ?? [])
		.filter((item: any) => item?.type === "web_search_call" && item.action?.type === "search")
		.flatMap((item: any) => nonEmptyStrings([...new Set([item.action.query, ...(item.action.queries ?? [])])]));
}

export const chatgptPlan: Provider = {
	id: "chatgpt-plan",
	name: "ChatGPT Plan",
	access: "api",
	docsAnchor: "chatgpt-plan",

	// Whether a plan is connected is only known from the database, so a run without one says so itself.
	isConfigured: isPlanUseAvailable,

	localizes: (config) => config.webSearch,

	validateTarget: (config) => (config.model === "chatgpt" ? null : "a ChatGPT plan only answers as chatgpt"),

	async run(_model: string, prompt: string, options?: ProviderOptions): Promise<ScrapeResult> {
		const webSearch = options?.webSearch ?? false;
		const country = options?.country;
		// The plan rejects output and tool-call caps, so unlike the API provider this sends none.
		const response = await send({
			model: options?.version,
			input: [{ role: "user", content: [{ type: "input_text", text: prompt }] }],
			...(webSearch
				? {
						tools: [
							{
								type: "web_search",
								search_context_size: OPENAI_WEB_SEARCH_CONTEXT_SIZE,
								...(country ? { user_location: { type: "approximate", country } } : {}),
							},
						],
						tool_choice: "auto",
					}
				: {}),
		});
		return {
			rawOutput: response,
			webQueries: reportedWebQueries(searchedQueries(response), { webSearch }),
			modelVersion: options?.version,
		};
	},
};
