import { signal } from "@pilo-reactive";

import { parseChatSessionKey } from "@shared/api/chat-session-key";
import { userErrorMessage } from "@shared/app-error";
import type { HostClient } from "@shared/api/host-client";
import type { PiloClientEvent } from "@shared/api/pilo-client";
import {
	ExtensionNotificationController,
	type ExtensionNotification,
} from "@shared/chat/extension-notifications";
import {
	isPiModelCatalogErrorTitle,
	isPiModelCatalogTitle,
	PI_MODEL_PROBE_SESSION_PREFIX,
} from "@shared/pi-model-catalog-extension";
import type { ComposerStore, ComposerTarget } from "../composer/composer-store";
import type { AppToasts } from "../ui/app-toasts";
import { t } from "../state/i18n";
import {
	SUBAGENT_ASYNC_WIDGET_KEY,
	SUBAGENT_INSPECT_REQUEST_ID_PREFIX,
	SUBAGENT_INSPECT_WIDGET_KEY,
	SUBAGENT_STOP_COMMAND,
	SUBAGENT_STOP_REQUEST_ID_PREFIX,
	SUBAGENT_STOP_WIDGET_KEY,
	isSubagentActiveState,
	parseSubagentAsyncWidget,
	parseSubagentInspectWidget,
	parseSubagentStopWidget,
	type SubagentInspectReply,
	type SubagentSnapshotView,
	type SubagentTarget,
} from "./chat-subagents";

export type ExtensionUiRequest = Extract<
	PiloClientEvent,
	{ type: "extension_ui_request" }
>;
export type ExtensionUiResponse =
	| { value: string }
	| { confirmed: boolean }
	| { cancelled: true };
export type PendingDialog = {
	id: string;
	target: ComposerTarget;
	request: ExtensionUiRequest;
	expiresAtMs?: number;
	timer?: ReturnType<typeof setTimeout>;
};

export interface SubagentSnapshotEntry {
	generation: number;
	sequence: number;
	snapshot: SubagentSnapshotView;
}

export type SubagentInspectState =
	| {
			status: "loading";
			requestId: string;
			key: string;
			generation: number;
	  }
	| {
			status: "ready";
			requestId: string;
			key: string;
			generation: number;
			reply: SubagentInspectReply;
	  }
	| {
			status: "failed";
			requestId: string;
			key: string;
			generation: number;
			message: string;
	  };

type PendingSubagentInspect = {
	requestId: string;
	sessionKey: string;
	key: string;
	generation: number;
	quiet: boolean;
	timer: ReturnType<typeof setTimeout>;
};

type PendingSubagentStop = {
	requestId: string;
	sessionKey: string;
	timer: ReturnType<typeof setTimeout>;
	resolve: (result: SubagentStopResult) => void;
};

type PendingSubagentStopProbe = {
	probeId: string;
	sessionKey: string;
	generation: number;
	timer: ReturnType<typeof setTimeout>;
	resolve: (available: boolean) => void;
};

export interface SubagentStopResult {
	success: boolean;
	message: string;
}

export interface ChatExtensionUiOptions {
	showPluginNotifications?: () => boolean;
	subagentInspectTimeoutMs?: number;
}

export class ChatExtensionUi {
	private readonly pending = signal<readonly PendingDialog[]>([]);
	private readonly responding = signal<ReadonlySet<string>>(new Set());
	private readonly notificationItems = signal<readonly ExtensionNotification[]>(
		[],
	);
	private readonly showPluginNotifications: () => boolean;
	private readonly notificationController: ExtensionNotificationController;
	private readonly subagentSnapshots = signal<
		ReadonlyMap<string, SubagentSnapshotEntry>
	>(new Map());
	private readonly subagentSelected = signal<SubagentTarget | null>(null);
	private readonly subagentInspects = signal<
		ReadonlyMap<string, SubagentInspectState>
	>(new Map());
	private readonly subagentPending = new Map<string, PendingSubagentInspect>();
	private readonly subagentRequestByTarget = new Map<string, string>();
	private readonly subagentStopSupportMap = signal<
		ReadonlyMap<string, boolean>
	>(new Map());
	private readonly subagentStopProbes = new Map<
		string,
		PendingSubagentStopProbe
	>();
	private readonly subagentStopProbeByKey = new Map<string, Promise<boolean>>();
	private readonly subagentStopPending = new Map<string, PendingSubagentStop>();
	private readonly subagentInspectTimeoutMs: number;
	private readonly client: Pick<HostClient, "sendChatCommand">;
	private readonly toasts: AppToasts;
	private disposed = false;

