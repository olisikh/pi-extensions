import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

export const USER_VAR = "PI_ATTENTION_V1";
export type AttentionConfig = { prompts: boolean; finished: boolean; errors: boolean };
export const DEFAULT_CONFIG: AttentionConfig = { prompts: true, finished: true, errors: true };

export function parseConfig(raw: string): AttentionConfig {
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		throw new Error("invalid JSON");
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("expected an object");
	const record = value as Record<string, unknown>;
	for (const key of Object.keys(record)) {
		if (!Object.hasOwn(DEFAULT_CONFIG, key) || typeof record[key] !== "boolean") throw new Error(`invalid option: ${key}`);
	}
	return { ...DEFAULT_CONFIG, ...record } as AttentionConfig;
}

export function loadConfig(path: string, warn: (message: string) => void, legacyPath?: string): AttentionConfig {
	try {
		let raw: string;
		try {
			raw = readFileSync(path, "utf8");
		} catch (error) {
			if (!legacyPath || !(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) throw error;
			raw = readFileSync(legacyPath, "utf8");
		}
		return parseConfig(raw);
	} catch (error) {
		if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) {
			warn("[wezterm-attention] Invalid or unreadable config; using defaults.");
		}
		return { ...DEFAULT_CONFIG };
	}
}

export function oscValue(value: string): string {
	return `\x1b]1337;SetUserVar=${USER_VAR}=${Buffer.from(value).toString("base64")}\x07`;
}

function finalProviderError(ctx: ExtensionContext): boolean {
	const entries = ctx.sessionManager.getBranch();
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type === "message" && entry.message.role === "assistant") return entry.message.stopReason === "error";
	}
	return false;
}

export default function weztermAttention(pi: ExtensionAPI): void {
	const configDir = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
	const config = loadConfig(
		join(getAgentDir(), "olisikh-extensions-config", "wezterm-attention.json"),
		(message) => console.warn(message),
		join(configDir, "pi-wezterm-notify", "config.json"),
	);
	const enabled = Boolean(process.env.WEZTERM_PANE && process.stdout.isTTY && !process.env.TMUX);
	const herdr = process.env.HERDR_ENV === "1" && Boolean(process.env.HERDR_PANE_ID && process.env.HERDR_SOCKET_PATH);
	registerAttention(pi, config, enabled, (value) => process.stdout.write(oscValue(value)), randomUUID().replaceAll("-", ""), herdr);
}

export function registerAttention(
	pi: ExtensionAPI,
	config: AttentionConfig,
	enabled: boolean,
	write: (value: string) => void,
	id: string,
	herdr = false,
): void {
	let herdrPrompts = 0;
	const reportHerdr = (active: boolean) => {
		try { pi.events.emit("herdr:blocked", active ? { active: true, label: "Waiting for input" } : { active: false }); } catch { /* Advisory only. */ }
	};
	let generation = 0;
	let prompt = false;
	let pending = false;
	let active = false;
	let last = "";
	const publish = () => {
		if (!enabled || !active) return;
		const value = `1:${id}:${generation}:${prompt ? 1 : 0}:${pending ? 1 : 0}`;
		if (value === last) return;
		last = value;
		try { write(value); } catch { /* Advisory only. */ }
	};
	const clear = () => {
		if (enabled && active) {
			try { write(""); } catch { /* Advisory only. */ }
		}
		active = false;
		last = "";
	};

	pi.on("session_start", (_event, ctx) => {
		active = ctx.hasUI;
		prompt = false;
		pending = false;
		publish();
	});
	pi.on("ui_prompt_start", () => {
		if (herdr && active && config.prompts) { herdrPrompts++; reportHerdr(true); }
		prompt = config.prompts; publish();
	});
	pi.on("ui_prompt_end", () => {
		if (herdrPrompts > 0) { herdrPrompts--; reportHerdr(false); }
		prompt = false; publish();
	});
	pi.on("agent_start", () => { pending = false; publish(); });
	pi.on("agent_settled", (event, ctx) => {
		const failed = !event.aborted && finalProviderError(ctx);
		pending = failed ? config.errors : config.finished;
		if (pending) generation++;
		publish();
	});
	pi.on("session_shutdown", () => {
		while (herdrPrompts > 0) { herdrPrompts--; reportHerdr(false); }
		clear();
	});
}
