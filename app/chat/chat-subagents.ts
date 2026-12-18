/**
 * Desktop view of pi-subagents' RPC widgets.
 *
 * pi-subagents publishes background runs through `setWidget("subagent-async", …)`
 * and answers `/subagents-inspect-rpc` through `setWidget("subagent-inspect", …)`.
 * This module owns the wire constants and keeps parsing defensive: anything
 * malformed is ignored instead of breaking the chat view.
 */

export const SUBAGENT_ASYNC_WIDGET_KEY = "subagent-async";
export const SUBAGENT_ASYNC_WIDGET_PREFIX = "PI_SUBAGENT_ASYNC_JSON:";
export const SUBAGENT_INSPECT_WIDGET_KEY = "subagent-inspect";
export const SUBAGENT_INSPECT_WIDGET_PREFIX = "PI_SUBAGENT_INSPECT_JSON:";
/** Request IDs must match pi-subagents' `[A-Za-z0-9_-]{1,64}` argument pattern. */
export const SUBAGENT_INSPECT_REQUEST_ID_PREFIX = "pilo-subagent-inspect-";

const SNAPSHOT_KIND = "pi-subagents.async-status-snapshot";
const SNAPSHOT_VERSION = 1;
const INSPECT_KIND = "pi-subagents.inspect-reply";
const INSPECT_VERSION = 1;
const MAX_NODE_DEPTH = 4;
const MAX_NODE_CHILDREN = 32;
const MAX_INSPECT_MESSAGES = 200;

export type SubagentRunState =
	| "queued"
	| "running"
	| "complete"
	| "failed"
	| "partial"
	| "paused"
	| "stopped"
	| "rejected";

const RUN_STATES: ReadonlySet<string> = new Set([
	"queued",
	"running",
	"complete",
	"failed",
	"partial",
	"paused",
	"stopped",
	"rejected",
]);

export interface SubagentActivityView {
	state?: string;
	currentTool?: string;
	lastActivityAt?: number;
	currentToolStartedAt?: number;
	turnCount?: number;
	toolCount?: number;
}

export interface SubagentNodeView {
	id: string;
	kind: string;
	label: string;
	state: SubagentRunState;
	startedAt?: number;
	updatedAt?: number;
	endedAt?: number;
	activity?: SubagentActivityView;
	progressText?: string;
	agent?: string;
	model?: string;
	thinking?: string;
	children: SubagentNodeView[];
}

export interface SubagentSnapshotView {
	generatedAt: number;
	omittedRuns: number;
	omittedChildren: number;
	runs: SubagentNodeView[];
}

export interface SubagentInspectMessage {
	role: string;
	kind: string;
	text: string;
	name?: string;
	isError?: boolean;
}

export interface SubagentInspectReply {
	kind: string;
	version: number;
	requestId: string;
	asyncId?: string;
	childId?: string;
	status?: string;
	label?: string;
	task?: string;
	messages: SubagentInspectMessage[];
	finalOutput?: string;
	resolvedModel?: { provider: string; model: string };
	truncated?: {
		task?: boolean;
		messages?: number;
		finalOutput?: boolean;
	};
	error?: { code?: string; message?: string };
}

export type SubagentAsyncWidget =
	| { type: "clear" }
	| { type: "snapshot"; snapshot: SubagentSnapshotView };