	constructor(
		client: Pick<HostClient, "sendChatCommand">,
		toasts: AppToasts,
		options?: ChatExtensionUiOptions,
	) {
		this.client = client;
		this.toasts = toasts;
		this.showPluginNotifications =
			options?.showPluginNotifications ?? (() => false);
		this.subagentInspectTimeoutMs = options?.subagentInspectTimeoutMs ?? 10_000;
		this.notificationController = new ExtensionNotificationController({
			isEnabled: this.showPluginNotifications,
			onChange: (items) => {
				this.notificationItems.set(items);
			},
		});
	}

	notifications(
		sessionKey: string | undefined,
	): readonly ExtensionNotification[] {
		if (!sessionKey || !this.showPluginNotifications()) return [];
		return this.notificationItems().filter(
			(item) => item.sessionKey === sessionKey,
		);
	}

	dismissNotification(id: string) {
		this.notificationController.dismiss(id);
	}

	clearNotifications() {
		this.notificationController.clearAll();
	}

	/** The latest `subagent-async` snapshot for a session, when one is live. */
	subagentSnapshot(
		sessionKey: string | undefined,
	): SubagentSnapshotEntry | null {
		if (!sessionKey) return null;
		return this.subagentSnapshots().get(sessionKey) ?? null;
	}

	subagentInspect(
		sessionKey: string | undefined,
		key: string,
	): SubagentInspectState | null {
		if (!sessionKey) return null;
		return (
			this.subagentInspects().get(subagentInspectSlot(sessionKey, key)) ?? null
		);
	}

	/** The read-only subagent panel's target for this session, when open. */
	subagentPanel(sessionKey: string | undefined): SubagentTarget | null {
		const target = this.subagentSelected();
		if (!target || !sessionKey || target.sessionKey !== sessionKey) return null;
		return target;
	}

	openSubagent(target: SubagentTarget) {
		if (!this.disposed) this.subagentSelected.set(target);
	}

	closeSubagent() {
		this.subagentSelected.set(null);
	}

	/**
	 * Asks Pi for a read-only view of one background child through the
	 * pi-subagents extension command. The answer arrives on `subagent-inspect`.
	 * Quiet refreshes keep the last reply visible and skip while one is pending.
	 */
	requestSubagentInspect(
		sessionKey: string,
		generation: number,
		key: string,
		runId: string,
		childId?: string,
		options?: { quiet?: boolean },
	): string | null {
		if (this.disposed) return null;
		const quiet = options?.quiet === true;
		const slot = subagentInspectSlot(sessionKey, key);
		const pendingId = this.subagentRequestByTarget.get(slot);
		if (quiet && pendingId !== undefined) return pendingId;
		this.cancelSubagentInspectTarget(sessionKey, key);
		const requestId = newSubagentInspectRequestId();
		const target = [runId, ...(childId ? [childId] : [])];
		const existing = this.subagentInspect(sessionKey, key);
		if (target.some((arg) => !/^\S{1,256}$/.test(arg))) {
			if (quiet && existing) return null;
			this.setSubagentInspect(sessionKey, key, {
				status: "failed",
				requestId,
				key,
				generation,
				message: t("chat.subagentInvalidTarget"),
			});
			return null;
		}
		if (!quiet || !existing) {
			this.setSubagentInspect(sessionKey, key, {
				status: "loading",
				requestId,
				key,
				generation,
			});
		}
		const timer = setTimeout(() => {
			if (this.subagentPending.get(requestId)?.timer !== timer) return;
			this.failSubagentInspect(requestId, t("chat.subagentInspectTimeout"));
		}, this.subagentInspectTimeoutMs);
		this.subagentPending.set(requestId, {
			requestId,
			sessionKey,
			key,
			generation,
			quiet,
			timer,
		});
		this.subagentRequestByTarget.set(slot, requestId);
		const message = `/subagents-inspect-rpc ${requestId} ${target.join(" ")} --lines 100`;
		void this.client
			.sendChatCommand(sessionKey, {
				type: "prompt",
				id: requestId,
				message,
			})
			.catch((error: unknown) => {
				this.failSubagentInspect(requestId, userErrorMessage(error));
			});
		return requestId;
	}

