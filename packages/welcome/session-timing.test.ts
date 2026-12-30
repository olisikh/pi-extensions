import { describe, expect, test } from "bun:test";
import { recordSessionReplacement, sessionReadyMs } from "./session-timing.ts";

describe("session ready timing", () => {
	test("uses process uptime only for initial startup", () => {
		recordSessionReplacement("new", 100);
		expect(sessionReadyMs("startup", 200, 1500)).toBe(1500);
		expect(sessionReadyMs("new", 300, 26_880_100)).toBeNull();
	});

	test.each(["new", "resume", "fork", "reload"] as const)(
		"measures %s from the replacement rather than process uptime",
		(reason) => {
			recordSessionReplacement(reason, 10_000);
			expect(sessionReadyMs(reason, 10_250, 26_880_100)).toBe(250);
			expect(sessionReadyMs(reason, 10_300, 26_880_100)).toBeNull();
		},
	);

	test("preserves replacement timing across extension module reloads", async () => {
		recordSessionReplacement("new", 10_000);
		const reloaded = await import("./session-timing.ts?replacement");
		expect(reloaded.sessionReadyMs("new", 10_250, 26_880_100)).toBe(250);
	});

	test("does not reuse a mismatched or quit timing", () => {
		recordSessionReplacement("new", 100);
		expect(sessionReadyMs("resume", 200, 26_880_100)).toBeNull();
		recordSessionReplacement("new", 100);
		recordSessionReplacement("quit", 200);
		expect(sessionReadyMs("new", 300, 26_880_100)).toBeNull();
	});
});
