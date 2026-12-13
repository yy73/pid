import assert from "node:assert/strict";
import test from "node:test";

import {
	getPiModelThinkingLevels,
	getPiQuickCycleModels,
	getPiQuickCycleThinkingLevel,
	getProjectScopeDefaultModel,
	getProjectScopeDraft,
} from "../../shared/pi-model-selection.ts";
import type { PiModel } from "../../shared/api/pi-runtime-types.ts";
import type { ProjectModelScope } from "../../shared/project-model-scope.ts";

function model(id: string, overrides: Partial<PiModel> = {}): PiModel {
	return {
		id,
		name: id,
		provider: "test",
		reasoning: true,
		...overrides,
	};
}

test("Pi quick cycle prefers scoped models in scope order", () => {
	const models = [
		model("outside", { scopeOrder: null }),
		model("second", { scopeOrder: 1 }),
		model("first", { scopeOrder: 0 }),
	];

	assert.deepEqual(
		getPiQuickCycleModels(models).map((item) => item.id),
		["first", "second"],
	);
});

test("Pi quick cycle falls back to all models when no scope is configured", () => {
	const models = [
		model("one", { scopeOrder: null }),
		model("two", { scopeOrder: null }),
	];

	assert.deepEqual(
		getPiQuickCycleModels(models).map((item) => item.id),
		["one", "two"],
	);
});

test("Pi quick cycle uses the scoped thinking level when available", () => {
	const scoped = model("scoped", {
		scopeOrder: 0,
		scopeThinkingLevel: "high",
		defaultThinkingLevel: "low",
	});
	const regular = model("regular", {
		scopeOrder: null,
		defaultThinkingLevel: "medium",
	});

	assert.equal(getPiQuickCycleThinkingLevel(scoped), "high");
	assert.equal(getPiQuickCycleThinkingLevel(regular), "medium");
});

test("an explicitly marked Scope model supplies the new-chat default and thinking override", () => {
	const models = [
		model("pi-default", { scopeOrder: 0 }),
		model("first", { defaultThinkingLevel: "low" }),
		model("first", { provider: "other" }),
	];
	const scope: ProjectModelScope = {
		projectId: "project",
		models: [
			{
				provider: "test",
				modelId: "first",
				thinkingLevel: "high",
				isDefault: true,
			},
			{ provider: "test", modelId: "pi-default", thinkingLevel: "low" },
		],
		updatedAtMs: 1,
	};
	const selected = getProjectScopeDefaultModel(models, scope);
	assert.equal(selected?.provider, "test");
	assert.equal(selected?.id, "first");
	assert.equal(selected?.scopeOrder, 0);
	assert.ok(selected);
	assert.equal(getPiQuickCycleThinkingLevel(selected), "high");
	assert.equal(models[1].scopeThinkingLevel, undefined);
});

test("a Scope default without a thinking override uses the model profile", () => {
	const selected = getProjectScopeDefaultModel(
		[model("first", { defaultThinkingLevel: "medium" })],
		{
			projectId: "project",
			models: [
				{
					provider: "test",
					modelId: "first",
					thinkingLevel: null,
					isDefault: true,
				},
			],
			updatedAtMs: 1,
		},
	);
	assert.ok(selected);
	assert.equal(getPiQuickCycleThinkingLevel(selected), "medium");
});

test("absent, inherited and empty project Scopes leave the default to Pi", () => {
	const models = [model("pi-default", { scopeOrder: 0 })];
	for (const scope of [
		null,
		{ projectId: "project", models: null, updatedAtMs: 1 },
		{ projectId: "project", models: [], updatedAtMs: 1 },
	]) {
		assert.equal(getProjectScopeDefaultModel(models, scope), null);
	}
});

test("an unavailable marked Scope default does not silently select another member", () => {
	assert.equal(
		getProjectScopeDefaultModel([model("available")], {
			projectId: "project",
			models: [
				{
					provider: "other",
					modelId: "available",
					thinkingLevel: "high",
					isDefault: true,
				},
				{ provider: "test", modelId: "available", thinkingLevel: "low" },
			],
			updatedAtMs: 1,
		}),
		null,
	);
});

