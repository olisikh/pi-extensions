// @ts-ignore Pi provides this module at runtime.
import type {
	ExtensionAPI,
	ExtensionContext,
	KeybindingsManager,
	SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
// @ts-ignore Pi provides this module at runtime.
import {
	matchesKey,
	type EditorTheme,
	type TUI,
	visibleWidth,
} from "@earendil-works/pi-tui";
import {
	createDoubleEscState,
	expireDoubleEsc,
	getDoubleEscDebounceMs,
	getHintPosition,
	type HintPosition,
	pressEsc,
	pressOtherKey,
} from "./lib/double-esc.ts";
import { PI_EXTENSION_EVENTS, PI_VIM_MODES } from "./lib/pi-constants.ts";
import type { PiForegroundTheme } from "./lib/pi-theme.ts";
import { PI_THEME_COLORS } from "./lib/pi-theme.ts";
import { installVisualLineMotion } from "./lib/pi-vim-extras-visual.ts";
import { installTranscriptNavigation, type TranscriptNavigationTui } from "./lib/pi-vim-extras-navigation.ts";
import { createBunClipboardIO, wrapPiVimClipboardFactory } from "./lib/pi-vim-extras-clipboard.ts";

const UPPER_STATUS_EVENT = PI_EXTENSION_EVENTS.upperStatusChanged;
const HINT_LABEL = " esc again to abort ";
const HINT_LEFT_OFFSET = 2;

type PiVimEditor = {
	getMode?: () => string;
	getText?: () => string;
	render: (width: number) => string[];
	invalidate: () => void;
	handleInput: (data: string) => void;
	borderColor: (text: string) => string;
};

type EditorFactory = (
	tui: TUI,
	editorTheme: EditorTheme,
	kb: KeybindingsManager,
) => PiVimEditor;

type DoubleEscGuard = {
	guard: () => boolean;
	isHintActive: () => boolean;
	handleOtherKey: () => void;
	clear: () => void;
};

function makeDoubleEscGuard(
	ctx: Pick<ExtensionContext, "isIdle">,
	requestRender: () => void,
): DoubleEscGuard {
	let state = createDoubleEscState();
	let timer: ReturnType<typeof setTimeout> | null = null;
	const clearTimer = (): void => {
		if (timer === null) return;
		clearTimeout(timer);
		timer = null;
	};
	const clear = (): void => {
		clearTimer();
		state = createDoubleEscState();
		requestRender();
	};
	const guard = (): boolean => {
		const result = pressEsc(state, ctx.isIdle?.() ?? true);
		state = result.state;
		if (result.action === "abort") {
			clearTimer();
			return true;
		}
		if (result.action === "suppress") {
			clearTimer();
			timer = setTimeout(() => {
				timer = null;
				state = expireDoubleEsc(state).state;
				requestRender();
			}, getDoubleEscDebounceMs());
			requestRender();
			return false;
		}
		return true;
	};
	return {
		guard,
		isHintActive: () => state.hintActive,
		handleOtherKey: () => {
			if (!state.hintActive) return;
			state = pressOtherKey(state).state;
			clearTimer();
			requestRender();
		},
		clear,
	};
}

function dimHintLabel(
	theme: PiForegroundTheme | null | undefined,
	text: string,
): string {
	try {
		return theme?.fg?.(PI_THEME_COLORS.dim, text) ?? text;
	} catch {
		return text;
	}
}

function extractModeLabel(line: string): string | null {
	const labelStart = line.lastIndexOf("\x1b[7m");
	if (labelStart < 0) {
		const plain = line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
		return plain.match(/─\s*((?:NORMAL|INSERT|VISUAL|EX)(?:\s+[^─]*)?)\s*$/)?.[1]?.trim() ?? null;
	}
	const content = line.slice(labelStart + "\x1b[7m".length);
	const labelEnd = content.search(/\x1b\[(?:0|27)m/);
	const rawLabel = labelEnd < 0 ? content : content.slice(0, labelEnd);
	const label = rawLabel.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").trim();
	return label || null;
}

function stripModeLabel(
	line: string,
	width: number,
	border: (text: string) => string,
): string {
	const labelStart = line.lastIndexOf("\x1b[7m");
	if (labelStart < 0) {
		return extractModeLabel(line) ? border("─".repeat(width)) : line;
	}
	const content = line.slice(0, labelStart);
	return (
		content + border("─".repeat(Math.max(0, width - visibleWidth(content))))
	);
}

function renderHintLine(
	width: number,
	hintLabel: string,
	position: HintPosition,
	border: (text: string) => string,
): string {
	const borderFn = typeof border === "function" ? border : (text: string) => text;
	const hintWidth = visibleWidth(hintLabel);
	if (width <= hintWidth) return borderFn("─".repeat(width));
	const remaining = width - hintWidth;
	switch (position) {
		case "left": {
			const offset = Math.min(HINT_LEFT_OFFSET, remaining);
			return (
				borderFn("─".repeat(offset)) +
				hintLabel +
				borderFn("─".repeat(remaining - offset))
			);
		}
		case "right":
			return borderFn("─".repeat(remaining)) + hintLabel;
		case "center": {
			const left = Math.floor(remaining / 2);
			return (
				borderFn("─".repeat(left)) +
				hintLabel +
				borderFn("─".repeat(remaining - left))
			);
		}
	}
}

function statusMode(editor: PiVimEditor): string {
	const mode = editor.getMode?.() ?? PI_VIM_MODES.insert;
	if (mode !== PI_VIM_MODES.normal) return mode;
	try {
		return editor.getText?.().trim() ? "normal+" : mode;
	} catch {
		return mode;
	}
}

function emitMode(pi: ExtensionAPI, editor: PiVimEditor): void {
	pi.events.emit(UPPER_STATUS_EVENT, {
		version: 1,
		source: "vim",
		mode: statusMode(editor),
	});
}

function installEditorWrapper(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	factory: EditorFactory,
	guard: DoubleEscGuard,
	hintLabel: string,
	hintPosition: HintPosition,
	registerCleanup: (cleanup: () => void) => void,
): EditorFactory {
	return (tui, editorTheme, kb) => {
		const editor = factory(tui, editorTheme, kb);
		const cleanupVisual = installVisualLineMotion(editor);
		const cleanupNavigation = installTranscriptNavigation(editor, tui as unknown as TranscriptNavigationTui);
		let modeLabel: string | null = null;
		let renderWidth = 80;
		const originalRender = editor.render;
		const render = originalRender.bind(editor);
		const renderWrapper = (width: number) => {
			renderWidth = width;
			const lines = render(width);
			if (lines.length === 0) return lines;
			const last = lines.length - 1;
			modeLabel = extractModeLabel(lines[last]);
			lines[last] = stripModeLabel(lines[last], width, editor.borderColor);
			if (guard.isHintActive()) {
				lines[last] = renderHintLine(
					width,
					hintLabel,
					hintPosition,
					editor.borderColor,
				);
			}
			return lines;
		};
		editor.render = renderWrapper;

		const originalInput = editor.handleInput;
		const handleInput = originalInput.bind(editor);
		const inputWrapper = (data: string) => {
			const isEscape = matchesKey(data, "escape");
			if (isEscape && editor.getMode?.() === PI_VIM_MODES.normal) {
				const currentLines = render(renderWidth);
				modeLabel = currentLines.length
					? extractModeLabel(currentLines[currentLines.length - 1])
					: null;
			}
			if (guard.isHintActive() && !isEscape) guard.handleOtherKey();
			if (
				isEscape &&
				editor.getMode?.() === PI_VIM_MODES.normal &&
				modeLabel === "NORMAL" &&
				!guard.guard()
			) {
				return;
			}
			handleInput(data);
			emitMode(pi, editor);
		};
		editor.handleInput = inputWrapper;
		registerCleanup(() => {
			if (editor.handleInput === inputWrapper) editor.handleInput = originalInput;
			if (editor.render === renderWrapper) editor.render = originalRender;
			cleanupNavigation();
			cleanupVisual();
		});

		emitMode(pi, editor);
		return editor;
	};
}

export default function piVimExtras(pi: ExtensionAPI): void {
	let clearGuard: (() => void) | null = null;
	let lastInstalled: unknown;
	let lastSource: unknown;
	const editorCleanups = new Set<() => void>();
	const clearEditors = (): void => {
		for (const cleanup of editorCleanups) cleanup();
		editorCleanups.clear();
	};
	pi.on("session_start", (_event: SessionStartEvent, ctx: ExtensionContext) => {
		clearEditors();
		clearGuard?.();
		clearGuard = null;
		const current = ctx.ui.getEditorComponent?.();
		if (typeof current !== "function") return;
		const source = current === lastInstalled ? lastSource : current;
		if (typeof source !== "function") return;

		let requestRender: (() => void) | null = null;
		const guard = makeDoubleEscGuard(ctx, () => requestRender?.());
		clearGuard = guard.clear;
		const hintLabel = dimHintLabel(ctx.ui.theme, HINT_LABEL);
		const clipboard = createBunClipboardIO(ctx.mode);
		const factory = clipboard
			? wrapPiVimClipboardFactory(source as any, clipboard) as EditorFactory
			: source as EditorFactory;
		const wrapped = installEditorWrapper(
			pi,
			ctx,
			factory,
			guard,
			hintLabel,
			getHintPosition(),
			(cleanup) => editorCleanups.add(cleanup),
		);
		const installed = (tui: TUI, editorTheme: EditorTheme, kb: KeybindingsManager) => {
			requestRender = () => tui.requestRender();
			return wrapped(tui, editorTheme, kb) as never;
		};
		lastSource = source;
		lastInstalled = installed;
		ctx.ui.setEditorComponent(installed);
	});

	pi.on("session_shutdown", () => {
		clearEditors();
		clearGuard?.();
		clearGuard = null;
	});
}
