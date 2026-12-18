import {
	type Accessor,
	computed,
	effect,
	reduceMotion,
	Scroll,
	signal,
	Text,
	token,
	untracked,
	View,
	windowSize,
} from "nsh";

import { t } from "../state/i18n";
import { workDurationText } from "../lib/chat-activity-labels";
import { Button } from "../ui/button";
import { insetFocusOutline } from "../ui/focus-ring-style";
import { Icon, type IconName } from "../ui/icon";
import { chevronRotateStyle, tactileTransition } from "../ui/motion";
import { Popover } from "../ui/popover";
import { scrollbarLook, scrollbarTheme } from "../ui/scrollbar";
import { styleVar } from "../ui/theme-style";
import type {
	ChatExtensionUi,
	SubagentInspectState,
} from "./chat-extension-ui";
import {
	flattenSubagentRuns,
	isSubagentActiveState,
	subagentElapsedMs,
	type SubagentFlatNode,
	type SubagentInspectReply,
	type SubagentNodeView,
	type SubagentRunState,
} from "./chat-subagents";

type SubagentColor =
	| "muted-foreground"
	| "primary"
	| "status-success"
	| "status-warning"
	| "status-danger";

const STATE_STYLE = {
	queued: {
		icon: "Clock",
		color: "muted-foreground",
		labelKey: "chat.subagentQueued",
	},
	running: {
		icon: "CircleDot",
		color: "primary",
		labelKey: "chat.subagentRunning",
	},
	complete: {
		icon: "CircleCheck",
		color: "status-success",
		labelKey: "chat.subagentComplete",
	},
	failed: {
		icon: "CircleAlert",
		color: "status-danger",
		labelKey: "chat.subagentFailed",
	},
	partial: {
		icon: "TriangleAlert",
		color: "status-warning",
		labelKey: "chat.subagentPartial",
	},
	paused: {
		icon: "Clock",
		color: "status-warning",
		labelKey: "chat.subagentPaused",
	},
	stopped: {
		icon: "Ban",
		color: "muted-foreground",
		labelKey: "chat.subagentStopped",
	},
	rejected: {
		icon: "Ban",
		color: "status-danger",
		labelKey: "chat.subagentRejected",
	},
} as const satisfies Record<
	SubagentRunState,
	{ icon: IconName; color: SubagentColor; labelKey: string }
>;

function nodeElapsedText(node: SubagentNodeView): string {
	const elapsed = subagentElapsedMs(node, Date.now());
	return elapsed === null ? "" : workDurationText(elapsed);
}

function secondaryText(node: SubagentNodeView): string | null {
	const parts: string[] = [];
	if (node.activity?.currentTool) {
		parts.push(
			t("chat.subagentUsingTool", { tool: node.activity.currentTool }),
		);
	}
	if (node.model) {
		const model = node.thinking
			? `${node.model} · ${node.thinking}`
			: node.model;
		parts.push(t("chat.subagentModelValue", { model }));
	}
	if (node.progressText) parts.push(node.progressText);
	return parts.length > 0 ? parts.join(" · ") : null;
}

/**
 * Background subagents above the composer. Reads pi-subagents' `subagent-async`
 * widget and inspects one child on demand through the read-only RPC command.
 */
