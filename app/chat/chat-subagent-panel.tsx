import {
	type Accessor,
	cleanup,
	computed,
	effect,
	Scroll,
	type ScrollRef,
	signal,
	Text,
	token,
	untracked,
	View,
	windowSize,
} from "nsh";

import type { ChatTranscriptState } from "../state/chat-transcript-store";
import { t } from "../state/i18n";
import { Button } from "../ui/button";
import { Icon } from "../ui/icon";
import { scrollbarLook, scrollbarTheme } from "../ui/scrollbar";
import type {
	ChatExtensionUi,
	SubagentInspectState,
} from "./chat-extension-ui";
import {
	SUBAGENT_STATE_STYLE,
	subagentElapsedLabel,
} from "./chat-subagent-capsule";
import {
	collectSubagentLogDirs,
	findSubagentNode,
	isSubagentActiveState,
	joinSubagentPath,
	splitSubagentLogChunks,
	subagentLogCandidates,
	type SubagentInspectReply,
	type SubagentTarget,
} from "./chat-subagents";

type LogState = {
	status: "loading" | "ready" | "failed";
	text: string;
	path: string | null;
};

/** The read-only subagent panel that sits beside the chat (ZCode style). */
export function ChatSubagentPanel(props: {
	ui: ChatExtensionUi;
	sessionKey: Accessor<string | null>;
	transcript: Accessor<ChatTranscriptState>;
	readFileText: (path: string) => Promise<string | null>;
}) {
	const targets = computed(() => {
		const key = props.sessionKey();
		const target = key ? props.ui.subagentPanel(key) : null;
		return target ? [target] : [];
	});
	return (
		<Each
			of={targets()}
			key={(item) => `${item.sessionKey}:${item.key}:${item.generation}`}
		>
			{(item) => (
				<SubagentPanelBody
					ui={props.ui}
					transcript={props.transcript}
					readFileText={props.readFileText}
					target={item()}
				/>
			)}
		</Each>
	);
}

