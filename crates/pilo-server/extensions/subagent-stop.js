import { PILO_MARKERS } from "./markers.js";

const COMMAND = "pilo-subagent-stop";
const WIDGET_KEY = PILO_MARKERS.SUBAGENT_STOP;
const WIDGET_PREFIX = "PI_PILO_SUBAGENT_STOP_JSON:";
const REQUEST_EVENT = "subagents:rpc:v1:request";
const REPLY_PREFIX = "subagents:rpc:v1:reply:";
const PROTOCOL_VERSION = 1;
const TIMEOUT_MS = 8000;
const REQUEST_ID_PATTERN = /^[a-z0-9-]{1,64}$/;

function reply(ctx, requestId, success, fields = {}) {
	if (!ctx.hasUI) return;
	const payload = {
		kind: WIDGET_KEY,
		version: 1,
		requestId,
		success,
		...fields,
	};
	ctx.ui.setWidget(WIDGET_KEY, [`${WIDGET_PREFIX}${JSON.stringify(payload)}`]);
	ctx.ui.setWidget(WIDGET_KEY, undefined);
}

function requestStop(pi, requestId, runId, childId) {
	return new Promise((resolve) => {
		let settled = false;
		let timer;
		let unsubscribe;
		const finish = (value) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (typeof unsubscribe === "function") unsubscribe();
			resolve(value);
		};
		unsubscribe = pi.events.on(`${REPLY_PREFIX}${requestId}`, (message) =>
			finish(message),
		);
		timer = setTimeout(() => finish(null), TIMEOUT_MS);
		timer.unref?.();
		try {
			pi.events.emit(REQUEST_EVENT, {
				version: PROTOCOL_VERSION,
				requestId,
				method: "stop",
				params: { id: runId, ...(childId !== undefined ? { childId } : {}) },
			});
		} catch (error) {
			finish({
				success: false,
				error: {
					code: "execution_failed",
					message: error instanceof Error ? error.message : String(error),
				},
			});
		}
	});
}

/** Registers the Pilo-hosted stop bridge; pi-subagents owns the async run state. */
export function registerSubagentStopCommand(pi) {
	pi.registerCommand(COMMAND, {
		description:
			"Stop a pi-subagents async run from Pilo: /pilo-subagent-stop <request-id> <run-id> [child-id]",
		handler: async (args, ctx) => {
			if (!ctx.hasUI) return;
			const [requestId, runId, childId, ...extra] = args
				.trim()
				.split(/\s+/)
				.filter(Boolean);
			if (!requestId || !REQUEST_ID_PATTERN.test(requestId)) return;
			const reject = (code, message) =>
				reply(ctx, requestId, false, { error: { code, message } });
			if (
				!runId ||
				extra.length > 0 ||
				runId.length > 256 ||
				/[\r\n]/.test(runId) ||
				(childId !== undefined &&
					(childId.length > 256 || /[\r\n]/.test(childId)))
			) {
				reject(
					"invalid_params",
					"Usage: /pilo-subagent-stop <request-id> <run-id> [child-id]",
				);
				return;
			}
			const response = await requestStop(pi, requestId, runId, childId);
			if (!response) {
				reject("timeout", "pi-subagents did not respond to the stop request.");
				return;
			}
			if (response.success === true) {
				const data =
					response.data && typeof response.data === "object"
						? response.data
						: {};
				reply(ctx, requestId, true, {
					message:
						typeof data.message === "string"
							? data.message.slice(0, 512)
							: "Stop requested.",
				});
				return;
			}
			const error =
				response.error && typeof response.error === "object"
					? response.error
					: {};
			reject(
				typeof error.code === "string"
					? error.code.slice(0, 64)
					: "execution_failed",
				typeof error.message === "string"
					? error.message.slice(0, 1024)
					: "Stop failed.",
			);
		},
	});
}
