import { useMutation } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { ModelIcon } from "@workspace/ui/brand/model-icon";
import { Alert, AlertDescription } from "@workspace/ui/components/alert";
import { Button } from "@workspace/ui/components/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@workspace/ui/components/card";
import { Spinner } from "@workspace/ui/components/spinner";
import { RichMessage } from "@/components/rich-message";
import { useWriteErrorMessage } from "@/lib/write-errors";
import { m } from "@/paraglide/messages";
import {
	type ChatgptPlanState,
	disconnectChatgptPlanFn,
	type SignInOutcome,
	startChatgptPlanSignInFn,
} from "@/server/chatgpt-plan";

const FAILURE_MESSAGES: Record<Exclude<SignInOutcome, "connected">, () => string> = {
	declined: m.chatgpt_connection_declined,
	plan_not_shared: m.chatgpt_plan_not_shared,
	other_account: m.chatgpt_other_account,
	failed: m.chatgpt_connection_failed,
};

function connectionStatus({ connection, canSignIn }: NonNullable<ChatgptPlanState>): string {
	if (connection?.expired) return m.chatgpt_connection_expired();
	if (connection) return connection.email ? m.connected_as({ email: connection.email }) : m.connected();
	return canSignIn ? m.not_connected() : m.chatgpt_needs_local_instance();
}

export function ChatgptPlanCard({
	brandId,
	plan,
	outcome,
}: {
	brandId: string;
	plan: NonNullable<ChatgptPlanState>;
	outcome?: SignInOutcome;
}) {
	const router = useRouter();
	const writeError = useWriteErrorMessage();
	const connect = useMutation({
		mutationFn: () => startChatgptPlanSignInFn({ data: { brandId } }),
		onSuccess: ({ url }) => window.location.assign(url),
	});
	const disconnect = useMutation({
		mutationFn: () => disconnectChatgptPlanFn({ data: { brandId } }),
		onSuccess: () => router.invalidate(),
	});

	const working = connect.isPending || connect.isSuccess || disconnect.isPending;
	const usable = plan.connection && !plan.connection.expired;
	const requestError = connect.error ?? disconnect.error;
	const failure = requestError
		? writeError(requestError, m.chatgpt_connection_failed())
		: outcome && outcome !== "connected" && !usable
			? FAILURE_MESSAGES[outcome]()
			: null;

	return (
		<Card>
			<CardHeader>
				<CardTitle>{m.chatgpt_plan()}</CardTitle>
				<CardDescription>{m.chatgpt_plan_description()}</CardDescription>
			</CardHeader>
			<CardContent className="space-y-4">
				<div className="flex flex-wrap items-center gap-3 rounded-md border p-3">
					<ModelIcon iconId="openai" className="size-5" />
					<span className="flex-1 text-sm">{connectionStatus(plan)}</span>
					{!usable && plan.canSignIn && (
						<Button size="sm" disabled={working} onClick={() => connect.mutate()} className="cursor-pointer">
							{(connect.isPending || connect.isSuccess) && <Spinner className="size-3.5" />}
							{m.connect()}
						</Button>
					)}
					{plan.connection && (
						<Button
							size="sm"
							variant="outline"
							disabled={working}
							onClick={() => disconnect.mutate()}
							className="cursor-pointer"
						>
							{disconnect.isPending && <Spinner className="size-3.5" />}
							{m.disconnect()}
						</Button>
					)}
				</div>
				{failure && (
					<Alert variant="destructive">
						<AlertDescription>{failure}</AlertDescription>
					</Alert>
				)}
				{disconnect.data?.revoked === false && (
					<Alert>
						<AlertDescription>{m.chatgpt_disconnect_unconfirmed()}</AlertDescription>
					</Alert>
				)}
				{usable && !plan.tracked && (
					<p className="text-sm text-muted-foreground">
						<RichMessage
							message={m.chatgpt_plan_add_target}
							inputs={{ target: "chatgpt:chatgpt-plan:<model>:online", variable: "SCRAPE_TARGETS" }}
							tags={{ code: (children) => <code className="font-mono text-xs">{children}</code> }}
						/>
					</p>
				)}
			</CardContent>
		</Card>
	);
}