function SubagentPanelBody(props: {
	ui: ChatExtensionUi;
	transcript: Accessor<ChatTranscriptState>;
	readFileText: (path: string) => Promise<string | null>;
	target: SubagentTarget;
}) {
	const target = props.target;
	const log = signal<LogState>({ status: "loading", text: "", path: null });
	const logStatus = computed(() => log().status);
	const logText = computed(() => log().text);
	const currentNode = computed(() => {
		const entry = props.ui.subagentSnapshot(target.sessionKey);
		if (!entry) return null;
		return findSubagentNode(entry.snapshot.runs, target);
	});
	const node = () => currentNode()?.node ?? null;
	const stateStyle = () => SUBAGENT_STATE_STYLE[node()?.state ?? target.state];
	const inspect = () => props.ui.subagentInspect(target.sessionKey, target.key);
	const isActive = () => {
		const current = currentNode();
		return current ? isSubagentActiveState(current.node.state) : false;
	};
	const requestInspect = (quiet: boolean) =>
		props.ui.requestSubagentInspect(
			target.sessionKey,
			target.generation,
			target.key,
			target.runId,
			target.childId,
			{ quiet },
		);
	const stopSupport = () =>
		props.ui.subagentStopSupport(target.sessionKey, target.generation);
	const stopActive = computed(() => {
		const current = currentNode();
		const state = current?.node.state ?? target.state;
		return isSubagentActiveState(state);
	});
	const confirmingStop = signal(false);
	const stopping = signal(false);
	let confirmTimer: ReturnType<typeof setTimeout> | undefined;
	let stopResetTimer: ReturnType<typeof setTimeout> | undefined;
	cleanup(() => {
		clearTimeout(confirmTimer);
		clearTimeout(stopResetTimer);
	});

	effect(() => {
		if (stopActive()) return;
		untracked(() => stopping.set(false));
	});

	effect(() => {
		untracked(() => {
			requestInspect(false);
			void props.ui.ensureSubagentStopAvailable(
				target.sessionKey,
				target.generation,
			);
		});
	});

	const handleStop = async () => {
		if (stopping() || !stopActive()) return;
		if (!confirmingStop()) {
			confirmingStop.set(true);
			clearTimeout(confirmTimer);
			confirmTimer = setTimeout(() => confirmingStop.set(false), 3000);
			return;
		}
		clearTimeout(confirmTimer);
		confirmingStop.set(false);
		stopping.set(true);
		const accepted = await props.ui.stopSubagent(
			target.sessionKey,
			target.generation,
			target.runId,
			target.childId,
		);
		if (!accepted) {
			stopping.set(false);
			return;
		}
		clearTimeout(stopResetTimer);
		stopResetTimer = setTimeout(() => stopping.set(false), 12_000);
	};

	// While the full log is unavailable, keep the inspect fallback fresh.
	effect(() => {
		const timer = setInterval(() => {
			if (untracked(logStatus) === "ready") return;
			if (!untracked(isActive)) return;
			untracked(() => requestInspect(true));
		}, 4000);
		return () => clearInterval(timer);
	});

	// Read the complete output-<n>.log live and keep following while it runs.
	// While the run is still active, retry when asyncDir/status/output have not
	// been written yet instead of falling back permanently.
	effect(() => {
		let cancelled = false;
		const wait = (ms: number) =>
			new Promise<void>((resolve) => setTimeout(resolve, ms));
		const read = async (path: string): Promise<string | null> => {
			try {
				return await props.readFileText(path);
			} catch {
				return null;
			}
		};
		const load = async () => {
			let path: string | null = null;
			let last = "";
			while (!cancelled && path === null) {
				const transcript = untracked(() => props.transcript());
				const messages = [
					...(transcript.historyPrefix ?? []),
					...(transcript.conversation?.messages ?? []),
				];
				const asyncDir = collectSubagentLogDirs(messages).get(
					target.runId,
				)?.asyncDir;
				if (asyncDir) {
					const statusText = await read(
						joinSubagentPath(asyncDir, "status.json"),
					);
					if (cancelled) return;
					for (const candidate of subagentLogCandidates(
						asyncDir,
						target,
						statusText,
					)) {
						if (cancelled) return;
						const text = await read(candidate);
						if (text !== null) {
							path = candidate;
							last = text;
							log.set({ status: "ready", text, path });
							break;
						}
					}
				}
				if (path !== null) break;
				if (!untracked(isActive)) {
					log.set({ status: "failed", text: "", path: null });
					return;
				}
				await wait(1500);
			}
			if (cancelled || path === null) return;
			while (!cancelled) {
				if (!untracked(isActive)) {
					// One final read captures the completed output.
					const final = await read(path);
					if (!cancelled && final !== null && final !== last) {
						last = final;
						log.update((current) =>
							current.status === "ready"
								? { ...current, text: final, path }
								: current,
						);
					}
					break;
				}
				await wait(1200);
				if (cancelled) break;
				const next = await read(path);
				if (cancelled) break;
				if (next !== null && next !== last) {
					last = next;
					log.update((current) =>
						current.status === "ready"
							? { ...current, text: next, path }
							: current,
					);
				}
			}
		};
		void load();
		return () => {
			cancelled = true;
		};
	});

	const model = computed(() => {
		const state = inspect();
		if (state?.status === "ready" && state.reply.resolvedModel) {
			return `${state.reply.resolvedModel.provider}/${state.reply.resolvedModel.model}`;
		}
		const current = node();
		if (current?.model) {
			return current.thinking
				? `${current.model} · ${current.thinking}`
				: current.model;
		}
		if (target.model) {
			return target.thinking
				? `${target.model} · ${target.thinking}`
				: target.model;
		}
		return null;
	});
	const elapsed = computed(() => {
		const current = node();
		return current ? subagentElapsedLabel(current) : "";
	});
	const panelWidth = computed(() =>
		Math.min(520, Math.max(320, Math.round(windowSize().width * 0.36))),
	);

	return (
		<View
			testID="chat-subagent-panel"
			class="min-h-0 min-w-0 shrink-0 flex-col border-l border-border/60 bg-background"
			style={{ width: panelWidth() }}
		>
			<View class="min-h-11 min-w-0 flex-row items-center gap-2 border-b border-border/60 px-3 py-2">
				<Icon
					name={stateStyle().icon}
					size={14}
					color={token(stateStyle().color)}
				/>
				<View class="min-w-0 flex-1 gap-0.5">
					<Text class="min-w-0 truncate font-sans text-xs font-medium text-foreground/90">
						{() => node()?.label ?? target.label}
					</Text>
					<Text class="min-w-0 truncate font-sans text-[11px] text-muted-foreground">
						{() => {
							const parts = [t(stateStyle().labelKey)];
							const duration = elapsed();
							if (duration) parts.push(duration);
							const currentModel = model();
							if (currentModel) {
								parts.push(
									t("chat.subagentModelValue", { model: currentModel }),
								);
							}
							return parts.join(" · ");
						}}
					</Text>
				</View>
				{() => {
					if (stopSupport() !== true) return null;
					if (!stopActive() && !stopping()) return null;
					const label = stopping()
						? t("chat.subagentStopping")
						: confirmingStop()
							? t("chat.subagentStopConfirm")
							: t("chat.subagentStop");
					return (
						<Button
							testID="chat-subagent-stop"
							variant={confirmingStop() ? "destructive" : "outline"}
							size="sm"
							class="shrink-0"
							disabled={stopping() || !stopActive()}
							onPress={() => void handleStop()}
						>
							<Text class="font-sans text-xs">{label}</Text>
						</Button>
					);
				}}
				<Button
					testID="chat-subagent-panel-close"
					variant="ghost"
					size="icon"
					class="shrink-0"
					accessibilityLabel={t("chat.subagentPanelClose")}
					onPress={() => props.ui.closeSubagent()}
				>
					<Icon name="X" size={14} color={token("muted-foreground")} />
				</Button>
			</View>
			<View class="min-h-0 min-w-0 flex-1 flex-col">
				{() => {
					const status = logStatus();
					if (status === "ready") {
						return <SubagentLogScroll text={logText} />;
					}
					if (status === "loading") {
						return (
							<View
								testID="chat-subagent-log-loading"
								class="min-w-0 flex-row items-center gap-2 px-3 py-3"
							>
								<Icon
									name="LoaderCircle"
									size={14}
									color={token("muted-foreground")}
								/>
								<Text class="font-sans text-xs text-muted-foreground">
									{() => t("chat.subagentInspectLoading")}
								</Text>
							</View>
						);
					}
					return (
						<SubagentInspectView
							ui={props.ui}
							target={target}
							onRetry={() => requestInspect(false)}
						/>
					);
				}}
			</View>
		</View>
	);
}

