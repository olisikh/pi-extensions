/**
 * A minimal, useful startup header for Pi.
 *
 * Shows:
 *   - interactive startup time
 *   - loaded extension count
 *   - installed skill count + approximate on-disk skill token size
 *   - the most recent previous session for this directory
 *   - least-used skills, ranked from local session history (cached)
 *
 * Run `/welcome` to toggle a detailed breakdown.
 */


import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { execFile } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdir, readdir, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { PiTextTheme } from "./lib/pi-theme.ts";
import { PI_THEME_COLORS } from "./lib/pi-theme.ts";
import type { PiRenderTui } from "./lib/pi-tui.ts";
import { getArtworkLines } from "./lib/ansi-artwork.ts";
import { ARTWORKS, pickArtwork } from "./artworks/index.ts";
import { recordSessionReplacement, sessionReadyMs } from "./session-timing.ts";

type SkillInfo = {
	name: string;
	path: string;
	bytes: number;
	tokens: number;
};

type UsageEntry = {
	sessions: number;
	lastUsed: number;
};

type UsageCacheFile = {
	mtimeMs: number;
	size: number;
	skills: string[];
};

type UsageCache = {
	version: 1;
	files: Record<string, UsageCacheFile>;
};

type ResumeInfo = {
	file: string;
	ageMs: number;
	title?: string;
};

type PluginLoadTiming = {
	name: string;
	importMs: number;
	factoryMs: number;
	totalMs: number;
};

type StartupStageTiming = {
	name: string;
	ms: number;
};

type HeaderTui = PiRenderTui;

interface WelcomeComponent {
	render(width: number): string[];
	invalidate(): void;
}

const CACHE_VERSION = 1 as const;

function formatDuration(ms: number): string {
	if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
	return `${(ms / 1000).toFixed(2)}s`;
}

function formatTimingMs(ms: number): string {
	if (ms <= 0) return "0ms";
	if (ms < 1000) return `${ms}ms`;
	return `${(ms / 1000).toFixed(2)}s`;
}

function formatAge(ms: number): string {
	const minutes = Math.floor(ms / 60_000);
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h ago`;
	const days = Math.floor(hours / 24);
	return `${days}d ago`;
}

function formatTokens(tokens: number): string {
	if (tokens >= 1_000_000) return `~${(tokens / 1_000_000).toFixed(1)}M`;
	if (tokens >= 10_000) return `~${Math.round(tokens / 1000)}k`;
	if (tokens >= 1000) return `~${(tokens / 1000).toFixed(1)}k`;
	return `~${tokens}`;
}

function normalizePath(path: string): string {
	return resolve(path);
}

function extractText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part: any) => {
			if (typeof part === "string") return part;
			if (part && typeof part.text === "string") return part.text;
			return "";
		})
		.join("\n");
}

function excerpt(text: string, max = 58): string {
	const cleaned = text.replace(/\s+/g, " ").trim();
	if (!cleaned) return "";
	if (cleaned.length <= max) return cleaned;
	return `${cleaned.slice(0, max - 1).trimEnd()}...`;
}

function collectSkillPaths(value: unknown, paths: Set<string>, depth = 0): void {
	if (depth > 6 || value == null) return;
	if (typeof value === "string") {
		if (!value.includes("SKILL.md")) return;
		for (const match of value.matchAll(/(\/[^\s"'`]+?\/SKILL\.md)/g)) {
			paths.add(normalizePath(match[1]));
		}
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) collectSkillPaths(item, paths, depth + 1);
		return;
	}
	if (typeof value === "object") {
		for (const child of Object.values(value as Record<string, unknown>)) {
			collectSkillPaths(child, paths, depth + 1);
		}
	}
}

function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

function cacheFilePath(): string {
	return join(agentDir(), "cache", "pi-welcome-usage.json");
}

function loadCacheSync(): UsageCache | null {
	const file = cacheFilePath();
	if (!existsSync(file)) return null;
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		if (parsed?.version !== CACHE_VERSION || typeof parsed.files !== "object") return null;
		return parsed as UsageCache;
	} catch {
		return null;
	}
}

