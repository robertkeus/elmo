import { createHash, randomBytes } from "node:crypto";
import { createRemoteJWKSet, type JWTVerifyGetKey, jwtVerify } from "jose";
import { z } from "zod";

// https://developers.openai.com/siwc/token-sharing-open-source
const ISSUER = "https://auth.openai.com";
const AUTHORIZE_URL = `${ISSUER}/api/accounts/authorize`;
const TOKEN_URL = `${ISSUER}/api/accounts/oauth/token`;
const REVOKE_URL = `${ISSUER}/api/accounts/oauth/revoke`;
const RESOURCE = "https://api.openai.com/v1";

/** Stands in for a client ID until OpenAI issues one at the first sign-in. */
const REGISTRATION_CLIENT_ID = "dynamic_agent_client";
const AGENT_NAME = "Elmo";
const PLAN_SCOPE = "chatgpt.tokens.use.direct";
const SCOPES = ["openid", "profile", "email", "offline_access", "resource.invoke", PLAN_SCOPE];

export const planSessionSchema = z.object({
	hostId: z.string(),
	clientId: z.string(),
	subject: z.string(),
	email: z.string().nullable(),
	idToken: z.string(),
	accessToken: z.string(),
	refreshToken: z.string(),
	expiresAt: z.number(),
});
export type PlanSession = z.infer<typeof planSessionSchema>;

export const pendingSignInSchema = z.object({
	state: z.string(),
	nonce: z.string(),
	verifier: z.string(),
	redirectUri: z.string(),
	hostId: z.string(),
	clientId: z.string().nullable(),
	startedAt: z.number(),
});
export type PendingSignIn = z.infer<typeof pendingSignInSchema>;

export type SignInFailure = "declined" | "plan_not_shared" | "failed";

export class PlanSignInError extends Error {
	constructor(
		readonly reason: SignInFailure,
		detail: string,
	) {
		super(`ChatGPT sign-in failed: ${detail}`);
	}
}

/** The stored tokens no longer work, so only signing in again helps. */
export class PlanSessionExpiredError extends Error {
	constructor(code: string) {
		super(`ChatGPT ended this connection (${code}). Connect your ChatGPT plan again under Settings → LLMs.`);
	}
}

const TERMINAL_REFRESH_ERRORS = new Set([
	"invalid_grant",
	"invalid_refresh_token",
	"token_expired",
	"refresh_token_expired",
	"refresh_token_invalidated",
	"refresh_token_reused",
]);

const tokenResponseSchema = z.object({
	access_token: z.string(),
	refresh_token: z.string().optional(),
	id_token: z.string().optional(),
	expires_in: z.number(),
	scope: z.string().optional(),
});

const randomToken = () => randomBytes(32).toString("base64url");

/** Only the port of `redirectUri` may differ from the one used at the first sign-in. */
export function startSignIn({
	hostId,
	redirectUri,
	previous,
}: {
	hostId: string;
	redirectUri: string;
	previous?: Pick<PlanSession, "clientId" | "email"> | null;
}): { url: string; pending: PendingSignIn } {
	const pending: PendingSignIn = {
		state: randomToken(),
		nonce: randomToken(),
		verifier: randomToken(),
		redirectUri,
		hostId,
		clientId: previous?.clientId ?? null,
		startedAt: Date.now(),
	};
	const url = new URL(AUTHORIZE_URL);
	url.search = new URLSearchParams({
		client_id: pending.clientId ?? REGISTRATION_CLIENT_ID,
		...(pending.clientId ? {} : { agent_name_hint: AGENT_NAME }),
		...(previous?.email ? { login_hint: previous.email } : {}),
		ext_agent_host_id: hostId,
		response_type: "code",
		redirect_uri: redirectUri,
		scope: SCOPES.join(" "),
		resource: RESOURCE,
		state: pending.state,
		nonce: pending.nonce,
		code_challenge_method: "S256",
		code_challenge: createHash("sha256").update(pending.verifier).digest("base64url"),
	}).toString();
	return { url: url.toString(), pending };
}

async function requestTokens(params: Record<string, string>): Promise<Response> {
	return fetch(TOKEN_URL, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({ ...params, resource: RESOURCE }),
		signal: AbortSignal.timeout(30_000),
	});
}

