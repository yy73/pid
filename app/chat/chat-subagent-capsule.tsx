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

import { workDurationText } from "../lib/chat-activity-labels";
import { t } from "../state/i18n";
import { insetFocusOutline } from "../ui/focus-ring-style";
import { Icon, type IconName } from "../ui/icon";
import { chevronRotateStyle, tactileTransition } from "../ui/motion";
import { Popover } from "../ui/popover";
import { scrollbarLook, scrollbarTheme } from "../ui/scrollbar";
import { styleVar } from "../ui/theme-style";
import type { ChatExtensionUi } from "./chat-extension-ui";
import {
	flattenSubagentRuns,
	isSubagentActiveState,
	subagentElapsedMs,
	type SubagentFlatNode,
	type SubagentNodeView,
	type SubagentRunState,
} from "./chat-subagents";

export type SubagentColor =
	| "muted-foreground"
	| "primary"
	| "status-success"
	| "status-warning"
	| "status-danger";

export const SUBAGENT_STATE_STYLE = {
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

export function subagentElapsedLabel(node: SubagentNodeView): string {
	const elapsed = subagentElapsedMs(node, Date.now());
	return elapsed === null ? "" : workDurationText(elapsed);
}

export function subagentSecondaryText(node: SubagentNodeView): string | null {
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
 * Background subagents above the composer. Clicking a row opens the read-only
 * full-log panel beside the chat instead of expanding in the popover.
 */
export function ChatSubagentCapsule(props: {
	ui: ChatExtensionUi;
	sessionKey: Accessor<string | null>;
}) {
	const expanded = signal(false);
	const capsuleWidth = signal<number | undefined>(undefined);
	let lastSessionKey: string | null | undefined;
	effect(() => {
		const key = props.sessionKey();
		if (key === lastSessionKey) return;
		lastSessionKey = key;
		untracked(() => expanded.set(false));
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
		untracked(() => expanded.set(false));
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
				const selectItem = (item: SubagentFlatNode) => {
					const key = props.sessionKey();
					if (!key) return;
					const generation = current().generation;
					props.ui.openSubagent({
						sessionKey: key,
						generation,
						key: item.key,
						runId: item.runId,
						...(item.childId !== undefined ? { childId: item.childId } : {}),
						label: item.node.label,
						state: item.node.state,
						...(item.node.model ? { model: item.node.model } : {}),
						...(item.node.thinking ? { thinking: item.node.thinking } : {}),
					});
					expanded.set(false);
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
								onOpenChange={({ open }) => expanded.set(open)}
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
									scrollbar={scrollbarTheme({ vertical: scrollbarLook() })}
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
													{() => t("chat.subagentsOmitted", { count: hidden })}
												</Text>
											</View>
										);
									}}
								</Scroll>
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
	const stateStyle = () => SUBAGENT_STATE_STYLE[props.item().node.state];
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
						name={stateStyle().icon}
						size={14}
						color={token(stateStyle().color)}
					/>
					<Text class="min-w-0 flex-1 truncate font-sans text-xs font-medium text-foreground/90">
						{() => props.item().node.label}
					</Text>
					<Text class="shrink-0 font-sans text-[11px] text-muted-foreground">
						{() => t(stateStyle().labelKey)}
					</Text>
					<Text class="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
						{() => subagentElapsedLabel(props.item().node)}
					</Text>
					<Icon
						name="ChevronRight"
						size={12}
						color={token("muted-foreground")}
					/>
				</View>
				<Text class="min-w-0 flex-1 truncate font-sans text-[11px] text-muted-foreground">
					{() => subagentSecondaryText(props.item().node) ?? ""}
				</Text>
			</View>
		</View>
	);
}
