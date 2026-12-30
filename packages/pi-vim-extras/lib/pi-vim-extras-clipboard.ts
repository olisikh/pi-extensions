import {
	spawn as nodeSpawn,
	spawnSync as nodeSpawnSync,
} from "node:child_process";
import { Buffer } from "node:buffer";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const CLIPBOARD_READ_TIMEOUT_MS = 750;
const CLIPBOARD_READ_MAX_BUFFER_BYTES = 1024 * 1024;
const CLIPBOARD_HELPER_COPY_FAILED_EXIT_CODE = 2;

export type ClipboardWriteFn = (
	text: string,
	signal: AbortSignal,
) => Promise<void>;
export type ClipboardReadFn = () => string | null;

/** The public clipboard injection methods exposed by pi-vim's ModalEditor. */
export type PiVimClipboardEditor = {
	setClipboardFn?: (fn: ClipboardWriteFn) => void;
	setClipboardReadFn?: (fn: ClipboardReadFn) => void;
};

export type PiVimClipboardIO = {
	write: ClipboardWriteFn;
	read: ClipboardReadFn;
};

type EditorFactory = (...args: any[]) => PiVimClipboardEditor;
type PiVimClipboardUI = {
	getEditorComponent?: () => EditorFactory | undefined;
	setEditorComponent?: (factory: EditorFactory | undefined) => void;
};

/**
 * pi-vim exposes setClipboardFn / setClipboardReadFn on its editor instance.
 * Wrapping the currently registered factory keeps pi-vim's editing and mirror
 * policy intact while replacing only the child-process clipboard transport.
 */
export function wrapPiVimClipboardFactory(
	factory: EditorFactory,
	clipboard: PiVimClipboardIO,
): EditorFactory {
	return (...args) => {
		const editor = factory(...args);
		const setWrite = editor.setClipboardFn;
		const setRead = editor.setClipboardReadFn;
		if (typeof setWrite === "function" && typeof setRead === "function") {
			setWrite.call(editor, clipboard.write);
			setRead.call(editor, clipboard.read);
		}
		return editor;
	};
}

/** Install after pi-vim has registered its factory; false means no public seam. */
export function installPiVimClipboardAdapter(
	ui: PiVimClipboardUI,
	clipboard: PiVimClipboardIO,
): boolean {
	if (
		typeof ui.getEditorComponent !== "function" ||
		typeof ui.setEditorComponent !== "function"
	) {
		return false;
	}
	const factory = ui.getEditorComponent.call(ui);
	if (typeof factory !== "function") return false;
	ui.setEditorComponent.call(ui, wrapPiVimClipboardFactory(factory, clipboard));
	return true;
}

/**
 * A packaged Bun Pi executable is not necessarily a script-capable runtime.
 * Bun keeps the actual runtime in argv[0], while execPath can be the Pi binary.
 */
export function getClipboardRuntime(input: {
	bun?: string;
	argv0?: string;
	execPath: string;
}): string {
	return input.bun ? (input.argv0 ?? input.execPath) : input.execPath;
}

export function buildClipboardWriteHelperSource(piModuleUrl: string): string {
	return `
import { copyToClipboard } from ${JSON.stringify(piModuleUrl)};

const chunks = [];
for await (const chunk of process.stdin) {
  chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
}

try {
  await Promise.resolve(copyToClipboard(Buffer.concat(chunks).toString("utf8")));
} catch {
  process.exitCode = ${CLIPBOARD_HELPER_COPY_FAILED_EXIT_CODE};
}
`;
}

export function buildClipboardReadHelperSource(piModuleUrl: string): string {
	return `
import { createRequire } from "node:module";

const require = createRequire(${JSON.stringify(piModuleUrl)});
const clipboard = require("@mariozechner/clipboard");
if (!await clipboard.hasText()) {
  process.exit(0);
}
const text = await clipboard.getText();
if (typeof text === "string") {
  process.stdout.write(text);
}
`;
}

export function buildNativeClipboardWriteHelperSource(piModuleUrl: string): string {
	return `
import { createRequire } from "node:module";
const require = createRequire(${JSON.stringify(piModuleUrl)});
const clipboard = require("@mariozechner/clipboard");
const chunks = [];
for await (const chunk of process.stdin) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
try { await Promise.resolve(clipboard.setText(Buffer.concat(chunks).toString("utf8"))); }
catch { process.exitCode = ${CLIPBOARD_HELPER_COPY_FAILED_EXIT_CODE}; }
`;
}

