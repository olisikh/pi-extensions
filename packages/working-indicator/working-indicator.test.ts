import { afterAll, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const agentDir = mkdtempSync(join(tmpdir(), "pi-working-indicator-"));
mock.module("@earendil-works/pi-coding-agent", () => ({ getAgentDir: () => agentDir }));
const { default: register, parseWorkingIndicatorConfig, loadWorkingIndicatorConfig } = await import("./index.ts");

afterAll(() => {
	mock.restore();
	rmSync(agentDir, { recursive: true, force: true });
});

const defaults = {
	type: "shimmer", defaultColor: "#cba6f7", rotateColors: "none",
	colorRotationIntervalMs: 2500, shimmerIntervalMs: 200, spinnerIntervalMs: 120,
};

describe("working indicator JSON settings", () => {
	test("uses defaults when settings or indicator configuration are missing", () => {
		expect(parseWorkingIndicatorConfig(undefined)).toEqual(defaults);
		expect(parseWorkingIndicatorConfig({})).toEqual(defaults);
		expect(loadWorkingIndicatorConfig(join(agentDir, "missing.json"))).toEqual(defaults);
	});
	test("reads each setting and normalizes hex colors", () => {
		expect(parseWorkingIndicatorConfig({ workingIndicator: {
			type: "spinner", defaultColor: " #ABCDEF ", rotateColors: "rainbow",
			colorRotationIntervalMs: 900, shimmerIntervalMs: 80, spinnerIntervalMs: 60,
		} })).toEqual({ type: "spinner", defaultColor: "#abcdef", rotateColors: "rainbow", colorRotationIntervalMs: 900, shimmerIntervalMs: 80, spinnerIntervalMs: 60 });
		expect(parseWorkingIndicatorConfig({ workingIndicator: { rotateColors: "rotate" } }).rotateColors).toBe("rotate");
	});
	test("invalid settings fall back per field without throwing", () => {
		expect(parseWorkingIndicatorConfig({ workingIndicator: {
			type: "other", defaultColor: "red", rotateColors: "true", colorRotationIntervalMs: 0,
			shimmerIntervalMs: "100", spinnerIntervalMs: -1,
		} })).toEqual(defaults);
		const path = join(agentDir, "invalid.json"); writeFileSync(path, "{");
		expect(loadWorkingIndicatorConfig(path)).toEqual(defaults);
	});
	test("extension applies JSON settings and ignores legacy environment variables", () => {
		const previous = process.env.PI_WORKING_INDICATOR_TYPE;
		process.env.PI_WORKING_INDICATOR_TYPE = "shimmer";
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ workingIndicator: {
			type: "spinner", defaultColor: "#112233", spinnerIntervalMs: 45,
		} }));
		const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
		let indicator: { frames: string[]; intervalMs: number } | undefined;
		try {
			register({ on: (name: string, handler: (event: unknown, ctx: unknown) => void) => handlers.set(name, handler) } as never);
			handlers.get("session_start")?.({}, { mode: "test", ui: { setWorkingIndicator: (value: typeof indicator) => { indicator = value; } } });
			expect(indicator?.intervalMs).toBe(45);
			expect(indicator?.frames[0]).toContain("⠋");
			expect(indicator?.frames[0]).toContain("\x1b[38;2;17;34;51m");
		} finally {
			if (previous === undefined) delete process.env.PI_WORKING_INDICATOR_TYPE;
			else process.env.PI_WORKING_INDICATOR_TYPE = previous;
		}
	});
});

type IndicatorHarness = {
	emit: (name: string, event?: unknown) => void;
	message: () => string;
	settleCounters: () => void;
	ctx: { ui: { select: (...args: unknown[]) => Promise<string> } };
};

async function withIndicator(run: (harness: IndicatorHarness) => void | Promise<void>) {
	let now = 10_000;
	let nextTimer = 0;
	let message = "";
	const timers = new Map<number, () => void>();
	const clock = spyOn(Date, "now").mockImplementation(() => now);
	const interval = spyOn(globalThis, "setInterval").mockImplementation(((callback: () => void) => {
		const id = ++nextTimer;
		timers.set(id, callback);
		return id;
	}) as typeof setInterval);
	const clear = spyOn(globalThis, "clearInterval").mockImplementation(((id: number) => {
		timers.delete(id);
	}) as typeof clearInterval);
	const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
	const ctx = {
		mode: "tui",
		ui: {
			theme: { fg: (_color: string, text: string) => text },
			setWorkingMessage: (text?: string) => { message = text ?? ""; },
			setWorkingIndicator: () => {},
			setWorkingVisible: () => {},
			select: async () => "answer",
			confirm: async () => true,
			input: async () => "answer",
			editor: async () => "answer",
			custom: async () => "answer",
		},
	};
	const emit = (name: string, event: unknown = {}) => handlers.get(name)?.(event, ctx);
	const tick = (ms: number) => {
		now += ms;
		for (const callback of [...timers.values()]) callback();
	};
	try {
		register({ on: (name: string, handler: (event: unknown, ctx: unknown) => void) => handlers.set(name, handler) } as never);
		emit("session_start");
		await run({ emit, message: () => message, settleCounters: () => { tick(0); tick(3_000); }, ctx });
	} finally {
		emit("session_shutdown");
		interval.mockRestore();
		clear.mockRestore();
		clock.mockRestore();
	}
}

