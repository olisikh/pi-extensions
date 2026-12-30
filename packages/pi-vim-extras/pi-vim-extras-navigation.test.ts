import { describe, expect, it } from "bun:test";
import { installTranscriptNavigation } from "./lib/pi-vim-extras-navigation.ts";

type Editor = {
	mode: string;
	text: string;
	inputs: string[];
	getMode: () => string;
	getText: () => string;
	handleInput: (data: string) => void;
};

type Tui = {
	scrollToTop?: () => void;
	scrollToBottom?: () => void;
	openSearch?: () => void;
};

function harness(options: { mode?: string; text?: string; fullscreen?: boolean } = {}) {
	const calls = { top: 0, bottom: 0, search: 0 };
	const editor: Editor = {
		mode: options.mode ?? "normal",
		text: options.text ?? "",
		inputs: [],
		getMode() {
			return this.mode;
		},
		getText() {
			return this.text;
		},
		handleInput(data) {
			this.inputs.push(data);
		},
	};
	const tui: Tui = options.fullscreen === false
		? {}
		: {
				scrollToTop: () => calls.top++,
				scrollToBottom: () => calls.bottom++,
				openSearch: () => calls.search++,
			};
	const cleanup = installTranscriptNavigation(editor, tui);
	return { calls, cleanup, editor };
}

describe("pi-vim fullscreen transcript navigation adapter", () => {
	it("uses Pi 1.10 toggleSearch when openSearch is unavailable", () => {
		let calls = 0;
		const inputs: string[] = [];
		const editor = { getMode: () => "normal", getText: () => "draft", handleInput: (data: string) => inputs.push(data) };
		const cleanup = installTranscriptNavigation(editor, { toggleSearch: () => { calls++; } });
		editor.handleInput("/");
		expect(calls).toBe(1);
		expect(inputs).toEqual([]);
		cleanup();
	});

	it("maps uncounted gg, G, and / to fullscreen transcript actions on an empty prompt", () => {
		const { calls, editor } = harness();

		editor.handleInput("g");
		expect(editor.inputs).toEqual([]);
		editor.handleInput("g");
		editor.handleInput("G");
		editor.handleInput("/");

		expect(calls).toEqual({ top: 1, bottom: 1, search: 1 });
		expect(editor.inputs).toEqual([]);
	});

	it("allows empty and whitespace-only prompts to jump to transcript boundaries", () => {
		const { calls, editor } = harness({ text: " \t\n " });

		editor.handleInput("g");
		editor.handleInput("g");
		editor.text = "";
		editor.handleInput("G");

		expect(calls).toEqual({ top: 1, bottom: 1, search: 0 });
		expect(editor.inputs).toEqual([]);
	});

	it("keeps gg and G as prompt-buffer input for nonempty prompts", () => {
		const { calls, editor } = harness({ text: "draft" });

		editor.handleInput("g");
		editor.handleInput("g");
		editor.handleInput("G");

		expect(calls).toEqual({ top: 0, bottom: 0, search: 0 });
		expect(editor.inputs).toEqual(["g", "g", "G"]);
	});

	it("passes counted gg and G through without discarding the count", () => {
		const { calls, editor } = harness();

		for (const key of ["2", "g", "g", "3", "G"]) editor.handleInput(key);

		expect(calls).toEqual({ top: 0, bottom: 0, search: 0 });
		expect(editor.inputs).toEqual(["2", "g", "g", "3", "G"]);
	});

	it("does not steal transcript keys from pending operators", () => {
		const { calls, editor } = harness();

		for (const key of ["d", "g", "g", "y", "G"]) editor.handleInput(key);

		expect(calls).toEqual({ top: 0, bottom: 0, search: 0 });
		expect(editor.inputs).toEqual(["d", "g", "g", "y", "G"]);
	});

	it("keeps find and replace arguments out of transcript navigation", () => {
		for (const prefix of ["f", "F", "t", "T", "r"]) {
			for (const target of ["G", "/", "g"]) {
				const { calls, editor } = harness();
				editor.handleInput(prefix);
				editor.handleInput(target);
				expect(calls).toEqual({ top: 0, bottom: 0, search: 0 });
				expect(editor.inputs).toEqual([prefix, target]);
			}
		}
	});

	it("replays a delayed g exactly when it is not the start of gg", () => {
		const { editor } = harness();

		for (const key of ["g", "j"]) editor.handleInput(key);

		expect(editor.inputs).toEqual(["g", "j"]);
	});

	it("rechecks the prompt before completing a buffered gg", () => {
		const { calls, editor } = harness();

		editor.handleInput("g");
		editor.text = "draft";
		editor.handleInput("g");

		expect(calls.top).toBe(0);
		expect(editor.inputs).toEqual(["g", "g"]);
	});

	it("does not steal slash from a count or pending operator", () => {
		const { calls, editor } = harness();

		for (const key of ["2", "/", "d", "/"]) editor.handleInput(key);

		expect(calls.search).toBe(0);
		expect(editor.inputs).toEqual(["2", "/", "d", "/"]);
	});

	it("resumes transcript navigation after a counted command or completed operator", () => {
		const { calls, editor } = harness();

		for (const key of ["2", "G", "d", "g", "g", "g", "g"])
			editor.handleInput(key);

		expect(calls).toEqual({ top: 1, bottom: 0, search: 0 });
		expect(editor.inputs).toEqual(["2", "G", "d", "g", "g"]);
	});

	it("flushes a lone buffered g during cleanup", () => {
		const { cleanup, editor } = harness();

		editor.handleInput("g");
		cleanup();

		expect(editor.inputs).toEqual(["g"]);
	});

	it("keeps all input unchanged when fullscreen transcript capabilities are absent", () => {
		const { calls, editor } = harness({ fullscreen: false });

		for (const key of ["g", "g", "G", "/"]) editor.handleInput(key);

		expect(calls).toEqual({ top: 0, bottom: 0, search: 0 });
		expect(editor.inputs).toEqual(["g", "g", "G", "/"]);
	});

	it("does not handle transcript keys outside normal mode", () => {
		const { calls, editor } = harness({ mode: "visual" });

		for (const key of ["g", "g", "G", "/"]) editor.handleInput(key);

		expect(calls).toEqual({ top: 0, bottom: 0, search: 0 });
		expect(editor.inputs).toEqual(["g", "g", "G", "/"]);
	});

	it("opens fullscreen search in normal mode even when the prompt is nonempty", () => {
		const { calls, editor } = harness({ text: "draft" });

		editor.handleInput("/");

		expect(calls.search).toBe(1);
		expect(editor.inputs).toEqual([]);
	});

	it("restores the original handler on cleanup", () => {
		const { cleanup, editor } = harness();

		cleanup();
		editor.handleInput("g");

		expect(editor.inputs).toEqual(["g"]);
	});
});
