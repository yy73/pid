import assert from "node:assert/strict";
import test from "node:test";

import type { PiloClientEvent } from "../../shared/api/pilo-client.ts";
import type { AppToasts } from "../../app/ui/app-toasts.tsx";
import { ChatExtensionUi } from "../../app/chat/chat-extension-ui.ts";
import {
	flattenSubagentRuns,
	parseSubagentAsyncWidget,
	parseSubagentInspectWidget,
	subagentElapsedMs,
	type SubagentNodeView,
} from "../../app/chat/chat-subagents.ts";

type ExtensionEvent = Extract<
	PiloClientEvent,
	{ type: "extension_ui_request" }
>;

function widgetEvent(overrides: Partial<ExtensionEvent> = {}): ExtensionEvent {
	return {
		type: "extension_ui_request",
		sequence: 1,
		sessionKey: "session-a",
		projectId: "p1",
		generation: 1,
		id: "widget-1",
		method: "setWidget",
		title: null,
		message: null,
		options: [],
		placeholder: null,
		prefill: null,
		timeout: null,
		notifyType: null,
		statusKey: null,
		statusText: null,
		widgetKey: "subagent-async",
		widgetLines: null,
		widgetPlacement: null,
		text: null,
		...overrides,
	};
}

function asyncSnapshot() {
	return {
		kind: "pi-subagents.async-status-snapshot",
		version: 1,
		generatedAt: 1_700_000_000_000,
		caps: {
			maxRuns: 20,
			maxChildrenPerNode: 8,
			maxDepth: 3,
			maxStringLength: 160,
			maxSerializedBytes: 32 * 1024,
		},
		omitted: { runs: 0, children: 1, byteLimitExceeded: false },
		runs: [
			{
				id: "run-1",
				kind: "subagent",
				label: "researcher",
				state: "running",
				startedAt: 1000,
				updatedAt: 2000,
				activity: { currentTool: "read", turnCount: 2, toolCount: 4 },
				model: "gpt-5",
				thinking: "high",
				children: [
					{
						id: "child-1",
						kind: "step",
						label: "reader",
						state: "complete",
						startedAt: 1000,
						endedAt: 1500,
						children: [],
					},
				],
			},
		],
	};
}

function snapshotEvent(
	sequence: number,
	payload = asyncSnapshot(),
): ExtensionEvent {
	return widgetEvent({
		sequence,
		widgetKey: "subagent-async",
		widgetLines: [`PI_SUBAGENT_ASYNC_JSON:${JSON.stringify(payload)}`],
	});
}

function inspectEvent(sequence: number, payload: unknown): ExtensionEvent {
	return widgetEvent({
		sequence,
		widgetKey: "subagent-inspect",
		widgetLines: [`PI_SUBAGENT_INSPECT_JSON:${JSON.stringify(payload)}`],
	});
}

function makeUi(timeoutMs = 40) {
	const sent: { sessionKey: string; command: Record<string, unknown> }[] = [];
	const ui = new ChatExtensionUi(
		{
			sendChatCommand: async (sessionKey, command) => {
				sent.push({ sessionKey, command });
			},
		},
		{} as AppToasts,
		{ subagentInspectTimeoutMs: timeoutMs },
	);
	return { ui, sent };
}

test("parses the subagent-async widget and ignores unusable payloads", () => {
	assert.deepEqual(parseSubagentAsyncWidget(null), { type: "clear" });
	assert.deepEqual(parseSubagentAsyncWidget([]), { type: "clear" });
	assert.equal(parseSubagentAsyncWidget(["other"]), null);
	assert.equal(parseSubagentAsyncWidget(["PI_SUBAGENT_ASYNC_JSON:{bad"]), null);
	const parsed = parseSubagentAsyncWidget([
		`PI_SUBAGENT_ASYNC_JSON:${JSON.stringify({ ...asyncSnapshot(), version: 2 })}`,
	]);
	assert.equal(parsed, null);

	const valid = parseSubagentAsyncWidget([
		`PI_SUBAGENT_ASYNC_JSON:${JSON.stringify({
			...asyncSnapshot(),
			runs: [
				{
					...asyncSnapshot().runs[0],
					state: "completed",
					children: [
						{
							id: "child-1",
							kind: "step",
							label: "reader",
							state: "weird",
							children: [],
						},
					],
				},
			],
		})}`,
	]);
	if (valid?.type !== "snapshot") throw new Error("expected a snapshot");
	assert.equal(valid.snapshot.omittedChildren, 1);
	assert.equal(valid.snapshot.runs[0]?.state, "complete");
	assert.equal(valid.snapshot.runs[0]?.children[0]?.state, "partial");
	assert.equal(valid.snapshot.runs[0]?.activity?.currentTool, "read");
});