async function saveCache(cache: UsageCache): Promise<void> {
	const file = cacheFilePath();
	const dir = dirname(file);
	await mkdir(dir, { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	await writeFile(tmp, JSON.stringify(cache));
	await rename(tmp, file);
}

function aggregateUsage(
	cache: UsageCache,
	skillPaths: string[],
): Map<string, UsageEntry> {
	const known = new Set(skillPaths);
	const result = new Map<string, UsageEntry>();
	for (const path of skillPaths) result.set(path, { sessions: 0, lastUsed: 0 });

	for (const file of Object.values(cache.files)) {
		for (const rawPath of file.skills ?? []) {
			const path = normalizePath(rawPath);
			if (!known.has(path)) continue;
			const entry = result.get(path)!;
			entry.sessions += 1;
			entry.lastUsed = Math.max(entry.lastUsed, file.mtimeMs ?? 0);
		}
	}
	return result;
}

async function listSessionFiles(root: string): Promise<string[]> {
	const out: string[] = [];
	async function walk(dir: string): Promise<void> {
		let entries;
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) await walk(full);
			else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(full);
		}
	}
	await walk(root);
	return out;
}

async function scanSessionFile(
	file: string,
	pathToSkill: Map<string, string>,
	nameToPaths: Map<string, string[]>,
): Promise<string[]> {
	const found = new Set<string>();
	const input = createReadStream(file, { encoding: "utf8" });
	const rl = createInterface({ input, crlfDelay: Infinity });

	try {
		for await (const line of rl) {
			if (!line.includes("SKILL.md") && !line.includes("/skill:")) continue;
			let entry: any;
			try {
				entry = JSON.parse(line);
			} catch {
				continue;
			}
			const message = entry?.message;
			if (!message) continue;

			if (message.role === "assistant" && Array.isArray(message.content)) {
				const candidatePaths = new Set<string>();
				for (const part of message.content) {
					if (part?.type === "toolCall") {
						collectSkillPaths(part.arguments, candidatePaths);
					}
				}
				for (const path of candidatePaths) {
					const skillPath = pathToSkill.get(path);
					if (skillPath) found.add(skillPath);
				}
			} else if (message.role === "user") {
				const text = extractText(message.content);
				for (const match of text.matchAll(/\/skill:([a-zA-Z0-9_-]+)/g)) {
					const paths = nameToPaths.get(match[1]);
					if (paths) for (const path of paths) found.add(path);
				}
			}
		}
	} finally {
		rl.close();
		input.destroy();
	}

	return [...found].sort();
}

async function refreshUsageCache(
	sessionsRoot: string,
	skills: SkillInfo[],
	onUpdated: (cache: UsageCache) => void,
): Promise<void> {
	const skillPaths = skills.map((skill) => skill.path);
	const pathToSkill = new Map(skills.map((skill) => [skill.path, skill.path]));
	const nameToPaths = new Map<string, string[]>();
	for (const skill of skills) {
		const list = nameToPaths.get(skill.name) ?? [];
		list.push(skill.path);
		nameToPaths.set(skill.name, list);
	}

	const cache: UsageCache = loadCacheSync() ?? { version: CACHE_VERSION, files: {} };
	const files = await listSessionFiles(sessionsRoot);
	const seen = new Set(files);
	let changed = false;

	for (const file of files) {
		let fileStat;
		try {
			fileStat = await stat(file);
		} catch {
			continue;
		}
		const previous = cache.files[file];
		if (
			previous &&
			previous.mtimeMs === fileStat.mtimeMs &&
			previous.size === fileStat.size
		) {
			continue;
		}
		try {
			const used = await scanSessionFile(file, pathToSkill, nameToPaths);
			cache.files[file] = {
				mtimeMs: fileStat.mtimeMs,
				size: fileStat.size,
				skills: used,
			};
			changed = true;
		} catch {
			// A session that disappears or is unreadable should not break startup.
		}
	}

	for (const file of Object.keys(cache.files)) {
		if (!seen.has(file)) {
			delete cache.files[file];
			changed = true;
		}
	}

	if (changed || !existsSync(cacheFilePath())) {
		try {
			await saveCache(cache);
		} catch {
			// Cache is an optimization; ignore read-only or racing writes.
		}
	}

	// Always notify after the freshness check so cached values get refreshed.
	if (skillPaths.length > 0) onUpdated(cache);
}

