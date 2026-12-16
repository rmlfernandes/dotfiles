/**
 * Subagent Tool - Delegate tasks to specialized agents
 *
 * Spawns a separate `pi` process for each subagent invocation,
 * giving it an isolated context window.
 *
 * Supports three modes:
 *   - Single: { agent: "name", task: "..." }
 *   - Parallel: { tasks: [{ agent: "name", task: "..." }, ...] }
 *   - Chain: { chain: [{ agent: "name", task: "... {previous} ..." }, ...] }
 *
 * Uses JSON mode to capture structured output from subagents.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import type { AgentToolResult, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import { StringEnum } from "@earendil-works/pi-ai";
import {
	CONFIG_DIR_NAME,
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type ExtensionAPI,
	formatReadLineRange,
	getAgentDir,
	getMarkdownTheme,
	type JsonAgentSessionEvent,
	truncateHead,
	withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { type AgentConfig, type AgentScope, discoverAgents } from "./agents.ts";
import { checkLocalHealth, memoizeHealthCheck, shouldRetryLocal } from "./local.ts";
import {
	type ConfigLoadResult,
	decideRouting,
	LEVELS,
	type Level,
	loadRoutingConfig,
	type RoutingInput,
	wantsLocal,
} from "./routing.ts";
import { appendUsageLog, buildUsageLogEntry } from "./usage-log.ts";

const MAX_PARALLEL_TASKS = 8;
const MAX_CONCURRENCY = 4;
const COLLAPSED_ITEM_COUNT = 10;
const PER_TASK_OUTPUT_CAP = 50 * 1024;
const TRUNCATION_NOTICE_RESERVE = 256;

function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1000000).toFixed(1)}M`;
}

function formatUsageStats(
	usage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		cost: number;
		contextTokens?: number;
		turns?: number;
	},
	model?: string,
	route?: string,
): string {
	const parts: string[] = [];
	if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? "s" : ""}`);
	if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
	if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
	if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
	if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
	if (usage.cost) parts.push(`$${usage.cost.toFixed(4)}`);
	if (usage.contextTokens && usage.contextTokens > 0) {
		parts.push(`ctx:${formatTokens(usage.contextTokens)}`);
	}
	if (model) parts.push(route ? `${model} (${route})` : model);
	else if (route) parts.push(`(${route})`);
	return parts.join(" ");
}

/** Level plus where it ran, for the result line: `light`, `light, local`, `light, local → fallback`. */
function formatRoute(result: { level?: string; local?: boolean; fellBack?: boolean }): string | undefined {
	const parts: string[] = [];
	if (result.level) parts.push(result.level);
	if (result.fellBack) parts.push("local → fallback");
	else if (result.local) parts.push("local");
	return parts.length > 0 ? parts.join(", ") : undefined;
}

function formatToolCall(
	toolName: string,
	args: Record<string, unknown>,
	themeFg: (color: any, text: string) => string,
): string {
	const shortenPath = (p: string) => {
		const home = os.homedir();
		return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
	};

	switch (toolName) {
		case "bash": {
			const command = (args.command as string) || "...";
			const preview = command.length > 60 ? `${command.slice(0, 60)}...` : command;
			return themeFg("muted", "$ ") + themeFg("toolOutput", preview);
		}
		case "read": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const lineRange = formatReadLineRange(args.offset, args.limit);
			let text = themeFg("accent", filePath);
			if (lineRange) {
				text += themeFg("warning", lineRange);
			}
			return themeFg("muted", "read ") + text;
		}
		case "write": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const content = (args.content || "") as string;
			const lines = content.split("\n").length;
			let text = themeFg("muted", "write ") + themeFg("accent", filePath);
			if (lines > 1) text += themeFg("dim", ` (${lines} lines)`);
			return text;
		}
		case "edit": {
			const rawPath = (args.file_path || args.path || "...") as string;
			return themeFg("muted", "edit ") + themeFg("accent", shortenPath(rawPath));
		}
		case "ls": {
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "ls ") + themeFg("accent", shortenPath(rawPath));
		}
		case "find": {
			const pattern = (args.pattern || "*") as string;
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "find ") + themeFg("accent", pattern) + themeFg("dim", ` in ${shortenPath(rawPath)}`);
		}
		case "grep": {
			const pattern = (args.pattern || "") as string;
			const rawPath = (args.path || ".") as string;
			return (
				themeFg("muted", "grep ") +
				themeFg("accent", `/${pattern}/`) +
				themeFg("dim", ` in ${shortenPath(rawPath)}`)
			);
		}
		default: {
			const argsStr = JSON.stringify(args);
			const preview = argsStr.length > 50 ? `${argsStr.slice(0, 50)}...` : argsStr;
			return themeFg("accent", toolName) + themeFg("dim", ` ${preview}`);
		}
	}
}

interface UsageStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
	turns: number;
}

type ChildStatus = "pending" | "running" | "completed" | "failed" | "aborted";

interface SingleResult {
	agent: string;
	agentSource: "user" | "project" | "unknown";
	task: string;
	status: ChildStatus;
	exitCode: number | null;
	messages: Message[];
	stderr: string;
	usage: UsageStats;
	model?: string;
	/** Level requested by the call (set even when routing failed). */
	level?: Level;
	readOnly?: boolean;
	/** Id of the saved session; pass it as `resume` to continue this agent with its context. */
	sessionId?: string;
	/** True when the result ran on the local model (and did not fall back). */
	local?: boolean;
	/**
	 * True when local was wanted but the cloud light model ran instead: the local
	 * server was unhealthy, or the local run failed and was retried.
	 */
	fellBack?: boolean;
	/** Why local was not used: the local run failed and was retried, or the server was unhealthy. */
	localError?: string;
	stopReason?: string;
	errorMessage?: string;
	terminationSignal?: NodeJS.Signals;
	step?: number;
}

interface SubagentDetails {
	mode: "single" | "parallel" | "chain";
	results: SingleResult[];
	isError: boolean;
}

function getFinalOutput(messages: Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") return part.text;
			}
		}
	}
	return "";
}

function isFailedResult(result: SingleResult): boolean {
	return result.status === "failed" || result.status === "aborted";
}

function getFailureEvidence(result: SingleResult): string {
	const evidence: string[] = [];
	const seen = new Set<string>();
	const add = (label: string, value: string | undefined) => {
		const text = value?.trim();
		if (!text || seen.has(text)) return;
		seen.add(text);
		evidence.push(`${label}: ${text}`);
	};

	add("Error", result.errorMessage);
	add("Signal", result.terminationSignal);
	add("stderr", result.stderr);
	add("Assistant output", getFinalOutput(result.messages));
	return evidence.join("\n\n") || "(no output)";
}

