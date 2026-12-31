import { expect, test } from "bun:test";
import { createSessionPicker, filterRemoteSessions, listRemoteSessions, remoteSessionFiles, serializeSnapshot, snapshotEntries, snapshotRemoteSession } from "./index.ts";

type Entry = { type: string; id: string; parentId: string | null; targetId?: string; label?: string };

function session(labels: Record<string, string> = {}) {
  return {
    getLabel: (id: string) => labels[id],
  } as never;
}

const header = { type: "session", version: 3, id: "source", timestamp: "2026-01-01T00:00:00Z", cwd: "/work" };
const branch: Entry[] = [
  { type: "message", id: "a", parentId: null },
  { type: "message", id: "b", parentId: "a" },
  { type: "message", id: "c", parentId: "b" },
];

test("copies through the latest active-branch checkpoint even while a session is running", () => {
  expect(snapshotEntries(session({ a: "first", c: "latest" }), branch as never, false)).toEqual(branch);
});

test("cuts the active branch at the most recent checkpoint", () => {
  const labels = { a: "first", b: "latest" };
  expect(snapshotEntries(session(labels), branch as never, false)).toEqual(branch.slice(0, 2));
});

test("refuses an active session when it has no checkpoint", () => {
  expect(() => snapshotEntries(session(), branch as never, false)).toThrow("no checkpoint");
});

test("allows a complete copy of an idle session with no checkpoint", () => {
  expect(snapshotEntries(session(), branch as never, true)).toEqual(branch);
});

test("serializes a valid Pi JSONL snapshot", () => {
  const content = serializeSnapshot(header as never, branch as never);
  expect(content.split("\n").filter(Boolean).map((line) => JSON.parse(line).id)).toEqual(["source", "a", "b", "c"]);
});

test("preserves a checkpoint marker so exported copies can be checkpointed again", () => {
  const content = serializeSnapshot(header as never, branch as never, true);
  const snapshot = snapshotRemoteSession(content);
  expect(snapshot.hasCheckpoint).toBe(true);
  expect(snapshot.entries.map((entry) => entry.id)).toEqual(branch.map((entry) => entry.id));
});

test("reads a remote session and cuts it at the latest checkpoint label", () => {
  const records = [
    header,
    { type: "message", id: "a", parentId: null },
    { type: "message", id: "b", parentId: "a" },
    { type: "message", id: "c", parentId: "b" },
    { type: "label", id: "l1", parentId: "c", targetId: "b", label: "checkpoint-one" },
    { type: "message", id: "d", parentId: "l1" },
  ];
  const snapshot = snapshotRemoteSession(records.map((record) => JSON.stringify(record)).join("\n") + "\n");
  expect(snapshot.hasCheckpoint).toBe(true);
  expect(snapshot.entries.map((entry) => entry.id)).toEqual(["a", "b"]);
});

test("ignores a trailing partial entry copied during an append", () => {
  const records = [header, { type: "message", id: "a", parentId: null }];
  const contents = records.map((record) => JSON.stringify(record)).join("\n") + "\n{\"type\":\"message\"";
  expect(snapshotRemoteSession(contents).entries.map((entry) => entry.id)).toEqual(["a"]);
});

const dir = (path: string, entries: unknown[], extra = {}) => JSON.stringify({ status: "ok", path, entries, ...extra });

test("discovers only non-symlink Pi JSONL files at root and one project level", () => {
  const sessions = remoteSessionFiles("rex-session", dir("/Users/me/.pi/agent/sessions", [
    { name: "root.jsonl", file: true },
    { name: "project", file: false },
    { name: "linked.jsonl", file: true, symlink: true },
    { name: "ignored.txt", file: true },
  ]), {
    project: dir("/Users/me/.pi/agent/sessions/project", [
      { name: "nested file.jsonl", file: true },
      { name: "further", file: false },
      { name: "other.jsonl", file: true, symlink: true },
    ]),
  });
  expect(sessions.map(({ path }) => path)).toEqual([
    "/Users/me/.pi/agent/sessions/root.jsonl",
    "/Users/me/.pi/agent/sessions/project/nested file.jsonl",
  ]);
});

