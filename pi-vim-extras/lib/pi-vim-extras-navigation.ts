/**
 * Adds the fullscreen-only transcript motions supported by pi-vim's TUI seam.
 * Install on the editor returned by the existing pi-vim factory; no Pi runtime
 * imports are needed, so regular TUIs safely keep their original input path.
 */
export type TranscriptNavigationEditor = {
	getMode?: () => string;
	getText?: () => string;
	pendingExCommand?: string | null;
	handleInput: (data: string) => void;
};

export type TranscriptNavigationTui = {
	scrollToTop?: () => void;
	scrollToBottom?: () => void;
	openSearch?: () => void;
	toggleSearch?: () => void;
};

const OPERATOR_KEYS = new Set(["d", "c", "y"]);

function isDigit(data: string): boolean {
	return /^[0-9]$/.test(data);
}

function isCountStarter(data: string): boolean {
	return /^[1-9]$/.test(data);
}

/**
 * Wrap a pi-vim editor with fullscreen transcript navigation.
 *
 * Bare `gg` / `G` scroll the transcript only when the prompt is blank. `/`
 * opens Pi's transcript search in Normal mode. Counts and pending operators
 * remain owned by pi-vim. The returned cleanup restores the exact handler and
 * flushes a lone buffered `g` so teardown cannot drop user input.
 */
export function installTranscriptNavigation(
	editor: TranscriptNavigationEditor,
	tui: TranscriptNavigationTui,
): () => void {
	const originalHandleInput = editor.handleInput;
	let bufferedG = false;
	let countPending = false;
	let operatorPending = false;
	let operatorGPending = false;
	let operatorTextObjectPending = false;
	let motionGPending = false;
	let charArgumentPending = false;
	let installed = true;

	const isNormalMode = (): boolean => {
		try {
			return editor.getMode?.() === "normal" && editor.pendingExCommand == null;
		} catch {
			return false;
		}
	};

	const hasEmptyPrompt = (): boolean => {
		try {
			const text = editor.getText?.();
			return typeof text === "string" && text.trim().length === 0;
		} catch {
			return false;
		}
	};

	const resetInputContext = (): void => {
		countPending = false;
		operatorPending = false;
		operatorGPending = false;
		operatorTextObjectPending = false;
		motionGPending = false;
		charArgumentPending = false;
	};

	const trackInputContext = (data: string): void => {
		if (!isNormalMode()) {
			resetInputContext();
			return;
		}
		if (charArgumentPending) {
			resetInputContext();
			return;
		}
		if (["f", "F", "t", "T", "r"].includes(data)) {
			charArgumentPending = true;
			return;
		}

		if (motionGPending) {
			if (!isDigit(data)) motionGPending = false;
			return;
		}

		if (operatorTextObjectPending) {
			if (!isDigit(data)) {
				operatorTextObjectPending = false;
				operatorPending = false;
			}
			return;
		}

		if (operatorGPending) {
			if (!isDigit(data)) {
				operatorGPending = false;
				operatorPending = false;
			}
			return;
		}

		if (operatorPending) {
			if (isDigit(data)) return;
			if (data === "g") {
				operatorGPending = true;
				return;
			}
			if (data === "i" || data === "a") {
				operatorTextObjectPending = true;
				return;
			}
			operatorPending = false;
			return;
		}

		if (countPending) {
			if (isDigit(data)) return;
			countPending = false;
			if (OPERATOR_KEYS.has(data)) operatorPending = true;
			else if (data === "g") motionGPending = true;
			return;
		}

		if (isCountStarter(data)) {
			countPending = true;
		} else if (OPERATOR_KEYS.has(data)) {
			operatorPending = true;
		} else if (data === "g") {
			motionGPending = true;
		}
	};

	const forward = (data: string): void => {
		trackInputContext(data);
		originalHandleInput.call(editor, data);
	};

	const flushBufferedG = (): void => {
		if (!bufferedG) return;
		bufferedG = false;
		forward("g");
	};

	const wrappedHandleInput = (data: string): void => {
		if (!installed) {
			originalHandleInput.call(editor, data);
			return;
		}

		if (bufferedG) {
			if (
				data === "g" &&
				isNormalMode() &&
				hasEmptyPrompt() &&
				typeof tui.scrollToTop === "function"
			) {
				bufferedG = false;
				tui.scrollToTop.call(tui);
				return;
			}
			flushBufferedG();
		}
		if (charArgumentPending) {
			forward(data);
			return;
		}

		if (
			data === "g" &&
			isNormalMode() &&
			hasEmptyPrompt() &&
			typeof tui.scrollToTop === "function" &&
			!countPending &&
			!operatorPending &&
			!motionGPending
		) {
			bufferedG = true;
			return;
		}

		if (
			data === "G" &&
			isNormalMode() &&
			hasEmptyPrompt() &&
			typeof tui.scrollToBottom === "function" &&
			!countPending &&
			!operatorPending &&
			!motionGPending
		) {
			tui.scrollToBottom.call(tui);
			return;
		}

		if (
			data === "/" &&
			isNormalMode() &&
			(typeof tui.openSearch === "function" || typeof tui.toggleSearch === "function") &&
			!countPending &&
			!operatorPending &&
			!operatorGPending &&
			!operatorTextObjectPending &&
			!motionGPending
		) {
			(tui.openSearch ?? tui.toggleSearch)?.call(tui);
			return;
		}

		forward(data);
	};

	editor.handleInput = wrappedHandleInput;

	return (): void => {
		if (!installed) return;
		installed = false;
		flushBufferedG();
		if (editor.handleInput === wrappedHandleInput) {
			editor.handleInput = originalHandleInput;
		}
	};
}
