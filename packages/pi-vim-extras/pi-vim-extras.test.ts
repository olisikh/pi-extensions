import { describe, expect, it, mock } from "bun:test";

mock.module("@earendil-works/pi-tui", () => ({
	matchesKey: (data: string, key: string) => key === "escape" && data === "\x1b",
	visibleWidth: (text: string) =>
		text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").length,
}));

const { default: piVimExtras } = await import("./index.ts");

type Editor = {
	mode: string;
	label: string;
	text: string;
	inputs: string[];
	aborts: number;
	getMode: () => string;
	getText: () => string;
	setText: (text: string) => void;
	borderColor: (text: string) => string;
	render: (width: number) => string[];
	handleInput: (data: string) => void;
};
type Factory = (tui: any, theme: any, kb: any) => Editor;
type Handler = (event: any, ctx: any) => unknown;

function editor(): Editor {
	return {
		mode: "insert",
		label: "INSERT",
		text: "draft",
		inputs: [],
		aborts: 0,
		getMode() {
			return this.mode;
		},
		getText() {
			return this.text;
		},
		setText(text) {
			this.text = text;
		},
		borderColor(text) {
			return `B${text}B`;
		},
		render(width) {
			return [`draft\x1b[7m ${this.label} \x1b[27m`].map((line) => line.slice(0, width));
		},
		handleInput(data) {
			this.inputs.push(data);
			if (data === "\x1b") {
				if (this.mode === "insert" || this.mode === "visual") {
					this.mode = "normal";
					this.label = "NORMAL";
				} else if (this.label.startsWith("NORMAL ") || this.label.startsWith("EX ")) {
					this.label = "NORMAL";
				} else {
					this.aborts += 1;
				}
			} else if (data === "v" && this.mode === "normal") {
				this.mode = "visual";
				this.label = "VISUAL";
			}
		},
	};
}

function harness(options: { factory?: Factory; idle?: boolean } = {}) {
	const handlers = new Map<string, Handler>();
	const emitted: Array<[string, unknown]> = [];
	const renders: number[] = [];
	let currentFactory = options.factory;
	let setCalls = 0;
	const pi = {
		on: (name: string, handler: Handler) => handlers.set(name, handler),
		events: { emit: (name: string, payload: unknown) => emitted.push([name, payload]) },
	};
	piVimExtras(pi as never);
	const ctx = {
		isIdle: () => options.idle ?? false,
		ui: {
			theme: { fg: (_color: string, text: string) => text },
			getEditorComponent: () => currentFactory,
			setEditorComponent: (factory: Factory | undefined) => {
				setCalls += 1;
				currentFactory = factory;
			},
		},
	};
	const sessionStart = () => handlers.get("session_start")?.({}, ctx);
	const sessionShutdown = () => handlers.get("session_shutdown")?.({}, ctx);
	return {
		ctx,
		emitted,
		renders,
		sessionStart,
		sessionShutdown,
		setCalls: () => setCalls,
		getFactory: () => currentFactory,
		mount: () => {
			if (!currentFactory) throw new Error("editor factory was not installed");
			return currentFactory(
				{ requestRender: () => renders.push(1) },
				{},
				{},
			);
		},
	};
}

const modeEvent = (mode: string) => [
	"olisikh:upper-status-changed",
	{ version: 1, source: "vim", mode },
] as const;

