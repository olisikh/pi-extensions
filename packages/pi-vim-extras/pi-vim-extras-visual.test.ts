import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "bun:test";
import { installVisualLineMotion } from "./lib/pi-vim-extras-visual.ts";

// Direct imports need a pi-vim installation with Pi's peer dependencies; Pi's
// managed npm install intentionally omits those because the host supplies them.
const officialPiVimPath = process.env.PI_VIM_OFFICIAL_ENTRY;
const available = !!officialPiVimPath && existsSync(officialPiVimPath);
const ModalEditor = available
	? (await import(pathToFileURL(officialPiVimPath!).href)).ModalEditor
	: undefined;

type Editor = {
	getCursor: () => { line: number; col: number };
	getMode: () => string;
	getRegister: () => string;
	getText: () => string;
	handleInput: (data: string) => void;
	setText: (text: string) => void;
};

function createEditor(text: string): Editor {
	const tui = { requestRender: () => undefined };
	const theme = { fg: (_color: string, value: string) => value };
	const keybindings = { getKeys: () => [], matches: () => false };
	const editor = new ModalEditor(tui as never, theme as never, keybindings as never) as Editor;
	editor.setText(text);
	editor.handleInput("\x1b");
	return editor;
}

function selectVisualLines(editor: Editor, startLine: number, endLine: number): void {
	editor.handleInput("g");
	editor.handleInput("g");
	for (let line = 0; line < startLine; line += 1) editor.handleInput("j");
	editor.handleInput("V");
	for (let line = startLine; line < endLine; line += 1) editor.handleInput("j");
}

describe.skipIf(!available)("pi-vim visual-line J/K adapter (requires official pi-vim)", () => {
	it("moves a block up by a count and supports undo", () => {
		const editor = createEditor("A\nB\nC\nD\nE");
		const uninstall = installVisualLineMotion(editor);
		selectVisualLines(editor, 2, 3);
		editor.handleInput("2"); editor.handleInput("K");
		expect(editor.getText()).toBe("C\nD\nA\nB\nE");
		editor.handleInput("\x1b"); editor.handleInput("u");
		expect(editor.getText()).toBe("A\nB\nC\nD\nE");
		uninstall();
	});

	it("leaves a block at the boundary unchanged", () => {
		const editor = createEditor("A\nB\nC");
		const uninstall = installVisualLineMotion(editor);
		selectVisualLines(editor, 0, 1);
		editor.handleInput("K");
		expect(editor.getText()).toBe("A\nB\nC");
		editor.handleInput("y");
		expect(editor.getRegister()).toBe("A\nB\n");
		uninstall();
	});

	it("moves a selected line block down and keeps its cursor and selection", () => {
		const editor = createEditor("A\nB\nC\nD");
		const uninstall = installVisualLineMotion(editor);
		selectVisualLines(editor, 1, 2);

		editor.handleInput("J");

		expect(editor.getText()).toBe("A\nD\nB\nC");
		expect(editor.getCursor()).toEqual({ line: 3, col: 0 });
		editor.handleInput("y");
		expect(editor.getRegister()).toBe("B\nC\n");
		expect(editor.getCursor()).toEqual({ line: 2, col: 0 });
		uninstall();
	});
});
