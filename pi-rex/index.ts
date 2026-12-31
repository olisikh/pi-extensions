import { execFile as execFileCallback } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type SessionState = ExtensionContext["sessionManager"];
type SessionEntry = ReturnType<SessionState["getBranch"]>[number];
type SessionHeader = ReturnType<SessionState["getHeader"]>;
type RawEntry = { id: string; parentId: string | null; type: string; targetId?: string; label?: string };
type RexHostRecord = { host?: { label?: string; id?: string } };
type RexHostsResponse = { hosts?: RexHostRecord[] };
type RexSession = { session_id?: string };
type RexSessionsResponse = { sessions?: RexSession[] };
type RexBlock = { block_id?: string; creator_name?: string };
type RexBlocksResponse = { blocks?: RexBlock[] };
type RexDirectoryEntry = { name?: string; file?: boolean; symlink?: boolean };
type RexDirectoryResponse = { status?: string; path?: string; entries?: RexDirectoryEntry[]; truncated?: boolean };
type RemotePiSession = { path: string; name: string; sessionId: string };
const TERMINAL_CREATOR = "com.superlogical.terminal";

const execFile = promisify(execFileCallback);
const COMMAND = "rex";

function checkpointIndex(session: SessionState, branch: readonly SessionEntry[]): number {
  for (let index = branch.length - 1; index >= 0; index--) {
    if (session.getLabel(branch[index].id)) return index;
  }
  return -1;
}

export function snapshotEntries(
  session: SessionState,
  branch: readonly SessionEntry[],
  isIdle: boolean,
): SessionEntry[] {
  const checkpoint = checkpointIndex(session, branch);
  if (checkpoint >= 0) return branch.slice(0, checkpoint + 1);
  if (!isIdle) throw new Error("This session is running and has no checkpoint to copy yet.");
  return [...branch];
}

export function serializeSnapshot(
  header: SessionHeader,
  entries: readonly SessionEntry[],
  hasCheckpoint = false,
): string {
  if (!header || entries.length === 0) throw new Error("There is no persisted session history to copy.");
  const records = [header, ...entries];
  if (hasCheckpoint) {
    const targetId = entries.at(-1)?.id;
    if (!targetId) throw new Error("The checkpoint has no session entry to copy.");
    records.push({
      type: "label",
      id: randomUUID(),
      parentId: targetId,
      timestamp: new Date().toISOString(),
      targetId,
      label: "rex-session-checkpoint",
    } as SessionEntry);
  }
  return records.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
}