test("rejects truncated or non-absolute remote listings", () => {
  expect(() => remoteSessionFiles("s", dir("/home/me/.pi/agent/sessions", [], { truncated: true }), {})).toThrow("truncated");
  expect(() => remoteSessionFiles("s", dir("~/.pi/agent/sessions", []), {})).toThrow("absolute path");
});

test("fuzzy-filters sessions across name, path, and session id", () => {
  const sessions = [
    { name: "2026-02-01_hello.jsonl", path: "/home/me/.pi/agent/sessions/2026-02-01_hello.jsonl", sessionId: "rex-1" },
    { name: "work.jsonl", path: "/home/me/.pi/agent/sessions/project/work.jsonl", sessionId: "rex-2" },
  ];
  expect(filterRemoteSessions(sessions, "wkl").map(({ sessionId }) => sessionId)).toEqual(["rex-2"]);
  expect(filterRemoteSessions(sessions, "rex-1").map(({ sessionId }) => sessionId)).toEqual(["rex-1"]);
});

test("discovery asks Rex for file types and lists the selected host once", async () => {
  const calls: string[][] = [];
  const run = async (args: string[]) => {
    calls.push(args);
    if (args.includes("ls") && !args.includes("block")) return JSON.stringify({ sessions: [{ session_id: "s" }, { session_id: "s2" }] });
    if (args.includes("ls")) return JSON.stringify({ blocks: [{ block_id: "b", creator_name: "com.superlogical.terminal" }] });
    const request = JSON.parse(args.at(-1)!);
    expect(request.files).toBe(true);
    const entries = request.path === "~/.pi/agent/sessions" ? [{ name: "project" }]
      : request.path === "~" ? [{ name: "rex-session-export.jsonl", file: true }, { name: "unrelated.jsonl", file: true }]
      : [{ name: "session.jsonl", file: true }];
    const path = request.path === "~/.pi/agent/sessions" ? "/home/me/sessions" : request.path === "~" ? "/home/me" : request.path;
    return JSON.stringify({ status: "ok", path, entries });
  };
  const sessions = await listRemoteSessions("remote", run);
  expect(sessions.map((s) => s.path)).toEqual(["/home/me/sessions/project/session.jsonl", "/home/me/rex-session-export.jsonl"]);
  expect(calls.every((args) => args.includes("remote"))).toBe(true);
  expect(calls.filter((args) => args.includes("call"))).toHaveLength(3);
});

test("discovery retries another terminal when the first is inaccessible", async () => {
  const run = async (args: string[]) => {
    if (args.includes("ls") && !args.includes("block")) return JSON.stringify({ sessions: [{ session_id: "s" }] });
    if (args.includes("ls")) return JSON.stringify({ blocks: ["bad", "good"].map((block_id) => ({ block_id, creator_name: "com.superlogical.terminal" })) });
    if (args.includes("bad")) throw new Error("terminal unavailable");
    const request = JSON.parse(args.at(-1)!);
    return JSON.stringify({ status: "ok", path: "/home/me", entries: request.path === "~" ? [{ name: "rex-session-copy.jsonl", file: true }] : [] });
  };
  expect((await listRemoteSessions("remote", run)).map((s) => s.name)).toEqual(["rex-session-copy.jsonl"]);
});

test("session picker supports keyboard selection and Escape cancellation", () => {
  const sessions = [{ name: "one.jsonl", path: "/one.jsonl", sessionId: "one" }, { name: "two.jsonl", path: "/two.jsonl", sessionId: "two" }];
  const selected: unknown[] = [];
  let redraws = 0;
  const picker = createSessionPicker(sessions, (value) => selected.push(value), () => { redraws++; });
  picker.handleInput("\u001b[B");
  expect(redraws).toBe(1);
  picker.handleInput("\r");
  expect(selected).toEqual([sessions[1]]);
  const cancelled: unknown[] = [];
  createSessionPicker(sessions, (value) => cancelled.push(value)).handleInput("\u001b");
  expect(cancelled).toEqual([undefined]);
});