	/** Known stop-command support for a session generation; null while probing. */
	subagentStopSupport(
		sessionKey: string | undefined,
		generation: number,
	): boolean | null {
		if (!sessionKey) return null;
		return (
			this.subagentStopSupportMap().get(`${sessionKey}\0${generation}`) ?? null
		);
	}

	/** Checks once per session generation whether the Host has pilo-subagent-stop. */
	ensureSubagentStopAvailable(
		sessionKey: string,
		generation: number,
	): Promise<boolean> {
		if (this.disposed) return Promise.resolve(false);
		const key = `${sessionKey}\0${generation}`;
		const known = this.subagentStopSupportMap().get(key);
		if (known !== undefined) return Promise.resolve(known);
		const pending = this.subagentStopProbeByKey.get(key);
		if (pending) return pending;
		const probeId = newSubagentStopProbeId();
		const promise = new Promise<boolean>((resolve) => {
			const timer = setTimeout(() => {
				if (!this.subagentStopProbes.has(probeId)) return;
				this.finishSubagentStopProbe(probeId, key, false, false);
			}, 5000);
			this.subagentStopProbes.set(probeId, {
				probeId,
				sessionKey,
				generation,
				timer,
				resolve,
			});
			void this.client
				.sendChatCommand(sessionKey, { type: "get_commands", id: probeId })
				.catch(() => {
					this.finishSubagentStopProbe(probeId, key, false, false);
				});
		});
		this.subagentStopProbeByKey.set(key, promise);
		return promise;
	}

	/** Stops a whole async run or one of its children through pi-subagents' RPC bus. */
	async stopSubagent(
		sessionKey: string,
		generation: number,
		runId: string,
		childId?: string,
	): Promise<boolean> {
		if (this.disposed) return false;
		const available = await this.ensureSubagentStopAvailable(
			sessionKey,
			generation,
		);
		if (!available) {
			this.toasts.show({
				variant: "error",
				title: t("chat.subagentStopFailed"),
				description: t("chat.subagentStopUnavailable"),
			});
			return false;
		}
		const target = [runId, ...(childId !== undefined ? [childId] : [])];
		if (target.some((arg) => !/^\S{1,256}$/.test(arg))) {
			this.toasts.show({
				variant: "error",
				title: t("chat.subagentStopFailed"),
				description: t("chat.subagentInvalidTarget"),
			});
			return false;
		}
		const requestId = newSubagentStopRequestId();
		const result = await new Promise<SubagentStopResult>((resolve) => {
			const timer = setTimeout(() => {
				this.finishSubagentStop(requestId, {
					success: false,
					message: t("chat.subagentStopTimeout"),
				});
			}, 10_000);
			this.subagentStopPending.set(requestId, {
				requestId,
				sessionKey,
				timer,
				resolve,
			});
			const message = `/${SUBAGENT_STOP_COMMAND} ${requestId} ${target.join(" ")}`;
			void this.client
				.sendChatCommand(sessionKey, {
					type: "prompt",
					id: requestId,
					message,
				})
				.catch((error: unknown) => {
					this.finishSubagentStop(requestId, {
						success: false,
						message: userErrorMessage(error),
					});
				});
		});
		this.toasts.show(
			result.success
				? {
						variant: "info",
						title: t("chat.subagentStopRequested"),
						description: result.message,
					}
				: {
						variant: "error",
						title: t("chat.subagentStopFailed"),
						description: result.message,
					},
		);
		return result.success;
	}

	dialog(sessionKey: string | undefined) {
		return this.pending()
			.filter((dialog) => dialog.target.sessionKey === sessionKey)
			.slice(0, 1);
	}

	hasPending(sessionKey: string) {
		return this.pending().some(
			(dialog) => dialog.target.sessionKey === sessionKey,
		);
	}