function SubagentLogScroll(props: { text: Accessor<string> }) {
	const chunks = computed(() => splitSubagentLogChunks(props.text()));
	let scroll: ScrollRef | undefined;
	const followBottom = signal(true);
	effect(() => {
		props.text();
		if (!followBottom()) return;
		const frame = requestAnimationFrame(() => {
			scroll?.scrollToEnd({ animated: false });
		});
		return () => cancelAnimationFrame(frame);
	});
	return (
		<Scroll
			ref={(node) => {
				scroll = node;
			}}
			testID="chat-subagent-log"
			class="min-h-0 flex-1"
			bounces={false}
			onScroll={({ offset, contentSize, size }) => {
				const max = Math.max(0, contentSize.height - size.height);
				followBottom.set(max <= 0 || max - offset.y <= 24);
			}}
			scrollbar={scrollbarTheme({ vertical: scrollbarLook() })}
		>
			<View selectable class="min-w-0 px-3 py-2">
				<Each of={chunks()} key="index">
					{(chunk) => (
						<Text
							class="font-mono text-xs leading-[1.45] text-foreground/85"
							style={{ numberOfLines: 0 }}
						>
							{chunk}
						</Text>
					)}
				</Each>
			</View>
		</Scroll>
	);
}

function SubagentInspectView(props: {
	ui: ChatExtensionUi;
	target: SubagentTarget;
	onRetry: () => void;
}) {
	const inspect = () =>
		props.ui.subagentInspect(props.target.sessionKey, props.target.key);
	let scroll: ScrollRef | undefined;
	const followBottom = signal(true);
	effect(() => {
		const state = inspect();
		if (!state || state.status !== "ready") return;
		if (!followBottom()) return;
		const frame = requestAnimationFrame(() => {
			scroll?.scrollToEnd({ animated: false });
		});
		return () => cancelAnimationFrame(frame);
	});
	return (
		<Scroll
			ref={(node) => {
				scroll = node;
			}}
			testID="chat-subagent-inspect-scroll"
			class="min-h-0 flex-1"
			bounces={false}
			onScroll={({ offset, contentSize, size }) => {
				const max = Math.max(0, contentSize.height - size.height);
				followBottom.set(max <= 0 || max - offset.y <= 24);
			}}
			scrollbar={scrollbarTheme({ vertical: scrollbarLook() })}
		>
			<View class="min-w-0">
				{() => {
					const state: SubagentInspectState | null = inspect();
					if (!state || state.status === "loading") {
						return (
							<View
								testID="chat-subagent-inspect-loading"
								class="min-w-0 flex-row items-center gap-2 px-3 py-3"
							>
								<Icon
									name="LoaderCircle"
									size={14}
									color={token("muted-foreground")}
								/>
								<Text class="font-sans text-xs text-muted-foreground">
									{() => t("chat.subagentInspectLoading")}
								</Text>
							</View>
						);
					}
					if (state.status === "failed") {
						return (
							<View
								testID="chat-subagent-inspect-failed"
								class="min-w-0 gap-2 px-3 py-3"
							>
								<Text class="font-sans text-xs font-medium text-foreground/90">
									{() => t("chat.subagentInspectFailed")}
								</Text>
								<Text
									class="font-sans text-xs text-muted-foreground"
									style={{ numberOfLines: 0 }}
								>
									{state.message}
								</Text>
								<Button
									variant="outline"
									size="sm"
									class="self-start"
									onPress={props.onRetry}
								>
									<Text class="font-sans text-xs">
										{() => t("common.retry")}
									</Text>
								</Button>
							</View>
						);
					}
					return <SubagentInspectReplyView reply={state.reply} />;
				}}
			</View>
		</Scroll>
	);
}

