/**
 * Usage log for subagent calls.
 *
 * One JSON line per finished call in `subagent-usage.jsonl` (in Pi's agent dir),
 * so per level you can see which models ran, what they cost and how often they failed.
 *
 * Imports only `node:` builtins so `node --test` can run it.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export const USAGE_LOG_FILE = "subagent-usage.jsonl";

export type UsageLogStatus = "ok" | "failed" | "aborted";

/** The parts of a finished subagent result the log needs. */
export interface UsageLogResult {
	agent: string;
	status: string;
	model?: string;
	level?: string;
	readOnly?: boolean;
	fellBack?: boolean;
	usage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		cost: number;
		turns: number;
	};
}

export interface UsageLogEntry {
	ts: string;
	agent: string;
	level: string | null;
	readOnly: boolean;
	model: string | null;
	fellBack: boolean;
	status: UsageLogStatus;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	turns: number;
	durationMs: number;
	cwd: string;
}

function toLogStatus(status: string): UsageLogStatus {
	if (status === "completed") return "ok";
	if (status === "aborted") return "aborted";
	return "failed";
}

/** Builds the log entry for a finished result. Leaves out the task text on purpose. */
export function buildUsageLogEntry(
	result: UsageLogResult,
	startedAt: number,
	finishedAt: number,
	cwd: string,
): UsageLogEntry {
	return {
		ts: new Date(finishedAt).toISOString(),
		agent: result.agent,
		level: result.level ?? null,
		readOnly: result.readOnly ?? false,
		model: result.model ?? null,
		fellBack: result.fellBack ?? false,
		status: toLogStatus(result.status),
		input: result.usage.input,
		output: result.usage.output,
		cacheRead: result.usage.cacheRead,
		cacheWrite: result.usage.cacheWrite,
		cost: result.usage.cost,
		turns: result.usage.turns,
		durationMs: Math.max(0, finishedAt - startedAt),
		cwd,
	};
}

/**
 * Appends the entry as one JSON line to `<agentDir>/subagent-usage.jsonl`.
 * Never throws and never blocks the caller: the write runs in the background and errors are swallowed.
 * The returned promise (always resolved) is only for tests.
 */
export function appendUsageLog(agentDir: string, entry: UsageLogEntry): Promise<void> {
	try {
		const line = `${JSON.stringify(entry)}\n`;
		return fs.promises
			.mkdir(agentDir, { recursive: true })
			.then(() => fs.promises.appendFile(path.join(agentDir, USAGE_LOG_FILE), line, "utf8"))
			.catch(() => {});
	} catch {
		return Promise.resolve();
	}
}
