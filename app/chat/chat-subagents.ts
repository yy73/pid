/**
 * Desktop view of pi-subagents' RPC widgets.
 *
 * pi-subagents publishes background runs through `setWidget("subagent-async", …)`
 * and answers `/subagents-inspect-rpc` through `setWidget("subagent-inspect", …)`.
 * This module owns the wire constants and keeps parsing defensive: anything
 * malformed is ignored instead of breaking the chat view.
 */

import type { ChatMessage } from "@shared/chat/conversation-types";
import { PILO_MARKERS } from "@shared/pilo-markers";

export const SUBAGENT_ASYNC_WIDGET_KEY = "subagent-async";
export const SUBAGENT_ASYNC_WIDGET_PREFIX = "PI_SUBAGENT_ASYNC_JSON:";
export const SUBAGENT_INSPECT_WIDGET_KEY = "subagent-inspect";
export const SUBAGENT_INSPECT_WIDGET_PREFIX = "PI_SUBAGENT_INSPECT_JSON:";
/** Request IDs must match pi-subagents' `[A-Za-z0-9_-]{1,64}` argument pattern. */
export const SUBAGENT_INSPECT_REQUEST_ID_PREFIX = "pilo-subagent-inspect-";
export const SUBAGENT_STOP_COMMAND = "pilo-subagent-stop";
export const SUBAGENT_STOP_WIDGET_KEY = PILO_MARKERS.SUBAGENT_STOP;
export const SUBAGENT_STOP_WIDGET_PREFIX = "PI_PILO_SUBAGENT_STOP_JSON:";
export const SUBAGENT_STOP_REQUEST_ID_PREFIX = "pilo-subagent-stop-";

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

