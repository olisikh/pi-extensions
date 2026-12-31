import { expect, test } from "bun:test";
import { serializeSnapshot, snapshotEntries, snapshotRemoteSession } from "./index.ts";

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