describe("pi-vim extras wrapper", () => {
	it("guards Escape with a plain upstream mode label", () => {
		const original = editor();
		original.render = () => [`────\x1b[0m ${original.label} `];
		const h = harness({ factory: () => original });
		h.sessionStart();
		const mounted = h.mount();
		mounted.mode = "normal"; mounted.label = "NORMAL";
		expect(mounted.render(40).join("")).not.toContain("NORMAL");
		mounted.handleInput("\x1b");
		expect(mounted.aborts).toBe(0);
		mounted.handleInput("\x1b");
		expect(mounted.aborts).toBe(1);
		h.sessionShutdown();
	});

	it("restores the original editor methods on session shutdown", () => {
		const original = editor();
		const input = original.handleInput;
		const render = original.render;
		const h = harness({ factory: () => original });
		h.sessionStart();
		h.mount();
		h.sessionShutdown();
		expect(original.handleInput).toBe(input);
		expect(original.render).toBe(render);
	});

	it("wraps the editor factory already installed by pi-vim", () => {
		const original = editor();
		const args: unknown[][] = [];
		const h = harness({
			factory: (...values: any[]) => {
				args.push(values);
				return original;
			},
		});

		h.sessionStart();
		const mounted = h.mount();
		const lines = mounted.render(40);

		expect(h.setCalls()).toBe(1);
		expect(args).toHaveLength(1);
		expect(args[0]).toHaveLength(3);
		expect(mounted).toBe(original);
		expect(lines.join("\n")).not.toContain("INSERT");
		expect(lines.join("\n")).toContain("B");
		expect(h.emitted[0]).toEqual(modeEvent("insert"));
	});

	it("does not replace the stock editor when pi-vim has not installed a factory", () => {
		const h = harness();

		h.sessionStart();

		expect(h.setCalls()).toBe(0);
		expect(h.getFactory()).toBeUndefined();
	});

	it("does not stack abort guards across repeated session starts", () => {
		const h = harness({ factory: () => editor(), idle: false });
		h.sessionStart();
		h.sessionStart();
		const mounted = h.mount();
		mounted.mode = "normal"; mounted.label = "NORMAL";
		const before = h.emitted.length;
		mounted.handleInput("l");
		expect(h.emitted.length - before).toBe(1);
		mounted.handleInput("\x1b"); mounted.handleInput("\x1b");
		expect(mounted.aborts).toBe(1);
		h.sessionShutdown();
	});

	it("requires a second Escape to abort while the agent is busy and renders a hint", () => {
		const h = harness({ factory: () => editor(), idle: false });
		h.sessionStart();
		const mounted = h.mount();
		mounted.mode = "normal";
		mounted.label = "NORMAL";

		mounted.handleInput("\x1b");
		expect(mounted.inputs).toEqual([]);
		expect(mounted.render(40).join("\n")).toContain("esc again to abort");
		expect(h.renders).toHaveLength(1);

		mounted.handleInput("\x1b");
		expect(mounted.inputs).toEqual(["\x1b"]);
		expect(mounted.aborts).toBe(1);
	});

	it("passes modal Escape through for insert, visual, pending, and ex states", () => {
		for (const setup of [
			{ mode: "insert", label: "INSERT" },
			{ mode: "visual", label: "VISUAL" },
			{ mode: "normal", label: "NORMAL d_" },
			{ mode: "normal", label: "EX :q_" },
		]) {
			const h = harness({ factory: () => editor(), idle: false });
			h.sessionStart();
			const mounted = h.mount();
			mounted.mode = setup.mode;
			mounted.label = setup.label;
			mounted.render(40);

			mounted.handleInput("\x1b");

			expect(mounted.inputs).toEqual(["\x1b"]);
			expect(mounted.aborts).toBe(0);
		}
	});

	it("checks pending commands using the current label, not a stale render", () => {
		const h = harness({ factory: () => editor(), idle: false });
		h.sessionStart();
		const mounted = h.mount();
		mounted.mode = "normal";
		mounted.label = "NORMAL";
		mounted.render(40);
		mounted.label = "NORMAL d_";
		mounted.handleInput("\x1b");
		expect(mounted.inputs).toEqual(["\x1b"]);
		expect(mounted.aborts).toBe(0);
	});

	it("reports NORMAL+ for a non-empty normal-mode prompt", () => {
		const h = harness({ factory: () => editor(), idle: false });
		h.sessionStart();
		const mounted = h.mount();
		mounted.mode = "normal";
		mounted.label = "NORMAL";
		mounted.text = "draft";

		mounted.handleInput("x");

		expect(h.emitted.at(-1)).toEqual(modeEvent("normal+"));
	});

	it("clears the abort hint on another key and cancels its pending timeout at shutdown", () => {
		const h = harness({ factory: () => editor(), idle: false });
		h.sessionStart();
		const mounted = h.mount();
		mounted.mode = "normal";
		mounted.label = "NORMAL";

		mounted.handleInput("\x1b");
		mounted.handleInput("x");

		expect(mounted.render(40).join("\n")).not.toContain("esc again to abort");
		expect(mounted.inputs).toEqual(["x"]);
		expect(h.renders).toHaveLength(2);
		h.sessionShutdown();
	});
});
