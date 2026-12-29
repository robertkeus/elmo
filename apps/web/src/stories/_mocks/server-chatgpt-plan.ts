import type { ChatgptPlanState, SignInOutcome } from "../../server/chatgpt-plan";

export type { ChatgptPlanState, SignInOutcome };

export const getChatgptPlanFn = async (): Promise<ChatgptPlanState> => null;
export const startChatgptPlanSignInFn = async () => ({ url: "#" });
export const disconnectChatgptPlanFn = async () => ({ revoked: true });