async function loadResumeInfo(
	sessionDir: string,
	currentSessionFile: string | undefined,
): Promise<ResumeInfo | null> {
	let files: string[];
	try {
		files = (await readdir(sessionDir))
			.filter((name) => name.endsWith(".jsonl"))
			.map((name) => join(sessionDir, name));
	} catch {
		return null;
	}

	const current = currentSessionFile ? normalizePath(currentSessionFile) : undefined;
	const candidates: Array<{ file: string; mtimeMs: number }> = [];
	for (const file of files) {
		if (current && normalizePath(file) === current) continue;
		try {
			const fileStat = await stat(file);
			candidates.push({ file, mtimeMs: fileStat.mtimeMs });
		} catch {
			// Skip races.
		}
	}
	if (candidates.length === 0) return null;
	candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
	const latest = candidates[0];

	let title: string | undefined;
	let firstUser: string | undefined;
	const input = createReadStream(latest.file, { encoding: "utf8" });
	const rl = createInterface({ input, crlfDelay: Infinity });
	try {
		for await (const line of rl) {
			if (!line.includes('"session_info"') && firstUser === undefined) {
				if (!line.includes('"user"')) continue;
			}
			let entry: any;
			try {
				entry = JSON.parse(line);
			} catch {
				continue;
			}
			if (entry?.type === "session_info" && typeof entry.name === "string" && entry.name.trim()) {
				title = entry.name.trim();
			}
			if (
				firstUser === undefined &&
				entry?.type === "message" &&
				entry.message?.role === "user"
			) {
				const text = excerpt(extractText(entry.message.content));
				if (text && !text.startsWith("/skill:")) firstUser = text;
			}
		}
	} finally {
		rl.close();
		input.destroy();
	}

	return {
		file: latest.file,
		ageMs: Date.now() - latest.mtimeMs,
		title: title ?? firstUser,
	};
}

function resolveProjectSessionDir(sessionDir: string, cwd: string): string {
	if (!sessionDir) return "";
	if (basename(sessionDir).startsWith("--")) return sessionDir;
	// A custom --session-dir is the sessions root; Pi still names the per-project
	// folder after the cwd.
	const encoded = `--${cwd.replace(/^\/+/, "").replace(/[\\/]/g, "-")}--`;
	return join(sessionDir, encoded);
}

function getSkills(pi: ExtensionAPI): SkillInfo[] {
	const commands = pi.getCommands();
	const seen = new Set<string>();
	const skills: SkillInfo[] = [];

	for (const command of commands) {
		if (command.source !== "skill") continue;
		const path = command.sourceInfo?.path;
		if (!path) continue;
		const normalized = normalizePath(path);
		if (seen.has(normalized)) continue;
		seen.add(normalized);

		let bytes = 0;
		try {
			bytes = statSync(normalized).size;
		} catch {
			continue;
		}
		skills.push({
			name: command.name.replace(/^skill:/, ""),
			path: normalized,
			bytes,
			tokens: Math.ceil(bytes / 4),
		});
	}
	return skills;
}

function getExtensionCount(pi: ExtensionAPI): number {
	const sources = new Set<string>();
	const commands = pi.getCommands();

	for (const command of commands) {
		if (command.source !== "extension") continue;
		const path = command.sourceInfo?.path;
		if (path && !path.endsWith(".md")) sources.add(normalizePath(path));
	}

	const tools = pi.getAllTools();
	for (const tool of tools) {
		const sourceInfo = tool.sourceInfo;
		if (!sourceInfo || sourceInfo.source === "builtin" || sourceInfo.source === "sdk") continue;
		const path = sourceInfo.path;
		if (path && !path.startsWith("builtin:") && !path.endsWith(".md")) {
			sources.add(normalizePath(path));
		}
	}
	return sources.size;
}

function buildComponent(getTheme: () => PiTextTheme): WelcomeComponent {
	return {
		render(width: number): string[] {
			return renderWelcomeLines(getTheme(), width);
		},
		invalidate() {
			// Render reads current module state.
		},
	};
}