export function ChatSubagentCapsule(props: {
	ui: ChatExtensionUi;
	sessionKey: Accessor<string | null>;
}) {
	const expanded = signal(false);
	const selected = signal<{ sessionKey: string; nodeKey: string } | null>(null);
	const capsuleWidth = signal<number | undefined>(undefined);
	let lastSessionKey: string | null | undefined;
	effect(() => {
		const key = props.sessionKey();
		if (key === lastSessionKey) return;
		lastSessionKey = key;
		untracked(() => {
			expanded.set(false);
			selected.set(null);
		});
	});
	const entry = computed(() => {
		const key = props.sessionKey();
		return key ? props.ui.subagentSnapshot(key) : null;
	});
	const visible = computed(() => {
		const current = entry();
		return current && current.snapshot.runs.length > 0 ? current : null;
	});
	effect(() => {
		if (visible()) return;
		untracked(() => {
			expanded.set(false);
			selected.set(null);
		});
	});

	return (
		<If when={visible()}>
			{(current) => {
				const runs = () => current().snapshot.runs;
				const flat = computed(() => flattenSubagentRuns(runs()));
				const active = computed(
					() => runs().filter((run) => isSubagentActiveState(run.state)).length,
				);
				const omitted = computed(
					() =>
						current().snapshot.omittedRuns + current().snapshot.omittedChildren,
				);
				const summary = computed(() =>
					active() > 0
						? t("chat.subagentsRunning", { count: active() })
						: t("chat.subagentsTotal", { count: runs().length }),
				);
				const aggregate = computed(() => {
					if (active() > 0) {
						return {
							icon: "Sparkles" as IconName,
							color: "primary" as SubagentColor,
						};
					}
					const states = runs().map((run) => run.state);
					if (
						states.some(
							(state) =>
								state === "failed" ||
								state === "rejected" ||
								state === "partial",
						)
					) {
						return {
							icon: "TriangleAlert" as IconName,
							color: "status-danger" as SubagentColor,
						};
					}
					if (
						states.some((state) => state === "paused" || state === "stopped")
					) {
						return {
							icon: "Clock" as IconName,
							color: "status-warning" as SubagentColor,
						};
					}
					return {
						icon: "CircleCheck" as IconName,
						color: "status-success" as SubagentColor,
					};
				});
				const selectedItem = computed(() => {
					const choice = selected();
					const key = props.sessionKey();
					if (!choice || !key || choice.sessionKey !== key) return null;
					return flat().find((item) => item.key === choice.nodeKey) ?? null;
				});
				const selectItem = (item: SubagentFlatNode) => {
					const key = props.sessionKey();
					if (!key) return;
					selected.set({ sessionKey: key, nodeKey: item.key });
					props.ui.requestSubagentInspect(
						key,
						current().generation,
						item.key,
						item.runId,
						item.childId,
					);
				};
				const retryItem = (item: SubagentFlatNode) => {
					const key = props.sessionKey();
					if (!key) return;
					props.ui.requestSubagentInspect(
						key,
						current().generation,
						item.key,
						item.runId,
						item.childId,
					);
				};
				const popupWidth = () =>
					Math.min(capsuleWidth() ?? 360, Math.max(0, windowSize().width - 16));
				return (
					<View
						testID="chat-subagent-capsule"
						onLayout={({ bounds }) => capsuleWidth.set(bounds.size.width)}
						class="mb-1.5 w-full min-w-0 shrink-0 overflow-hidden rounded-xl border border-border/60 bg-muted"
					>
						<View class="min-w-0 flex-row items-center">
							<Popover
								class="min-w-0 flex-1"
								open={expanded()}
								onOpenChange={({ open }) => {
									expanded.set(open);
									if (!open) selected.set(null);
								}}
								placement="top"
								align="start"
								offset={6}
								margin={8}
								popupClass="min-w-0 overflow-hidden rounded-xl border-border/70 bg-(--pilo-menu-background) p-0"
								popupStyle={{
									boxShadow: styleVar("pilo-menu-shadow"),
									width: popupWidth(),
								}}
								popupStartingStyle={
									reduceMotion()
										? undefined
										: { transform: [{ scale: 0.98 }, { translateY: 4 }] }
								}
								trigger={
									<View
										testID="chat-subagent-trigger"
										role="button"
										class="min-h-10 min-w-0 flex-row items-center gap-2 rounded-xl py-1.5 pl-3 pr-2 hover:bg-hover/60"
										style={tactileTransition("background-color")}
										focusVisibleStyle={insetFocusOutline(token("ring"))}
										accessibilityLabel={t(
											expanded()
												? "chat.subagentsCollapse"
												: "chat.subagentsExpand",
										)}
										accessibilityValue={{ text: summary() }}
									>
										<Icon
											name={aggregate().icon}
											size={14}
											color={token(aggregate().color)}
										/>
										<View class="shrink-0 rounded-full bg-background/60 px-1.5 py-0.5">
											<Text class="font-mono text-[11px] font-medium tabular-nums text-muted-foreground">
												{() => String(runs().length)}
											</Text>
										</View>
										<Text class="min-w-0 flex-1 truncate font-sans text-xs font-medium text-foreground/90">
											{summary}
										</Text>
										<View
											class="shrink-0 items-center justify-center"
											style={chevronRotateStyle(expanded(), 0, 180)}
										>
											<Icon
												name="ChevronUp"
												size={14}
												color={token("muted-foreground")}
											/>
										</View>
									</View>
								}
							>
								<View class="min-w-0">
									{() => {
										const target = selectedItem();
										if (target) {
											return (
												<SubagentDetail
													ui={props.ui}
													sessionKey={props.sessionKey() ?? ""}
													item={() => target}
													onBack={() => selected.set(null)}
													onRetry={() => retryItem(target)}
												/>
											);
										}
										return (
											<Scroll
												testID="chat-subagent-popover"
												class="min-h-0"
												contentClass="py-1"
												style={{
													maxHeight: Math.min(
														320,
														Math.round(windowSize().height * 0.45),
													),
												}}
												bounces={false}
												scrollbar={scrollbarTheme({
													vertical: scrollbarLook(),
												})}
											>
												<Each of={flat()} key={(item) => item.key}>
													{(item) => (
														<SubagentRow
															item={item}
															onPress={() => selectItem(item())}
														/>
													)}
												</Each>
												{() => {
													const hidden = omitted();
													if (hidden <= 0) return null;
													return (
														<View class="px-3 py-1.5">
															<Text class="font-sans text-[11px] text-muted-foreground">
																{() =>
																	t("chat.subagentsOmitted", { count: hidden })
																}
															</Text>
														</View>
													);
												}}
											</Scroll>
										);
									}}
								</View>
							</Popover>
						</View>
					</View>
				);
			}}
		</If>
	);
}