function assistantUsage(input: number, output: number) {
	return { message: {
		role: "assistant", content: [],
		usage: { input, output, cacheRead: 80_000, cacheWrite: 10_000 },
	} };
}

function inputMessage(role: "user" | "toolResult", text: string) {
	return { message: { role, content: [{ type: "text", text }] } };
}

describe("working indicator prompt-cycle tokens", () => {
	test("counts new prompt and tool text, not provider input or cache usage", async () => {
		await withIndicator(({ emit, message, settleCounters }) => {
			emit("agent_start");
			expect(message()).not.toContain("↑");
			expect(message()).not.toContain("↓");
			emit("turn_start");
			emit("message_end", inputMessage("user", "p".repeat(40)));
			settleCounters();
			expect(message()).toContain("↑ 10 +10");
			expect(message()).not.toContain("~");

			emit("message_end", assistantUsage(80_000, 20));
			emit("turn_end", assistantUsage(80_000, 20));
			emit("tool_execution_start");
			emit("message_end", inputMessage("toolResult", "t".repeat(80)));
			emit("tool_execution_end");
			emit("turn_start");
			emit("turn_end", assistantUsage(90_000, 30));
			settleCounters();
			expect(message()).toContain("↑ 30");
			expect(message()).toContain("↓ 50");
			expect(message()).not.toContain("80,000");
			expect(message()).not.toContain("90,000");
		});
	});

	test("starts a new cycle without carrying previous input or output", async () => {
		await withIndicator(({ emit, message, settleCounters }) => {
			emit("agent_start");
			emit("message_end", inputMessage("user", "p".repeat(400)));
			emit("turn_end", assistantUsage(80_000, 10_000));
			settleCounters();
			expect(message()).toContain("↓ 10,000");
			emit("agent_end");
			emit("agent_settled");
			expect(message()).toBe("");

			emit("agent_start");
			expect(message()).not.toContain("↑");
			expect(message()).not.toContain("↓");
			emit("message_end", inputMessage("user", "next"));
			settleCounters();
			expect(message()).toContain("↑ 1");
			expect(message()).not.toContain("↓");
		});
	});

	test("keeps questions and answers in the current cycle", async () => {
		await withIndicator(async ({ emit, message, settleCounters, ctx }) => {
			emit("agent_start");
			emit("message_end", inputMessage("user", "p".repeat(40)));
			emit("turn_end", assistantUsage(80_000, 20));
			emit("tool_execution_start");
			settleCounters();
			expect(message()).toContain("↑ 10");
			expect(await ctx.ui.select("Question?", ["answer"])).toBe("answer");
			emit("message_end", inputMessage("toolResult", "a".repeat(20)));
			emit("tool_execution_end");
			emit("turn_start");
			emit("turn_end", assistantUsage(85_000, 5));
			settleCounters();
			expect(message()).toContain("↑ 15");
			expect(message()).toContain("↓ 25");
		});
	});

	test("keeps counters across retries until the prompt cycle settles", async () => {
		await withIndicator(({ emit, message, settleCounters }) => {
			emit("agent_start");
			emit("message_end", inputMessage("user", "p".repeat(40)));
			emit("turn_end", assistantUsage(80_000, 20));
			settleCounters();
			emit("agent_end");
			expect(message()).toContain("↑ 10");
			emit("agent_start");
			emit("turn_start");
			emit("message_end", inputMessage("toolResult", "t".repeat(20)));
			emit("turn_end", assistantUsage(85_000, 5));
			settleCounters();
			expect(message()).toContain("↑ 15");
			expect(message()).toContain("↓ 25");
			emit("agent_end");
			emit("agent_settled");
			expect(message()).toBe("");
		});
	});

	test("counts text once and ignores image payloads and tool metadata", async () => {
		await withIndicator(({ emit, message, settleCounters }) => {
			emit("agent_start");
			const event = { message: { role: "toolResult", content: [
				{ type: "text", text: "1234" },
				{ type: "image", data: "x".repeat(400), mimeType: "image/png" },
			], details: { debug: "x".repeat(400) } } };
			emit("message_start", event);
			emit("message_end", event);
			emit("message_end", inputMessage("user", ""));
			settleCounters();
			expect(message()).toContain("↑ 1");
		});
	});

	test("still estimates output while the assistant is streaming", async () => {
		await withIndicator(({ emit, message, settleCounters }) => {
			emit("agent_start");
			emit("message_update", { assistantMessageEvent: { type: "text_start" } });
			emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: "o".repeat(40) } });
			settleCounters();
			expect(message()).toContain("↓ 10");
			emit("turn_end", assistantUsage(80_000, 12));
			settleCounters();
			expect(message()).toContain("↓ 12");
		});
	});
});
