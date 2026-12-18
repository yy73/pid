import assert from "node:assert/strict";
import test from "node:test";

import type { PiloClientEvent } from "../../shared/api/pilo-client.ts";
import type { AppToasts } from "../../app/ui/app-toasts.tsx";
import { ChatExtensionUi } from "../../app/chat/chat-extension-ui.ts";
import {
	SUBAGENT_STOP_WIDGET_KEY,
	collectSubagentLogDirs,
	findSubagentNode,
	flattenSubagentRuns,
	joinSubagentPath,
	parseSubagentAsyncWidget,
	parseSubagentInspectWidget,
	parseSubagentStopWidget,
	splitSubagentLogChunks,
	subagentElapsedMs,
	subagentFileUrl,
	subagentLogCandidates,
	type SubagentNodeView,
	type SubagentTarget,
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

	// pi-subagents clears the widget after a run; finished rows stay viewable.
	const completed = asyncSnapshot();
	completed.runs[0]!.state = "complete";
	ui.receive(snapshotEvent(6, completed), {} as never);
	ui.receive(widgetEvent({ sequence: 7, widgetLines: null }), {} as never);
	assert.equal(
		ui.subagentSnapshot("session-a")?.snapshot.runs[0]?.state,
		"complete",
	);

	// A newer snapshot merges previously finished rows (bounded history).
	ui.receive(
		snapshotEvent(8, {
			...asyncSnapshot(),
			runs: [
				{
					id: "run-2",
					kind: "subagent",
					label: "worker",
					state: "running",
					children: [],
				},
			],
		}),
		{} as never,
	);
	const merged = ui.subagentSnapshot("session-a")?.snapshot.runs ?? [];
	assert.deepEqual(
		merged.map((run) => run.id),
		["run-2", "run-1"],
	);
	const node = findSubagentNode(merged, { runId: "run-1" });
	assert.equal(node?.node.state, "complete");
	assert.equal(
		findSubagentNode(merged, { runId: "run-1", childId: "child-1" })?.node
			.label,
		"reader",
	);

	// Process stop/failure clears widget state.
	ui.receive(
		{
			type: "process_state",
			sequence: 9,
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

test("collects async log directories from the parent subagent tool result", () => {
	const dirs = collectSubagentLogDirs([
		{
			id: "u1",
			role: "user",
			text: "research",
			time: "10:00",
		},
		{
			id: "a1",
			role: "assistant",
			text: "",
			time: "10:00",
			content: [
				{
					id: "call-1",
					type: "tool",
					toolName: "subagent",
					status: "complete",
					result: {
						content: [{ type: "text", text: "Async single: researcher" }],
						details: {
							mode: "single",
							asyncId: "run-1",
							asyncDir: "/tmp/pi-subagents-uid-501/async-subagent-runs/run-1",
						},
					},
				},
			],
		},
		{
			id: "a2",
			role: "assistant",
			text: "",
			time: "10:01",
			content: [
				{
					id: "call-2",
					type: "tool",
					toolName: "subagent",
					status: "complete",
					result: {
						details: {
							runs: [
								{
									runId: "run-2",
									asyncDir: "/tmp/runs/run-2",
								},
							],
						},
					},
				},
			],
		},
	]);
	assert.equal(
		dirs.get("run-1")?.asyncDir,
		"/tmp/pi-subagents-uid-501/async-subagent-runs/run-1",
	);
	assert.equal(dirs.get("run-2")?.asyncDir, "/tmp/runs/run-2");
	assert.equal(dirs.get("missing"), undefined);
});

test("chooses complete output log candidates for root and child rows", () => {
	const status = JSON.stringify({
		runId: "run-1",
		mode: "single",
		outputFile: "/tmp/runs/run-1/output-0.log",
		steps: [{ agent: "researcher", runId: "child-1" }],
	});
	assert.deepEqual(
		subagentLogCandidates("/tmp/runs/run-1", { runId: "run-1" }, status),
		["/tmp/runs/run-1/output-0.log"],
	);
	assert.deepEqual(
		subagentLogCandidates(
			"/tmp/runs/run-1",
			{ runId: "run-1", childId: "child-1" },
			status,
		),
		["/tmp/runs/run-1/output-0.log"],
	);
	assert.deepEqual(
		subagentLogCandidates(
			"/tmp/runs/run-1",
			{ runId: "run-1", childId: "child-2" },
			JSON.stringify({
				runId: "run-1",
				mode: "parallel",
				outputFile: "/tmp/runs/run-1/output-1.log",
				steps: [
					{ agent: "a", workflowKey: "child-1" },
					{ agent: "b", workflowKey: "child-2" },
				],
			}),
		),
		["/tmp/runs/run-1/output-1.log"],
	);
	// Without status.json a root still tries output-0.log.
	assert.deepEqual(
		subagentLogCandidates("/tmp/runs/run-1", { runId: "run-1" }, null),
		["/tmp/runs/run-1/output-0.log"],
	);
	// Only output-<n>.log files inside the run directory are accepted.
	assert.deepEqual(
		subagentLogCandidates(
			"/tmp/runs/run-1",
			{ runId: "run-1" },
			JSON.stringify({ outputFile: "/etc/passwd", steps: [] }),
		),
		["/tmp/runs/run-1/output-0.log"],
	);
	assert.deepEqual(
		subagentLogCandidates(
			"/tmp/runs/run-1",
			{ runId: "run-1" },
			JSON.stringify({ outputFile: "/tmp/other/output-1.log", steps: [] }),
		),
		["/tmp/runs/run-1/output-0.log"],
	);
	// Nested workflow children resolve against their own async directory.
	assert.deepEqual(
		subagentLogCandidates(
			"/tmp/runs/run-1",
			{ runId: "run-1", childId: "nested-1" },
			JSON.stringify({
				runId: "run-1",
				mode: "workflow",
				steps: [
					{
						workflowKey: "lane-1",
						children: [
							{
								id: "nested-1",
								asyncDir: "/tmp/runs/nested/run-1/nested-1",
							},
						],
					},
				],
			}),
		),
		["/tmp/runs/nested/run-1/nested-1/output-0.log"],
	);
	assert.equal(
		joinSubagentPath("C:\\runs\\run-1\\", "status.json"),
		"C:\\runs\\run-1\\status.json",
	);
});

test("turns artifact paths into file URLs and chunks huge logs", () => {
	assert.equal(
		subagentFileUrl(
			"/tmp/pi-subagents-uid-501/async-subagent-runs/run-1/output-0.log",
		),
		"file:///tmp/pi-subagents-uid-501/async-subagent-runs/run-1/output-0.log",
	);
	assert.equal(
		subagentFileUrl("/tmp/报告 page/output-0.log"),
		"file:///tmp/%E6%8A%A5%E5%91%8A%20page/output-0.log",
	);
	assert.equal(
		subagentFileUrl("C:\\Users\\wenlong\\App Data\\output-0.log"),
		"file:///C:/Users/wenlong/App%20Data/output-0.log",
	);
	const lines = Array.from({ length: 205 }, (_, index) => `line ${index}`);
	const chunks = splitSubagentLogChunks(lines.join("\n"));
	assert.equal(chunks.length, 3);
	assert.equal(chunks[0]?.split("\n").length, 80);
	assert.equal(chunks[2]?.split("\n").length, 45);
	assert.equal(splitSubagentLogChunks("short\nlog").length, 1);
});

test("ChatExtensionUi opens the read-only panel and quiet refreshes keep content", () => {
	const { ui, sent } = makeUi(500);
	ui.receive(snapshotEvent(5), {} as never);
	const target: SubagentTarget = {
		sessionKey: "session-a",
		generation: 1,
		key: "run:0:run-1",
		runId: "run-1",
		label: "researcher",
		state: "running",
	};
	ui.openSubagent(target);
	assert.deepEqual(ui.subagentPanel("session-a"), target);
	assert.equal(ui.subagentPanel("session-b"), null);

	const requestId = ui.requestSubagentInspect(
		"session-a",
		1,
		target.key,
		target.runId,
	);
	assert.ok(requestId);
	ui.receive(
		inspectEvent(6, {
			kind: "pi-subagents.inspect-reply",
			version: 1,
			requestId,
			asyncId: "run-1",
			task: "first",
		}),
		{} as never,
	);
	assert.equal(ui.subagentInspect("session-a", target.key)?.status, "ready");

	const before = sent.length;
	const refresh = ui.requestSubagentInspect(
		"session-a",
		1,
		target.key,
		target.runId,
		undefined,
		{ quiet: true },
	);
	assert.ok(refresh);
	assert.equal(sent.length, before + 1);
	// A quiet refresh keeps the current reply visible instead of showing loading.
	assert.equal(ui.subagentInspect("session-a", target.key)?.status, "ready");
	// A duplicate quiet refresh while one is in flight is skipped.
	ui.requestSubagentInspect(
		"session-a",
		1,
		target.key,
		target.runId,
		undefined,
		{
			quiet: true,
		},
	);
	assert.equal(sent.length, before + 1);
	// A failed quiet refresh does not clobber the ready reply.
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
				id: refresh,
				success: false,
				error: "busy",
			},
		},
		{} as never,
	);
	const stillReady = ui.subagentInspect("session-a", target.key);
	assert.equal(stillReady?.status, "ready");
	if (stillReady?.status === "ready")
		assert.equal(stillReady.reply.task, "first");

	const second = ui.requestSubagentInspect(
		"session-a",
		1,
		target.key,
		target.runId,
		undefined,
		{ quiet: true },
	);
	assert.ok(second);
	ui.receive(
		inspectEvent(8, {
			kind: "pi-subagents.inspect-reply",
			version: 1,
			requestId: second,
			asyncId: "run-1",
			task: "second",
		}),
		{} as never,
	);
	const updated = ui.subagentInspect("session-a", target.key);
	assert.equal(updated?.status, "ready");
	if (updated?.status === "ready") assert.equal(updated.reply.task, "second");

	ui.closeSubagent();
	assert.equal(ui.subagentPanel("session-a"), null);
	ui.openSubagent(target);
	ui.receive(
		{
			type: "process_state",
			sequence: 9,
			sessionKey: "session-a",
			projectId: "p1",
			generation: 1,
			state: "stopped",
		},
		{} as never,
	);
	assert.equal(ui.subagentPanel("session-a"), null);
	ui.dispose();
});

