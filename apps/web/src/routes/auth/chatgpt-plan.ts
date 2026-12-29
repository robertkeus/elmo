/** /auth/chatgpt-plan - Where ChatGPT returns after someone shares their plan with this instance. */
import { createFileRoute } from "@tanstack/react-router";
import { completePlanSignIn, isPlanUseAvailable } from "@workspace/lib/chatgpt-plan";
import { getAuthSession } from "@/lib/auth/helpers";
import { callbackOnAppHost } from "@/lib/chatgpt-plan";

const redirectTo = (location: string) => new Response(null, { status: 302, headers: { Location: location } });

export const Route = createFileRoute("/auth/chatgpt-plan")({
	server: {
		handlers: {
			GET: async ({ request }: { request: Request }) => {
				if (!isPlanUseAvailable()) return new Response(null, { status: 404 });
				const url = new URL(request.url);
				const onAppHost = callbackOnAppHost(url);
				if (onAppHost) return redirectTo(onAppHost.toString());

				const session = await getAuthSession();
				if (!session) return redirectTo("/");
				const result = await completePlanSignIn(session.user.id, url.searchParams);
				return redirectTo(result ? `${result.returnTo}?chatgpt=${result.outcome}` : "/");
			},
		},
	},
});
