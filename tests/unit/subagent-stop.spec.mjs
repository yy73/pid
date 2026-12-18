import assert from "node:assert/strict";
import test from "node:test";

import { PILO_MARKERS } from "../../crates/pilo-server/extensions/markers.js";
import { registerSubagentStopCommand } from "../../crates/pilo-server/extensions/subagent-stop.js";

function makePi(respond) {
	const listeners = new Map();
	let handler;
	const pi = {
		events: {
			on(channel, listener) {
				const set = listeners.get(channel) ?? new Set();
				set.add(listener);
				listeners.set(channel, set);
				return () => set.delete(listener);
			},
			emit(channel, data) {
				for (const listener of listeners.get(channel) ?? []) {
					void listener(data);
				}
			},
		},
		registerCommand(name, command) {
			assert.equal(name, "pilo-subagent-stop");
			handler = command.handler;
		},
	};
	registerSubagentStopCommand(pi);
	pi.events.on("subagents:rpc:v1:request", (request) => {
		respond(request, (reply) => {
			pi.events.emit(`subagents:rpc:v1:reply:${request.requestId}`, reply);
		});
	});
	const widgets = [];
	const ctx = {
		hasUI: true,
		ui: {
			setWidget(key, lines) {
				widgets.push({ key, lines });
			},
		},
	};
	return {
		widgets,
		run: (args) => handler(args, ctx),
	};
}

async function settle() {
	await new Promise((resolve) => setTimeout(resolve, 0));
}

test("pilo-subagent-stop bridges stop over the pi-subagents event RPC", async () => {
	let seen;
	const pi = makePi((request, reply) => {
		seen = request;
		reply({
			version: 1,
			requestId: request.requestId,
			method: "stop",
			success: true,
			data: { message: "Stop requested for child child-1 in async run run-1." },
		});
	});
	await pi.run("pilo-subagent-stop-req1 run-1 child-1");
	await settle();
	assert.equal(seen.method, "stop");
	assert.deepEqual(seen.params, { id: "run-1", childId: "child-1" });
	assert.equal(pi.widgets.length, 2);
	assert.equal(pi.widgets[0].key, PILO_MARKERS.SUBAGENT_STOP);
	assert.match(pi.widgets[0].lines[0], /^PI_PILO_SUBAGENT_STOP_JSON:/);
	const payload = JSON.parse(
		pi.widgets[0].lines[0].slice("PI_PILO_SUBAGENT_STOP_JSON:".length),
	);
	assert.equal(payload.kind, PILO_MARKERS.SUBAGENT_STOP);
	assert.equal(payload.requestId, "pilo-subagent-stop-req1");
	assert.equal(payload.success, true);
	assert.equal(
		payload.message,
		"Stop requested for child child-1 in async run run-1.",
	);
	assert.equal(pi.widgets[1].lines, undefined);
});

test("pilo-subagent-stop reports pi-subagents errors and bad arguments", async () => {
	const pi = makePi((request, reply) => {
		reply({
			version: 1,
			requestId: request.requestId,
			method: "stop",
			success: false,
			error: { code: "invalid_state", message: "Async run run-1 is complete." },
		});
	});
	await pi.run("pilo-subagent-stop-req2 run-1");
	await settle();
	const failed = JSON.parse(
		pi.widgets[0].lines[0].slice("PI_PILO_SUBAGENT_STOP_JSON:".length),
	);
	assert.equal(failed.success, false);
	assert.equal(failed.error.code, "invalid_state");
	assert.equal(failed.error.message, "Async run run-1 is complete.");

	let requests = 0;
	const invalid = makePi(() => {
		requests += 1;
	});
	await invalid.run("pilo-subagent-stop-req3");
	const error = JSON.parse(
		invalid.widgets[0].lines[0].slice("PI_PILO_SUBAGENT_STOP_JSON:".length),
	);
	assert.equal(error.success, false);
	assert.equal(error.error.code, "invalid_params");
	assert.equal(requests, 0);
});