test("parses inspect replies and treats the retraction as no reply", () => {
	assert.equal(parseSubagentInspectWidget(null), null);
	assert.equal(parseSubagentInspectWidget([]), null);
	const reply = parseSubagentInspectWidget([
		`PI_SUBAGENT_INSPECT_JSON:${JSON.stringify({
			kind: "pi-subagents.inspect-reply",
			version: 1,
			requestId: "req-1",
			asyncId: "run-1",
			childId: "child-1",
			status: "running",
			task: "Inspect auth",
			messages: [
				{ role: "assistant", kind: "text", text: "Working" },
				{ role: "assistant", kind: "toolCall", name: "read", text: "src" },
			],
			resolvedModel: { provider: "openai", model: "gpt-5" },
			truncated: { task: true, messages: 2, finalOutput: false },
		})}`,
	]);
	assert.ok(reply);
	assert.equal(reply.requestId, "req-1");
	assert.equal(reply.messages.length, 2);
	assert.equal(reply.messages[1]?.name, "read");
	assert.deepEqual(reply.resolvedModel, { provider: "openai", model: "gpt-5" });
	assert.deepEqual(reply.truncated, { task: true, messages: 2 });
});

test("flattens runs into inspect targets with unique row keys", () => {
	const node: SubagentNodeView = {
		id: "run-1",
		kind: "subagent",
		label: "researcher",
		state: "running",
		startedAt: 1000,
		children: [
			{
				id: "step-1",
				kind: "step",
				label: "reader",
				state: "running",
				children: [
					{
						id: "nested-1",
						kind: "subagent",
						label: "inner",
						state: "queued",
						children: [],
					},
				],
			},
		],
	};
	const flat = flattenSubagentRuns([node, { ...node }]);
	assert.equal(flat.length, 6);
	assert.deepEqual(
		flat.slice(0, 3).map((item) => ({
			runId: item.runId,
			childId: item.childId,
			depth: item.depth,
		})),
		[
			{ runId: "run-1", childId: undefined, depth: 0 },
			{ runId: "run-1", childId: "step-1", depth: 1 },
			{ runId: "run-1", childId: "nested-1", depth: 2 },
		],
	);
	assert.equal(new Set(flat.map((item) => item.key)).size, flat.length);
	assert.equal(subagentElapsedMs(node, 5000), 4000);
	assert.equal(
		subagentElapsedMs({ ...node, endedAt: 1500, state: "complete" }, 5000),
		500,
	);
});

test("ChatExtensionUi stores snapshots per session, clears stale ones, and ignores replays", () => {
	const { ui } = makeUi();
	ui.receive(snapshotEvent(5), {} as never);
	const entry = ui.subagentSnapshot("session-a");
	assert.equal(entry?.generation, 1);
	assert.equal(entry?.sequence, 5);
	assert.equal(entry?.snapshot.runs[0]?.label, "researcher");
	assert.equal(ui.subagentSnapshot("session-b"), null);

	// An older replay sequence cannot replace the current snapshot.
	const stale = asyncSnapshot();
	stale.runs[0]!.label = "stale";
	ui.receive(snapshotEvent(4, stale), {} as never);
	assert.equal(
		ui.subagentSnapshot("session-a")?.snapshot.runs[0]?.label,
		"researcher",
	);

	// The empty widget clears the session's snapshot.
	ui.receive(widgetEvent({ sequence: 6, widgetLines: null }), {} as never);
	assert.equal(ui.subagentSnapshot("session-a"), null);

	// Process stop/failure clears widget state.
	ui.receive(snapshotEvent(7), {} as never);
	ui.receive(
		{
			type: "process_state",
			sequence: 8,
			sessionKey: "session-a",
			projectId: "p1",
			generation: 1,
			state: "stopped",
		},
		{} as never,
	);
	assert.equal(ui.subagentSnapshot("session-a"), null);
});