function getFailureSummary(result: SingleResult): string {
	return (
		result.errorMessage?.trim() ||
		(result.terminationSignal ? `Terminated by signal ${result.terminationSignal}` : "") ||
		result.stderr.trim() ||
		getFinalOutput(result.messages) ||
		"(no output)"
	);
}

function getResultOutput(result: SingleResult): string {
	return isFailedResult(result) ? getFailureEvidence(result) : getFinalOutput(result.messages) || "(no output)";
}

function truncateParallelOutput(output: string): string {
	const byteLength = Buffer.byteLength(output, "utf8");
	if (byteLength <= PER_TASK_OUTPUT_CAP) return output;

	let truncated = output.slice(0, PER_TASK_OUTPUT_CAP);
	while (Buffer.byteLength(truncated, "utf8") > PER_TASK_OUTPUT_CAP) {
		truncated = truncated.slice(0, -1);
	}
	return `${truncated}\n\n[Output truncated: ${byteLength - Buffer.byteLength(truncated, "utf8")} bytes omitted. Full output preserved in tool details.]`;
}

function truncateModelOutput(output: string): string {
	const initial = truncateHead(output);
	if (!initial.truncated) return output;

	const body = truncateHead(output, {
		maxLines: DEFAULT_MAX_LINES - 2,
		maxBytes: DEFAULT_MAX_BYTES - TRUNCATION_NOTICE_RESERVE,
	});
	const omittedBytes = initial.totalBytes - body.outputBytes;
	const notice = `[Output truncated: ${omittedBytes} bytes omitted. Full output preserved in tool details.]`;
	return body.content ? `${body.content}\n\n${notice}` : notice;
}

type DisplayItem = { type: "text"; text: string } | { type: "toolCall"; name: string; args: Record<string, any> };

function getDisplayItems(messages: Message[]): DisplayItem[] {
	const items: DisplayItem[] = [];
	for (const msg of messages) {
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") items.push({ type: "text", text: part.text });
				else if (part.type === "toolCall") items.push({ type: "toolCall", name: part.name, args: part.arguments });
			}
		}
	}
	return items;
}

async function mapWithConcurrencyLimit<TIn, TOut>(
	items: TIn[],
	concurrency: number,
	fn: (item: TIn, index: number) => Promise<TOut>,
): Promise<TOut[]> {
	if (items.length === 0) return [];
	const limit = Math.max(1, Math.min(concurrency, items.length));
	const results: TOut[] = new Array(items.length);
	let nextIndex = 0;
	const workers = new Array(limit).fill(null).map(async () => {
		while (true) {
			const current = nextIndex++;
			if (current >= items.length) return;
			results[current] = await fn(items[current], current);
		}
	});
	await Promise.all(workers);
	return results;
}

async function writePromptToTempFile(agentName: string, prompt: string): Promise<{ dir: string; filePath: string }> {
	const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
	const safeName = agentName.replace(/[^\w.-]+/g, "_");
	const filePath = path.join(tmpDir, `prompt-${safeName}.md`);
	await withFileMutationQueue(filePath, async () => {
		await fs.promises.writeFile(filePath, prompt, { encoding: "utf-8", mode: 0o600 });
	});
	return { dir: tmpDir, filePath };
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	// Bun-compiled binaries report their embedded entry as argv[1]: "/$bunfs/root/..." on
	// POSIX and "B:/~BUN/root/..." on Windows. fs.existsSync() resolves these inside Bun.
	const isBunVirtualScript =
		currentScript !== undefined &&
		(currentScript.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript));
	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}

	const execName = path.basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) {
		return { command: process.execPath, args };
	}

	return { command: "pi", args };
}

type OnUpdateCallback = (partial: AgentToolResult<SubagentDetails>) => void;

interface DispatchDefaults {
	model?: string;
	thinkingLevel?: ThinkingLevel;
	/** `routing.json`, read once per tool call. */
	routingConfig: ConfigLoadResult;
	/** Health check of `local.baseUrl`, memoized per tool call. */
	checkLocal: () => Promise<boolean>;
}

/** What a call asks for; turned into model, thinking and tools by `routing.ts`. */
interface CallRouting {
	model?: string;
	level?: Level;
	readOnly?: boolean;
	/** Id of an earlier subagent run to continue (see `SingleResult.sessionId`). */
	resume?: string;
}

/** Saved next to a subagent's session so a resumed call can reuse its agent, level and cwd. */
interface SessionMeta {
	agent: string;
	level?: Level;
	readOnly?: boolean;
	cwd: string;
}

const SESSION_ID_PATTERN = /^[a-f0-9]{8}$/;

function subagentSessionDir(): string {
	return path.join(getAgentDir(), "subagent-sessions");
}

function readSessionMeta(id: string): SessionMeta | undefined {
	if (!SESSION_ID_PATTERN.test(id)) return undefined;
	try {
		return JSON.parse(fs.readFileSync(path.join(subagentSessionDir(), `${id}.meta.json`), "utf8")) as SessionMeta;
	} catch {
		return undefined;
	}
}

/** Delete subagent sessions older than a week, so resumable sessions don't pile up. Best effort. */
function pruneOldSessions(): void {
	try {
		const dir = subagentSessionDir();
		const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
		for (const name of fs.readdirSync(dir)) {
			const file = path.join(dir, name);
			if (fs.statSync(file).mtimeMs < cutoff) fs.unlinkSync(file);
		}
	} catch {
		/* no sessions yet, or a file vanished */
	}
}

function writeSessionMeta(id: string, meta: SessionMeta): void {
	try {
		fs.mkdirSync(subagentSessionDir(), { recursive: true });
		fs.writeFileSync(path.join(subagentSessionDir(), `${id}.meta.json`), JSON.stringify(meta));
	} catch {
		/* a missing sidecar only means the call must repeat level and cwd on resume */
	}
}

/** What the model sees after a result: how to continue the agent, and what the run cost. */
function resultFooter(result: SingleResult): string {
	if (!result.sessionId) return "";
	const cost = result.usage.cost > 0 ? `, $${result.usage.cost.toFixed(result.usage.cost < 0.1 ? 3 : 2)}` : "";
	return `\n\n[agent ${result.sessionId}: ${result.usage.turns} turns${cost}. To continue it with its context, call again with resume: "${result.sessionId}"]`;
}

interface ProcessOutcome {
	code: number | null;
	signal: NodeJS.Signals | null;
	spawnError?: Error;
	wasAborted?: boolean;
}

