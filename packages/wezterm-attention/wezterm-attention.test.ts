import { describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
mock.module("@earendil-works/pi-coding-agent", () => ({ getAgentDir: () => "/tmp/pi-agent" }));
const { DEFAULT_CONFIG, loadConfig, oscValue, parseConfig, registerAttention } = await import("./index.ts");

const id = "a".repeat(32);
function harness(config = DEFAULT_CONFIG, enabled = true, hasUI = true) {
	const handlers = new Map<string, (...args: any[]) => void>();
	const writes: string[] = [];
	const pi = { on: (name: string, callback: (...args: any[]) => void) => handlers.set(name, callback) } as unknown as ExtensionAPI;
	registerAttention(pi, config, enabled, (value) => writes.push(value), id);
	let branch: unknown[] = [];
	const ctx = { hasUI, sessionManager: { getBranch: () => branch } };
	const emit = (name: string, event: unknown = {}) => handlers.get(name)?.(event, ctx);
	return { writes, emit, branch: (value: unknown[]) => { branch = value; } };
}
const message = (stopReason: string) => ({ type: "message", message: { role: "assistant", stopReason } });

describe("Herdr prompt reporting", () => {
	test("reports blocking UI even when direct WezTerm signaling is disabled", () => {
		const handlers = new Map<string, (...args: any[]) => void>();
		const events: unknown[] = [];
		const pi = {
			on: (name: string, callback: (...args: any[]) => void) => handlers.set(name, callback),
			events: { emit: (name: string, data: unknown) => events.push([name, data]) },
		} as unknown as ExtensionAPI;
		registerAttention(pi, DEFAULT_CONFIG, false, () => { throw new Error("unexpected OSC"); }, id, true);
		handlers.get("session_start")?.({}, { hasUI: true });
		handlers.get("ui_prompt_start")?.({});
		handlers.get("ui_prompt_end")?.({});
		expect(events).toEqual([
			["herdr:blocked", { active: true, label: "Waiting for input" }],
			["herdr:blocked", { active: false }],
		]);
	});
	test("balances nested prompts on shutdown and ignores headless sessions", () => {
		const handlers = new Map<string, (...args: any[]) => void>();
		const events: any[] = [];
		const pi = { on: (name: string, callback: (...args: any[]) => void) => handlers.set(name, callback),
			events: { emit: (_name: string, data: unknown) => events.push(data) } } as unknown as ExtensionAPI;
		registerAttention(pi, DEFAULT_CONFIG, false, () => {}, id, true);
		handlers.get("session_start")?.({}, { hasUI: false });
		handlers.get("ui_prompt_start")?.({});
		expect(events).toEqual([]);
		handlers.get("session_start")?.({}, { hasUI: true });
		handlers.get("ui_prompt_start")?.({}); handlers.get("ui_prompt_start")?.({});
		handlers.get("ui_prompt_end")?.({}); handlers.get("session_shutdown")?.({});
		expect(events.map((event) => event.active)).toEqual([true, true, false, false]);
	});
});

describe("WezTerm attention lifecycle", () => {
	test("prompt, completion, restart and shutdown", () => {
		const h = harness();
		h.emit("session_start"); h.emit("agent_start"); h.emit("ui_prompt_start"); h.emit("ui_prompt_end");
		h.branch([message("stop")]); h.emit("agent_settled"); h.emit("agent_start"); h.emit("session_shutdown");
		expect(h.writes).toEqual([`1:${id}:0:0:0`, `1:${id}:0:1:0`, `1:${id}:0:0:0`, `1:${id}:1:0:1`, `1:${id}:1:0:0`, ""]);
	});
	test("uses the final assistant response rather than an earlier retry failure", () => {
		const h = harness({ prompts: true, finished: false, errors: true });
		h.emit("session_start"); h.branch([message("error"), message("stop")]); h.emit("agent_settled");
		expect(h.writes).toEqual([`1:${id}:0:0:0`]);
		h.branch([message("error")]); h.emit("agent_settled");
		expect(h.writes.at(-1)).toBe(`1:${id}:1:0:1`);
	});
	test("aborts use finished setting instead of stale error", () => {
		const h = harness({ prompts: false, finished: true, errors: false });
		h.emit("session_start"); h.emit("ui_prompt_start"); h.branch([message("error")]); h.emit("agent_settled", { aborted: true });
		expect(h.writes).toEqual([`1:${id}:0:0:0`, `1:${id}:1:0:1`]);
	});
	test("disabled and headless sessions emit no control sequence", () => {
		for (const h of [harness(DEFAULT_CONFIG, false), harness(DEFAULT_CONFIG, true, false)]) {
			h.emit("session_start"); h.emit("ui_prompt_start"); h.emit("agent_settled"); h.emit("session_shutdown");
			expect(h.writes).toEqual([]);
		}
	});
	test("reload clears old value and reinitializes", () => {
		const h = harness(); h.emit("session_start"); h.emit("session_shutdown"); h.emit("session_start");
		expect(h.writes).toEqual([`1:${id}:0:0:0`, "", `1:${id}:0:0:0`]);
	});
	test("write failures do not affect the agent", () => {
		const handlers = new Map<string, (...args: any[]) => void>();
		const pi = { on: (name: string, callback: (...args: any[]) => void) => handlers.set(name, callback) } as unknown as ExtensionAPI;
		registerAttention(pi, DEFAULT_CONFIG, true, () => { throw new Error("broken"); }, id);
		expect(() => handlers.get("session_start")?.({}, { hasUI: true })).not.toThrow();
	});
});

describe("configuration and protocol", () => {
	test("defaults, overrides and strict validation", () => {
		expect(parseConfig('{}')).toEqual(DEFAULT_CONFIG);
		expect(parseConfig('{"prompts":false}').prompts).toBe(false);
		for (const input of ["{", "[]", '{"errors":"yes"}', '{"unknown":true}', '{"toString":true}']) expect(() => parseConfig(input)).toThrow();
	});
	test("missing file defaults silently; malformed config warns", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-attention-")); const path = join(dir, "config.json"); const warnings: string[] = [];
		try {
			expect(loadConfig(path, (s) => warnings.push(s))).toEqual(DEFAULT_CONFIG);
			expect(warnings).toHaveLength(0);
			writeFileSync(path, "{"); expect(loadConfig(path, (s) => warnings.push(s))).toEqual(DEFAULT_CONFIG);
			expect(warnings).toHaveLength(1);
		} finally { rmSync(dir, { recursive: true, force: true }); }
	});
	test("prefers the new config and falls back only when it is missing", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-attention-migration-"));
		const current = join(dir, "wezterm-attention.json");
		const legacy = join(dir, "legacy.json");
		const warnings: string[] = [];
		try {
			writeFileSync(legacy, '{"prompts":false}');
			expect(loadConfig(current, (s) => warnings.push(s), legacy).prompts).toBe(false);
			writeFileSync(current, '{"prompts":true,"errors":false}');
			expect(loadConfig(current, (s) => warnings.push(s), legacy)).toEqual({ prompts: true, finished: true, errors: false });
			writeFileSync(current, "{");
			expect(loadConfig(current, (s) => warnings.push(s), legacy)).toEqual(DEFAULT_CONFIG);
			expect(warnings).toHaveLength(1);
		} finally { rmSync(dir, { recursive: true, force: true }); }
	});
	test("OSC uses fixed variable name and base64 data", () => {
		const hostile = "\x07\x1b]malicious";
		const out = oscValue(hostile);
		expect(out).toBe(`\x1b]1337;SetUserVar=PI_ATTENTION_V1=${Buffer.from(hostile).toString("base64")}\x07`);
		expect(out.slice(1, -1)).not.toContain("\x1b");
	});
});