test("ChatExtensionUi requests read-only inspection and correlates its reply", () => {
	const { ui, sent } = makeUi();
	ui.receive(snapshotEvent(5), {} as never);
	const requestId = ui.requestSubagentInspect(
		"session-a",
		1,
		"run:0:run-1/child-1",
		"run-1",
		"child-1",
	);
	assert.ok(requestId);
	assert.match(requestId, /^pilo-subagent-inspect-[a-z0-9]+$/);
	assert.equal(sent.length, 1);
	assert.equal(sent[0]?.sessionKey, "session-a");
	assert.equal(sent[0]?.command.type, "prompt");
	assert.equal(sent[0]?.command.id, requestId);
	assert.equal(
		sent[0]?.command.message,
		`/subagents-inspect-rpc ${requestId} run-1 child-1 --lines 100`,
	);
	assert.equal(
		ui.subagentInspect("session-a", "run:0:run-1/child-1")?.status,
		"loading",
	);

	// The emit-then-retract sequence always follows the payload; null is not a wipe.
	ui.receive(
		widgetEvent({ sequence: 6, widgetKey: "subagent-inspect" }),
		{} as never,
	);
	assert.equal(
		ui.subagentInspect("session-a", "run:0:run-1/child-1")?.status,
		"loading",
	);

	ui.receive(
		inspectEvent(7, {
			kind: "pi-subagents.inspect-reply",
			version: 1,
			requestId,
			asyncId: "run-1",
			childId: "child-1",
			status: "running",
			task: "Inspect auth",
			finalOutput: "done",
		}),
		{} as never,
	);
	const ready = ui.subagentInspect("session-a", "run:0:run-1/child-1");
	assert.equal(ready?.status, "ready");
	if (ready?.status !== "ready")
		throw new Error("expected ready inspect state");
	assert.equal(ready.reply.task, "Inspect auth");
	assert.equal(ready.reply.finalOutput, "done");

	// A reply from another session or an unknown request id is ignored.
	ui.receive(
		inspectEvent(8, {
			kind: "pi-subagents.inspect-reply",
			version: 1,
			requestId: "pilo-subagent-inspect-unknown",
		}),
		{} as never,
	);
	assert.equal(
		ui.subagentInspect("session-a", "run:0:run-1/child-1")?.status,
		"ready",
	);
});

test("ChatExtensionUi marks rejected and failed inspect requests", async () => {
	const { ui } = makeUi(20);
	ui.receive(snapshotEvent(5), {} as never);
	const first = ui.requestSubagentInspect("session-a", 1, "node-a", "run-1");
	assert.ok(first);
	ui.receive(
		{
			type: "rpc_message",
			sequence: 6,
			sessionKey: "session-a",
			projectId: "p1",
			generation: 1,
			message: {
				type: "response",
				command: "prompt",
				id: first,
				success: false,
				error: "session busy",
			},
		},
		{} as never,
	);
	const rejected = ui.subagentInspect("session-a", "node-a");
	assert.equal(rejected?.status, "failed");
	if (rejected?.status === "failed")
		assert.equal(rejected.message, "session busy");

	const second = ui.requestSubagentInspect("session-a", 1, "node-b", "run-1");
	assert.ok(second);
	ui.receive(
		{
			type: "rpc_message",
			sequence: 7,
			sessionKey: "session-a",
			projectId: "p1",
			generation: 1,
			message: {
				type: "response",
				command: "prompt",
				id: second,
				success: true,
				data: { disposition: "handled" },
			},
		},
		{} as never,
	);
	assert.equal(ui.subagentInspect("session-a", "node-b")?.status, "loading");
	ui.receive(
		inspectEvent(8, {
			kind: "pi-subagents.inspect-reply",
			version: 1,
			requestId: second,
			error: { code: "stale", message: "Async run artifacts are gone." },
		}),
		{} as never,
	);
	const failed = ui.subagentInspect("session-a", "node-b");
	assert.equal(failed?.status, "failed");
	if (failed?.status === "failed") {
		assert.equal(failed.message, "Async run artifacts are gone.");
	}

	// A lost reply times out instead of spinning forever.
	ui.requestSubagentInspect("session-a", 1, "node-c", "run-1");
	await new Promise((resolve) => setTimeout(resolve, 60));
	assert.equal(ui.subagentInspect("session-a", "node-c")?.status, "failed");
	ui.dispose();
});

test("ChatExtensionUi rejects targets that cannot be passed as command arguments", () => {
	const { ui, sent } = makeUi();
	ui.receive(snapshotEvent(5), {} as never);
	const result = ui.requestSubagentInspect(
		"session-a",
		1,
		"node",
		"run id with spaces",
	);
	assert.equal(result, null);
	assert.equal(sent.length, 0);
	const state = ui.subagentInspect("session-a", "node");
	assert.equal(state?.status, "failed");
});