test("parses the builtin stop command widget reply", () => {
	assert.equal(parseSubagentStopWidget(null), null);
	assert.equal(parseSubagentStopWidget([]), null);
	assert.equal(
		parseSubagentStopWidget([
			`PI_PILO_SUBAGENT_STOP_JSON:{"kind":"wrong","version":1,"requestId":"r","success":true}`,
		]),
		null,
	);
	const reply = parseSubagentStopWidget([
		`PI_PILO_SUBAGENT_STOP_JSON:${JSON.stringify({
			kind: SUBAGENT_STOP_WIDGET_KEY,
			version: 1,
			requestId: "req-1",
			success: false,
			error: { code: "invalid_state", message: "Child is complete." },
		})}`,
	]);
	assert.equal(reply?.requestId, "req-1");
	assert.equal(reply?.success, false);
	assert.equal(reply?.error?.code, "invalid_state");
});

test("ChatExtensionUi probes pilo-subagent-stop and correlates stop replies", async () => {
	const sent: { sessionKey: string; command: Record<string, unknown> }[] = [];
	const toasts: { variant: string; title: string; description?: string }[] = [];
	const ui = new ChatExtensionUi(
		{
			sendChatCommand: async (sessionKey, command) => {
				sent.push({ sessionKey, command });
			},
		},
		{
			show: (toast: {
				variant: string;
				title: string;
				description?: string;
			}) => {
				toasts.push(toast);
				return 1;
			},
		} as AppToasts,
		{ subagentInspectTimeoutMs: 50 },
	);
	const probe = ui.ensureSubagentStopAvailable("session-a", 1);
	assert.equal(ui.subagentStopSupport("session-a", 1), null);
	assert.equal(sent.length, 1);
	assert.equal(sent[0]?.command.type, "get_commands");
	const probeId = sent[0]?.command.id;
	assert.equal(typeof probeId, "string");
	ui.receive(
		{
			type: "rpc_message",
			sequence: 1,
			sessionKey: "session-a",
			projectId: "p1",
			generation: 1,
			message: {
				type: "response",
				command: "get_commands",
				id: probeId,
				success: true,
				data: {
					commands: [{ name: "pilo-subagent-stop", source: "extension" }],
				},
			},
		},
		{} as never,
	);
	assert.equal(await probe, true);
	assert.equal(ui.subagentStopSupport("session-a", 1), true);

	const stopping = ui.stopSubagent("session-a", 1, "run-1", "child-1");
	await Promise.resolve();
	await Promise.resolve();
	assert.equal(sent.length, 2);
	const command = sent[1]?.command;
	assert.equal(command?.type, "prompt");
	const requestId = command?.id;
	assert.equal(typeof requestId, "string");
	assert.equal(
		command?.message,
		`/pilo-subagent-stop ${requestId} run-1 child-1`,
	);
	ui.receive(
		{
			type: "rpc_message",
			sequence: 2,
			sessionKey: "session-a",
			projectId: "p1",
			generation: 1,
			message: {
				type: "response",
				command: "prompt",
				id: requestId,
				success: true,
				data: { disposition: "handled" },
			},
		},
		{} as never,
	);
	ui.receive(
		widgetEvent({
			sequence: 3,
			widgetKey: SUBAGENT_STOP_WIDGET_KEY,
			widgetLines: [
				`PI_PILO_SUBAGENT_STOP_JSON:${JSON.stringify({
					kind: SUBAGENT_STOP_WIDGET_KEY,
					version: 1,
					requestId,
					success: true,
					message: "Stop requested for async run run-1.",
				})}`,
			],
		}),
		{} as never,
	);
	assert.equal(await stopping, true);
	assert.equal(toasts.at(-1)?.variant, "info");
	assert.equal(
		toasts.at(-1)?.description,
		"Stop requested for async run run-1.",
	);
	ui.dispose();
});

