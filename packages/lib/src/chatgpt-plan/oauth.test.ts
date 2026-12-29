import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { finishSignIn, type PlanSession, PlanSessionExpiredError, refreshPlanSession, startSignIn } from "./oauth";

const HOST = "urn:uuid:00000000-0000-4000-8000-000000000000";
const REDIRECT = "http://127.0.0.1:1515/auth/chatgpt-plan";
const ISSUED = "oaiapp_issued";
const PLAN_SCOPES = "openid email offline_access resource.invoke chatgpt.tokens.use.direct";

let privateKey: CryptoKey;
let keys: ReturnType<typeof createLocalJWKSet>;

beforeAll(async () => {
	const pair = await generateKeyPair("RS256");
	privateKey = pair.privateKey;
	keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), alg: "RS256" }] });
});

afterEach(() => vi.unstubAllGlobals());

const idToken = (nonce: string, audience = ISSUED) =>
	new SignJWT({ nonce, email: "owner@example.com" })
		.setProtectedHeader({ alg: "RS256" })
		.setIssuer("https://auth.openai.com")
		.setAudience(audience)
		.setSubject("user-1")
		.setExpirationTime("1h")
		.sign(privateKey);

function stubTokenEndpoint(status: number, body: object) {
	const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => Response.json(body, { status }));
	vi.stubGlobal("fetch", fetchMock);
	return () => Object.fromEntries(fetchMock.mock.calls[0][1].body as URLSearchParams);
}

const callback = (state: string, extra: Record<string, string> = {}) =>
	new URLSearchParams({ state, code: "code-1", client_id: ISSUED, ...extra });

const session: PlanSession = {
	hostId: HOST,
	clientId: ISSUED,
	subject: "user-1",
	email: "owner@example.com",
	idToken: "id",
	accessToken: "old-access",
	refreshToken: "old-refresh",
	expiresAt: 0,
};

describe("signing in with a ChatGPT plan", () => {
	it("registers the first time and keeps the client ID OpenAI issues", async () => {
		const { url, pending } = startSignIn({ hostId: HOST, redirectUri: REDIRECT });
		expect(new URL(url).searchParams.get("client_id")).toBe("dynamic_agent_client");

		const sent = stubTokenEndpoint(200, {
			access_token: "access",
			refresh_token: "refresh",
			id_token: await idToken(pending.nonce),
			expires_in: 3600,
			scope: PLAN_SCOPES,
		});
		const result = await finishSignIn(pending, callback(pending.state), keys);

		expect(result).toMatchObject({ clientId: ISSUED, subject: "user-1", email: "owner@example.com" });
		expect(sent()).toMatchObject({ client_id: ISSUED, redirect_uri: REDIRECT, code: "code-1" });
	});

	it("signs in again under the client ID it already has", () => {
		const { url } = startSignIn({ hostId: HOST, redirectUri: REDIRECT, previous: session });
		const params = new URL(url).searchParams;
		expect(params.get("client_id")).toBe(ISSUED);
		expect(params.has("agent_name_hint")).toBe(false);
	});

	it("reports a sign-in that didn't share the plan", async () => {
		const { pending } = startSignIn({ hostId: HOST, redirectUri: REDIRECT });
		stubTokenEndpoint(200, {
			access_token: "access",
			refresh_token: "refresh",
			id_token: await idToken(pending.nonce),
			expires_in: 3600,
			scope: "openid email offline_access",
		});
		await expect(finishSignIn(pending, callback(pending.state), keys)).rejects.toMatchObject({
			reason: "plan_not_shared",
		});
	});

	it.each([
		["another state", (state: string) => callback(`${state}x`), "failed"],
		["another issuer", (state: string) => callback(state, { iss: "https://example.com" }), "failed"],
		["a declined request", (state: string) => new URLSearchParams({ state, error: "access_denied" }), "declined"],
	])("exchanges nothing for %s", async (_name, answer, reason) => {
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		const { pending } = startSignIn({ hostId: HOST, redirectUri: REDIRECT });
		await expect(finishSignIn(pending, answer(pending.state), keys)).rejects.toMatchObject({ reason });
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("rejects an ID token from another sign-in", async () => {
		const { pending } = startSignIn({ hostId: HOST, redirectUri: REDIRECT });
		stubTokenEndpoint(200, {
			access_token: "access",
			refresh_token: "refresh",
			id_token: await idToken("another-nonce"),
			expires_in: 3600,
			scope: PLAN_SCOPES,
		});
		await expect(finishSignIn(pending, callback(pending.state), keys)).rejects.toMatchObject({ reason: "failed" });
	});
});

describe("renewing the connection", () => {
	it("keeps the replacement refresh token", async () => {
		stubTokenEndpoint(200, { access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600 });
		const renewed = await refreshPlanSession(session);
		expect(renewed).toMatchObject({ accessToken: "new-access", refreshToken: "new-refresh", idToken: "id" });
		expect(renewed.expiresAt).toBeGreaterThan(Date.now());
	});

	it("asks for a new sign-in only when the refresh token is dead", async () => {
		stubTokenEndpoint(400, { error: "refresh_token_invalidated" });
		await expect(refreshPlanSession(session)).rejects.toBeInstanceOf(PlanSessionExpiredError);

		stubTokenEndpoint(503, {});
		await expect(refreshPlanSession(session)).rejects.not.toBeInstanceOf(PlanSessionExpiredError);
	});
});