// Module state is intentionally small: one Pi process owns one active session at a time.
let state = createInitialState();
let activeTui: HeaderTui | undefined;
let activeTheme: PiTextTheme | undefined;

function createInitialState() {
	return {
		startupMs: null as number | null,
		extensions: 0,
		skills: [] as SkillInfo[],
		usage: new Map<string, UsageEntry>(),
		usageReady: false,
		usageScanning: false,
		resume: null as ResumeInfo | null,
		expanded: false,
		artwork: ARTWORKS[0],
		startupTimings: null as PluginLoadTiming[] | null,
		startupTimingsTotalMs: 0,
		startupStages: null as StartupStageTiming[] | null,
		startupStagesTotalMs: 0,
		startupTimingsLoading: false,
		startupTimingsError: false,
	};
}

function totalSkillTokens(skills: SkillInfo[]): number {
	return skills.reduce((sum, skill) => sum + skill.tokens, 0);
}

function rankedSkills(): Array<SkillInfo & { usage: UsageEntry }> {
	return state.skills
		.map((skill) => ({
			...skill,
			usage: state.usage.get(skill.path) ?? { sessions: 0, lastUsed: 0 },
		}))
		.sort((a, b) => {
			if (a.usage.sessions !== b.usage.sessions) return a.usage.sessions - b.usage.sessions;
			if (b.tokens !== a.tokens) return b.tokens - a.tokens;
			return a.name.localeCompare(b.name);
		});
}

