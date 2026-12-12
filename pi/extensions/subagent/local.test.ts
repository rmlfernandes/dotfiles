import assert from "node:assert/strict";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { checkLocalHealth, memoizeHealthCheck } from "./local.ts";

async function withServer(
	handler: http.RequestListener,
	fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
	const server = http.createServer(handler);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	try {
		await fn(`http://127.0.0.1:${port}`);
	} finally {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}

describe("checkLocalHealth", () => {
	it("healthy when /health answers 200", async () => {
		await withServer(
			(req, res) => {
				res.statusCode = req.url === "/health" ? 200 : 404;
				res.end('{"status":"ok"}');
			},
			async (baseUrl) => assert.equal(await checkLocalHealth(`${baseUrl}/`), true),
		);
	});

	it("unhealthy on non-2xx", async () => {
		await withServer(
			(_req, res) => {
				res.statusCode = 503;
				res.end();
			},
			async (baseUrl) => assert.equal(await checkLocalHealth(baseUrl), false),
		);
	});

	it("unhealthy when the server is too slow", async () => {
		await withServer(
			(_req, res) => {
				setTimeout(() => res.end(), 500);
			},
			async (baseUrl) => assert.equal(await checkLocalHealth(baseUrl, 50), false),
		);
	});

	it("unhealthy when nothing listens", async () => {
		let freeUrl = "";
		await withServer(
			(_req, res) => res.end(),
			async (baseUrl) => {
				freeUrl = baseUrl;
			},
		);
		assert.equal(await checkLocalHealth(freeUrl), false);
	});
});

describe("memoizeHealthCheck", () => {
	it("runs the check once", async () => {
		let calls = 0;
		const check = memoizeHealthCheck(async () => {
			calls++;
			return true;
		});
		assert.deepEqual(await Promise.all([check(), check(), check()]), [true, true, true]);
		assert.equal(calls, 1);
	});
});
