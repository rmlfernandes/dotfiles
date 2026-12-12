/**
 * Local model (llama.app / llama.cpp router) helpers for subagent calls.
 *
 * The health check only tests that the server answers; it does not load a model.
 * Model loading happens during the run itself, which has no short timeout.
 *
 * Imports nothing outside `node:` builtins and globals so `node --test` can run it.
 */

/** About one second: the server either answers quickly or is treated as down. */
export const LOCAL_HEALTH_TIMEOUT_MS = 1000;

/** True when `GET <baseUrl>/health` answers 2xx within `timeoutMs`. Never throws. */
export async function checkLocalHealth(
	baseUrl: string,
	timeoutMs: number = LOCAL_HEALTH_TIMEOUT_MS,
	fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
	const url = `${baseUrl.replace(/\/+$/, "")}/health`;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await fetchImpl(url, { signal: controller.signal });
		// Drain the body so the connection is released.
		await response.arrayBuffer().catch(() => undefined);
		return response.ok;
	} catch {
		return false;
	} finally {
		clearTimeout(timer);
	}
}

export interface LocalRunOutcome {
	/** Status of the finished run (`completed`, `failed`, `aborted`, ...). */
	status: string;
	/** Final assistant text of the run. */
	output: string;
	/** True when the run used the local model and has a cloud fallback. */
	ranLocal: boolean;
	/** True when the tool call was aborted (user cancel). */
	aborted: boolean;
}

/**
 * True when a run should be retried once on the cloud light model: it ran local,
 * was not aborted, and failed or completed with empty output.
 */
export function shouldRetryLocal(run: LocalRunOutcome): boolean {
	if (!run.ranLocal || run.aborted) return false;
	return run.status === "failed" || (run.status === "completed" && !run.output.trim());
}

/** Memoize a health check so one tool call (e.g. parallel tasks) checks the server once. */
export function memoizeHealthCheck(check: () => Promise<boolean>): () => Promise<boolean> {
	let pending: Promise<boolean> | undefined;
	return () => {
		pending ??= check();
		return pending;
	};
}