test("ChatExtensionUi hides stopping when the Host lacks pilo-subagent-stop", async () => {
	const sent: { sessionKey: string; command: Record<string, unknown> }[] = [];
	const toasts: { variant: string; title: string; description?: string }[] = [];
	const ui = new ChatExtensionUi(
		{
			sendChatCommand: async (sessionKey, command) => {
				sent.push({ sessionKey, command });
			},
		},
		{
			show: (toast: {
				variant: string;
				title: string;
				description?: string;
			}) => {
				toasts.push(toast);
				return 1;
			},
		} as AppToasts,
	);
	const probe = ui.ensureSubagentStopAvailable("session-a", 2);
	const probeId = sent[0]?.command.id;
	ui.receive(
		{
			type: "rpc_message",
			sequence: 1,
			sessionKey: "session-a",
			projectId: "p1",
			generation: 2,
			message: {
				type: "response",
				command: "get_commands",
				id: probeId,
				success: true,
				data: { commands: [{ name: "subagent-cost", source: "extension" }] },
			},
		},
		{} as never,
	);
	assert.equal(await probe, false);
	assert.equal(ui.subagentStopSupport("session-a", 2), false);
	assert.equal(await ui.stopSubagent("session-a", 2, "run-1"), false);
	assert.equal(sent.length, 1);
	assert.equal(toasts.at(-1)?.variant, "error");
	ui.dispose();
});