function SubagentInspectReplyView(props: { reply: SubagentInspectReply }) {
	const { reply } = props;
	const messages = reply.messages.slice(-60);
	return (
		<View testID="chat-subagent-inspect-reply" class="min-w-0 gap-2.5 p-3">
			{reply.task ? (
				<View class="min-w-0 gap-1">
					<Text class="font-sans text-[11px] font-medium text-muted-foreground">
						{() =>
							`${t("chat.subagentTask")}${
								reply.truncated?.task ? ` · ${t("chat.subagentTruncated")}` : ""
							}`
						}
					</Text>
					<View class="min-w-0 rounded-md border border-code-border bg-code-background px-2 py-1.5">
						<Text
							class="font-mono text-xs text-code-foreground"
							style={{ numberOfLines: 0 }}
						>
							{reply.task}
						</Text>
					</View>
				</View>
			) : null}
			{reply.finalOutput ? (
				<View class="min-w-0 gap-1">
					<Text class="font-sans text-[11px] font-medium text-muted-foreground">
						{() =>
							`${t("chat.subagentOutput")}${
								reply.truncated?.finalOutput
									? ` · ${t("chat.subagentTruncated")}`
									: ""
							}`
						}
					</Text>
					<View class="min-w-0 rounded-md border border-code-border bg-code-background px-2 py-1.5">
						<Text
							class="font-mono text-xs text-code-foreground"
							style={{ numberOfLines: 0 }}
						>
							{reply.finalOutput}
						</Text>
					</View>
				</View>
			) : null}
			{messages.length > 0 ? (
				<View class="min-w-0 gap-1">
					<Text class="font-sans text-[11px] font-medium text-muted-foreground">
						{() =>
							`${t("chat.subagentRecent")} · ${messages.length}${
								reply.truncated?.messages
									? ` +${reply.truncated.messages} ${t("chat.subagentTruncated")}`
									: ""
							}`
						}
					</Text>
					{messages.map((message) => (
						<View class="min-w-0 gap-0.5 rounded-md border border-border/40 bg-background/40 px-2 py-1.5">
							<Text class="font-sans text-[11px] font-medium text-muted-foreground">
								{`${message.role}${message.name ? ` · ${message.name}` : ""}${message.isError ? " · !" : ""}`}
							</Text>
							<Text
								class="font-mono text-xs text-code-foreground"
								style={{ numberOfLines: 0 }}
							>
								{message.text}
							</Text>
						</View>
					))}
				</View>
			) : null}
			{!reply.task && !reply.finalOutput && messages.length === 0 ? (
				<Text class="font-sans text-xs text-muted-foreground">
					{() => t("chat.subagentNoDetails")}
				</Text>
			) : null}
		</View>
	);
}