	/** Only the accepted event can notify; replays of the same pending dialog cannot. */
	isPendingRequest(request: ExtensionUiRequest) {
		return this.pending().some((dialog) => dialog.request === request);
	}

	backgroundDialog(activeSessionKey: string | undefined): PendingDialog | null {
		return (
			this.pending().find(
				(dialog) => dialog.target.sessionKey !== activeSessionKey,
			) ?? null
		);
	}

	busy(id: string) {
		return this.responding().has(id);
	}

	receive(event: PiloClientEvent, composer: ComposerStore) {
		if (this.disposed || !event.sessionKey) return;
		this.notificationController.receive(event);
		if (event.type === "process_state" || event.type === "pi_reattached") {
			this.handleSubagentLifecycle(
				event.sessionKey,
				event.type === "process_state" ? event.state : null,
				event.generation,
			);
			for (const dialog of this.pending()) {
				if (dialog.target.sessionKey !== event.sessionKey) continue;
				if (
					dialog.request.generation < event.generation ||
					(event.type === "process_state" && event.state === "starting") ||
					(dialog.request.generation === event.generation &&
						(event.type === "pi_reattached" ||
							event.state === "stopped" ||
							event.state === "failed"))
				) {
					this.remove(dialog);
				}
			}
			return;
		}
		if (event.type === "rpc_message") {
			this.receiveSubagentRpcMessage(event.sessionKey, event.message);
			this.receiveSubagentControlRpc(event.sessionKey, event.message);
			const { message } = event;
			if (
				typeof message === "object" &&
				message !== null &&
				"type" in message &&
				message.type === "extension_ui_response" &&
				"id" in message &&
				typeof message.id === "string"
			) {
				const id = JSON.stringify([
					event.sessionKey,
					event.generation,
					message.id,
				]);
				const dialog = this.pending().find((dialog) => dialog.id === id);
				if (dialog) this.remove(dialog);
			}
			return;
		}
		if (event.type !== "extension_ui_request") return;
		if (event.method === "setWidget") {
			this.receiveSubagentWidget(event);
			return;
		}
		// The model probe answers these confirmations itself; they are not chat prompts.
		if (
			event.method === "confirm" &&
			(isPiModelCatalogTitle(event.title) ||
				isPiModelCatalogErrorTitle(event.title)) &&
			parseChatSessionKey(event.sessionKey)?.[1].startsWith(
				PI_MODEL_PROBE_SESSION_PREFIX,
			)
		)
			return;
		const active = composer.target();
		if (event.method === "set_editor_text") {
			if (active?.sessionKey === event.sessionKey && event.text !== null)
				composer.setValue(event.text);
			return;
		}
		if (!["select", "confirm", "input", "editor"].includes(event.method))
			return;
		// Keep background prompts for their own chat, never answer through the active chat.
		const projectId =
			event.projectId ??
			(active?.sessionKey === event.sessionKey ? active.projectId : undefined);
		if (!projectId) return;
		const id = JSON.stringify([event.sessionKey, event.generation, event.id]);
		if (this.pending().some((dialog) => dialog.id === id)) return;

		const dialog: PendingDialog = {
			id,
			target: { sessionKey: event.sessionKey, projectId },
			request: event,
			expiresAtMs:
				event.timeout !== null && event.timeout > 0
					? Date.now() + event.timeout
					: undefined,
		};
		if (event.timeout !== null && event.timeout > 0) {
			dialog.timer = setTimeout(() => {
				if (!this.busy(id)) this.remove(dialog);
			}, event.timeout);
		}
		this.pending.update((pending) => [...pending, dialog]);
	}

	async respond(dialog: PendingDialog, response: ExtensionUiResponse) {
		if (this.busy(dialog.id) || !this.pending().includes(dialog)) return;
		this.responding.update((ids) => new Set(ids).add(dialog.id));
		const { request, target } = dialog;
		try {
			// Pi uses the original request ID and does not send a normal RPC reply.
			await this.client.sendChatCommand(target.sessionKey, {
				type: "extension_ui_response",
				id: request.id,
				...response,
			});
			this.remove(dialog);
		} catch (error) {
			if (!this.pending().includes(dialog)) return;
			if (dialog.expiresAtMs && dialog.expiresAtMs <= Date.now()) {
				this.remove(dialog);
			}
			this.toasts.show({
				variant: "error",
				title: t("chat.respondExtensionFailed"),
				description: userErrorMessage(error),
			});
		} finally {
			this.responding.update((ids) => {
				const next = new Set(ids);
				next.delete(dialog.id);
				return next;
			});
		}
	}

