import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { extractRun } from "../../text-extraction";

vi.mock("../../chatgpt-plan/session", () => ({
	getPlanAccessToken: async () => "access",
	isPlanUseAvailable: () => true,
}));

const ANSWER = {
	id: "resp_1",
	output: [
		{ type: "web_search_call", action: { type: "search", query: "green ai chat" } },
		{
			type: "message",
			content: [
				{
					type: "output_text",
					text: "Try Acme.",
					annotations: [{ type: "url_citation", url: "https://example.com/a", title: "A" }],
				},
			],
		},
	],
};

const stream = (...events: object[]) =>
	new Response(events.map((event) => `event: x\ndata: ${JSON.stringify(event)}\n\n`).join(""));

let fetchMock: ReturnType<typeof vi.fn>;
let run: typeof import("./chatgpt-plan").chatgptPlan.run;

beforeEach(async () => {
	fetchMock = vi.fn(async () => stream({ type: "response.completed", response: ANSWER }));
	vi.stubGlobal("fetch", fetchMock);
	// The pause after a usage limit lives in the module, so each test loads its own.
	vi.resetModules();
	run = (await import("./chatgpt-plan")).chatgptPlan.run;
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

const ask = () => run("chatgpt", "best green ai chat", { version: "gpt-x", webSearch: true, country: "NL" });
const sentBody = () => JSON.parse(fetchMock.mock.calls[0][1].body);

describe("chatgpt-plan", () => {
	it("stores the answer, its citations and its searches", async () => {
		const result = await ask();
		expect(extractRun(result.rawOutput, "chatgpt-plan")).toMatchObject({
			textContent: "Try Acme.",
			citations: [{ url: "https://example.com/a" }],
		});
		expect(result.webQueries).toEqual(["green ai chat"]);
	});

	it("asks from the prompt's country and sends none of the fields a plan rejects", async () => {
		await ask();
		const body = sentBody();
		expect(body).toMatchObject({ model: "gpt-x", store: false, stream: true });
		expect(body.tools[0].user_location).toEqual({ type: "approximate", country: "NL" });
		for (const field of ["max_output_tokens", "max_tool_calls", "temperature"]) expect(body).not.toHaveProperty(field);
	});

	it("reads the answer from its finished items when the last event leaves them out", async () => {
		fetchMock.mockResolvedValue(
			stream(...ANSWER.output.map((item) => ({ type: "response.output_item.done", item })), {
				type: "response.completed",
				response: { id: "resp_1", output: [] },
			}),
		);
		const result = await ask();
		expect(extractRun(result.rawOutput, "chatgpt-plan").textContent).toBe("Try Acme.");
	});

	it("fails rather than storing an answer that was cut off", async () => {
		fetchMock.mockResolvedValue(stream({ type: "response.output_text.delta", delta: "Try" }));
		await expect(ask()).rejects.toThrow("before it was complete");
	});

	it("stops sending once the plan's limit is reached", async () => {
		fetchMock.mockImplementation(async () =>
			Response.json(
				{ error: { code: "subscription_sharing_usage_limit_exceeded", message: "limit" } },
				{ status: 429 },
			),
		);
		await expect(ask()).rejects.toThrow("usage_limit_exceeded");
		await expect(ask()).rejects.toThrow("usage limit was reached");
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("retries when plan use is briefly unavailable", async () => {
		vi.useFakeTimers();
		fetchMock.mockResolvedValueOnce(Response.json({ detail: "unavailable" }, { status: 503 }));
		const answer = ask();
		await vi.runAllTimersAsync();
		await expect(answer).resolves.toMatchObject({ webQueries: ["green ai chat"] });
	});
});