test("a marked non-first model wins over Scope order and matches the provider", () => {
	const selected = getProjectScopeDefaultModel(
		[model("first"), model("chosen"), model("chosen", { provider: "other" })],
		{
			projectId: "project",
			models: [
				{ provider: "test", modelId: "first", thinkingLevel: "low" },
				{
					provider: "other",
					modelId: "chosen",
					thinkingLevel: "high",
					isDefault: true,
				},
			],
			updatedAtMs: 1,
		},
	);
	assert.ok(selected);
	assert.equal(selected.id, "chosen");
	assert.equal(selected.provider, "other");
	assert.equal(selected.scopeOrder, 1);
	assert.equal(getPiQuickCycleThinkingLevel(selected), "high");
});

test("legacy and explicitly unmarked Scope members leave the default to Pi", () => {
	for (const isDefault of [undefined, false]) {
		assert.equal(
			getProjectScopeDefaultModel([model("available")], {
				projectId: "project",
				models: [
					{
						provider: "test",
						modelId: "available",
						thinkingLevel: "high",
						...(isDefault === undefined ? {} : { isDefault }),
					},
				],
				updatedAtMs: 1,
			}),
			null,
		);
	}
});

test("Scope editor drafts preserve explicit defaults without marking inherited models", () => {
	const models = [model("first", { scopeOrder: 0 })];
	const scope: ProjectModelScope = {
		projectId: "project",
		models: [
			{ provider: "test", modelId: "first", thinkingLevel: null },
			{
				provider: "test",
				modelId: "chosen",
				thinkingLevel: "high",
				isDefault: true,
			},
		],
		updatedAtMs: 1,
	};
	const draft = getProjectScopeDraft(models, scope);
	assert.deepEqual(
		draft.map((entry) => entry.isDefault),
		[false, true],
	);
	draft[1].isDefault = false;
	assert.equal(scope.models?.[1].isDefault, true);
	assert.equal(scope.models?.[0].isDefault, undefined);
	assert.deepEqual(
		getProjectScopeDraft(models, { ...scope, models: null }).map(
			(entry) => entry.isDefault,
		),
		[false],
	);
	assert.deepEqual(getProjectScopeDraft(models, { ...scope, models: [] }), []);
});

test("thinking levels expose only the selected model profile", () => {
	const restricted = model("restricted", {
		thinkingLevels: ["off", "low", "high"],
	});

	assert.deepEqual(getPiModelThinkingLevels(restricted), [
		"off",
		"low",
		"high",
	]);
	assert.deepEqual(getPiModelThinkingLevels(model("unknown")), []);
});

test("thinking levels fall back to a session model's thinkingLevelMap", () => {
	// A routed session model has the Pi map but no catalog profile.
	const routed = model("auto/routed", {
		thinkingLevelMap: {
			off: null,
			minimal: null,
			low: "low",
			medium: null,
			high: "high",
			xhigh: null,
			max: "max",
		},
	});
	assert.deepEqual(getPiModelThinkingLevels(routed), ["low", "high", "max"]);

	// xhigh and max stay out unless the map names them.
	assert.deepEqual(
		getPiModelThinkingLevels(
			model("mapped", { thinkingLevelMap: { low: "low" } }),
		),
		["off", "minimal", "low", "medium", "high"],
	);

	// A model without reasoning offers only off when its map is known.
	assert.deepEqual(
		getPiModelThinkingLevels(
			model("plain", { reasoning: false, thinkingLevelMap: { off: null } }),
		),
		["off"],
	);

	// A catalog profile stays authoritative over the map.
	assert.deepEqual(
		getPiModelThinkingLevels(
			model("profiled", {
				thinkingLevels: ["high"],
				thinkingLevelMap: { low: "low", high: "high" },
			}),
		),
		["high"],
	);
});
