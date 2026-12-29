import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { describe, expect, it } from "vitest";
import { cookiePrefixFor } from "./cookie-prefix";

function createApp(baseURL: string, cookiePrefix?: string) {
	const auth = betterAuth({
		baseURL,
		secret: `test-secret-for-${baseURL}`,
		database: memoryAdapter({ user: [], account: [], session: [], verification: [] }),
		emailAndPassword: { enabled: true },
		advanced: { cookiePrefix },
	});
	return async (path: string, jar: Map<string, string>, body?: object) => {
		const res = await auth.handler(
			new Request(`${baseURL}/api/auth${path}`, {
				method: body ? "POST" : "GET",
				headers: {
					origin: baseURL,
					"content-type": "application/json",
					cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; "),
				},
				body: body && JSON.stringify(body),
			}),
		);
		for (const cookie of res.headers.getSetCookie()) {
			const [pair] = cookie.split(";");
			const separator = pair.indexOf("=");
			jar.set(pair.slice(0, separator), pair.slice(separator + 1));
		}
		return res.json();
	};
}

const account = { email: "reader@example.com", password: "test-password-for-login", name: "Example Reader" };
const elmoAt = (baseURL: string) => createApp(baseURL, cookiePrefixFor(baseURL));

describe("staying signed in next to other local apps", () => {
	it.each([
		["another better-auth app", () => createApp("http://localhost:3001")],
		["a second Elmo", () => elmoAt("http://localhost:1515")],
	])("survives signing in to %s on another port", async (_name, createOther) => {
		const browser = new Map<string, string>();
		const elmo = elmoAt("http://localhost:3000");
		await elmo("/sign-up/email", browser, account);

		await createOther()("/sign-up/email", browser, account);

		expect(await elmo("/get-session", browser)).toMatchObject({ user: { email: account.email } });
	});

	it("keeps existing logins on an address without a port", () => {
		expect(cookiePrefixFor("https://elmo.example.com")).toBeUndefined();
	});
});