async function errorCode(res: Response): Promise<string> {
	const body: any = await res.json().catch(() => null);
	const code = typeof body?.error === "string" ? body.error : body?.error?.code;
	return typeof code === "string" ? code : `HTTP ${res.status}`;
}

const openaiKeys = createRemoteJWKSet(new URL(`${ISSUER}/.well-known/jwks.json`));

/** The code to exchange and the client ID it was issued to. */
function readCallback(pending: PendingSignIn, callback: URLSearchParams): { code: string; clientId: string } {
	if (callback.get("state") !== pending.state) throw new PlanSignInError("failed", "the state did not match");
	if ((callback.get("iss") ?? ISSUER) !== ISSUER) {
		throw new PlanSignInError("failed", "the answer came from another issuer");
	}
	const error = callback.get("error");
	if (error) throw new PlanSignInError(error === "access_denied" ? "declined" : "failed", error);

	const code = callback.get("code");
	const returned = callback.get("client_id");
	const clientId = pending.clientId ?? returned;
	if (!code || !clientId || clientId === REGISTRATION_CLIENT_ID) {
		throw new PlanSignInError("failed", "OpenAI returned no code or client ID");
	}
	if (returned && returned !== clientId) throw new PlanSignInError("failed", "OpenAI returned another client ID");
	return { code, clientId };
}

async function verifyIdentity(idToken: string, clientId: string, nonce: string, keys: JWTVerifyGetKey) {
	const { payload } = await jwtVerify(idToken, keys, { issuer: ISSUER, audience: clientId });
	if (payload.nonce !== nonce || !payload.sub) {
		throw new PlanSignInError("failed", "the ID token did not match this sign-in");
	}
	return { subject: payload.sub, email: typeof payload.email === "string" ? payload.email : null };
}

export async function finishSignIn(
	pending: PendingSignIn,
	callback: URLSearchParams,
	keys: JWTVerifyGetKey = openaiKeys,
): Promise<PlanSession> {
	const { code, clientId } = readCallback(pending, callback);
	const res = await requestTokens({
		grant_type: "authorization_code",
		client_id: clientId,
		code,
		code_verifier: pending.verifier,
		redirect_uri: pending.redirectUri,
	});
	if (!res.ok) throw new PlanSignInError("failed", await errorCode(res));
	const tokens = tokenResponseSchema.parse(await res.json());

	if (!tokens.id_token) throw new PlanSignInError("failed", "OpenAI returned no ID token");
	const identity = await verifyIdentity(tokens.id_token, clientId, pending.nonce, keys);
	if (!tokens.scope?.split(" ").includes(PLAN_SCOPE) || !tokens.refresh_token) {
		throw new PlanSignInError("plan_not_shared", "plan use was not approved");
	}

	return {
		...identity,
		hostId: pending.hostId,
		clientId,
		idToken: tokens.id_token,
		accessToken: tokens.access_token,
		refreshToken: tokens.refresh_token,
		expiresAt: Date.now() + tokens.expires_in * 1000,
	};
}

/** The refresh token changes every time, so the result has to be saved before anyone refreshes again. */
export async function refreshPlanSession(session: PlanSession): Promise<PlanSession> {
	const res = await requestTokens({
		grant_type: "refresh_token",
		client_id: session.clientId,
		refresh_token: session.refreshToken,
	});
	if (!res.ok) {
		const code = await errorCode(res);
		if (TERMINAL_REFRESH_ERRORS.has(code)) throw new PlanSessionExpiredError(code);
		throw new Error(`Could not renew the ChatGPT connection: ${code}`);
	}
	const tokens = tokenResponseSchema.parse(await res.json());
	return {
		...session,
		idToken: tokens.id_token ?? session.idToken,
		accessToken: tokens.access_token,
		refreshToken: tokens.refresh_token ?? session.refreshToken,
		expiresAt: Date.now() + tokens.expires_in * 1000,
	};
}

export async function revokePlanSession(session: PlanSession): Promise<boolean> {
	try {
		const res = await fetch(REVOKE_URL, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				token: session.refreshToken,
				token_type_hint: "refresh_token",
				client_id: session.clientId,
			}),
			signal: AbortSignal.timeout(15_000),
		});
		return res.ok;
	} catch {
		return false;
	}
}
