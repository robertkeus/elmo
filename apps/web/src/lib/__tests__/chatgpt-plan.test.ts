import { describe, expect, it } from "vitest";
import { callbackOnAppHost, chatgptPlanRedirectUri } from "../chatgpt-plan";

describe("returning from ChatGPT", () => {
	it("uses 127.0.0.1 and the instance's own port", () => {
		expect(chatgptPlanRedirectUri(new URL("http://localhost:1515"))).toBe("http://127.0.0.1:1515/auth/chatgpt-plan");
	});

	it("has nowhere to return to when the instance is on another machine", () => {
		expect(chatgptPlanRedirectUri(new URL("https://elmo.example.com"))).toBeNull();
	});

	it("moves to the hostname that holds the session, and only once", () => {
		const app = new URL("http://localhost:1515");
		const moved = callbackOnAppHost(new URL("http://127.0.0.1:1515/auth/chatgpt-plan?code=a&state=b"), app);
		expect(moved?.toString()).toBe("http://localhost:1515/auth/chatgpt-plan?code=a&state=b");
		expect(moved && callbackOnAppHost(moved, app)).toBeNull();
	});
});
