import { afterAll, expect, mock, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const agentDir = mkdtempSync(join(tmpdir(), "pi-lens-warning-history-"));
const lensDir = join(agentDir, "npm", "node_modules", "pi-lens", "dist");
mkdirSync(lensDir, { recursive: true });
writeFileSync(join(lensDir, "index.js"), `
	export default function (pi) {
		let startupUi;
		pi.on("session_start", (_, ctx) => {
			startupUi = ctx.ui;
			ctx.ui.notify("startup warning", "warning");
		});
		pi.registerCommand("lens-test", {
			async handler(args, ctx) {
				if (startupUi !== ctx.ui) throw new Error("UI identity changed");
				ctx.ui.setStatus("lens", args);
				ctx.ui.notify("command error", "error");
				ctx.ui.notify("command info", "info");
				ctx.ui.notify("default severity");
			},
		});
	}
`);
mock.module("@earendil-works/pi-coding-agent", () => ({ getAgentDir: () => agentDir }));
mock.module("@earendil-works/pi-tui", () => ({
	Text: class {
		constructor(readonly text: string) {}
	},
}));
const { default: activate } = await import("./index.ts");

afterAll(() => {
	mock.restore();
	rmSync(agentDir, { recursive: true, force: true });
});

type Handler = (arg: unknown, ctx: ExtensionContext) => void | Promise<void>;
type Renderer = (entry: { data?: unknown }, options: unknown, theme: unknown) => unknown;

async function runLens(mode: "tui" | "rpc") {
	const events = new Map<string, Handler>();
	const commands = new Map<string, Handler>();
	const renderers = new Map<string, Renderer>();
	const appendEntry = mock();
	const notify = mock();
	const setStatus = mock();
	await activate({
		on: (event: string, handler: Handler) => events.set(event, handler),
		registerCommand: (name: string, command: { handler: Handler }) => commands.set(name, command.handler),
		registerEntryRenderer: (name: string, renderer: Renderer) => renderers.set(name, renderer),
		appendEntry,
	} as unknown as ExtensionAPI);

	const ui = { notify, setStatus };
	const context = { mode, get ui() { return ui; } } as unknown as ExtensionContext;
	await events.get("session_start")!({}, context);
	await commands.get("lens-test")!("ready", context);
	return { appendEntry, notify, setStatus, renderers, ui };
}

test("routes only pi-lens TUI warnings and errors to yellow history entries", async () => {
	const { appendEntry, notify, setStatus, renderers, ui } = await runLens("tui");
	ui.notify("another extension's warning", "warning");
	expect(appendEntry.mock.calls).toEqual([
		["pi-lens-warning", "startup warning"],
		["pi-lens-warning", "command error"],
	]);
	expect(notify.mock.calls).toEqual([
		["command info", "info"],
		["default severity", undefined],
		["another extension's warning", "warning"],
	]);
	expect(setStatus.mock.calls).toEqual([["lens", "ready"]]);
	const fg = mock((color: string, text: string) => `[${color}] ${text}`);
	const renderer = renderers.get("pi-lens-warning")!;
	expect(renderer({ data: "startup warning" }, {}, { fg })).toMatchObject({
		text: "[warning] WARNING: startup warning",
	});
	expect(renderer({}, {}, { fg })).toBeUndefined();
});

test("preserves RPC notifications without adding session entries", async () => {
	const { appendEntry, notify } = await runLens("rpc");
	expect(appendEntry).not.toHaveBeenCalled();
	expect(notify.mock.calls).toEqual([
		["startup warning", "warning"],
		["command error", "error"],
		["command info", "info"],
		["default severity"],
	]);
});