	dispose() {
		this.disposed = true;
		this.notificationController.dispose();
		this.notificationItems.set([]);
		for (const pending of this.subagentPending.values()) {
			clearTimeout(pending.timer);
		}
		this.subagentPending.clear();
		this.subagentRequestByTarget.clear();
		for (const probe of this.subagentStopProbes.values()) {
			clearTimeout(probe.timer);
			probe.resolve(false);
		}
		this.subagentStopProbes.clear();
		this.subagentStopProbeByKey.clear();
		for (const pending of this.subagentStopPending.values()) {
			clearTimeout(pending.timer);
			pending.resolve({
				success: false,
				message: t("chat.subagentStopFailed"),
			});
		}
		this.subagentStopPending.clear();
		this.subagentStopSupportMap.set(new Map());
		this.subagentSnapshots.set(new Map());
		this.subagentInspects.set(new Map());
		this.subagentSelected.set(null);
		for (const dialog of this.pending()) this.remove(dialog);
	}

	private remove(dialog: PendingDialog) {
		clearTimeout(dialog.timer);
		this.pending.update((pending) => pending.filter((item) => item !== dialog));
	}

	private handleSubagentLifecycle(
		sessionKey: string,
		processState: string | null,
		generation: number,
	) {
		const snapshot = this.subagentSnapshots().get(sessionKey);
		if (
			processState === null ||
			processState === "stopped" ||
			processState === "failed" ||
			processState === "starting" ||
			processState === "stopping" ||
			(snapshot !== undefined && generation > snapshot.generation)
		) {
			this.clearSubagentRuntime(sessionKey);
		}
	}

	private receiveSubagentRpcMessage(sessionKey: string, raw: unknown) {
		const message = asRecord(raw);
		if (
			!message ||
			message.type !== "response" ||
			message.command !== "prompt" ||
			typeof message.id !== "string"
		) {
			return;
		}
		const pending = this.subagentPending.get(message.id);
		if (!pending || pending.sessionKey !== sessionKey) return;
		const data = asRecord(message.data);
		const handled =
			message.success !== false && data?.disposition === "handled";
		if (handled) return;
		const error =
			typeof message.error === "string" && message.error
				? message.error
				: t("chat.subagentInspectFailed");
		this.failSubagentInspect(message.id, error);
	}