export interface SubagentStopReply {
	requestId: string;
	success: boolean;
	message?: string;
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

/** What the right-side read-only subagent panel follows. */
export interface SubagentTarget {
	sessionKey: string;
	generation: number;
	key: string;
	runId: string;
	childId?: string;
	label: string;
	state: SubagentRunState;
	model?: string;
	thinking?: string;
}

export interface SubagentLogDir {
	asyncDir: string;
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

/** Finds the async run directory recorded on the parent's `subagent` tool results. */
export function collectSubagentLogDirs(
	messages: readonly ChatMessage[],
): Map<string, SubagentLogDir> {
	const dirs = new Map<string, SubagentLogDir>();
	const register = (id: unknown, dir: unknown) => {
		const asyncId = nonEmptyText(id);
		const asyncDir = nonEmptyText(dir);
		if (asyncId && asyncDir) dirs.set(asyncId, { asyncDir });
	};
	const readDetails = (details: unknown) => {
		const record = isRecord(details) ? details : null;
		if (!record) return;
		register(record.asyncId, record.asyncDir);
		register(record.runId, record.asyncDir);
		if (Array.isArray(record.runs)) {
			for (const run of record.runs) {
				const entry = isRecord(run) ? run : null;
				if (!entry) continue;
				register(entry.runId, entry.asyncDir);
				register(entry.asyncId, entry.asyncDir);
			}
		}
	};
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		const items = [...(message.content ?? []), ...(message.activity ?? [])];
		for (const item of items) {
			if (item.type !== "tool" || item.toolName !== "subagent") continue;
			const result = isRecord(item.result) ? item.result : null;
			if (!result) continue;
			readDetails(result.details);
			readDetails(result.structuredContent);
		}
	}
	return dirs;
}

export function joinSubagentPath(dir: string, file: string): string {
	const trimmed = dir.replace(/[\\/]+$/, "");
	const separator =
		trimmed.includes("\\") && !trimmed.includes("/") ? "\\" : "/";
	const clean = file.replace(/^[\\/]+/, "");
	return `${trimmed}${separator}${clean}`;
}

const OUTPUT_LOG_NAME = /^output-[0-9]+\.log$/;

function isInsideBase(base: string, candidate: string): boolean {
	const root = base.replace(/[\\/]+$/, "");
	const separator = root.includes("\\") && !root.includes("/") ? "\\" : "/";
	const normalized = candidate.replace(/\\/g, "/");
	const normalizedRoot = root.replace(/\\/g, "/");
	return (
		normalized === normalizedRoot || normalized.startsWith(`${normalizedRoot}/`)
	);
}

function allowedOutputPath(base: string, candidate: string): string | null {
	const absolute =
		candidate.startsWith("/") || /^[A-Za-z]:[\\/]/.test(candidate)
			? candidate
			: joinSubagentPath(base, candidate);
	const name = absolute.split(/[\\/]/).pop() ?? "";
	if (!OUTPUT_LOG_NAME.test(name)) return null;
	if (!isInsideBase(base, absolute)) return null;
	return absolute;
}

function findStatusSteps(
	steps: readonly unknown[],
	childId: string,
): { index: number; step: Record<string, unknown> } | null {
	for (let index = 0; index < steps.length; index += 1) {
		const raw = steps[index];
		const step = isRecord(raw) ? raw : null;
		if (!step) continue;
		if (
			step.workflowKey === childId ||
			step.runId === childId ||
			`step:${index}` === childId
		) {
			return { index, step };
		}
	}
	return null;
}

function findNestedLogDir(value: unknown, childId: string): string | null {
	if (Array.isArray(value)) {
		for (const item of value) {
			const found = findNestedLogDir(item, childId);
			if (found) return found;
		}
		return null;
	}
	if (!isRecord(value)) return null;
	if (value.id === childId && typeof value.asyncDir === "string") {
		return value.asyncDir;
	}
	if (Array.isArray(value.children)) {
		return findNestedLogDir(value.children, childId);
	}
	return null;
}

/**
 * Candidate `output-N.log` files for a subagent, most specific first. The
 * caller reads them in order and uses the first readable file.
 */
export function subagentLogCandidates(
	asyncDir: string,
	target: Pick<SubagentTarget, "childId" | "runId">,
	statusText?: string | null,
): string[] {
	const candidates: string[] = [];
	const push = (path: string | null | undefined) => {
		if (path && !candidates.includes(path)) candidates.push(path);
	};
	const pushOutput = (base: string, path: string | null | undefined) => {
		if (!path) return;
		push(allowedOutputPath(base, path));
	};
	let status: Record<string, unknown> | null = null;
	if (statusText) {
		try {
			const parsed: unknown = JSON.parse(statusText);
			status = isRecord(parsed) ? parsed : null;
		} catch {
			status = null;
		}
	}
	const steps = Array.isArray(status?.steps) ? status.steps : [];
	const outputFile =
		typeof status?.outputFile === "string" ? status.outputFile : null;
	if (target.childId !== undefined) {
		const matched = findStatusSteps(steps, target.childId);
		if (matched) {
			if (typeof matched.step.outputFile === "string") {
				pushOutput(asyncDir, matched.step.outputFile);
			}
			if (steps.length === 1 && outputFile) {
				pushOutput(asyncDir, outputFile);
			}
			pushOutput(asyncDir, `output-${matched.index}.log`);
		} else {
			const nestedDir = findNestedLogDir(steps, target.childId);
			if (nestedDir) {
				pushOutput(nestedDir, "output-0.log");
			}
		}
		return candidates;
	}
	if (outputFile) pushOutput(asyncDir, outputFile);
	pushOutput(asyncDir, "output-0.log");
	return candidates;
}

export function subagentFileUrl(path: string): string {
	const normalized = path.replace(/\\/g, "/");
	const encoded = normalized
		.split("/")
		.map((segment, index) =>
			index === 0 && /^[A-Za-z]:$/.test(segment)
				? segment
				: encodeURIComponent(segment),
		)
		.join("/");
	return /^[A-Za-z]:\//.test(normalized)
		? `file:///${encoded}`
		: `file://${encoded}`;
}

/** Resolves the snapshot row for a selected target (updates while it runs). */
export function findSubagentNode(
	runs: readonly SubagentNodeView[],
	target: Pick<SubagentTarget, "runId" | "childId">,
): SubagentFlatNode | null {
	const flat = flattenSubagentRuns(runs);
	for (const item of flat) {
		if (item.runId !== target.runId) continue;
		if (target.childId === undefined) {
			if (item.depth === 0) return item;
		} else if (item.childId === target.childId) {
			return item;
		}
	}
	return null;
}

const LOG_CHUNK_LINES = 80;

/** Splits a large log into bounded lines for nsh's text layout. */
export function splitSubagentLogChunks(text: string): string[] {
	const lines = text.split("\n");
	if (lines.length <= LOG_CHUNK_LINES) return [text];
	const chunks: string[] = [];
	for (let start = 0; start < lines.length; start += LOG_CHUNK_LINES) {
		chunks.push(lines.slice(start, start + LOG_CHUNK_LINES).join("\n"));
	}
	if (chunks.length > 1 && chunks[chunks.length - 1] === "") chunks.pop();
	return chunks;
}

/** Reads Pilo's builtin stop command reply; its retraction returns null. */
export function parseSubagentStopWidget(
	lines: readonly string[] | null | undefined,
): SubagentStopReply | null {
	if (!lines || lines.length === 0) return null;
	const line = lines.find((item) =>
		item.startsWith(SUBAGENT_STOP_WIDGET_PREFIX),
	);
	if (!line) return null;
	let raw: unknown;
	try {
		raw = JSON.parse(line.slice(SUBAGENT_STOP_WIDGET_PREFIX.length));
	} catch {
		return null;
	}
	if (
		!isRecord(raw) ||
		raw.kind !== SUBAGENT_STOP_WIDGET_KEY ||
		raw.version !== 1 ||
		typeof raw.requestId !== "string" ||
		typeof raw.success !== "boolean"
	) {
		return null;
	}
	const reply: SubagentStopReply = {
		requestId: raw.requestId,
		success: raw.success,
	};
	const message = nonEmptyText(raw.message);
	if (message) reply.message = message;
	if (isRecord(raw.error)) {
		const error: { code?: string; message?: string } = {};
		const code = nonEmptyText(raw.error.code);
		if (code) error.code = code;
		const errorMessage = nonEmptyText(raw.error.message);
		if (errorMessage) error.message = errorMessage;
		if (Object.keys(error).length > 0) reply.error = error;
	}
	return reply;
}
