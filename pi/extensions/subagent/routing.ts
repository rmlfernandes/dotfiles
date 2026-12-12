/**
 * Model routing for subagent calls.
 *
 * Turns what a call asks for (`model`, `level`, `readOnly`) into the model,
 * thinking level and tool set a subagent runs with, using `routing.json`.
 *
 * Pure decision logic: imports only `node:` builtins so `node --test` can run it.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export const LEVELS = ["light", "normal", "strong"] as const;
export type Level = (typeof LEVELS)[number];

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type Thinking = (typeof THINKING_LEVELS)[number];

/** Tools that cannot change files (`bash` can, so it is excluded). */
export const READ_ONLY_TOOLS: readonly string[] = ["read", "grep", "find", "ls"];

/** `routing.json`, next to this file. */
export const ROUTING_CONFIG_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "routing.json");

export interface LevelConfig {
	model: string;
	thinking: Thinking;
}

export interface LocalConfig {
	model: string | null;
	baseUrl: string;
}

export interface RoutingConfig {
	levels: Partial<Record<Level, LevelConfig>>;
	local?: LocalConfig;
}

export type ConfigLoadResult = { ok: true; config: RoutingConfig } | { ok: false; error: string };

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse and validate the config text. Throws an Error describing the first problem. */
export function parseRoutingConfig(text: string): RoutingConfig {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		throw new Error(`invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!isObject(raw)) throw new Error("top level must be an object");
	if (!isObject(raw.levels)) throw new Error('"levels" must be an object');

	const levels: Partial<Record<Level, LevelConfig>> = {};
	for (const [name, value] of Object.entries(raw.levels)) {
		if (!(LEVELS as readonly string[]).includes(name)) {
			throw new Error(`unknown level "${name}" (expected ${LEVELS.join(", ")})`);
		}
		if (!isObject(value)) throw new Error(`levels.${name} must be an object`);
		if (typeof value.model !== "string" || !value.model.trim()) {
			throw new Error(`levels.${name}.model must be a non-empty string`);
		}
		if (typeof value.thinking !== "string" || !(THINKING_LEVELS as readonly string[]).includes(value.thinking)) {
			throw new Error(`levels.${name}.thinking must be one of ${THINKING_LEVELS.join(", ")}`);
		}
		levels[name as Level] = { model: value.model.trim(), thinking: value.thinking as Thinking };
	}

	const config: RoutingConfig = { levels };
	if (raw.local !== undefined) {
		const local = raw.local;
		if (!isObject(local)) throw new Error('"local" must be an object');
		if (local.model !== null && (typeof local.model !== "string" || !local.model.trim())) {
			throw new Error("local.model must be a non-empty string or null");
		}
		if (typeof local.baseUrl !== "string" || !local.baseUrl.trim()) {
			throw new Error("local.baseUrl must be a non-empty string");
		}
		config.local = { model: local.model === null ? null : local.model.trim(), baseUrl: local.baseUrl.trim() };
	}
	return config;
}

/** Read and validate the config file. Never throws; errors name the file. */
export function loadRoutingConfig(filePath: string = ROUTING_CONFIG_PATH): ConfigLoadResult {
	let text: string;
	try {
		text = fs.readFileSync(filePath, "utf-8");
	} catch (error) {
		const reason = (error as NodeJS.ErrnoException)?.code === "ENOENT" ? "file not found" : String(error);
		return { ok: false, error: `Routing config ${filePath}: ${reason}` };
	}
	try {
		return { ok: true, config: parseRoutingConfig(text) };
	} catch (error) {
		return { ok: false, error: `Routing config ${filePath}: ${error instanceof Error ? error.message : String(error)}` };
	}
}

export interface RoutingCall {
	model?: string;
	level?: Level;
	readOnly?: boolean;
}

export interface RoutingInput {
	call: RoutingCall;
	agent: { model?: string; tools?: string[] };
	session: { model?: string; thinking?: Thinking };
	/** Result of `loadRoutingConfig`; only needed when the call uses `level`. */
	config: ConfigLoadResult;
	/** Shown in errors; defaults to `ROUTING_CONFIG_PATH`. */
	configPath?: string;
}

export interface RoutingDecision {
	ok: true;
	model?: string;
	thinking?: Thinking;
	/** Tool allowlist for `--tools`; undefined means the default tool set. */
	tools?: string[];
	/** Level that chose the model; undefined when the level did not apply. */
	level?: Level;
	readOnly: boolean;
}

export type RoutingResult = RoutingDecision | { ok: false; error: string };

/**
 * Model and thinking for a level.
 *
 * Every level goes through here. Extension point for the local model
 * (task-2): the light level may pick `config.local` when the call is
 * read-only and the local server is up.
 */
export function resolveLevelModel(
	level: Level,
	config: RoutingConfig,
	_call: RoutingCall,
): { model: string; thinking: Thinking } | undefined {
	const entry = config.levels[level];
	if (!entry) return undefined;
	return { model: entry.model, thinking: entry.thinking };
}

function resolveTools(readOnly: boolean, agentTools: string[] | undefined): string[] | undefined {
	const declared = agentTools && agentTools.length > 0 ? agentTools : undefined;
	if (!readOnly) return declared;
	if (!declared) return [...READ_ONLY_TOOLS];
	return declared.filter((tool) => READ_ONLY_TOOLS.includes(tool));
}

/**
 * Decide model, thinking and tools for one subagent call.
 * Model: call `model` > call `level` > agent `model:` > session model.
 * Thinking comes from the level config, or the session for the session model.
 */
export function decideRouting(input: RoutingInput): RoutingResult {
	const { call, agent, session } = input;
	const readOnly = call.readOnly === true;
	const tools = resolveTools(readOnly, agent.tools);
	if (tools && tools.length === 0) {
		return {
			ok: false,
			error: `readOnly: the agent's tools (${agent.tools?.join(", ")}) include none of ${READ_ONLY_TOOLS.join(", ")}`,
		};
	}

	const callModel = call.model?.trim() || undefined;
	if (callModel) return { ok: true, model: callModel, tools, readOnly };

	if (call.level) {
		const configPath = input.configPath ?? ROUTING_CONFIG_PATH;
		if (!(LEVELS as readonly string[]).includes(call.level)) {
			return { ok: false, error: `Unknown level "${call.level}" (expected ${LEVELS.join(", ")})` };
		}
		if (!input.config.ok) {
			return { ok: false, error: `Cannot use level "${call.level}": ${input.config.error}` };
		}
		const chosen = resolveLevelModel(call.level, input.config.config, call);
		if (!chosen) {
			return {
				ok: false,
				error: `Cannot use level "${call.level}": routing config ${configPath} has no levels.${call.level}`,
			};
		}
		return { ok: true, model: chosen.model, thinking: chosen.thinking, tools, level: call.level, readOnly };
	}

	const agentModel = agent.model?.trim() || undefined;
	if (agentModel) return { ok: true, model: agentModel, tools, readOnly };

	return { ok: true, model: session.model, thinking: session.thinking, tools, readOnly };
}