interface ResolvedAgent {
	agent?: AgentConfig;
	available: AgentConfig[];
	cwd: string;
	/** True when the call set a cwd itself (a resumed call otherwise keeps the original one). */
	cwdGiven?: boolean;
	/** Per-call routing: `model` > `level` > agent file's `model:` > session model. */
	routing: CallRouting;
}

function resolveAgent(
	defaultCwd: string,
	scope: AgentScope,
	name: string,
	cwd: string | undefined,
	routing: CallRouting,
): ResolvedAgent {
	const effectiveCwd = path.resolve(defaultCwd, cwd ?? ".");
	const discovery = discoverAgents(effectiveCwd, scope);
	return {
		agent: discovery.agents.find((candidate) => candidate.name === name),
		available: discovery.agents,
		cwd: effectiveCwd,
		cwdGiven: cwd !== undefined,
		routing: { ...routing, model: routing.model?.trim() || undefined },
	};
}

/**
 * Called once for every finished subagent result (single, parallel and chain).
 * Appends a line to the usage log (`subagent-usage.jsonl` in the agent dir) in the
 * background; never throws or delays the result.
 */
function onResultFinished(result: SingleResult, startedAt: number, cwd: string): void {
	try {
		void appendUsageLog(getAgentDir(), buildUsageLogEntry(result, startedAt, Date.now(), cwd));
	} catch {
		// The log must never break a tool call.
	}
}

function createUnstartedResult(
	agent: string,
	task: string,
	step: number | undefined,
	status: "aborted" | "failed",
	errorMessage?: string,
): SingleResult {
	return {
		agent,
		agentSource: "unknown",
		task,
		status,
		exitCode: null,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		errorMessage,
		step,
	};
}

/**
 * Spawn one `pi` subagent process and stream its messages into `currentResult`.
 * Kept separate so a run can be repeated with another model (local fallback, task-2).
 */
