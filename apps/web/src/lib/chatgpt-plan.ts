export const CHATGPT_PLAN_CALLBACK_PATH = "/auth/chatgpt-plan";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1"]);

const appUrl = () => new URL(process.env.APP_URL || process.env.VITE_APP_URL || "http://localhost:3000");

/** OpenAI only returns to 127.0.0.1, spelled that way, so an instance on another machine has no address to give it. */
export function chatgptPlanRedirectUri(app: URL = appUrl()): string | null {
	if (app.protocol !== "http:" || !LOOPBACK_HOSTS.has(app.hostname)) return null;
	return `http://127.0.0.1:${app.port || "80"}${CHATGPT_PLAN_CALLBACK_PATH}`;
}

/** The session cookie belongs to the app's own hostname, so a callback on 127.0.0.1 moves there first. */
export function callbackOnAppHost(request: URL, app: URL = appUrl()): URL | null {
	if (request.hostname === app.hostname) return null;
	return new URL(`${CHATGPT_PLAN_CALLBACK_PATH}${request.search}`, app);
}