export interface SubagentFlatNode {
	key: string;
	node: SubagentNodeView;
	/** Async run id (top-level `runs[]` id) passed to inspect. */
	runId: string;
	/** Node id passed as `childId`; absent on the top-level run row. */
	childId?: string;
	depth: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyText(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function optionalText(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0
		? value
		: undefined;
}

function timeMs(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? Math.trunc(value)
		: undefined;
}

function countValue(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
		? value
		: undefined;
}

function normalizeState(value: unknown): SubagentRunState {
	if (typeof value === "string" && RUN_STATES.has(value)) {
		return value as SubagentRunState;
	}
	if (value === "completed") return "complete";
	if (value === "pending") return "queued";
	return "partial";
}

function parseActivity(value: unknown): SubagentActivityView | undefined {
	if (!isRecord(value)) return undefined;
	const activity: SubagentActivityView = {};
	const state = nonEmptyText(value.state);
	if (state) activity.state = state;
	const currentTool = optionalText(value.currentTool);
	if (currentTool) activity.currentTool = currentTool;
	const lastActivityAt = timeMs(value.lastActivityAt);
	if (lastActivityAt !== undefined) activity.lastActivityAt = lastActivityAt;
	const currentToolStartedAt = timeMs(value.currentToolStartedAt);
	if (currentToolStartedAt !== undefined) {
		activity.currentToolStartedAt = currentToolStartedAt;
	}
	const turnCount = countValue(value.turnCount);
	if (turnCount !== undefined) activity.turnCount = turnCount;
	const toolCount = countValue(value.toolCount);
	if (toolCount !== undefined) activity.toolCount = toolCount;
	return Object.keys(activity).length > 0 ? activity : undefined;
}

function parseNode(value: unknown, depth: number): SubagentNodeView | null {
	if (depth > MAX_NODE_DEPTH || !isRecord(value)) return null;
	const id = nonEmptyText(value.id);
	if (!id) return null;
	const agent = optionalText(value.agent);
	const kind = nonEmptyText(value.kind) ?? "subagent";
	const node: SubagentNodeView = {
		id,
		kind,
		label: optionalText(value.label) ?? agent ?? kind,
		state: normalizeState(value.state),
		children: [],
	};
	const startedAt = timeMs(value.startedAt);
	if (startedAt !== undefined) node.startedAt = startedAt;
	const updatedAt = timeMs(value.updatedAt);
	if (updatedAt !== undefined) node.updatedAt = updatedAt;
	const endedAt = timeMs(value.endedAt);
	if (endedAt !== undefined) node.endedAt = endedAt;
	const activity = parseActivity(value.activity);
	if (activity) node.activity = activity;
	const progressText = optionalText(value.progressText);
	if (progressText) node.progressText = progressText;
	if (agent) node.agent = agent;
	const model = optionalText(value.model);
	if (model) node.model = model;
	const thinking = nonEmptyText(value.thinking);
	if (thinking) node.thinking = thinking;
	if (Array.isArray(value.children)) {
		for (const child of value.children.slice(0, MAX_NODE_CHILDREN)) {
			const parsed = parseNode(child, depth + 1);
			if (parsed) node.children.push(parsed);
		}
	}
	return node;
}

/** Reads the `subagent-async` widget: a snapshot, an explicit clear, or null when unusable. */
export function parseSubagentAsyncWidget(
	lines: readonly string[] | null | undefined,
): SubagentAsyncWidget | null {
	if (!lines || lines.length === 0) return { type: "clear" };
	const line = lines.find((item) =>
		item.startsWith(SUBAGENT_ASYNC_WIDGET_PREFIX),
	);
	if (!line) return null;
	let raw: unknown;
	try {
		raw = JSON.parse(line.slice(SUBAGENT_ASYNC_WIDGET_PREFIX.length));
	} catch {
		return null;
	}
	if (
		!isRecord(raw) ||
		raw.kind !== SNAPSHOT_KIND ||
		raw.version !== SNAPSHOT_VERSION ||
		!Array.isArray(raw.runs)
	) {
		return null;
	}
	const runs: SubagentNodeView[] = [];
	for (const item of raw.runs) {
		const parsed = parseNode(item, 0);
		if (parsed) runs.push(parsed);
	}
	const omitted = isRecord(raw.omitted) ? raw.omitted : {};
	return {
		type: "snapshot",
		snapshot: {
			generatedAt: timeMs(raw.generatedAt) ?? 0,
			omittedRuns: countValue(omitted.runs) ?? 0,
			omittedChildren: countValue(omitted.children) ?? 0,
			runs,
		},
	};
}

function parseInspectMessage(value: unknown): SubagentInspectMessage | null {
	if (!isRecord(value)) return null;
	const role = nonEmptyText(value.role);
	const kind = nonEmptyText(value.kind);
	if (!role || !kind) return null;
	const message: SubagentInspectMessage = {
		role,
		kind,
		text: typeof value.text === "string" ? value.text : "",
	};
	const name = nonEmptyText(value.name);
	if (name) message.name = name;
	if (value.isError === true) message.isError = true;
	return message;
}

/** Reads the single reply emitted by `/subagents-inspect-rpc`; its retraction returns null. */
export function parseSubagentInspectWidget(
	lines: readonly string[] | null | undefined,
): SubagentInspectReply | null {
	if (!lines || lines.length === 0) return null;
	const line = lines.find((item) =>
		item.startsWith(SUBAGENT_INSPECT_WIDGET_PREFIX),
	);
	if (!line) return null;
	let raw: unknown;
	try {
		raw = JSON.parse(line.slice(SUBAGENT_INSPECT_WIDGET_PREFIX.length));
	} catch {
		return null;
	}
	if (
		!isRecord(raw) ||
		raw.kind !== INSPECT_KIND ||
		raw.version !== INSPECT_VERSION
	) {
		return null;
	}
	const requestId = nonEmptyText(raw.requestId);
	if (!requestId) return null;
	const reply: SubagentInspectReply = {
		kind: INSPECT_KIND,
		version: INSPECT_VERSION,
		requestId,
		messages: [],
	};
	const asyncId = nonEmptyText(raw.asyncId);
	if (asyncId) reply.asyncId = asyncId;
	const childId = nonEmptyText(raw.childId);
	if (childId) reply.childId = childId;
	const status = nonEmptyText(raw.status);
	if (status) reply.status = status;
	const label = optionalText(raw.label);
	if (label) reply.label = label;
	const task = nonEmptyText(raw.task);
	if (task) reply.task = task;
	const finalOutput = nonEmptyText(raw.finalOutput);
	if (finalOutput) reply.finalOutput = finalOutput;
	if (Array.isArray(raw.messages)) {
		for (const item of raw.messages.slice(0, MAX_INSPECT_MESSAGES)) {
			const parsed = parseInspectMessage(item);
			if (parsed) reply.messages.push(parsed);
		}
	}
	if (isRecord(raw.resolvedModel)) {
		const provider = nonEmptyText(raw.resolvedModel.provider);
		const model = nonEmptyText(raw.resolvedModel.model);
		if (provider && model) reply.resolvedModel = { provider, model };
	}
	if (isRecord(raw.truncated)) {
		const truncated: NonNullable<SubagentInspectReply["truncated"]> = {};
		if (raw.truncated.task === true) truncated.task = true;
		if (raw.truncated.finalOutput === true) truncated.finalOutput = true;
		const messages = countValue(raw.truncated.messages);
		if (messages !== undefined && messages > 0) truncated.messages = messages;
		if (Object.keys(truncated).length > 0) reply.truncated = truncated;
	}
	if (isRecord(raw.error)) {
		const error: { code?: string; message?: string } = {};
		const code = nonEmptyText(raw.error.code);
		if (code) error.code = code;
		const message = nonEmptyText(raw.error.message);
		if (message) error.message = message;
		if (Object.keys(error).length > 0) reply.error = error;
	}
	return reply;
}

export function isSubagentActiveState(state: SubagentRunState): boolean {
	return state === "queued" || state === "running";
}

/** Flattens the snapshot tree into display rows while keeping inspect targets. */
export function flattenSubagentRuns(
	runs: readonly SubagentNodeView[],
): SubagentFlatNode[] {
	const flat: SubagentFlatNode[] = [];
	const used = new Set<string>();
	const uniqueKey = (base: string) => {
		let key = base;
		let suffix = 2;
		while (used.has(key)) key = `${base}#${suffix++}`;
		used.add(key);
		return key;
	};
	const visit = (
		node: SubagentNodeView,
		runId: string,
		parentKey: string,
		depth: number,
	) => {
		if (depth > MAX_NODE_DEPTH) return;
		const key = uniqueKey(`${parentKey}/${node.id}`);
		flat.push({ key, node, runId, childId: node.id, depth });
		for (const child of node.children) visit(child, runId, key, depth + 1);
	};
	runs.forEach((run, index) => {
		const key = uniqueKey(`run:${index}:${run.id}`);
		flat.push({ key, node: run, runId: run.id, depth: 0 });
		for (const child of run.children) visit(child, run.id, key, 1);
	});
	return flat;
}

export function subagentElapsedMs(
	node: SubagentNodeView,
	now: number,
): number | null {
	if (node.startedAt === undefined) return null;
	const end =
		node.endedAt ??
		(isSubagentActiveState(node.state) ? now : (node.updatedAt ?? now));
	return Math.max(0, end - node.startedAt);
}
