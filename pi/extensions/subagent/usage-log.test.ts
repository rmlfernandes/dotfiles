import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { appendUsageLog, buildUsageLogEntry, USAGE_LOG_FILE, type UsageLogResult } from "./usage-log.ts";

const USAGE = { input: 100, output: 20, cacheRead: 5, cacheWrite: 3, cost: 0.0125, turns: 2 };
const STARTED = Date.parse("2026-01-02T03:04:05.000Z");
const FINISHED = STARTED + 1500;

function result(overrides: Partial<UsageLogResult> = {}): UsageLogResult & { task: string } {
	return { agent: "scout", task: "secret task text", status: "completed", usage: USAGE, ...overrides };
}

describe("buildUsageLogEntry", () => {
	it("builds an ok entry with level", () => {
		const entry = buildUsageLogEntry(
			result({ model: "p/light", level: "light", readOnly: true, fellBack: false }),
			STARTED,
			FINISHED,
			"/work",
		);
		assert.deepEqual(entry, {
			ts: "2026-01-02T03:04:06.500Z",
			agent: "scout",
			level: "light",
			readOnly: true,
			model: "p/light",
			fellBack: false,
			status: "ok",
			input: 100,
			output: 20,
			cacheRead: 5,
			cacheWrite: 3,
			cost: 0.0125,
			turns: 2,
			durationMs: 1500,
			cwd: "/work",
		});
	});

	it("builds an ok entry without level, defaulting optional fields", () => {
		const entry = buildUsageLogEntry(result({ model: "s/session" }), STARTED, FINISHED, "/work");
		assert.equal(entry.level, null);
		assert.equal(entry.readOnly, false);
		assert.equal(entry.fellBack, false);
		assert.equal(entry.model, "s/session");
		assert.equal(entry.status, "ok");
	});

	it("builds a failed entry, with and without level", () => {
		const withLevel = buildUsageLogEntry(
			result({ status: "failed", level: "strong", model: "p/strong", fellBack: true }),
			STARTED,
			FINISHED,
			"/work",
		);
		assert.equal(withLevel.status, "failed");
		assert.equal(withLevel.level, "strong");
		assert.equal(withLevel.fellBack, true);

		const withoutLevel = buildUsageLogEntry(result({ status: "failed" }), STARTED, FINISHED, "/work");
		assert.equal(withoutLevel.status, "failed");
		assert.equal(withoutLevel.level, null);
		assert.equal(withoutLevel.model, null);
	});

	it("builds an aborted entry, with and without level", () => {
		const withLevel = buildUsageLogEntry(
			result({ status: "aborted", level: "normal" }),
			STARTED,
			FINISHED,
			"/work",
		);
		assert.equal(withLevel.status, "aborted");
		assert.equal(withLevel.level, "normal");

		const withoutLevel = buildUsageLogEntry(result({ status: "aborted" }), STARTED, FINISHED, "/work");
		assert.equal(withoutLevel.status, "aborted");
		assert.equal(withoutLevel.level, null);
	});

	it("builds a failed entry for a result that never started", () => {
		const unstarted: UsageLogResult = {
			agent: "scout",
			status: "failed",
			level: "light",
			readOnly: true,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
		};
		const entry = buildUsageLogEntry(unstarted, STARTED, STARTED, "/work");
		assert.equal(entry.status, "failed");
		assert.equal(entry.model, null);
		assert.equal(entry.level, "light");
		assert.equal(entry.readOnly, true);
		assert.equal(entry.fellBack, false);
		assert.deepEqual(
			[entry.input, entry.output, entry.cacheRead, entry.cacheWrite, entry.cost, entry.turns, entry.durationMs],
			[0, 0, 0, 0, 0, 0, 0],
		);
	});

	it("maps statuses other than completed and aborted to failed", () => {
		for (const status of ["failed", "running", "pending", "weird"]) {
			assert.equal(buildUsageLogEntry(result({ status }), STARTED, FINISHED, "/work").status, "failed");
		}
	});

	it("never includes the task text", () => {
		const entry = buildUsageLogEntry(result(), STARTED, FINISHED, "/work");
		assert.equal("task" in entry, false);
		assert.equal(JSON.stringify(entry).includes("secret task text"), false);
	});

	it("never reports a negative duration", () => {
		assert.equal(buildUsageLogEntry(result(), FINISHED, STARTED, "/work").durationMs, 0);
	});
});

describe("appendUsageLog", () => {
	it("appends one JSON line per entry", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-log-test-"));
		try {
			const first = buildUsageLogEntry(result({ level: "light" }), STARTED, FINISHED, "/a");
			const second = buildUsageLogEntry(result({ status: "failed" }), STARTED, FINISHED, "/b");
			await appendUsageLog(dir, first);
			await appendUsageLog(dir, second);
			const lines = fs.readFileSync(path.join(dir, USAGE_LOG_FILE), "utf8").trimEnd().split("\n");
			assert.deepEqual(
				lines.map((line) => JSON.parse(line)),
				[first, second],
			);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("swallows write errors", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-log-test-"));
		try {
			const blocker = path.join(dir, "not-a-dir");
			fs.writeFileSync(blocker, "");
			const entry = buildUsageLogEntry(result(), STARTED, FINISHED, "/a");
			await assert.doesNotReject(appendUsageLog(blocker, entry));
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
