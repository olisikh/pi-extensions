import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	getAgentDir,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { PI_THEME_COLORS } from "./lib/pi-theme.ts";

const WARNING_ENTRY = "pi-lens-warning";

export default async function (pi: ExtensionAPI) {
	// Pi still manages the package and its skills. Only the extension entry
	// point is loaded here so we can scope notification routing to pi-lens.
	const entry = join(getAgentDir(), "npm", "node_modules", "pi-lens", "dist", "index.js");
	let activateLens: ExtensionFactory;
	try {
		({ default: activateLens } = (await import(pathToFileURL(entry).href)) as {
			default: ExtensionFactory;
		});
	} catch (error) {
		console.warn(
			`[pi-lens-warning-history] pi-lens is required at ${entry}; install pi-lens in Pi's agent npm directory. Warning history is disabled for this session.`,
			error,
		);
		return;
	}

	pi.registerEntryRenderer<string>(WARNING_ENTRY, (entry, _options, theme) => {
		if (typeof entry.data !== "string") return undefined;
		return new Text(theme.fg(PI_THEME_COLORS.warning, `WARNING: ${entry.data}`), 1, 0);
	});

	const wrappedUis = new WeakMap<ExtensionContext["ui"], ExtensionContext["ui"]>();
	const withWarningHistory = <T extends ExtensionContext>(ctx: T): T =>
		new Proxy(ctx, {
			get(target, property, receiver) {
				if (property !== "ui" || target.mode !== "tui") {
					return Reflect.get(target, property, receiver);
				}

				// Keep Pi's guarded context getters lazy. pi-lens also compares UI
				// identity across events to decide when its widget needs remounting.
				const ui = target.ui;
				let wrappedUi = wrappedUis.get(ui);
				if (!wrappedUi) {
					wrappedUi = {
						...ui,
						notify(message, level) {
							if (level === "warning" || level === "error") {
								pi.appendEntry(WARNING_ENTRY, message);
							} else {
								ui.notify(message, level);
							}
						},
					};
					wrappedUis.set(ui, wrappedUi);
				}
				return wrappedUi;
			},
		});

	// pi-lens sends these notifications from its event and command contexts.
	await activateLens(new Proxy(pi, {
		get(target, property, receiver) {
			if (property === "on") {
				return (event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) =>
					Reflect.apply(target.on, target, [event, (value: unknown, ctx: ExtensionContext) =>
						handler(value, withWarningHistory(ctx))]);
			}
			if (property === "registerCommand") {
				const registerCommand: ExtensionAPI["registerCommand"] = (name, command) =>
					target.registerCommand(name, {
						...command,
						handler: (args, ctx) => command.handler(args, withWarningHistory(ctx)),
					});
				return registerCommand;
			}
			return Reflect.get(target, property, receiver);
		},
	}));
}