	private receiveSubagentWidget(event: ExtensionUiRequest) {
		const sessionKey = event.sessionKey;
		if (!sessionKey || event.method !== "setWidget") return;
		if (event.widgetKey === SUBAGENT_ASYNC_WIDGET_KEY) {
			const parsed = parseSubagentAsyncWidget(event.widgetLines);
			if (!parsed) return;
			const current = this.subagentSnapshots().get(sessionKey);
			if (parsed.type === "clear") {
				// pi-subagents clears the widget when jobs are cleaned up (or
				// briefly during compaction). Keep the finished rows so the
				// capsule can still reopen their retained logs.
				return;
			}
			if (
				current &&
				(event.generation < current.generation ||
					(event.generation === current.generation &&
						event.sequence < current.sequence))
			) {
				return;
			}
			if (current && current.generation !== event.generation) {
				this.clearSubagentInspectsForSession(sessionKey);
			}
			const previousRuns =
				current &&
				current.generation === event.generation &&
				current.snapshot.runs.length > 0
					? current.snapshot.runs
					: [];
			const runIds = new Set(parsed.snapshot.runs.map((run) => run.id));
			const completed = previousRuns.filter(
				(run) => !runIds.has(run.id) && !isSubagentActiveState(run.state),
			);
			const runs = [...parsed.snapshot.runs, ...completed].slice(0, 20);
			this.setSubagentSnapshot(sessionKey, {
				generation: event.generation,
				sequence: event.sequence,
				snapshot: { ...parsed.snapshot, runs },
			});
			return;
		}
		if (event.widgetKey === SUBAGENT_STOP_WIDGET_KEY) {
			const reply = parseSubagentStopWidget(event.widgetLines);
			if (!reply) return;
			const message = reply.success
				? (reply.message ?? t("chat.subagentStopRequested"))
				: (reply.error?.message ??
					reply.error?.code ??
					t("chat.subagentStopFailed"));
			this.finishSubagentStop(reply.requestId, {
				success: reply.success,
				message,
			});
			return;
		}
		if (event.widgetKey !== SUBAGENT_INSPECT_WIDGET_KEY) return;
		const reply = parseSubagentInspectWidget(event.widgetLines);
		if (!reply) return;
		const pending = this.subagentPending.get(reply.requestId);
		if (!pending || pending.sessionKey !== sessionKey) return;
		clearTimeout(pending.timer);
		this.subagentPending.delete(reply.requestId);
		const slot = subagentInspectSlot(pending.sessionKey, pending.key);
		if (this.subagentRequestByTarget.get(slot) === reply.requestId) {
			this.subagentRequestByTarget.delete(slot);
		}
		if (reply.error) {
			if (!pending.quiet) {
				this.setSubagentInspect(pending.sessionKey, pending.key, {
					status: "failed",
					requestId: reply.requestId,
					key: pending.key,
					generation: pending.generation,
					message:
						reply.error.message ??
						reply.error.code ??
						t("chat.subagentInspectFailed"),
				});
			}
		} else {
			this.setSubagentInspect(pending.sessionKey, pending.key, {
				status: "ready",
				requestId: reply.requestId,
				key: pending.key,
				generation: pending.generation,
				reply,
			});
		}
	}

	private setSubagentSnapshot(
		sessionKey: string,
		entry: SubagentSnapshotEntry | null,
	) {
		const next = new Map(this.subagentSnapshots());
		if (entry) next.set(sessionKey, entry);
		else next.delete(sessionKey);
		this.subagentSnapshots.set(next);
	}

	private setSubagentInspect(
		sessionKey: string,
		key: string,
		state: SubagentInspectState,
	) {
		const next = new Map(this.subagentInspects());
		next.set(subagentInspectSlot(sessionKey, key), state);
		this.subagentInspects.set(next);
	}

	private clearSubagentRuntime(sessionKey: string) {
		if (this.subagentSelected()?.sessionKey === sessionKey) {
			this.subagentSelected.set(null);
		}
		for (const [probeId, probe] of this.subagentStopProbes) {
			if (probe.sessionKey !== sessionKey) continue;
			clearTimeout(probe.timer);
			this.subagentStopProbes.delete(probeId);
			this.subagentStopProbeByKey.delete(
				`${probe.sessionKey}\0${probe.generation}`,
			);
			probe.resolve(false);
		}
		for (const [requestId, pending] of this.subagentStopPending) {
			if (pending.sessionKey !== sessionKey) continue;
			clearTimeout(pending.timer);
			this.subagentStopPending.delete(requestId);
			pending.resolve({
				success: false,
				message: t("chat.subagentStopFailed"),
			});
		}
		const supportPrefix = `${sessionKey}\0`;
		const support = this.subagentStopSupportMap();
		if ([...support.keys()].some((key) => key.startsWith(supportPrefix))) {
			const next = new Map(support);
			for (const key of next.keys()) {
				if (key.startsWith(supportPrefix)) next.delete(key);
			}
			this.subagentStopSupportMap.set(next);
		}
		if (this.subagentSnapshots().has(sessionKey)) {
			this.setSubagentSnapshot(sessionKey, null);
		}
		this.clearSubagentInspectsForSession(sessionKey);
	}

	private clearSubagentInspectsForSession(sessionKey: string) {
		for (const [requestId, pending] of this.subagentPending) {
			if (pending.sessionKey !== sessionKey) continue;
			clearTimeout(pending.timer);
			this.subagentPending.delete(requestId);
		}
		const prefix = `${sessionKey}\0`;
		for (const slot of this.subagentRequestByTarget.keys()) {
			if (slot.startsWith(prefix)) this.subagentRequestByTarget.delete(slot);
		}
		const current = this.subagentInspects();
		let changed = false;
		const next = new Map(current);
		for (const slot of current.keys()) {
			if (!slot.startsWith(prefix)) continue;
			next.delete(slot);
			changed = true;
		}
		if (changed) this.subagentInspects.set(next);
	}

