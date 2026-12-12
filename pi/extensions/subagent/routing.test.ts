import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
	type ConfigLoadResult,
	decideRouting,
	loadRoutingConfig,
	parseRoutingConfig,
	READ_ONLY_TOOLS,
	ROUTING_CONFIG_PATH,
	type RoutingInput,
} from "./routing.ts";

const CONFIG_TEXT = JSON.stringify({
	levels: {
		light: { model: "p/light", thinking: "medium" },
		normal: { model: "p/normal", thinking: "high" },
		strong: { model: "p/strong", thinking: "max" },
	},
	local: { model: null, baseUrl: "http://127.0.0.1:9931" },
});
const CONFIG: ConfigLoadResult = { ok: true, config: parseRoutingConfig(CONFIG_TEXT) };
const SESSION = { model: "s/session", thinking: "low" as const };

function input(overrides: Partial<RoutingInput> = {}): RoutingInput {
	return { call: {}, agent: {}, session: SESSION, config: CONFIG, configPath: "/x/routing.json", ...overrides };
}

function withTempFile(content: string | undefined, fn: (filePath: string) => void) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "routing-test-"));
	const filePath = path.join(dir, "routing.json");
	if (content !== undefined) fs.writeFileSync(filePath, content);
	try {
		fn(filePath);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

describe("decideRouting", () => {
	it("no level: session model and thinking, default tools", () => {
		const result = decideRouting(input());
		assert.deepEqual(result, {
			ok: true,
			model: "s/session",
			thinking: "low",
			tools: undefined,
			readOnly: false,
		});
	});

	for (const [level, model, thinking] of [
		["light", "p/light", "medium"],
		["normal", "p/normal", "high"],
		["strong", "p/strong", "max"],
	] as const) {
		it(`level ${level}: model and thinking from config`, () => {
			const result = decideRouting(input({ call: { level } }));
			assert.ok(result.ok);
			assert.equal(result.model, model);
			assert.equal(result.thinking, thinking);
			assert.equal(result.level, level);
		});
	}

	it("call model beats level, without thinking", () => {
		const result = decideRouting(input({ call: { model: "c/call", level: "strong" } }));
		assert.ok(result.ok);
		assert.equal(result.model, "c/call");
		assert.equal(result.thinking, undefined);
		assert.equal(result.level, undefined);
	});

	it("level beats agent model; agent model beats session", () => {
		const leveled = decideRouting(input({ call: { level: "normal" }, agent: { model: "a/agent" } }));
		assert.ok(leveled.ok);
		assert.equal(leveled.model, "p/normal");
		const agentOnly = decideRouting(input({ agent: { model: "a/agent" } }));
		assert.ok(agentOnly.ok);
		assert.equal(agentOnly.model, "a/agent");
		assert.equal(agentOnly.thinking, undefined);
	});

	it("agent tools pass through when not read-only", () => {
		const result = decideRouting(input({ agent: { tools: ["read", "bash"] } }));
		assert.ok(result.ok);
		assert.deepEqual(result.tools, ["read", "bash"]);
	});

	for (const call of [{}, { level: "light" as const }, { level: "strong" as const }, { model: "c/call" }]) {
		it(`readOnly gives read-only tools (${JSON.stringify(call)})`, () => {
			const result = decideRouting(input({ call: { ...call, readOnly: true } }));
			assert.ok(result.ok);
			assert.deepEqual(result.tools, READ_ONLY_TOOLS);
			assert.equal(result.readOnly, true);
		});
	}

	it("readOnly intersects with agent tools", () => {
		const result = decideRouting(
			input({ call: { readOnly: true, level: "normal" }, agent: { tools: ["read", "bash", "grep", "edit"] } }),
		);
		assert.ok(result.ok);
		assert.deepEqual(result.tools, ["read", "grep"]);
	});

	it("readOnly with no read-only agent tools fails", () => {
		const result = decideRouting(input({ call: { readOnly: true }, agent: { tools: ["bash", "edit"] } }));
		assert.equal(result.ok, false);
	});

	it("invalid config: level fails naming the file, no level still works", () => {
		const config: ConfigLoadResult = { ok: false, error: "Routing config /x/routing.json: invalid JSON" };
		const leveled = decideRouting(input({ call: { level: "light" }, config }));
		assert.equal(leveled.ok, false);
		assert.ok(!leveled.ok && leveled.error.includes("/x/routing.json"));
		const plain = decideRouting(input({ config }));
		assert.ok(plain.ok);
		assert.equal(plain.model, "s/session");
	});

	it("missing level in config fails naming the file", () => {
		const config: ConfigLoadResult = {
			ok: true,
			config: parseRoutingConfig(JSON.stringify({ levels: { normal: { model: "p/n", thinking: "high" } } })),
		};
		const result = decideRouting(input({ call: { level: "strong" }, config }));
		assert.equal(result.ok, false);
		assert.ok(!result.ok && result.error.includes("/x/routing.json") && result.error.includes("strong"));
		const ok = decideRouting(input({ call: { level: "normal" }, config }));
		assert.ok(ok.ok);
	});
});

describe("loadRoutingConfig", () => {
	it("loads a valid file", () => {
		withTempFile(CONFIG_TEXT, (filePath) => {
			const result = loadRoutingConfig(filePath);
			assert.ok(result.ok);
			assert.equal(result.config.levels.light?.model, "p/light");
			assert.deepEqual(result.config.local, { model: null, baseUrl: "http://127.0.0.1:9931" });
		});
	});

	it("missing file: error names the file; level fails, no level works", () => {
		withTempFile(undefined, (filePath) => {
			const config = loadRoutingConfig(filePath);
			assert.equal(config.ok, false);
			assert.ok(!config.ok && config.error.includes(filePath));
			const leveled = decideRouting(input({ call: { level: "normal" }, config, configPath: filePath }));
			assert.ok(!leveled.ok && leveled.error.includes(filePath));
			assert.ok(decideRouting(input({ config, configPath: filePath })).ok);
		});
	});

	for (const [name, text] of [
		["bad JSON", "{"],
		["no levels", "{}"],
		["unknown level", JSON.stringify({ levels: { huge: { model: "m", thinking: "high" } } })],
		["bad thinking", JSON.stringify({ levels: { light: { model: "m", thinking: "lots" } } })],
		["empty model", JSON.stringify({ levels: { light: { model: "", thinking: "high" } } })],
		["bad local", JSON.stringify({ levels: {}, local: { model: 3, baseUrl: "x" } })],
		["local without baseUrl", JSON.stringify({ levels: {}, local: { model: null } })],
	] as const) {
		it(`invalid file (${name}): error names the file`, () => {
			withTempFile(text, (filePath) => {
				const config = loadRoutingConfig(filePath);
				assert.ok(!config.ok && config.error.includes(filePath));
				assert.equal(decideRouting(input({ call: { level: "light" }, config })).ok, false);
				assert.ok(decideRouting(input({ config })).ok);
			});
		});
	}

	it("shipped routing.json is valid and has every level", () => {
		const result = loadRoutingConfig(ROUTING_CONFIG_PATH);
		assert.ok(result.ok, result.ok ? "" : result.error);
		for (const level of ["light", "normal", "strong"] as const) assert.ok(result.config.levels[level]);
	});
});
