import { EventEmitter } from "node:events";
import { Buffer } from "node:buffer";
import { describe, expect, it } from "bun:test";
import {
	buildNativePlatformReadHelperSource,
	buildNativePlatformWriteHelperSource,
	resolveNativePlatformAddon,
	buildNativeClipboardWriteHelperSource,
	resolvePiCodingAgentModuleUrl,
	createClipboardIO,
	getClipboardRuntime,
	installPiVimClipboardAdapter,
	type PiVimClipboardEditor,
} from "./lib/pi-vim-extras-clipboard.ts";

type Editor = PiVimClipboardEditor & {
	write?: (text: string, signal: AbortSignal) => Promise<void>;
	read?: () => string | null;
};

describe("pi-vim Bun clipboard adapter", () => {
	it("uses packaged Pi's native platform addon without assuming hasText exists", () => {
		const addon = resolveNativePlatformAddon("/pkg", "darwin", "arm64", () => true);
		expect(addon).toBe("/pkg/native/darwin/prebuilds/darwin-arm64/darwin-platform.node");
		expect(buildNativePlatformReadHelperSource(addon!)).toContain("clipboard.getText()");
		expect(buildNativePlatformReadHelperSource(addon!)).not.toContain("hasText");
		expect(buildNativePlatformWriteHelperSource(addon!)).toContain("clipboard.setText");
		expect(resolveNativePlatformAddon("/pkg", "darwin", "arm64", () => false)).toBeUndefined();
	});

	it("uses packaged Pi's native clipboard dependency under Bun", () => {
		const url = resolvePiCodingAgentModuleUrl("/packaged/pi");
		expect(url).toBe("file:///packaged/pi/package.json");
		const source = buildNativeClipboardWriteHelperSource(url!);
		expect(source).toContain('require("@mariozechner/clipboard")');
		expect(source).toContain("clipboard.setText");
		expect(source).not.toContain("copyToClipboard");
	});

	it("selects Bun's script-capable runtime instead of the packaged Pi executable", () => {
		expect(
			getClipboardRuntime({ bun: "1.3.8", argv0: "/runtime/bun", execPath: "/app/pi" }),
		).toBe("/runtime/bun");
		expect(
			getClipboardRuntime({ bun: undefined, argv0: "/runtime/node", execPath: "/runtime/node" }),
		).toBe("/runtime/node");
	});

	it("wraps the official editor factory through its clipboard setters using injected stubs", async () => {
		const writes: string[] = [];
		const editor: Editor = {
			setClipboardFn(fn) {
				this.write = fn;
			},
			setClipboardReadFn(fn) {
				this.read = fn;
			},
		};
		const originalFactory = (token: string) => {
			expect(token).toBe("factory argument");
			return editor;
		};
		let activeFactory = originalFactory;
		const clipboard = {
			write: async (text: string) => {
				writes.push(text);
			},
			read: () => "stub clipboard text",
		};
		const ui = {
			getEditorComponent: () => activeFactory,
			setEditorComponent: (factory: typeof activeFactory | undefined) => {
				if (factory) activeFactory = factory;
			},
		};

		expect(installPiVimClipboardAdapter(ui, clipboard)).toBe(true);
		const mounted = activeFactory("factory argument");
		expect(mounted).toBe(editor);
		await editor.write?.("only a stub write", new AbortController().signal);

		expect(writes).toEqual(["only a stub write"]);
		expect(editor.read?.()).toBe("stub clipboard text");
	});

	it("does not partially adapt an editor without both public clipboard setters", () => {
		let configured = 0;
		const ui = {
			getEditorComponent: () => () => ({ setClipboardFn: () => configured++ }),
			setEditorComponent: () => configured++,
		};

		expect(
			installPiVimClipboardAdapter(ui, {
				write: async () => undefined,
				read: () => null,
			}),
		).toBe(true);
		expect(configured).toBe(1);
		const editor = ui.getEditorComponent()?.();
		expect(editor?.setClipboardFn).toBeDefined();
		expect(configured).toBe(1);
	});

	it("runs injected child-process stubs and sends clipboard text only on stdin", async () => {
		const launches: Array<{ command: string; args: string[]; options: unknown }> = [];
		const syncLaunches: Array<{ command: string; args: string[]; options: unknown }> = [];
		const writesToStdout: Buffer[] = [];
		let childInput = "";
		const spawn = ((command: string, args: string[], options: unknown) => {
			launches.push({ command, args, options });
			const child = new EventEmitter() as EventEmitter & {
				stdin: EventEmitter & { end: (text: string) => void };
				stdout: EventEmitter;
				exitCode: number | null;
				signalCode: string | null;
				kill: () => boolean;
			};
			child.stdin = Object.assign(new EventEmitter(), {
				end(text: string) {
					childInput = text;
					queueMicrotask(() => {
						child.stdout.emit("data", Buffer.from("stubbed terminal output"));
						child.exitCode = 0;
						child.emit("close", 0, null);
					});
				},
			});
			child.stdout = new EventEmitter();
			child.exitCode = null;
			child.signalCode = null;
			child.kill = () => true;
			return child;
		}) as never;
		const spawnSync = ((command: string, args: string[], options: unknown) => {
			syncLaunches.push({ command, args, options });
			return {
				error: undefined,
				status: 0,
				signal: null,
				stdout: "stubbed clipboard read",
			};
		}) as never;
		const clipboard = createClipboardIO({
			runtime: "/runtime/bun",
				piModuleUrl: "file:///pi-coding-agent/index.js",
				spawn,
				spawnSync,
				writeStdout: (chunk) => writesToStdout.push(Buffer.from(chunk)),
			});

		await clipboard.write("clipboard payload", new AbortController().signal);

		expect(launches).toHaveLength(1);
		expect(launches[0].command).toBe("/runtime/bun");
		expect(launches[0].args[0]).toBe("--input-type=module");
		expect(launches[0].args[2]).toContain("copyToClipboard");
		expect(launches[0].args.join(" ")).not.toContain("clipboard payload");
		expect(childInput).toBe("clipboard payload");
		expect(Buffer.concat(writesToStdout).toString()).toBe("stubbed terminal output");

		expect(clipboard.read()).toBe("stubbed clipboard read");
		expect(syncLaunches).toHaveLength(1);
		expect(syncLaunches[0].command).toBe("/runtime/bun");
		expect(syncLaunches[0].args[2]).toContain("@mariozechner/clipboard");
	});
});
