import { inArray } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/db";
import { secrets } from "../db/schema";
import { encryptSecret } from "../secrets";
import { disconnectPlan, getPlanAccessToken, getPlanConnection } from "./session";

const KEY = Buffer.alloc(32, 7);
const NAMES = ["CHATGPT_PLAN_SESSION", "CHATGPT_PLAN_SIGN_IN", "CHATGPT_PLAN_HOST"];

const clear = () => db.delete(secrets).where(inArray(secrets.name, NAMES));

async function connect(expiresAt: number) {
	const session = {
		hostId: "urn:uuid:00000000-0000-4000-8000-000000000000",
		clientId: "oaiapp_issued",
		subject: "user-1",
		email: "owner@example.com",
		idToken: "id",
		accessToken: "old-access",
		refreshToken: "old-refresh",
		expiresAt,
		expired: false,
	};
	const name = NAMES[0];
	const encryptedValue = await encryptSecret(JSON.stringify(session), { key: KEY, aad: `secret:${name}` });
	await db.insert(secrets).values({ name, encryptedValue });
}

beforeEach(async () => {
	vi.stubEnv("ELMO_ENCRYPTION_KEY", KEY.toString("base64"));
	await clear();
});

afterEach(async () => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	await clear();
});

describe("a connected ChatGPT plan", () => {
	it("is renewed once however many runs need it at the same moment", async () => {
		await connect(Date.now());
		const fetchMock = vi.fn(async () =>
			Response.json({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600 }),
		);
		vi.stubGlobal("fetch", fetchMock);

		const tokens = await Promise.all(Array.from({ length: 5 }, () => getPlanAccessToken()));

		expect(new Set(tokens)).toEqual(new Set(["new-access"]));
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("shows as expired, and stops asking OpenAI, once the refresh token is dead", async () => {
		await connect(Date.now());
		const fetchMock = vi.fn(async () => Response.json({ error: "invalid_grant" }, { status: 400 }));
		vi.stubGlobal("fetch", fetchMock);

		await expect(getPlanAccessToken()).rejects.toThrow("Connect your ChatGPT plan again");
		await expect(getPlanAccessToken()).rejects.toThrow("Connect your ChatGPT plan again");

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(await getPlanConnection()).toEqual({ email: "owner@example.com", expired: true });
	});

	it("reads as not connected when the encryption key was replaced", async () => {
		await connect(Date.now() + 3_600_000);
		vi.stubEnv("ELMO_ENCRYPTION_KEY", Buffer.alloc(32, 8).toString("base64"));
		vi.spyOn(console, "error").mockImplementation(() => {});

		expect(await getPlanConnection()).toBeNull();
	});

	it("is forgotten on disconnect even when OpenAI can't be reached", async () => {
		await connect(Date.now() + 3_600_000);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Promise.reject(new Error("offline"))),
		);

		expect(await disconnectPlan()).toBe(false);
		expect(await getPlanConnection()).toBeNull();
	});
});