export function resolveNativePlatformAddon(packageDir: string, platform: string, arch: string, exists = existsSync): string | undefined {
	const path = join(packageDir, "native", platform, "prebuilds", `${platform}-${arch}`, `${platform}-platform.node`);
	return exists(path) ? path : undefined;
}

export function buildNativePlatformReadHelperSource(addon: string): string {
	return `const clipboard = require(${JSON.stringify(addon)});
const text = await clipboard.getText();
if (typeof text === "string") process.stdout.write(text);`;
}

export function buildNativePlatformWriteHelperSource(addon: string): string {
	return `const clipboard = require(${JSON.stringify(addon)});
const chunks = [];
for await (const chunk of process.stdin) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
try { await clipboard.setText(Buffer.concat(chunks).toString("utf8")); }
catch { process.exitCode = ${CLIPBOARD_HELPER_COPY_FAILED_EXIT_CODE}; }`;
}

type ClipboardIOOptions = {
	runtime: string;
	piModuleUrl: string;
	nativeWrite?: boolean;
	nativeAddon?: string;
	spawn?: typeof nodeSpawn;
	spawnSync?: typeof nodeSpawnSync;
	writeStdout?: (chunk: Buffer) => unknown;
};

function createClipboardAbortError(message: string): Error {
	const error = new Error(message);
	error.name = "AbortError";
	return error;
}

function getAbortError(signal: AbortSignal): Error {
	return signal.reason instanceof Error
		? signal.reason
		: createClipboardAbortError("clipboard write aborted");
}

/**
 * Build the official Pi clipboard helpers around an injectable child-process
 * seam. Text is piped on stdin, not interpolated into a command or script.
 */
export function createClipboardIO(options: ClipboardIOOptions): PiVimClipboardIO {
	const spawn = options.spawn ?? nodeSpawn;
	const spawnSync = options.spawnSync ?? nodeSpawnSync;
	const writeStdout =
		options.writeStdout ?? ((chunk: Buffer) => process.stdout.write(chunk));
	const writeSource = options.nativeAddon ? buildNativePlatformWriteHelperSource(options.nativeAddon) : options.nativeWrite
		? buildNativeClipboardWriteHelperSource(options.piModuleUrl)
		: buildClipboardWriteHelperSource(options.piModuleUrl);
	const readSource = options.nativeAddon ? buildNativePlatformReadHelperSource(options.nativeAddon) : buildClipboardReadHelperSource(options.piModuleUrl);

	const write: ClipboardWriteFn = (text, signal) =>
		new Promise<void>((resolve, reject) => {
			if (signal.aborted) {
				reject(getAbortError(signal));
				return;
			}

			let child: ReturnType<typeof nodeSpawn> | null = null;
			let settled = false;
			const stdoutChunks: Buffer[] = [];

			const finish = (error?: unknown): void => {
				if (settled) return;
				settled = true;
				signal.removeEventListener("abort", onAbort);
				if (error !== undefined) reject(error);
				else resolve();
			};

			const killChild = (): void => {
				if (!child || child.exitCode !== null || child.signalCode !== null) return;
				try {
					child.kill("SIGKILL");
				} catch {
					// The abort error remains the useful result if the child is gone.
				}
			};

			const onAbort = (): void => {
				killChild();
				finish(getAbortError(signal));
			};

			try {
				child = spawn(
					options.runtime,
					["--input-type=module", "-e", writeSource],
					{
						stdio: ["pipe", "pipe", "ignore"],
						windowsHide: true,
					},
				);
			} catch (error) {
				finish(error);
				return;
			}

			signal.addEventListener("abort", onAbort, { once: true });
			child.stdout?.on("data", (chunk: Buffer | string) => {
				stdoutChunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
			});
			child.stdout?.on("error", finish);
			child.once("error", finish);
			child.once("close", (code) => {
				if (settled) return;
				if (signal.aborted) {
					finish(getAbortError(signal));
					return;
				}
				if (code === 0) {
					try {
						for (const chunk of stdoutChunks) writeStdout(chunk);
					} catch (error) {
						finish(error);
						return;
					}
					finish();
					return;
				}
				finish(
					new Error(
						code === CLIPBOARD_HELPER_COPY_FAILED_EXIT_CODE
							? "clipboard helper reported a failed copy"
							: `clipboard helper failed with exit code ${code ?? "null"}`,
					),
				);
			});

			if (!child.stdin) {
				killChild();
				finish(new Error("clipboard helper stdin unavailable"));
				return;
			}
			child.stdin.on("error", (error: NodeJS.ErrnoException) => {
				if (signal.aborted) {
					finish(getAbortError(signal));
					return;
				}
				if (error.code === "EPIPE" || error.code === "ERR_STREAM_DESTROYED") return;
				finish(error);
			});
			if (signal.aborted) {
				onAbort();
				return;
			}
			try {
				child.stdin.end(text);
			} catch (error) {
				finish(error);
			}
		});

	const read: ClipboardReadFn = () => {
		try {
			const result = spawnSync(
				options.runtime,
				["--input-type=module", "-e", readSource],
				{
					encoding: "utf8",
					maxBuffer: CLIPBOARD_READ_MAX_BUFFER_BYTES,
					stdio: ["ignore", "pipe", "ignore"],
					timeout: CLIPBOARD_READ_TIMEOUT_MS,
					windowsHide: true,
				},
			);
			if (result.error || result.status !== 0 || result.signal) return null;
			return result.stdout ?? "";
		} catch {
			return null;
		}
	};

	return { write, read };
}