export function snapshotRemoteSession(contents: string): { header: SessionHeader; entries: RawEntry[]; hasCheckpoint: boolean } {
  const lines = contents.split("\n");
  const hasTrailingNewline = contents.endsWith("\n");
  if (lines.at(-1) === "") lines.pop();
  const records: RawEntry[] = [];
  for (let index = 0; index < lines.length; index++) {
    try {
      records.push(JSON.parse(lines[index]) as RawEntry);
    } catch (error) {
      // Rex may have read the file during an append. Ignore an incomplete final
      // record, but never silently skip malformed data in the middle of a file.
      if (index === lines.length - 1 && !hasTrailingNewline) break;
      throw error;
    }
  }
  const header = records.shift() as SessionHeader | undefined;
  if (!header || (header as { type?: string }).type !== "session") {
    throw new Error("The selected file is not a Pi session.");
  }
  const entries = records.filter((entry) => typeof entry.id === "string");
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const leaf = entries.at(-1);
  if (!leaf) throw new Error("The selected session has no entries to copy.");

  const branch: RawEntry[] = [];
  const seen = new Set<string>();
  let current: RawEntry | undefined = leaf;
  while (current && !seen.has(current.id)) {
    branch.push(current);
    seen.add(current.id);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  branch.reverse();

  const labels = new Map<string, string | undefined>();
  for (const entry of branch) {
    if (entry.type === "label" && entry.targetId) labels.set(entry.targetId, entry.label);
  }
  let checkpointId: string | undefined;
  for (const entry of branch) if (labels.get(entry.id)) checkpointId = entry.id;
  const checkpointIndex = checkpointId ? branch.findIndex((entry) => entry.id === checkpointId) : -1;
  if (checkpointIndex >= 0) return { header, entries: branch.slice(0, checkpointIndex + 1), hasCheckpoint: true };
  return { header, entries: branch, hasCheckpoint: false };
}

async function runRex(args: string[]): Promise<string> {
  const { stdout } = await execFile(COMMAND, args, {
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout.trim();
}

async function hosts(): Promise<string[]> {
  const output = await runRex(["hosts", "--json"]);
  const response = JSON.parse(output) as RexHostsResponse;
  return (response.hosts ?? [])
    .map((item) => item.host?.label)
    .filter((label): label is string => typeof label === "string" && label.length > 0);
}

async function selectHost(ctx: ExtensionContext): Promise<string | undefined> {
  const labels = await hosts();
  if (labels.length === 0) {
    ctx.ui.notify("Rex has no registered remote hosts.", "warning");
    return;
  }
  return ctx.ui.select("Choose a Rex remote:", labels);
}

function safeBaseName(remotePath: string): string {
  const base = path.posix.basename(remotePath.replace(/\\/g, "/")) || "session.jsonl";
  return base.replace(/[^A-Za-z0-9._-]/g, "_");
}

function localImportDir(ctx: ExtensionContext): string {
  const sessionDir = ctx.sessionManager.getSessionDir();
  if (!sessionDir) throw new Error("This Pi session has no session directory, so an imported copy cannot be placed in /resume.");
  return sessionDir;
}

async function exportSession(ctx: ExtensionContext): Promise<void> {
  const branch = ctx.sessionManager.getBranch();
  let entries: SessionEntry[];
  let hasCheckpoint: boolean;
  try {
    hasCheckpoint = checkpointIndex(ctx.sessionManager, branch) >= 0;
    entries = snapshotEntries(ctx.sessionManager, branch, ctx.isIdle());
  } catch (error) {
    ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
    return;
  }

  const host = await selectHost(ctx);
  if (!host) return;

  const sessionId = (ctx.sessionManager.getSessionId() ?? "session").replace(/[^A-Za-z0-9._-]/g, "_");
  const destination = `~/rex-session-${sessionId}-${Date.now()}.jsonl`;
  const tempDir = await mkdtemp(path.join(tmpdir(), "pi-rex-session-"));
  const snapshotPath = path.join(tempDir, "session.jsonl");
  try {
    await writeFile(snapshotPath, serializeSnapshot(ctx.sessionManager.getHeader(), entries, hasCheckpoint), { mode: 0o600 });
    await runRex(["cp", snapshotPath, `${host}:${destination}`]);
    ctx.ui.notify(`Session snapshot copied to ${host}:${destination}. Open it there with pi --session ${destination}.`, "info");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

export function fuzzyMatch(query: string, value: string): boolean {
  let cursor = 0;
  const needle = query.toLowerCase();
  const haystack = value.toLowerCase();
  for (const char of needle) {
    cursor = haystack.indexOf(char, cursor);
    if (cursor < 0) return false;
    cursor++;
  }
  return true;
}

export function filterRemoteSessions(sessions: readonly RemotePiSession[], query: string): RemotePiSession[] {
  const needle = query.trim();
  return sessions.filter((session) => fuzzyMatch(needle, `${session.name} ${session.path} ${session.sessionId}`));
}

function parseDirectory(output: string, requestedPath: string): RexDirectoryResponse & { entries: RexDirectoryEntry[] } {
  const response = JSON.parse(output) as RexDirectoryResponse;
  if (response.status !== "ok") throw new Error(`Could not list ${requestedPath} (Rex status: ${response.status ?? "missing"}).`);
  if (response.truncated) throw new Error(`Rex truncated the directory listing for ${requestedPath}; refusing to show an incomplete session list.`);
  if (!Array.isArray(response.entries)) throw new Error(`Rex returned no directory entries for ${requestedPath}.`);
  return { ...response, entries: response.entries };
}

export function remoteSessionFiles(sessionId: string, rootOutput: string, nestedOutputs: Readonly<Record<string, string>>): RemotePiSession[] {
  const root = "~/.pi/agent/sessions";
  const listing = parseDirectory(rootOutput, root);
  if (!listing.path?.startsWith("/")) throw new Error(`Rex did not return an absolute path for ${root}; refusing to import using an ambiguous path.`);
  const results: RemotePiSession[] = [];
  for (const entry of listing.entries) {
    if (!entry.name || entry.symlink) continue;
    if (entry.file && entry.name.endsWith(".jsonl")) {
      results.push({ path: `${listing.path}/${entry.name}`, name: entry.name, sessionId });
    } else if (!entry.file) {
      const subdir = `${listing.path}/${entry.name}`;
      const nested = parseDirectory(nestedOutputs[entry.name] ?? "{}", subdir);
      if (!nested.path?.startsWith("/")) throw new Error(`Rex did not return an absolute path for ${subdir}; refusing to import using an ambiguous path.`);
      for (const child of nested.entries) {
        if (child.name?.endsWith(".jsonl") && child.file && !child.symlink) {
          results.push({ path: `${nested.path}/${child.name}`, name: child.name, sessionId });
        }
      }
    }
  }
  return results;
}

export function createSessionPicker(
  sessions: readonly RemotePiSession[],
  done: (value: RemotePiSession | undefined) => void,
  requestRender: () => void = () => {},
  truncate: (text: string, width: number) => string = (text, width) => text.slice(0, width),
) {
  let query = "";
  let selected = 0;
  const filtered = () => filterRemoteSessions(sessions, query);
  return {
    render(width: number): string[] {
      const matches = filtered();
      selected = Math.min(selected, Math.max(0, matches.length - 1));
      const rows = [`Find remote Pi session: ${query}_`, `${matches.length} session${matches.length === 1 ? "" : "s"} · type to filter · ↑/↓ navigate · Enter select · Esc cancel`, ""];
      const maxRows = 12;
      const start = Math.max(0, Math.min(selected - maxRows + 1, matches.length - maxRows));
      for (const [index, item] of matches.slice(start, start + maxRows).entries()) {
        const actual = start + index;
        const row = `${actual === selected ? "> " : "  "}${item.name}  ${item.path}`;
        rows.push(row);
      }
      if (matches.length === 0) rows.push("  No matching sessions");
      return rows.map((row) => truncate(row, width));
    },
    invalidate() {},
    handleInput(data: string) {
      const matches = filtered();
      if (data === "\u001b" || data === "\u001b[3~") { if (data === "\u001b") done(undefined); else query = query.slice(0, -1); }
      else if (data === "\u001b[A" || data === "\u001bOA") selected = Math.max(0, selected - 1);
      else if (data === "\u001b[B" || data === "\u001bOB") selected = Math.min(matches.length - 1, selected + 1);
      else if (data === "\r" || data === "\n") done(matches[selected]);
      else if (data === "\u0003") done(undefined);
      else if (data === "\u007f" || data === "\b") query = query.slice(0, -1);
      else if (data === "\u0015") query = "";
      else if (!/[\x00-\x1f\x7f]/.test(data)) { query += data; selected = 0; }
      requestRender();
    },
  };
}

export async function listRemoteSessions(host: string, run: (args: string[]) => Promise<string> = runRex): Promise<RemotePiSession[]> {
  const sessionOutput = await run(["--autostart=false", "-S", host, "ls", "--json"]);
  const sessions = (JSON.parse(sessionOutput) as RexSessionsResponse).sessions ?? [];
  let terminalFound = false;
  let lastError: unknown;
  for (const session of sessions) {
    if (!session.session_id) continue;
    let blocks: RexBlock[];
    try {
      const output = await run(["--autostart=false", "-S", host, "block", "ls", "-s", session.session_id, "--json"]);
      blocks = (JSON.parse(output) as RexBlocksResponse).blocks ?? [];
    } catch (error) {
      lastError = error;
      continue;
    }
    for (const terminalBlock of blocks) {
      if (terminalBlock.creator_name !== TERMINAL_CREATOR || !terminalBlock.block_id) continue;
      terminalFound = true;
      try {
        const listDirectory = async (remotePath: string) => {
          const output = await run(["--autostart=false", "-S", host, "block", "call", "-s", session.session_id!, "-b", terminalBlock.block_id!, "list_dir", JSON.stringify({ path: remotePath, files: true, limit: 10000 })]);
          return parseDirectory(output, remotePath);
        };
        const root = "~/.pi/agent/sessions";
        const rootListing = await listDirectory(root);
        const nestedOutputs: Record<string, string> = {};
        for (const entry of rootListing.entries) {
          if (!entry.name || entry.file || entry.symlink) continue;
          const subdir = `${rootListing.path ?? root}/${entry.name}`;
          nestedOutputs[entry.name] = JSON.stringify(await listDirectory(subdir));
        }
        const results = remoteSessionFiles(session.session_id, JSON.stringify(rootListing), nestedOutputs);
        // Exported snapshots are written to the remote home directory rather
        // than Pi's session tree, so keep them selectable for round trips.
        const home = await listDirectory("~");
        if (!home.path?.startsWith("/")) throw new Error("Rex did not return an absolute home directory path.");
        for (const entry of home.entries) {
          if (entry.file && !entry.symlink && entry.name?.startsWith("rex-session-") && entry.name.endsWith(".jsonl")) {
            results.push({ path: `${home.path}/${entry.name}`, name: entry.name, sessionId: session.session_id });
          }
        }
        return results.sort((a, b) => b.name.localeCompare(a.name));
      } catch (error) {
        lastError = error;
      }
    }
  }
  if (lastError) throw lastError;
  if (!terminalFound) throw new Error("No Rex session has a connected terminal block. Open a terminal on the host, then retry importing a Pi session.");
  return [];

}

async function chooseRemoteSession(ctx: ExtensionContext, host: string): Promise<RemotePiSession | undefined> {
  const sessions = await listRemoteSessions(host);
  if (sessions.length === 0) {
    ctx.ui.notify(`No Pi JSONL sessions found on ${host} under ~/.pi/agent/sessions. Check that the host has a terminal block and Pi session files.`, "warning");
    return;
  }
  const { truncateToWidth } = await import("@earendil-works/pi-tui");
  return ctx.ui.custom<RemotePiSession | undefined>(
    (tui, _theme, _keybindings, done) => createSessionPicker(sessions, done, () => tui.requestRender(), truncateToWidth),
    { blocked: { kind: "question", message: "Choose a remote Pi session" } },
  );
}

async function importSession(ctx: ExtensionContext): Promise<void> {
  const host = await selectHost(ctx);
  if (!host) return;
  let remoteSession: RemotePiSession | undefined;
  try {
    remoteSession = await chooseRemoteSession(ctx, host);
  } catch (error) {
    ctx.ui.notify(`Could not discover Pi sessions on ${host}: ${error instanceof Error ? error.message : String(error)}`, "error");
    return;
  }
  if (!remoteSession) return;
  const remotePath = remoteSession.path;

  const importDir = localImportDir(ctx);
  const tempDir = await mkdtemp(path.join(tmpdir(), "pi-rex-import-"));
  const remoteCopy = path.join(tempDir, "remote-session.jsonl");
  try {
    await runRex(["cp", `${host}:${remotePath}`, remoteCopy]);
    const snapshot = snapshotRemoteSession(await readFile(remoteCopy, "utf8"));
    if (!snapshot.hasCheckpoint && !(await ctx.ui.confirm(
      "No checkpoint found",
      "Confirm the remote Pi session is idle before importing its full available history.",
    ))) return;

    await mkdir(importDir, { recursive: true, mode: 0o700 });
    const destination = path.join(importDir, `${safeBaseName(host)}-import-${Date.now()}-${safeBaseName(remotePath)}`);
    await writeFile(destination, [snapshot.header, ...snapshot.entries].map((entry) => JSON.stringify(entry)).join("\n") + "\n", { mode: 0o600 });
    ctx.ui.notify(`Session copy imported locally: ${destination}. Use /resume to open it.`, "info");
  } catch (error) {
    ctx.ui.notify(`Rex session import failed: ${error instanceof Error ? error.message : String(error)}`, "error");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function showMenu(ctx: ExtensionContext): Promise<void> {
  const choice = await ctx.ui.select("Rex session copy", ["Import session", "Export session", "Close"]);
  if (choice === "Import session") await importSession(ctx);
  if (choice === "Export session") await exportSession(ctx);
}

export default function rexSessions(pi: ExtensionAPI): void {
  pi.registerCommand("rex", {
    description: "Copy a Pi session to or from a registered Rex remote",
    handler: async (args: string, ctx: ExtensionContext) => {
      const action = args.trim().toLowerCase();
      try {
        if (action === "import") return await importSession(ctx);
        if (action === "export") return await exportSession(ctx);
        if (action) {
          ctx.ui.notify("Usage: /rex [import|export]", "warning");
          return;
        }
        await showMenu(ctx);
      } catch (error) {
        ctx.ui.notify(`Rex session copy failed: ${error instanceof Error ? error.message : String(error)}`, "error");
      }
    },
  });
}