function stripAnsi(text: string): string {
	return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

function pluginTimingName(label: string): string {
	if (label.startsWith("builtin:") || label.startsWith("npm:") || label.startsWith("git:")) {
		return label;
	}
	const nodeModules = label.match(/node_modules\/((?:@[^/]+\/)?[^/]+)/);
	if (nodeModules) return nodeModules[1];
	const share = label.match(/\/share\/([^/]+)/);
	if (share) return share[1];
	const git = label.match(/\/git\/[^/]+\/[^/]+\/([^/]+)/);
	if (git) return git[1];
	return basename(label);
}

function parseStartupTimings(
	output: string,
): {
	timings: PluginLoadTiming[];
	totalMs: number;
	mainStages: StartupStageTiming[];
	mainTotalMs: number;
} | null {
	const clean = stripAnsi(output).replace(/\r/g, "");
	const mainStages: StartupStageTiming[] = [];
	let mainTotalMs = 0;
	const mainMarker = "--- Startup Timings: main ---";
	const mainStart = clean.indexOf(mainMarker);
	if (mainStart !== -1) {
		for (const line of clean.slice(mainStart + mainMarker.length).split("\n")) {
			if (line.startsWith("--- ")) break;
			const totalMatch = line.match(/^\s+TOTAL: (\d+)ms\s*$/);
			if (totalMatch) {
				mainTotalMs = Number.parseInt(totalMatch[1], 10);
				break;
			}
			const stageMatch = line.match(/^\s{2}(.+): (\d+)ms\s*$/);
			if (!stageMatch) continue;
			mainStages.push({
				name: stageMatch[1].trim(),
				ms: Number.parseInt(stageMatch[2], 10),
			});
		}
	}

	const marker = "--- Startup Timings: extensions ---";
	const start = clean.indexOf(marker);
	if (start === -1) return null;

	const entries = new Map<string, PluginLoadTiming>();
	let totalMs = 0;

	for (const line of clean.slice(start + marker.length).split("\n")) {
		if (line.startsWith("--- ")) break;
		const totalMatch = line.match(/^\s+TOTAL: (\d+)ms\s*$/);
		if (totalMatch) {
			totalMs = Number.parseInt(totalMatch[1], 10);
			break;
		}
		const match = line.match(/^\s{2}(.+): (\d+)ms\s*$/);
		if (!match) continue;
		const fullLabel = match[1].trim();
		const ms = Number.parseInt(match[2], 10);
		let label = fullLabel;
		let kind: "import" | "factory" | null = null;
		if (fullLabel.endsWith(" module import")) {
			label = fullLabel.slice(0, -" module import".length);
			kind = "import";
		} else if (fullLabel.endsWith(" factory")) {
			label = fullLabel.slice(0, -" factory".length);
			kind = "factory";
		}
		if (!kind) continue;
		const entry = entries.get(label) ?? {
			name: pluginTimingName(label),
			importMs: 0,
			factoryMs: 0,
			totalMs: 0,
		};
		if (kind === "import") entry.importMs += ms;
		else entry.factoryMs += ms;
		entry.totalMs = entry.importMs + entry.factoryMs;
		entries.set(label, entry);
	}

	if (entries.size === 0) return null;
	return {
		timings: [...entries.values()].sort((a, b) => b.totalMs - a.totalMs),
		totalMs,
		mainStages,
		mainTotalMs,
	};
}

async function measureStartupTimings(): Promise<void> {
	state.startupTimingsLoading = true;
	state.startupTimingsError = false;
	rerender();

	const benchmarkScript = `
import os, pty, select, sys
pid, fd = pty.fork()
if pid == 0:
    os.execvpe("pi", ["pi", "--no-session"], os.environ)
out = b""
while True:
    r, _, _ = select.select([fd], [], [], 0.5)
    if r:
        try:
            data = os.read(fd, 65536)
        except OSError:
            break
        if not data:
            break
        out += data
    else:
        try:
            done, _ = os.waitpid(pid, os.WNOHANG)
        except ChildProcessError:
            break
        if done == pid:
            break
sys.stdout.buffer.write(out)
`;
	const env = {
		...process.env,
		PI_TIMING: "1",
		PI_STARTUP_BENCHMARK: "1",
		PI_WELCOME_BENCHMARK: "1",
	};

	try {
		const output = await new Promise<string>((resolve, reject) => {
			execFile(
				"python3",
				["-c", benchmarkScript],
				{ env, timeout: 20000, maxBuffer: 4 * 1024 * 1024 },
				(error, stdout) => {
					if (error) reject(error);
					else resolve(stdout);
				},
			);
		});
		const parsed = parseStartupTimings(output);
		if (!parsed) {
			state.startupTimingsError = true;
			return;
		}
		state.startupTimings = parsed.timings;
		state.startupTimingsTotalMs = parsed.totalMs;
		state.startupStages = parsed.mainStages;
		state.startupStagesTotalMs = parsed.mainTotalMs;
	} catch {
		state.startupTimingsError = true;
	} finally {
		state.startupTimingsLoading = false;
		rerender();
	}
}


export function formatExtensionTimingName(name: string): string {
	const width = 28;
	const truncated = truncateToWidth(name, width, "...");
	return truncated + " ".repeat(Math.max(0, width - visibleWidth(truncated)));
}

function renderWelcomeLines(theme: PiTextTheme, width: number): string[] {
	const lines: string[] = [];
	const labelWidth = 12;
	const indent = " ".repeat(3);
	const tableIndent = `${indent}  `;

	const label = (text: string) =>
		theme.fg(PI_THEME_COLORS.accent, text.padEnd(labelWidth));
	const dim = (text: string) => theme.fg(PI_THEME_COLORS.dim, text);
	const muted = (text: string) => theme.fg(PI_THEME_COLORS.muted, text);

	for (const line of getArtworkLines(state.artwork)) {
		lines.push(line);
	}
	lines.push("");

	lines.push(
		`${theme.fg(PI_THEME_COLORS.accent, "π")}  ${label("Ready in")}${state.startupMs === null ? "unavailable" : formatDuration(state.startupMs)}`,
	);
	lines.push(`${indent}${label("Extensions")}${state.extensions}`);
	lines.push(
		`${indent}${label("Skills")}${state.skills.length} ${dim(`(${formatTokens(totalSkillTokens(state.skills))} tokens on disk)`)}`,
	);

	if (state.resume) {
		lines.push("");
		const title = state.resume.title
			? `“${state.resume.title}”`
			: "previous session";
		lines.push(
			`${indent}${label("Resume")}${title} ${dim("·")} ${muted(formatAge(state.resume.ageMs))}  ${dim("/resume-last")}`,
		);
	}

	if (state.usageReady) {
		const ranked = rankedSkills();
		const shown = ranked.slice(0, 5);
		if (shown.length > 0) {
			lines.push("");
			lines.push(`${indent}${label("Least used")}`);
			lines.push(
				dim(`${tableIndent}${"skill".padEnd(28)} ${"sessions".padStart(8)} ${"size".padStart(6)}`),
			);
			for (const skill of shown) {
				const name =
					skill.name.length > 26
						? `${skill.name.slice(0, 25)}...`
						: skill.name.padEnd(28);
				lines.push(
					`${tableIndent}${name} ${muted(String(skill.usage.sessions).padStart(8))} ${muted(formatTokens(skill.tokens).padStart(6))}`,
				);
			}
			const remaining = ranked.length - shown.length;
			if (remaining > 0) {
				lines.push(
					`${tableIndent}${dim(`${remaining} more  ·  /welcome`)}`,
				);
			}
		}
	} else if (state.usageScanning) {
		lines.push("");
		lines.push(`${indent}${label("Least used")}`);
		lines.push(dim(`${tableIndent}scanning session history...`));
	}

	if (state.expanded) {
		lines.push("");
		lines.push(theme.fg(PI_THEME_COLORS.accent, `${indent}Skill cleanup view`));
		lines.push(dim(`${indent}Artwork: ${state.artwork.name}`));
		const ranked = rankedSkills();


		lines.push("");
		lines.push(muted(`${indent}Largest skills`));
		lines.push(
			dim(`${tableIndent}${"skill".padEnd(28)} ${"size".padStart(6)}  ${"sessions".padStart(8)}  last seen`),
		);
		const largest = [...ranked].sort((a, b) => b.tokens - a.tokens).slice(0, 8);
		for (const skill of largest) {
			const name =
				skill.name.length > 26
					? `${skill.name.slice(0, 25)}...`
					: skill.name.padEnd(28);
			const usage = state.usageReady
				? `${String(skill.usage.sessions).padStart(8)}  ${
						skill.usage.lastUsed ? formatAge(Date.now() - skill.usage.lastUsed) : "never"
					}`
				: "";
			lines.push(
				`${tableIndent}${name} ${muted(formatTokens(skill.tokens).padStart(6))}${usage ? `  ${dim(usage)}` : ""}`,
			);
		}

		if (state.usageReady) {
			lines.push("");
			lines.push(muted(`${indent}Least used`));
			lines.push(
				dim(`${tableIndent}${"skill".padEnd(28)} ${"sessions".padStart(8)} ${"size".padStart(6)}  last seen`),
			);
			for (const skill of ranked.slice(0, 20)) {
				const name =
					skill.name.length > 26
						? `${skill.name.slice(0, 25)}...`
						: skill.name.padEnd(28);
				const last = skill.usage.lastUsed
					? formatAge(Date.now() - skill.usage.lastUsed)
					: "never";
				lines.push(
					`${tableIndent}${name} ${muted(String(skill.usage.sessions).padStart(8))} ${muted(formatTokens(skill.tokens).padStart(6))}  ${dim(last)}`,
				);
			}
		}

		lines.push("");
		if (state.startupTimingsLoading) {
			lines.push(muted(`${indent}Startup benchmark`));
			lines.push(dim(`${tableIndent}measuring fresh startup...`));
		} else if (state.startupTimings && state.startupStages) {
			const nonExtensionMs = Math.max(0, state.startupStagesTotalMs - state.startupTimingsTotalMs);
			lines.push(muted(`${indent}Overall startup  ${formatDuration(state.startupStagesTotalMs)}`));
			lines.push(
				`${tableIndent}${"non-extension runtime".padEnd(28)} ${muted(formatTimingMs(nonExtensionMs).padStart(7))}`,
			);
			lines.push(
				`${tableIndent}${"extension loading".padEnd(28)} ${muted(formatTimingMs(state.startupTimingsTotalMs).padStart(7))}`,
			);

			lines.push("");
			lines.push(muted(`${indent}Startup stages`));
			for (const stage of state.startupStages) {
				if (stage.ms <= 0 || stage.name === "TOTAL") continue;
				const suffix =
					stage.name === "createAgentSessionRuntime" ? dim("  (includes extensions)") : "";
				lines.push(
					`${tableIndent}${stage.name.padEnd(28)} ${muted(formatTimingMs(stage.ms).padStart(7))}${suffix}`,
				);
			}

			lines.push("");
			lines.push(muted(`${indent}Extension load times  ${formatDuration(state.startupTimingsTotalMs)}`));
			const nonzero = state.startupTimings.filter((timing) => timing.totalMs > 0);
			const zeroCount = state.startupTimings.length - nonzero.length;
			for (const timing of nonzero) {
				const detail: string[] = [];
				if (timing.factoryMs > 0) detail.push(`factory ${formatTimingMs(timing.factoryMs)}`);
				if (timing.importMs > 0) detail.push(`import ${formatTimingMs(timing.importMs)}`);
				lines.push(
					`${tableIndent}${formatExtensionTimingName(timing.name)} ${muted(formatTimingMs(timing.totalMs).padStart(7))}  ${dim(detail.join(" · "))}`,
				);
			}
			if (zeroCount > 0) lines.push(dim(`${tableIndent}+${zeroCount} plugin${zeroCount === 1 ? "" : "s"} at 0ms`));
		} else if (state.startupTimingsError) {
			lines.push(muted(`${indent}Startup benchmark`));
			lines.push(dim(`${tableIndent}unavailable (timing capture failed)`));
		}

		lines.push("");
		lines.push(dim("Use /welcome to collapse."));
	}

	lines.push("");
	if (width > 0) {
		return lines.map((line) => truncateToWidth(line, width));
	}
	return lines;
}

function rerender(): void {
	activeTui?.requestRender();
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand("resume-last", {
		description: "Resume the most recent previous session in this directory",
		handler: async (_args, ctx) => {
			if (!state.resume?.file) {
				ctx.ui.notify("No previous session found for this directory.", "info");
				return;
			}
			await ctx.switchSession(state.resume.file);
		},
	});

	pi.registerCommand("welcome", {
		description: "Toggle the detailed welcome / skill cleanup view",
		handler: async (_args, _ctx) => {
			state.expanded = !state.expanded;
			if (state.expanded && !state.startupTimings && !state.startupTimingsLoading) {
				void measureStartupTimings();
			}
			rerender();
		},
	});

	pi.on("session_shutdown", (event) => {
		recordSessionReplacement(event.reason);
	});

	pi.on("session_start", async (event, ctx: ExtensionContext) => {
		if (process.env.PI_WELCOME_BENCHMARK === "1") return;
		if (ctx.mode !== "tui") return;

		const startedAt = sessionReadyMs(event.reason);
		state = createInitialState();
		state.artwork = pickArtwork();
		state.startupMs = startedAt;
		state.skills = getSkills(pi);
		state.extensions = getExtensionCount(pi);

		const cached = loadCacheSync();
		if (cached) {
			state.usage = aggregateUsage(cached, state.skills.map((skill) => skill.path));
			state.usageReady = true;
		}
		state.usageScanning = true;

		const rawSessionDir = ctx.sessionManager.getSessionDir();
		const projectSessionDir = resolveProjectSessionDir(rawSessionDir, ctx.cwd);
		const sessionsRoot = rawSessionDir
			? basename(rawSessionDir).startsWith("--")
				? dirname(rawSessionDir)
				: rawSessionDir
			: join(agentDir(), "sessions");
		const sessionFile = ctx.sessionManager.getSessionFile();
		const entries = ctx.sessionManager.getEntries();
		const hasConversation = entries.some((entry: any) => entry?.type === "message");
		const showResume = !hasConversation;
		if (showResume && projectSessionDir) {
			void loadResumeInfo(projectSessionDir, sessionFile)
				.then((resume) => {
					state.resume = resume;
					rerender();
				})
				.catch(() => {});
		}

		ctx.ui.setHeader((tui, theme) => {
			activeTui = tui as HeaderTui;
			activeTheme = theme;
			return buildComponent(() => activeTheme!);
		});

		void refreshUsageCache(
			sessionsRoot,
			state.skills,
			(freshCache) => {
				state.usage = aggregateUsage(
					freshCache,
					state.skills.map((skill) => skill.path),
				);
				state.usageReady = true;
				state.usageScanning = false;
				rerender();
			},
		).catch(() => {
			state.usageScanning = false;
			rerender();
		});

		// Keep the first frame useful even before async work returns.
		rerender();
	});
}
