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
  const { stdout, stderr } = await execFile(COMMAND, args, {
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  });
  return [stdout, stderr].filter(Boolean).join("\n").trim();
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

async function importSession(ctx: ExtensionContext): Promise<void> {
  const host = await selectHost(ctx);
  if (!host) return;

  const remotePath = await ctx.ui.input(`Remote session file on ${host}:`, "~/rex-session-<id>.jsonl");
  if (!remotePath?.trim()) return;

  const importDir = localImportDir(ctx);
  const tempDir = await mkdtemp(path.join(tmpdir(), "pi-rex-import-"));
  const remoteCopy = path.join(tempDir, "remote-session.jsonl");
  try {
    await runRex(["cp", `${host}:${remotePath.trim()}`, remoteCopy]);
    const snapshot = snapshotRemoteSession(await readFile(remoteCopy, "utf8"));
    if (!snapshot.hasCheckpoint && !(await ctx.ui.confirm(
      "No checkpoint found",
      "Confirm the remote Pi session is idle before importing its full available history.",
    ))) return;

    await mkdir(importDir, { recursive: true, mode: 0o700 });
    const destination = path.join(importDir, `${safeBaseName(host)}-import-${Date.now()}-${safeBaseName(remotePath.trim())}`);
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
