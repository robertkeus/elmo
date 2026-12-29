import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/db";
import type { DbConnection } from "../db/db-connection";
import { secrets } from "../db/schema";
import { decryptSecret, ENCRYPTION_KEY_ENV, EncryptionKeyError, encryptSecret, getKeyring } from "../secrets";
import {
	finishSignIn,
	type PendingSignIn,
	type PlanSession,
	PlanSessionExpiredError,
	PlanSignInError,
	pendingSignInSchema,
	planSessionSchema,
	refreshPlanSession,
	revokePlanSession,
	startSignIn,
} from "./oauth";

const REFRESH_MARGIN_MS = 5 * 60_000;
const SIGN_IN_TTL_MS = 15 * 60_000;

const storedSessionSchema = planSessionSchema.extend({ expired: z.boolean() });
const storedSignInSchema = z.object({ pending: pendingSignInSchema, userId: z.string(), returnTo: z.string() });

const SESSION = { name: "CHATGPT_PLAN_SESSION", schema: storedSessionSchema };
const SIGN_IN = { name: "CHATGPT_PLAN_SIGN_IN", schema: storedSignInSchema };
/** Names this instance to OpenAI, so it outlives a disconnect. */
const HOST = { name: "CHATGPT_PLAN_HOST", schema: z.string() };

type Entry<T> = { name: string; schema: z.ZodType<T> };

function keyring() {
	const keys = getKeyring();
	if (!keys)
		throw new EncryptionKeyError(`${ENCRYPTION_KEY_ENV} is not set, so the ChatGPT connection can't be stored`);
	return keys;
}

const aadFor = (name: string) => `secret:${name}`;

/** An entry that won't decrypt, as after a lost encryption key, reads as absent so connecting again can replace it. */
async function read<T>(entry: Entry<T>, from: DbConnection = db, lock = false): Promise<T | null> {
	const query = from.select({ value: secrets.encryptedValue }).from(secrets).where(eq(secrets.name, entry.name));
	const [row] = await (lock ? query.for("update") : query);
	if (!row) return null;
	try {
		const json = await decryptSecret(row.value, { keyring: keyring(), aad: aadFor(entry.name) });
		return entry.schema.parse(JSON.parse(json));
	} catch (error) {
		console.error(`[chatgpt-plan] could not read ${entry.name}:`, error instanceof Error ? error.message : error);
		return null;
	}
}

async function write<T>(entry: Entry<T>, value: T, to: DbConnection = db): Promise<void> {
	const encryptedValue = await encryptSecret(JSON.stringify(value), {
		key: keyring().primary,
		aad: aadFor(entry.name),
	});
	await to
		.insert(secrets)
		.values({ name: entry.name, encryptedValue })
		.onConflictDoUpdate({ target: secrets.name, set: { encryptedValue, updatedAt: new Date() } });
}

async function remove(entry: Entry<unknown>): Promise<void> {
	await db.delete(secrets).where(eq(secrets.name, entry.name));
}

async function hostId(): Promise<string> {
	const stored = await read(HOST);
	if (stored) return stored;
	const created = `urn:uuid:${randomUUID()}`;
	await write(HOST, created);
	return created;
}

/** OpenAI offers plan use to apps people host themselves; a hosted service needs its own agreement. */
export function isPlanUseAvailable(): boolean {
	return process.env.DEPLOYMENT_MODE === "local";
}

export async function getPlanConnection(): Promise<{ email: string | null; expired: boolean } | null> {
	const session = await read(SESSION);
	return session && { email: session.email, expired: session.expired };
}

export async function beginPlanSignIn(options: {
	redirectUri: string;
	userId: string;
	returnTo: string;
}): Promise<string> {
	const { url, pending } = startSignIn({
		hostId: await hostId(),
		redirectUri: options.redirectUri,
		previous: await read(SESSION),
	});
	await write(SIGN_IN, { pending, userId: options.userId, returnTo: options.returnTo });
	return url;
}

export type SignInOutcome = "connected" | "other_account" | PlanSignInError["reason"];

const isFresh = (pending: PendingSignIn) => Date.now() - pending.startedAt < SIGN_IN_TTL_MS;

/** Null when this user has no sign-in under way, so the callback has nothing to finish. */
export async function completePlanSignIn(
	userId: string,
	callback: URLSearchParams,
): Promise<{ outcome: SignInOutcome; returnTo: string } | null> {
	const signIn = await read(SIGN_IN);
	if (!signIn || signIn.userId !== userId || signIn.pending.state !== callback.get("state")) return null;
	await remove(SIGN_IN);
	const { pending, returnTo } = signIn;
	if (!isFresh(pending)) return { outcome: "failed", returnTo };

	try {
		const session = await finishSignIn(pending, callback);
		const previous = await read(SESSION);
		if (previous && previous.subject !== session.subject) {
			await revokePlanSession(session);
			return { outcome: "other_account", returnTo };
		}
		await write(SESSION, { ...session, expired: false });
		return { outcome: "connected", returnTo };
	} catch (error) {
		console.error("[chatgpt-plan]", error instanceof Error ? error.message : error);
		return { outcome: error instanceof PlanSignInError ? error.reason : "failed", returnTo };
	}
}

/** Returns whether OpenAI confirmed it; the connection is gone from Elmo either way. */
export async function disconnectPlan(): Promise<boolean> {
	const session = await read(SESSION);
	if (!session) return true;
	const revoked = session.expired || (await revokePlanSession(session));
	await remove(SESSION);
	return revoked;
}

const needsRefresh = (session: PlanSession) => session.expiresAt - Date.now() < REFRESH_MARGIN_MS;

export async function getPlanAccessToken(): Promise<string> {
	const current = await read(SESSION);
	if (!current) throw new Error("No ChatGPT plan is connected. Connect one under Settings → LLMs.");
	if (current.expired) throw new PlanSessionExpiredError("signed out");
	if (!needsRefresh(current)) return current.accessToken;

	// A refresh token works once, so the row lock lets one process at a time use it.
	const result = await db.transaction(async (tx) => {
		const session = await read(SESSION, tx, true);
		if (!session) return new Error("The ChatGPT plan was disconnected.");
		if (session.expired) return new PlanSessionExpiredError("signed out");
		if (!needsRefresh(session)) return session.accessToken;
		try {
			const refreshed = await refreshPlanSession(session);
			await write(SESSION, { ...refreshed, expired: false }, tx);
			return refreshed.accessToken;
		} catch (error) {
			if (!(error instanceof PlanSessionExpiredError)) throw error;
			await write(SESSION, { ...session, expired: true }, tx);
			return error;
		}
	});
	if (result instanceof Error) throw result;
	return result;
}
