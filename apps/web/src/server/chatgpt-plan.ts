import { createServerFn } from "@tanstack/react-start";
import { parseScrapeTargets } from "@workspace/config/scrape-targets";
import {
	beginPlanSignIn,
	disconnectPlan,
	getPlanConnection,
	isPlanUseAvailable,
	type SignInOutcome,
} from "@workspace/lib/chatgpt-plan";
import { z } from "zod";
import { requireBrandOrganization, requireBrandSession } from "@/lib/auth/helpers";
import { chatgptPlanRedirectUri } from "@/lib/chatgpt-plan";

export type ChatgptPlanState = {
	connection: { email: string | null; expired: boolean } | null;
	/** False when ChatGPT couldn't send the browser back, because Elmo isn't running on this computer. */
	canSignIn: boolean;
	tracked: boolean;
} | null;

const brandInput = z.object({ brandId: z.string() });

function requirePlanUse(): void {
	if (!isPlanUseAvailable()) throw new Error("ChatGPT plans can only be connected to a self-hosted instance");
}

export const getChatgptPlanFn = createServerFn({ method: "GET" })
	.validator(brandInput)
	.handler(async ({ data }): Promise<ChatgptPlanState> => {
		await requireBrandSession(data.brandId);
		if (!isPlanUseAvailable()) return null;
		return {
			connection: await getPlanConnection(),
			canSignIn: chatgptPlanRedirectUri() !== null,
			tracked: parseScrapeTargets(process.env.SCRAPE_TARGETS).some((config) => config.provider === "chatgpt-plan"),
		};
	});

export const startChatgptPlanSignInFn = createServerFn({ method: "POST" })
	.validator(brandInput)
	.handler(async ({ data }): Promise<{ url: string }> => {
		const session = await requireBrandSession(data.brandId);
		requirePlanUse();
		const redirectUri = chatgptPlanRedirectUri();
		if (!redirectUri) throw new Error("ChatGPT can only return to an instance on this computer");
		const organization = await requireBrandOrganization(session.user.id, data.brandId);
		const returnTo = `/app/org/${encodeURIComponent(organization.slug)}/brand/${encodeURIComponent(data.brandId)}/settings/llms`;
		return { url: await beginPlanSignIn({ redirectUri, userId: session.user.id, returnTo }) };
	});

export const disconnectChatgptPlanFn = createServerFn({ method: "POST" })
	.validator(brandInput)
	.handler(async ({ data }): Promise<{ revoked: boolean }> => {
		await requireBrandSession(data.brandId);
		requirePlanUse();
		return { revoked: await disconnectPlan() };
	});

export type { SignInOutcome };
