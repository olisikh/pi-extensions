// Adapts the official ModalEditor. These runtime members are private upstream;
// leave the original editor unchanged if its contract is not present.
export function installVisualLineMotion(editor: any): () => void {
	const methods = ["handleInput", "getMode", "getCursor", "getVisualAnchor", "getLines", "takeTotalCount", "clearRepeatState", "applySyntheticEdit"];
	if (!methods.every((name) => typeof editor[name] === "function") || !Array.isArray(editor.state?.lines)) return () => {};
	const original = editor.handleInput;
	function handleInput(data: string): void {
		if (editor.getMode() !== "visual-line" || (data !== "J" && data !== "K") || editor.pendingG || editor.pendingMotion) {
			original.call(editor, data);
			return;
		}
		const direction = data === "J" ? 1 : -1;
		const count = editor.takeTotalCount(1);
		const anchor = editor.getVisualAnchor();
		const cursor = editor.getCursor();
		const start = Math.min(anchor.line, cursor.line);
		const end = Math.max(anchor.line, cursor.line);
		const lines = editor.getLines();
		const distance = Math.min(count, direction < 0 ? start : lines.length - 1 - end);
		if (distance <= 0) return;
		editor.clearRepeatState();
		editor.applySyntheticEdit(() => {
			const state = editor.state;
			const selected = state.lines.splice(start, end - start + 1);
			state.lines.splice(start + direction * distance, 0, ...selected);
			state.cursorLine = cursor.line + direction * distance;
			state.cursorCol = cursor.col;
			editor.visualAnchor = { ...anchor, line: anchor.line + direction * distance };
			editor.preferredVisualCol = null;
			editor.tui?.requestRender?.();
		});
	}
	editor.handleInput = handleInput;
	return () => { if (editor.handleInput === handleInput) editor.handleInput = original; };
}