export function resolvePiCodingAgentModuleUrl(packageDir = process.env.PI_PACKAGE_DIR): string | undefined {
	if (packageDir) return pathToFileURL(join(packageDir, "package.json")).href;
	try {
		const resolve = (import.meta as ImportMeta & {
			resolve?: (specifier: string) => string;
		}).resolve;
		const moduleUrl = resolve?.call(import.meta, "@earendil-works/pi-coding-agent");
		if (moduleUrl) return moduleUrl;
	} catch {
		// A standalone Pi bundle may not expose its package through import.meta.
	}

	try {
		const cliPath = process.argv[1];
		if (!cliPath || !existsSync(cliPath)) return undefined;
		let distDir = dirname(realpathSync(cliPath));
		if (basename(distDir) === "bundle") distDir = dirname(distDir);
		const modulePath = join(distDir, "index.js");
		if (
			basename(distDir) === "dist" &&
			basename(dirname(distDir)) === "pi-coding-agent" &&
			existsSync(modulePath)
		) {
			return pathToFileURL(modulePath).href;
		}
	} catch {
		// Bun's virtual executable paths need not exist on the host filesystem.
	}
	return undefined;
}

type ExtensionContext = {
	mode?: string;
	ui: PiVimClipboardUI;
};
type ExtensionAPI = {
	on: (
		event: "session_start",
		handler: (_event: unknown, ctx: ExtensionContext) => void,
	) => void;
};

type ProcessInfo = {
	argv: string[];
	execPath: string;
	versions: { bun?: string };
};

function getProcessInfo(): ProcessInfo | undefined {
	const processLike = (globalThis as typeof globalThis & {
		process?: ProcessInfo;
	}).process;
	return processLike;
}

export function createBunClipboardIO(mode?: string): PiVimClipboardIO | undefined {
	if (mode !== "tui") return undefined;
	const processInfo = getProcessInfo();
	if (!processInfo?.versions.bun) return undefined;
	const piModuleUrl = resolvePiCodingAgentModuleUrl();
	if (!piModuleUrl) return undefined;
	return createClipboardIO({
		nativeAddon: process.env.PI_PACKAGE_DIR ? resolveNativePlatformAddon(process.env.PI_PACKAGE_DIR, process.platform, process.arch) : undefined,
		nativeWrite: Boolean(process.env.PI_PACKAGE_DIR),
		runtime: getClipboardRuntime({ bun: processInfo.versions.bun, argv0: processInfo.argv[0], execPath: processInfo.execPath }),
		piModuleUrl,
	});
}

/**
 * Load after pi-vim so getEditorComponent() returns its factory. This adapter
 * is intentionally a no-op on Node, RPC, older Pi without the getter, or an
 * editor that does not expose pi-vim's clipboard setters.
 */
export default function piVimExtrasClipboard(pi: ExtensionAPI): void {
	pi.on("session_start", (_event, ctx) => {
		const clipboard = createBunClipboardIO(ctx.mode);
		if (clipboard) installPiVimClipboardAdapter(ctx.ui, clipboard);
	});
}