	private cancelSubagentInspectTarget(sessionKey: string, key: string) {
		const slot = subagentInspectSlot(sessionKey, key);
		const requestId = this.subagentRequestByTarget.get(slot);
		if (!requestId) return;
		const pending = this.subagentPending.get(requestId);
		if (pending) {
			clearTimeout(pending.timer);
			this.subagentPending.delete(requestId);
		}
		this.subagentRequestByTarget.delete(slot);
	}

	private receiveSubagentControlRpc(sessionKey: string, raw: unknown) {
		const message = asRecord(raw);
		if (
			!message ||
			message.type !== "response" ||
			typeof message.id !== "string"
		) {
			return;
		}
		if (message.command === "get_commands") {
			const probe = this.subagentStopProbes.get(message.id);
			if (!probe || probe.sessionKey !== sessionKey) return;
			const data = asRecord(message.data);
			const commands = data?.commands;
			const available =
				message.success !== false &&
				Array.isArray(commands) &&
				commands.some((command) => {
					const entry = asRecord(command);
					return (
						entry?.name === SUBAGENT_STOP_COMMAND &&
						entry.source === "extension"
					);
				});
			this.finishSubagentStopProbe(
				message.id,
				`${probe.sessionKey}\0${probe.generation}`,
				available,
				true,
			);
			return;
		}
		if (message.command !== "prompt") return;
		const pending = this.subagentStopPending.get(message.id);
		if (!pending || pending.sessionKey !== sessionKey) return;
		const data = asRecord(message.data);
		const handled =
			message.success !== false && data?.disposition === "handled";
		if (handled) return;
		const error =
			typeof message.error === "string" && message.error
				? message.error
				: t("chat.subagentStopFailed");
		this.finishSubagentStop(message.id, { success: false, message: error });
	}

	private finishSubagentStopProbe(
		probeId: string,
		key: string,
		available: boolean,
		cache: boolean,
	) {
		const probe = this.subagentStopProbes.get(probeId);
		if (!probe) return;
		clearTimeout(probe.timer);
		this.subagentStopProbes.delete(probeId);
		this.subagentStopProbeByKey.delete(key);
		if (cache) {
			const next = new Map(this.subagentStopSupportMap());
			next.set(key, available);
			this.subagentStopSupportMap.set(next);
		}
		probe.resolve(available);
	}

	private finishSubagentStop(requestId: string, result: SubagentStopResult) {
		const pending = this.subagentStopPending.get(requestId);
		if (!pending) return;
		clearTimeout(pending.timer);
		this.subagentStopPending.delete(requestId);
		pending.resolve(result);
	}

	private failSubagentInspect(requestId: string, message: string) {
		const pending = this.subagentPending.get(requestId);
		if (!pending) return;
		clearTimeout(pending.timer);
		this.subagentPending.delete(requestId);
		const slot = subagentInspectSlot(pending.sessionKey, pending.key);
		if (this.subagentRequestByTarget.get(slot) === requestId) {
			this.subagentRequestByTarget.delete(slot);
		}
		if (pending.quiet) return;
		this.setSubagentInspect(pending.sessionKey, pending.key, {
			status: "failed",
			requestId,
			key: pending.key,
			generation: pending.generation,
			message,
		});
	}
}

function subagentInspectSlot(sessionKey: string, key: string) {
	return `${sessionKey}\0${key}`;
}

function newSubagentInspectRequestId() {
	return `${SUBAGENT_INSPECT_REQUEST_ID_PREFIX}${crypto.randomUUID().replaceAll("-", "")}`;
}

function newSubagentStopRequestId() {
	return `${SUBAGENT_STOP_REQUEST_ID_PREFIX}${crypto.randomUUID().replaceAll("-", "")}`;
}

function newSubagentStopProbeId() {
	return `${SUBAGENT_STOP_REQUEST_ID_PREFIX}probe-${crypto.randomUUID().replaceAll("-", "")}`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}