function SubagentRow(props: {
	item: Accessor<SubagentFlatNode>;
	onPress: () => void;
}) {
	return (
		<View
			testID="chat-subagent-row"
			role="button"
			class="w-full min-w-0 flex-row items-center hover:bg-hover/60"
			style={tactileTransition("background-color")}
			focusVisibleStyle={insetFocusOutline(token("ring"))}
			onPress={props.onPress}
		>
			<View
				class="min-w-0 flex-1 gap-0.5 py-1.5 pr-3"
				style={{ paddingLeft: 10 + props.item().depth * 14 }}
			>
				<View class="min-w-0 flex-row items-center gap-2">
					<Icon
						name={STATE_STYLE[props.item().node.state].icon}
						size={14}
						color={token(STATE_STYLE[props.item().node.state].color)}
					/>
					<Text class="min-w-0 flex-1 truncate font-sans text-xs font-medium text-foreground/90">
						{() => props.item().node.label}
					</Text>
					<Text class="shrink-0 font-sans text-[11px] text-muted-foreground">
						{() => t(STATE_STYLE[props.item().node.state].labelKey)}
					</Text>
					<Text class="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
						{() => nodeElapsedText(props.item().node)}
					</Text>
					<Icon
						name="ChevronRight"
						size={12}
						color={token("muted-foreground")}
					/>
				</View>
				<Text class="min-w-0 flex-1 truncate font-sans text-[11px] text-muted-foreground">
					{() => secondaryText(props.item().node) ?? ""}
				</Text>
			</View>
		</View>
	);
}

function SubagentDetail(props: {
	ui: ChatExtensionUi;
	sessionKey: string;
	item: Accessor<SubagentFlatNode>;
	onBack: () => void;
	onRetry: () => void;
}) {
	const inspect = () =>
		props.ui.subagentInspect(props.sessionKey, props.item().key);
	const style = () => STATE_STYLE[props.item().node.state];
	return (
		<View testID="chat-subagent-detail" class="min-w-0">
			<View class="min-w-0 flex-row items-center gap-2 border-b border-border/40 px-2 py-1.5">
				<Button
					testID="chat-subagent-back"
					variant="ghost"
					size="sm"
					class="h-7 min-h-7 px-2"
					onPress={props.onBack}
				>
					<Text class="font-sans text-xs">{() => t("chat.subagentBack")}</Text>
				</Button>
				<Icon name={style().icon} size={14} color={token(style().color)} />
				<Text class="min-w-0 flex-1 truncate font-sans text-xs font-medium text-foreground/90">
					{() => props.item().node.label}
				</Text>
				<Text class="shrink-0 font-sans text-[11px] text-muted-foreground">
					{() => t(style().labelKey)}
				</Text>
			</View>
			<Scroll
				testID="chat-subagent-detail-scroll"
				class="min-h-0"
				style={{
					maxHeight: Math.min(340, Math.round(windowSize().height * 0.5)),
				}}
				bounces={false}
				scrollbar={scrollbarTheme({ vertical: scrollbarLook() })}
			>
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
			</Scroll>
		</View>
	);
}

function SubagentInspectReplyView(props: { reply: SubagentInspectReply }) {
	const { reply } = props;
	const messages = reply.messages.slice(-60);
	const model = reply.resolvedModel
		? `${reply.resolvedModel.provider}/${reply.resolvedModel.model}`
		: null;
	return (
		<View testID="chat-subagent-inspect-reply" class="min-w-0 gap-2.5 p-3">
			{model ? (
				<Text class="font-sans text-[11px] text-muted-foreground">
					{() => t("chat.subagentModelValue", { model })}
				</Text>
			) : null}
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