function spawnPiProcess(
	args: string[],
	cwd: string,
	signal: AbortSignal | undefined,
	currentResult: SingleResult,
	emitUpdate: () => void,
): Promise<ProcessOutcome> {
	let wasAborted = false;
	return new Promise<ProcessOutcome>((resolve) => {
		const invocation = getPiInvocation(args);
		let settled = false;
		let exited = false;
		let closed = false;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		let buffer = "";

		const processLine = (line: string) => {
			if (!line.trim()) return;
			let event: JsonAgentSessionEvent;
			try {
				event = JSON.parse(line) as JsonAgentSessionEvent;
			} catch {
				return;
			}
			if (event.type !== "message_end") return;
			const eventMessage = event.message;
			if (
				eventMessage.role !== "user" &&
				eventMessage.role !== "assistant" &&
				eventMessage.role !== "toolResult"
			) {
				return;
			}
			const message = eventMessage as Message;
			currentResult.messages.push(message);
			if (message.role === "assistant") {
				currentResult.usage.turns++;
				currentResult.usage.input += message.usage.input;
				currentResult.usage.output += message.usage.output;
				currentResult.usage.cacheRead += message.usage.cacheRead;
				currentResult.usage.cacheWrite += message.usage.cacheWrite;
				currentResult.usage.cost += message.usage.cost.total;
				currentResult.usage.contextTokens = message.usage.totalTokens;
				if (!currentResult.model) currentResult.model = message.model;
				currentResult.stopReason = message.stopReason;
				currentResult.errorMessage = message.errorMessage;
			}
			emitUpdate();
		};

		let proc: ReturnType<typeof spawn>;
		const finish = (result: ProcessOutcome) => {
			if (settled) return;
			settled = true;
			closed = true;
			if (killTimer) clearTimeout(killTimer);
			if (signal) signal.removeEventListener("abort", abortProcess);
			resolve({ ...result, wasAborted });
		};
		const abortProcess = () => {
			if (closed || exited || proc.exitCode !== null || proc.signalCode !== null) return;
			if (!proc.kill("SIGTERM")) return;
			wasAborted = true;
			killTimer = setTimeout(() => {
				if (!closed && !exited) proc.kill("SIGKILL");
			}, 5000);
		};

		try {
			proc = spawn(invocation.command, invocation.args, {
				cwd,
				shell: false,
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch (error) {
			finish({
				code: null,
				signal: null,
				spawnError: error instanceof Error ? error : new Error(String(error)),
			});
			return;
		}

		proc.stdout?.on("data", (data) => {
			// Split only the new text, so a long line arriving in many chunks is not rescanned per chunk.
			const lines = data.toString().split("\n");
			lines[0] = buffer + lines[0];
			buffer = lines.pop() || "";
			for (const line of lines) processLine(line);
		});
		proc.stderr?.on("data", (data) => {
			currentResult.stderr += data.toString();
		});
		proc.on("exit", () => {
			exited = true;
		});
		proc.on("close", (code, terminationSignal) => {
			if (buffer.trim()) processLine(buffer);
			finish({ code, signal: terminationSignal });
		});
		proc.on("error", (error) => {
			finish({ code: null, signal: null, spawnError: error });
		});

		if (signal) {
			if (signal.aborted) abortProcess();
			else signal.addEventListener("abort", abortProcess, { once: true });
		}
	});
}

async function runSingleAgent(
	dispatchDefaults: DispatchDefaults,
	resolvedAgent: ResolvedAgent,
	agentName: string,
	task: string,
	step: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: OnUpdateCallback | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
): Promise<SingleResult> {
	const startedAt = Date.now();
	const result = await runSingleAgentUnlogged(
		dispatchDefaults,
		resolvedAgent,
		agentName,
		task,
		step,
		signal,
		onUpdate,
		makeDetails,
	);
	// Unstarted results (pre-start abort, unknown agent) carry no routing; log what was requested.
	result.level ??= resolvedAgent.routing.level;
	result.readOnly ??= resolvedAgent.routing.readOnly === true;
	onResultFinished(result, startedAt, resolvedAgent.cwd);
	return result;
}

function unknownAgentError(agentName: string, available: AgentConfig[]): string {
	const names = available.map((candidate) => `"${candidate.name}"`).join(", ") || "none";
	return `Unknown agent: "${agentName}". Available agents: ${names}.`;
}

/** Build the `decideRouting` input; shared by the pre-check and the real run so they can't drift. */
function routingInput(
	dispatchDefaults: DispatchDefaults,
	resolvedAgent: ResolvedAgent,
	agent: AgentConfig,
	localHealthy?: boolean,
): RoutingInput {
	return {
		call: resolvedAgent.routing,
		agent: { model: agent.model, tools: agent.tools },
		session: { model: dispatchDefaults.model, thinking: dispatchDefaults.thinkingLevel },
		config: dispatchDefaults.routingConfig,
		localHealthy,
	};
}

/**
 * Check every resolved step or task before any starts, so an unknown agent or a bad
 * `level` or `readOnly` fails the whole call up front. Returns the first error.
 * `names` are the requested agent names, in the same order as `resolved`. The health
 * check is not needed here: an unhealthy local server only changes the model, never fails.
 */
function preflightRouting(
	dispatchDefaults: DispatchDefaults,
	resolved: ResolvedAgent[],
	names: string[],
	label: (index: number) => string,
): string | undefined {
	for (let i = 0; i < resolved.length; i++) {
		const agent = resolved[i].agent;
		if (!agent) return `${label(i)}: ${unknownAgentError(names[i], resolved[i].available)}`;
		const routing = decideRouting(routingInput(dispatchDefaults, resolved[i], agent));
		if (!routing.ok) return `${label(i)} (${agent.name}): ${routing.error}`;
	}
	return undefined;
}

async function runSingleAgentUnlogged(
	dispatchDefaults: DispatchDefaults,
	resolvedAgent: ResolvedAgent,
	agentName: string,
	task: string,
	step: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: OnUpdateCallback | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
): Promise<SingleResult> {
	if (signal?.aborted) {
		return createUnstartedResult(agentName, task, step, "aborted", "Subagent was aborted before starting");
	}

	const agent = resolvedAgent.agent;
	if (!agent) {
		return createUnstartedResult(
			agentName,
			task,
			step,
			"failed",
			unknownAgentError(agentName, resolvedAgent.available),
		);
	}

	// A resumed call continues an earlier run: same agent, and its level, tools and cwd unless the call says otherwise.
	const resumeId = resolvedAgent.routing.resume;
	if (resumeId) {
		const meta = readSessionMeta(resumeId);
		if (!meta) {
			return createUnstartedResult(agentName, task, step, "failed", `Unknown agent id for resume: "${resumeId}".`);
		}
		if (meta.agent !== agentName) {
			return createUnstartedResult(
				agentName,
				task,
				step,
				"failed",
				`Agent id "${resumeId}" belongs to "${meta.agent}", not "${agentName}".`,
			);
		}
		const call = resolvedAgent.routing;
		const explicitLevel = call.model !== undefined || call.level !== undefined;
		resolvedAgent = {
			...resolvedAgent,
			cwd: resolvedAgent.cwdGiven ? resolvedAgent.cwd : meta.cwd,
			routing: {
				...call,
				level: explicitLevel ? call.level : meta.level,
				readOnly: call.readOnly ?? meta.readOnly,
			},
		};
	}
	const effectiveCwd = resolvedAgent.cwd;
	const sessionId = resumeId ?? randomBytes(4).toString("hex");

	const routingConfig = dispatchDefaults.routingConfig;
	// Only light + readOnly calls with `local.model` set pay for the health check.
	const localHealthy =
		!resolvedAgent.routing.model && routingConfig.ok && wantsLocal(resolvedAgent.routing, routingConfig.config)
			? await dispatchDefaults.checkLocal()
			: undefined;
	const routing = decideRouting(routingInput(dispatchDefaults, resolvedAgent, agent, localHealthy));
	if (!routing.ok) {
		const failed = createUnstartedResult(agentName, task, step, "failed", routing.error);
		failed.agentSource = agent.source;
		failed.level = resolvedAgent.routing.level;
		failed.readOnly = resolvedAgent.routing.readOnly === true;
		failed.fellBack = false;
		return failed;
	}
	const model = routing.model;

	let tmpPromptDir: string | null = null;
	let tmpPromptPath: string | null = null;
	const currentResult: SingleResult = {
		agent: agentName,
		agentSource: agent.source,
		task,
		status: "running",
		exitCode: null,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		model,
		level: routing.level,
		readOnly: routing.readOnly,
		sessionId,
		local: routing.local === true,
		fellBack: routing.fellBack,
		localError: routing.fellBack ? "local server unhealthy" : undefined,
		step,
	};

	const emitUpdate = () => {
		onUpdate?.({
			content: [{ type: "text", text: getFinalOutput(currentResult.messages) || "(running...)" }],
			details: makeDetails([currentResult]),
		});
	};

	const systemPromptArgs: string[] = [];
	/** Build the args for one run. Called again with another model for a fallback run (task-2). */
	const buildArgs = (runModel: string | undefined, thinking: ThinkingLevel | undefined): string[] => {
		const args: string[] = ["--mode", "json", "-p", "--session-dir", subagentSessionDir(), "--session-id", sessionId];
		if (runModel) args.push("--model", runModel);
		if (thinking) args.push("--thinking", thinking);
		if (routing.tools && routing.tools.length > 0) args.push("--tools", routing.tools.join(","));
		args.push(...systemPromptArgs, `Task: ${task}`);
		return args;
	};

	try {
		if (agent.systemPrompt.trim()) {
			const tmp = await writePromptToTempFile(agent.name, agent.systemPrompt);
			tmpPromptDir = tmp.dir;
			tmpPromptPath = tmp.filePath;
			systemPromptArgs.push("--append-system-prompt", tmpPromptPath);
		}

		if (signal?.aborted) {
			currentResult.status = "aborted";
			currentResult.errorMessage = "Subagent was aborted before starting";
			return currentResult;
		}

		writeSessionMeta(sessionId, {
			agent: agentName,
			level: routing.level ?? resolvedAgent.routing.level,
			readOnly: routing.readOnly,
			cwd: effectiveCwd,
		});
		emitUpdate();
		let outcome = await spawnPiProcess(
			buildArgs(model, routing.thinking),
			effectiveCwd,
			signal,
			currentResult,
			emitUpdate,
		);
		applyOutcome(currentResult, outcome);

		// A failed local run is retried once on the cloud light model with the same tools and
		// thinking. Aborted runs (user cancel) are not retried. "No output" counts as failed here.
		const retry = shouldRetryLocal({
			status: currentResult.status,
			output: getFinalOutput(currentResult.messages),
			ranLocal: routing.local === true && routing.fallback !== undefined,
			aborted: signal?.aborted === true,
		});
		if (retry && routing.fallback) {
			const localError = getFailureSummary(currentResult);
			resetForRetry(currentResult);
			currentResult.model = routing.fallback.model;
			currentResult.local = false;
			currentResult.fellBack = true;
			currentResult.localError = localError;
			emitUpdate();
			outcome = await spawnPiProcess(
				buildArgs(routing.fallback.model, routing.fallback.thinking),
				effectiveCwd,
				signal,
				currentResult,
				emitUpdate,
			);
			applyOutcome(currentResult, outcome);
		}
		return currentResult;
	} finally {
		if (tmpPromptPath) {
			try {
				fs.unlinkSync(tmpPromptPath);
			} catch {
				/* ignore */
			}
		}
		if (tmpPromptDir) {
			try {
				fs.rmdirSync(tmpPromptDir);
			} catch {
				/* ignore */
			}
		}
	}
}

/** Clear what one run wrote into a result, so the same result can hold a fallback run. */
function resetForRetry(result: SingleResult): void {
	result.status = "running";
	result.exitCode = null;
	result.messages = [];
	result.stderr = "";
	result.usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 };
	result.stopReason = undefined;
	result.errorMessage = undefined;
	result.terminationSignal = undefined;
}

/** Set status, exit code and error of a result from how its process ended. */
function applyOutcome(currentResult: SingleResult, outcome: ProcessOutcome): void {
	currentResult.exitCode = outcome.code;
	currentResult.terminationSignal = outcome.signal ?? undefined;

	if (outcome.wasAborted) {
		currentResult.status = "aborted";
		currentResult.errorMessage ||= "Subagent was aborted";
	} else if (outcome.spawnError) {
		currentResult.status = "failed";
		currentResult.errorMessage = `Failed to spawn subagent: ${outcome.spawnError.message}`;
	} else if (outcome.signal) {
		currentResult.status = "failed";
		currentResult.errorMessage ||= `Subagent terminated by signal ${outcome.signal}`;
	} else if (outcome.code !== 0) {
		currentResult.status = "failed";
		currentResult.errorMessage ||= `Subagent exited with code ${outcome.code}`;
	} else if (currentResult.stopReason === "aborted") {
		currentResult.status = "aborted";
	} else if (currentResult.stopReason === "error") {
		currentResult.status = "failed";
	} else {
		currentResult.status = "completed";
	}
}

const ModelParam = Type.Optional(
	Type.String({
		description:
			"Model for this call (e.g. haiku, sonnet, opus, or provider/id). Overrides `level` and the agent's model. Usually leave unset and use `level`.",
	}),
);

const LevelParam = Type.Optional(
	StringEnum(LEVELS, {
		description:
			"What the task needs; picks the model and thinking level. light: mechanical work with no decisions (lookups, summaries, renames, copying an existing pattern). normal: most work. strong: tricky, cross-cutting or unclear work. When in doubt, pick a level up. Unset: the agent's model, else the current session's.",
	}),
);

const ReadOnlyParam = Type.Optional(
	Type.Boolean({
		description:
			"Set true when the task only reads files (no shell): the subagent gets only read, grep, find, ls. Don't use it for agents that need the shell, e.g. a reviewer running `git diff`.",
	}),
);

const ResumeParam = Type.Optional(
	Type.String({
		description:
			"Id of an earlier subagent run (from its result) to continue with its context, e.g. to fix findings or re-review. Same agent only. Level, tools and cwd default to the original run's.",
	}),
);

const TaskItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task to delegate to the agent" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
	model: ModelParam,
	level: LevelParam,
	readOnly: ReadOnlyParam,
	resume: ResumeParam,
});

const ChainItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task with optional {previous} placeholder for prior output" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
	model: ModelParam,
	level: LevelParam,
	readOnly: ReadOnlyParam,
	resume: ResumeParam,
});

const AgentScopeSchema = StringEnum(["user", "project", "both"] as const, {
	description: 'Which agent directories to use. Default: "user". Use "both" to include project-local agents.',
	default: "user",
});

const SubagentParams = Type.Object({
	agent: Type.Optional(Type.String({ description: "Name of the agent to invoke (for single mode)" })),
	task: Type.Optional(Type.String({ description: "Task to delegate (for single mode)" })),
	tasks: Type.Optional(Type.Array(TaskItem, { description: "Array of {agent, task} for parallel execution" })),
	chain: Type.Optional(Type.Array(ChainItem, { description: "Array of {agent, task} for sequential execution" })),
	agentScope: Type.Optional(AgentScopeSchema),
	confirmProjectAgents: Type.Optional(
		Type.Boolean({ description: "Prompt before running project-local agents. Default: true.", default: true }),
	),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process (single mode)" })),
	model: ModelParam,
	level: LevelParam,
	readOnly: ReadOnlyParam,
	resume: ResumeParam,
});

export default function (pi: ExtensionAPI) {
	// Tool execute results cannot set runtime error state directly, so patch it through the result hook.
	pi.on("tool_result", (event) => {
		if (event.toolName !== "subagent") return;
		const details = event.details as SubagentDetails | undefined;
		if (details?.isError) return { isError: true };
	});

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: [
			"Delegate tasks to specialized subagents with isolated context.",
			"Modes: single (agent + task), parallel (tasks array), chain (sequential with {previous} placeholder).",
			`Default agent scope is "user" (from ${path.join(getAgentDir(), "agents")}).`,
			`To enable project-local agents in ${CONFIG_DIR_NAME}/agents, set agentScope: "both" (or "project").`,
		].join(" "),
		parameters: SubagentParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			pruneOldSessions();
			const agentScope: AgentScope = params.agentScope ?? "user";
			const dispatchDefaults: DispatchDefaults = {
				model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
				thinkingLevel: ctx.thinkingLevel,
				routingConfig: loadRoutingConfig(),
				checkLocal: memoizeHealthCheck(async () => {
					const config = dispatchDefaults.routingConfig;
					return config.ok && config.config.local ? checkLocalHealth(config.config.local.baseUrl) : false;
				}),
			};
			const discovery = discoverAgents(ctx.cwd, agentScope);
			const agents = discovery.agents;
			const confirmProjectAgents = params.confirmProjectAgents ?? true;

			const hasChain = (params.chain?.length ?? 0) > 0;
			const hasTasks = (params.tasks?.length ?? 0) > 0;
			const hasSingle = Boolean(params.agent && params.task);
			const modeCount = Number(hasChain) + Number(hasTasks) + Number(hasSingle);

			const makeDetails =
				(mode: "single" | "parallel" | "chain", forceError = false) =>
				(results: SingleResult[]): SubagentDetails => ({
					mode,
					results,
					isError: forceError || results.some(isFailedResult),
				});

			if (modeCount !== 1) {
				const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
				return {
					content: [
						{
							type: "text",
							text: `Invalid parameters. Provide exactly one mode.\nAvailable agents: ${available}`,
						},
					],
					details: makeDetails("single", true)([]),
				};
			}

			const resolvedChain = (params.chain ?? []).map((step) =>
				resolveAgent(ctx.cwd, agentScope, step.agent, step.cwd, {
					model: step.model,
					level: step.level,
					readOnly: step.readOnly,
					resume: step.resume,
				}),
			);
			const resolvedTasks = (params.tasks ?? []).map((task) =>
				resolveAgent(ctx.cwd, agentScope, task.agent, task.cwd, {
					model: task.model,
					level: task.level,
					readOnly: task.readOnly,
					resume: task.resume,
				}),
			);
			const resolvedSingle = params.agent
				? resolveAgent(ctx.cwd, agentScope, params.agent, params.cwd, {
						model: params.model,
						level: params.level,
						readOnly: params.readOnly,
						resume: params.resume,
					})
				: undefined;

			if ((agentScope === "project" || agentScope === "both") && confirmProjectAgents && ctx.hasUI) {
				let selectedAgents: ResolvedAgent[] = [];
				if (hasChain) selectedAgents = resolvedChain;
				else if (hasTasks) selectedAgents = resolvedTasks;
				else if (resolvedSingle) selectedAgents = [resolvedSingle];
				const projectAgentsByPath = new Map<string, AgentConfig>();
				for (const resolved of selectedAgents) {
					if (resolved.agent?.source === "project") {
						projectAgentsByPath.set(resolved.agent.filePath, resolved.agent);
					}
				}

				const trustedProjectAgentsDir =
					ctx.isProjectTrusted() && discovery.projectAgentsDir
						? fs.realpathSync(discovery.projectAgentsDir)
						: undefined;
				const projectAgentsRequested = Array.from(projectAgentsByPath.values()).filter(
					(agent) =>
						!trustedProjectAgentsDir || fs.realpathSync(path.dirname(agent.filePath)) !== trustedProjectAgentsDir,
				);
				if (projectAgentsRequested.length > 0) {
					const sources = projectAgentsRequested.map((agent) => `- ${agent.name}: ${agent.filePath}`).join("\n");
					const ok = await ctx.ui.confirm(
						"Run project-local agents?",
						`Sources:\n${sources}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`,
					);
					if (!ok) {
						return {
							content: [{ type: "text", text: "Canceled: project-local agents not approved." }],
							details: makeDetails(hasChain ? "chain" : hasTasks ? "parallel" : "single")([]),
						};
					}
				}
			}

			if (params.chain && params.chain.length > 0) {
				const routingError = preflightRouting(
					dispatchDefaults,
					resolvedChain,
					params.chain.map((step) => step.agent),
					(i) => `Step ${i + 1}`,
				);
				if (routingError) {
					return {
						content: [{ type: "text", text: `Chain not started: ${routingError}` }],
						details: makeDetails("chain", true)([]),
					};
				}
				const results: SingleResult[] = [];
				let previousOutput = "";

				for (let i = 0; i < params.chain.length; i++) {
					const step = params.chain[i];
					const taskWithContext = step.task.replace(/\{previous\}/g, previousOutput);

					// Create update callback that includes all previous results
					const chainUpdate: OnUpdateCallback | undefined = onUpdate
						? (partial) => {
								// Combine completed results with current streaming result
								const currentResult = partial.details?.results[0];
								if (currentResult) {
									const allResults = [...results, currentResult];
									onUpdate({
										content: partial.content,
										details: makeDetails("chain")(allResults),
									});
								}
							}
						: undefined;

					const result = await runSingleAgent(
						dispatchDefaults,
						resolvedChain[i],
						step.agent,
						taskWithContext,
						i + 1,
						signal,
						chainUpdate,
						makeDetails("chain"),
					);
					results.push(result);

					const isError = isFailedResult(result);
					if (isError) {
						const errorMsg = getResultOutput(result);
						return {
							content: [
								{
									type: "text",
									text: truncateModelOutput(`Chain stopped at step ${i + 1} (${step.agent}): ${errorMsg}`),
								},
							],
							details: makeDetails("chain")(results),
						};
					}
					previousOutput = getFinalOutput(result.messages);
				}
				return {
					content: [
						{
							type: "text",
							text:
								truncateModelOutput(getFinalOutput(results[results.length - 1].messages) || "(no output)") +
								resultFooter(results[results.length - 1]),
						},
					],
					details: makeDetails("chain")(results),
				};
			}

			if (params.tasks && params.tasks.length > 0) {
				if (params.tasks.length > MAX_PARALLEL_TASKS)
					return {
						content: [
							{
								type: "text",
								text: `Too many parallel tasks (${params.tasks.length}). Max is ${MAX_PARALLEL_TASKS}.`,
							},
						],
						details: makeDetails("parallel", true)([]),
					};

				const routingError = preflightRouting(
					dispatchDefaults,
					resolvedTasks,
					params.tasks.map((task) => task.agent),
					(i) => `Task ${i + 1}`,
				);
				if (routingError) {
					return {
						content: [{ type: "text", text: `Parallel not started: ${routingError}` }],
						details: makeDetails("parallel", true)([]),
					};
				}

				// Track all results for streaming updates
				const allResults: SingleResult[] = new Array(params.tasks.length);

				// Initialize placeholder results
				for (let i = 0; i < params.tasks.length; i++) {
					allResults[i] = {
						agent: params.tasks[i].agent,
						agentSource: "unknown",
						task: params.tasks[i].task,
						status: "pending",
						exitCode: null,
						messages: [],
						stderr: "",
						usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
					};
				}

				const emitParallelUpdate = () => {
					if (onUpdate) {
						const running = allResults.filter((result) => result.status === "running").length;
						const pending = allResults.filter((result) => result.status === "pending").length;
						const done = allResults.length - running - pending;
						onUpdate({
							content: [
								{
									type: "text",
									text: `Parallel: ${done}/${allResults.length} done, ${running} running, ${pending} pending...`,
								},
							],
							details: makeDetails("parallel")([...allResults]),
						});
					}
				};

				const results = await mapWithConcurrencyLimit(params.tasks, MAX_CONCURRENCY, async (t, index) => {
					const result = await runSingleAgent(
						dispatchDefaults,
						resolvedTasks[index],
						t.agent,
						t.task,
						undefined,
						signal,
						// Per-task update callback
						(partial) => {
							if (partial.details?.results[0]) {
								allResults[index] = partial.details.results[0];
								emitParallelUpdate();
							}
						},
						makeDetails("parallel"),
					);
					allResults[index] = result;
					emitParallelUpdate();
					return result;
				});

				const successCount = results.filter((r) => !isFailedResult(r)).length;
				const summaries = results.map((r) => {
					const output = truncateParallelOutput(getResultOutput(r));
					const status =
						isFailedResult(r) && r.stopReason && r.stopReason !== "end"
							? `${r.status} (${r.stopReason})`
							: r.status;
					return `### [${r.agent}] ${status}\n\n${output}${resultFooter(r)}`;
				});
				return {
					content: [
						{
							type: "text",
							text: `Parallel: ${successCount}/${results.length} succeeded\n\n${summaries.join("\n\n---\n\n")}`,
						},
					],
					details: makeDetails("parallel")(results),
				};
			}

			if (params.agent && params.task && resolvedSingle) {
				const result = await runSingleAgent(
					dispatchDefaults,
					resolvedSingle,
					params.agent,
					params.task,
					undefined,
					signal,
					onUpdate,
					makeDetails("single"),
				);
				const isError = isFailedResult(result);
				if (isError) {
					const errorMsg = getResultOutput(result);
					return {
						content: [
							{
								type: "text",
								text: truncateModelOutput(`Agent ${result.stopReason || result.status}: ${errorMsg}`),
							},
						],
						details: makeDetails("single")([result]),
					};
				}
				return {
					content: [
						{
							type: "text",
							text: truncateModelOutput(getFinalOutput(result.messages) || "(no output)") + resultFooter(result),
						},
					],
					details: makeDetails("single")([result]),
				};
			}

			const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
			return {
				content: [{ type: "text", text: `Invalid parameters. Available agents: ${available}` }],
				details: makeDetails("single", true)([]),
			};
		},

		renderCall(args, theme, _context) {
			const scope: AgentScope = args.agentScope ?? "user";
			if (args.chain && args.chain.length > 0) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `chain (${args.chain.length} steps)`) +
					theme.fg("muted", ` [${scope}]`);
				for (let i = 0; i < Math.min(args.chain.length, 3); i++) {
					const step = args.chain[i];
					// Clean up {previous} placeholder for display
					const cleanTask = step.task.replace(/\{previous\}/g, "").trim();
					const preview = cleanTask.length > 40 ? `${cleanTask.slice(0, 40)}...` : cleanTask;
					text +=
						"\n  " +
						theme.fg("muted", `${i + 1}.`) +
						" " +
						theme.fg("accent", step.agent) +
						theme.fg("dim", ` ${preview}`);
				}
				if (args.chain.length > 3) text += `\n  ${theme.fg("muted", `... +${args.chain.length - 3} more`)}`;
				return new Text(text, 0, 0);
			}
			if (args.tasks && args.tasks.length > 0) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `parallel (${args.tasks.length} tasks)`) +
					theme.fg("muted", ` [${scope}]`);
				for (const t of args.tasks.slice(0, 3)) {
					const preview = t.task.length > 40 ? `${t.task.slice(0, 40)}...` : t.task;
					text += `\n  ${theme.fg("accent", t.agent)}${theme.fg("dim", ` ${preview}`)}`;
				}
				if (args.tasks.length > 3) text += `\n  ${theme.fg("muted", `... +${args.tasks.length - 3} more`)}`;
				return new Text(text, 0, 0);
			}
			const agentName = args.agent || "...";
			const preview = args.task ? (args.task.length > 60 ? `${args.task.slice(0, 60)}...` : args.task) : "...";
			let text =
				theme.fg("toolTitle", theme.bold("subagent ")) +
				theme.fg("accent", agentName) +
				theme.fg("muted", ` [${scope}]`);
			text += `\n  ${theme.fg("dim", preview)}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded }, theme, _context) {
			const details = result.details as SubagentDetails | undefined;
			if (!details || details.results.length === 0) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
			}

			const mdTheme = getMarkdownTheme();

			const renderDisplayItems = (items: DisplayItem[], limit?: number) => {
				const toShow = limit ? items.slice(-limit) : items;
				const skipped = limit && items.length > limit ? items.length - limit : 0;
				let text = "";
				if (skipped > 0) text += theme.fg("muted", `... ${skipped} earlier items\n`);
				for (const item of toShow) {
					if (item.type === "text") {
						const preview = expanded ? item.text : item.text.split("\n").slice(0, 3).join("\n");
						text += `${theme.fg("toolOutput", preview)}\n`;
					} else {
						text += `${theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme))}\n`;
					}
				}
				return text.trimEnd();
			};

			const resultIcon = (child: SingleResult): string => {
				if (child.status === "pending" || child.status === "running") {
					return theme.fg("warning", "⏳");
				}
				if (isFailedResult(child)) return theme.fg("error", "✗");
				return theme.fg("success", "✓");
			};

			if (details.mode === "single" && details.results.length === 1) {
				const r = details.results[0];
				const isError = isFailedResult(r);
				const isRunning = r.status === "pending" || r.status === "running";
				const icon = resultIcon(r);
				const displayItems = getDisplayItems(r.messages);
				const finalOutput = getFinalOutput(r.messages);

				if (expanded) {
					const container = new Container();
					let header = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
					if (isRunning) header += ` ${theme.fg("warning", `[${r.status}]`)}`;
					else if (isError) header += ` ${theme.fg("error", `[${r.stopReason ?? r.status}]`)}`;
					container.addChild(new Text(header, 0, 0));
					if (isError && r.errorMessage)
						container.addChild(new Text(theme.fg("error", `Error: ${r.errorMessage}`), 0, 0));
					if (r.terminationSignal)
						container.addChild(new Text(theme.fg("error", `Signal: ${r.terminationSignal}`), 0, 0));
					if (r.stderr.trim()) container.addChild(new Text(theme.fg("error", `stderr: ${r.stderr.trim()}`), 0, 0));
					if (r.localError)
						container.addChild(new Text(theme.fg("warning", `Local model not used: ${r.localError}`), 0, 0));
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── Task ───"), 0, 0));
					container.addChild(new Text(theme.fg("dim", r.task), 0, 0));
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── Output ───"), 0, 0));
					if (displayItems.length === 0 && !finalOutput) {
						container.addChild(new Text(theme.fg("muted", "(no output)"), 0, 0));
					} else {
						for (const item of displayItems) {
							if (item.type === "toolCall")
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
						}
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}
					}
					const usageStr = formatUsageStats(r.usage, r.model, formatRoute(r));
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", usageStr), 0, 0));
					}
					return container;
				}

				let text = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
				if (isRunning) text += ` ${theme.fg("warning", `[${r.status}]`)}`;
				else if (isError) text += ` ${theme.fg("error", `[${r.stopReason ?? r.status}]`)}`;
				if (isError && r.errorMessage) text += `\n${theme.fg("error", `Error: ${r.errorMessage}`)}`;
				else if (displayItems.length === 0) text += `\n${theme.fg("muted", "(no output)")}`;
				else {
					text += `\n${renderDisplayItems(displayItems, COLLAPSED_ITEM_COUNT)}`;
					if (displayItems.length > COLLAPSED_ITEM_COUNT) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				}
				const usageStr = formatUsageStats(r.usage, r.model, formatRoute(r));
				if (usageStr) text += `\n${theme.fg("dim", usageStr)}`;
				return new Text(text, 0, 0);
			}

			const aggregateUsage = (results: SingleResult[]): UsageStats => {
				const total: UsageStats = {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					cost: 0,
					contextTokens: 0,
					turns: 0,
				};
				for (const result of results) {
					total.input += result.usage.input;
					total.output += result.usage.output;
					total.cacheRead += result.usage.cacheRead;
					total.cacheWrite += result.usage.cacheWrite;
					total.cost += result.usage.cost;
					total.turns += result.usage.turns;
				}
				return total;
			};

			if (details.mode === "chain") {
				const successCount = details.results.filter((result) => result.status === "completed").length;
				const hasActive = details.results.some(
					(result) => result.status === "pending" || result.status === "running",
				);
				let icon = theme.fg("error", "✗");
				if (hasActive) icon = theme.fg("warning", "⏳");
				else if (successCount === details.results.length) icon = theme.fg("success", "✓");

				if (expanded) {
					const container = new Container();
					container.addChild(
						new Text(
							icon +
								" " +
								theme.fg("toolTitle", theme.bold("chain ")) +
								theme.fg("accent", `${successCount}/${details.results.length} steps`),
							0,
							0,
						),
					);

					for (const r of details.results) {
						const rIcon = resultIcon(r);
						const displayItems = getDisplayItems(r.messages);
						const finalOutput = getFinalOutput(r.messages);

						container.addChild(new Spacer(1));
						container.addChild(
							new Text(
								`${theme.fg("muted", `─── Step ${r.step}: `) + theme.fg("accent", r.agent)} ${rIcon}`,
								0,
								0,
							),
						);
						container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", r.task), 0, 0));
						if (isFailedResult(r) && r.errorMessage)
							container.addChild(new Text(theme.fg("error", `Error: ${r.errorMessage}`), 0, 0));
						if (r.terminationSignal)
							container.addChild(new Text(theme.fg("error", `Signal: ${r.terminationSignal}`), 0, 0));
						if (r.stderr.trim())
							container.addChild(new Text(theme.fg("error", `stderr: ${r.stderr.trim()}`), 0, 0));

						// Show tool calls
						for (const item of displayItems) {
							if (item.type === "toolCall") {
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
							}
						}

						// Show final output as markdown
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}

						const stepUsage = formatUsageStats(r.usage, r.model, formatRoute(r));
						if (stepUsage) container.addChild(new Text(theme.fg("dim", stepUsage), 0, 0));
					}

					const usageStr = formatUsageStats(aggregateUsage(details.results));
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
					}
					return container;
				}

				// Collapsed view
				let text =
					icon +
					" " +
					theme.fg("toolTitle", theme.bold("chain ")) +
					theme.fg("accent", `${successCount}/${details.results.length} steps`);
				for (const r of details.results) {
					const rIcon = resultIcon(r);
					const displayItems = getDisplayItems(r.messages);
					text += `\n\n${theme.fg("muted", `─── Step ${r.step}: `)}${theme.fg("accent", r.agent)} ${rIcon}`;
					if (displayItems.length === 0) {
						const failed = isFailedResult(r);
						const summary = failed ? getFailureSummary(r) : "(no output)";
						text += `\n${theme.fg(failed ? "error" : "muted", summary)}`;
					} else {
						text += `\n${renderDisplayItems(displayItems, 5)}`;
					}
				}
				const usageStr = formatUsageStats(aggregateUsage(details.results));
				if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
				text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				return new Text(text, 0, 0);
			}

			if (details.mode === "parallel") {
				const running = details.results.filter((result) => result.status === "running").length;
				const pending = details.results.filter((result) => result.status === "pending").length;
				const successCount = details.results.filter((result) => result.status === "completed").length;
				const failCount = details.results.filter(isFailedResult).length;
				const isRunning = running > 0 || pending > 0;
				let icon = theme.fg("success", "✓");
				if (isRunning) icon = theme.fg("warning", "⏳");
				else if (failCount > 0) icon = theme.fg("warning", "◐");
				const status = isRunning
					? `${successCount + failCount}/${details.results.length} done, ${running} running, ${pending} pending`
					: `${successCount}/${details.results.length} tasks`;

				if (expanded && !isRunning) {
					const container = new Container();
					container.addChild(
						new Text(
							`${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`,
							0,
							0,
						),
					);

					for (const r of details.results) {
						const rIcon = resultIcon(r);
						const displayItems = getDisplayItems(r.messages);
						const finalOutput = getFinalOutput(r.messages);

						container.addChild(new Spacer(1));
						container.addChild(
							new Text(`${theme.fg("muted", "─── ") + theme.fg("accent", r.agent)} ${rIcon}`, 0, 0),
						);
						container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", r.task), 0, 0));
						if (isFailedResult(r) && r.errorMessage)
							container.addChild(new Text(theme.fg("error", `Error: ${r.errorMessage}`), 0, 0));
						if (r.terminationSignal)
							container.addChild(new Text(theme.fg("error", `Signal: ${r.terminationSignal}`), 0, 0));
						if (r.stderr.trim())
							container.addChild(new Text(theme.fg("error", `stderr: ${r.stderr.trim()}`), 0, 0));

						// Show tool calls
						for (const item of displayItems) {
							if (item.type === "toolCall") {
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
							}
						}

						// Show final output as markdown
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}

						const taskUsage = formatUsageStats(r.usage, r.model, formatRoute(r));
						if (taskUsage) container.addChild(new Text(theme.fg("dim", taskUsage), 0, 0));
					}

					const usageStr = formatUsageStats(aggregateUsage(details.results));
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
					}
					return container;
				}

				// Collapsed view (or still running)
				let text = `${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`;
				for (const r of details.results) {
					const rIcon = resultIcon(r);
					const displayItems = getDisplayItems(r.messages);
					text += `\n\n${theme.fg("muted", "─── ")}${theme.fg("accent", r.agent)} ${rIcon}`;
					if (displayItems.length === 0) {
						const failed = isFailedResult(r);
						let summary = "(no output)";
						if (r.status === "pending") summary = "(pending...)";
						else if (r.status === "running") summary = "(running...)";
						else if (failed) summary = getFailureSummary(r);
						text += `\n${theme.fg(failed ? "error" : "muted", summary)}`;
					} else {
						text += `\n${renderDisplayItems(displayItems, 5)}`;
					}
				}
				if (!isRunning) {
					const usageStr = formatUsageStats(aggregateUsage(details.results));
					if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
				}
				if (!expanded) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				return new Text(text, 0, 0);
			}

			const text = result.content[0];
			return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
		},
	});
}
