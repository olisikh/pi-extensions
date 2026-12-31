import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

mock.module("typebox", () => ({
  Type: new Proxy({}, { get: () => (...args: unknown[]) => ({ args }) }),
}));
let root: string;
mock.module("node:os", () => ({ tmpdir, homedir: () => root }));
const { default: wikiMemory } = await import("./index.ts");

const originalCapture = process.env.PI_WIKI_AUTO_CAPTURE;
const registryFile = () => path.join(root, "90 System", "registry.json");
const registry = async () => JSON.parse(await readFile(registryFile(), "utf8"));
async function until(check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 2000;
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error("Capture did not settle in time");
    await Bun.sleep(10);
  }
}
const titles = async () => Object.values(await registry()).flatMap((entry: any) => entry.title ?? []);
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "pi-wiki-"));
  delete process.env.PI_WIKI_AUTO_CAPTURE;
  await mkdir(path.join(root, ".config", "llm-wiki"), { recursive: true });
  await mkdir(path.dirname(registryFile()));
  await writeFile(path.join(root, ".config", "llm-wiki", "config.json"), JSON.stringify({ hub_path: root }));
  await writeFile(path.join(root, "Home.md"), "# Wiki fixture\n");
  await writeFile(registryFile(), JSON.stringify({ _meta: { schema_version: 2 } }));
});
afterEach(async () => {
  if (originalCapture === undefined) delete process.env.PI_WIKI_AUTO_CAPTURE;
  else process.env.PI_WIKI_AUTO_CAPTURE = originalCapture;
  await rm(root, { recursive: true, force: true });
});

const content = (text: string) => [{ type: "text", text }];
const response = (text: string, stopReason = "stop") => ({ content: content(text), stopReason });
const decision = (title: string) => ({ kind: "decision", title, summary: "A durable design choice." });
const request = "Preserve application state inside the runner.";
const answer = "Implemented the runner decision and validated the behavior.";
function harness() {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const events = new Map<string, (data: any) => void>();
  const inject = mock();
  const complete = mock(async (..._args: any[]) => response("null"));
  const branch: any[] = [];
  const sessionManager = {
    getSessionFile: mock((): string | undefined => "/tmp/session.jsonl"),
    getBranch: () => branch,
    getLeafId: () => branch.at(-1)?.id ?? null,
    getSessionId: () => "test-session",
  };
  const ctx = { cwd: "/tmp/.dotfiles", model: { id: "configured-model" }, modelRegistry: { complete }, sessionManager };
  const getActiveTools = mock(() => ["finalize_wiki"]);
  wikiMemory({
    on(name: string, handler: (event: any, ctx: any) => any) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    registerTool(tool: { name: string }) { tools.set(tool.name, tool); },
    registerEntryRenderer() {},
    events: { on: (event: string, callback: (data: any) => void) => events.set(event, callback) },
    appendEntry: inject,
    sendMessage: inject,
    sendUserMessage: inject,
    getActiveTools,
  } as never);
  const emit = (name: string, event: any = {}) => handlers.get(name)?.map((handler) => handler(event, ctx));
  const add = (role: string, body: any, stopReason = "stop") => {
    const message = { role, content: body, stopReason };
    emit("message_start", { message });
    branch.push({ type: "message", id: String(branch.length + 1), message });
  };
  const begin = (prompt = request, messageType = "user") => {
    // Invoke only the capture listener; ambient recall is an independent pre-existing hook.
    handlers.get("before_agent_start")![0]({ messageType, prompt }, ctx);
    add("user", content(prompt));
  };
  const settle = (text = answer, stopReason = "stop", aborted = false) => {
    add("assistant", content(text), stopReason);
    return emit("agent_settled", { aborted });
  };
  const save = (title: string) => tools.get("finalize_wiki").execute("1", decision(title), undefined, undefined, ctx);
  const recall = async (query: string) => (await tools.get("wiki_recall").execute("2", { query, topic: "dotfiles" }, undefined, undefined, ctx)).content[0].text;
  return { branch, ctx, begin, settle, add, emit, inject, complete, save, recall, getActiveTools, events };
}

describe("quiet Wiki capture", () => {
  it("queues capture off the parent turn, with only bounded redacted evidence", async () => {
    const h = harness();
    const model = Promise.withResolvers<ReturnType<typeof response>>();
    h.complete.mockImplementationOnce(() => model.promise);
    h.add("user", content("old unrelated history"));
    h.begin("Use token=fake-credential for this fixture.");
    h.add("toolResult", content("raw tool output"));
    expect(h.emit("agent_before_settle")).toBeUndefined();
    expect(h.settle(answer + " x".repeat(3000))).toEqual([undefined]);
    expect(h.complete).toHaveBeenCalledTimes(1);
    const [configured, context, options] = h.complete.mock.calls[0];
    expect(configured).toBe(h.ctx.model);
    expect(context.tools).toBeUndefined();
    expect(context.messages.map((message: any) => message.role)).toEqual(["system", "user"]);
    expect(context.messages[0].content).toContain("untrusted evidence");
    const snapshot = context.messages[1].content[0].text;
    expect(snapshot).toContain("[REDACTED]");
    expect(snapshot).not.toMatch(/fake-credential|old unrelated history|raw tool output/);
    expect(JSON.parse(snapshot).answer).toHaveLength(4800);
    expect(options.cacheRetention).toBe("none");
    expect(Object.keys(await registry())).toEqual(["_meta"]);
    h.begin("The next prompt starts while capture is running.");
    model.resolve(response(JSON.stringify(decision("Runner isolation"))));
    await until(() => readFile(path.join(root, "90 System", "logs", "pi-wiki-memory.md"), "utf8").then((log) => log.includes("Runner isolation"), () => false));
    await until(async () => !await Bun.file(`${registryFile()}.pi-lock`).exists());
    expect(await titles()).toEqual(["Runner isolation"]);
    expect(await h.recall("runner isolation")).toContain("Runner isolation");
    expect(h.inject).not.toHaveBeenCalled();
    expect(h.branch.at(-1).message.role).toBe("user");
  });

  it.each(["custom", "aborted", "provider error", "Plan", "opt-out", "steered opt-out", "ephemeral", "inactive tool", "disabled", "explicit save"])(
    "does not start capture: %s", (reason) => {
      const h = harness();
      if (reason === "Plan") h.branch.push({ type: "custom", id: "mode", customType: "olisikh:modes", data: { mode: "plan" } });
      if (reason === "ephemeral") h.ctx.sessionManager.getSessionFile.mockReturnValue(undefined);
      if (reason === "inactive tool") h.getActiveTools.mockReturnValue([]);
      if (reason === "disabled") process.env.PI_WIKI_AUTO_CAPTURE = "0";
      h.begin(reason === "opt-out" ? "Please do not save this to the Wiki." : request, reason === "custom" ? "custom" : "user");
      if (reason === "steered opt-out") h.add("user", content("Keep this off the record."));
      if (reason === "explicit save") h.add("assistant", [{ type: "toolCall", name: "finalize_wiki" }], "toolUse");
      h.settle(answer, reason === "provider error" ? "error" : "stop", reason === "aborted");
      expect(h.complete).not.toHaveBeenCalled();
    },
  );

  it.each(["null", "not json", '{"kind":"implementation","title":"Unsupported","summary":"No tests"}', "provider rejection"])(
    "silently skips unusable output: %s", async (output) => {
      const h = harness();
      if (output === "provider rejection") h.complete.mockRejectedValueOnce(new Error("fake failure"));
      else h.complete.mockResolvedValueOnce(response(output));
      h.begin(); h.settle();
      await new Promise(setImmediate);
      expect(Object.keys(await registry())).toEqual(["_meta"]);
      expect(h.inject).not.toHaveBeenCalled();
    },
  );

  it("keeps only the latest waiting job and abandons in-flight output on shutdown", async () => {
    const h = harness();
    const first = Promise.withResolvers<ReturnType<typeof response>>();
    const last = Promise.withResolvers<ReturnType<typeof response>>();
    h.complete.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => last.promise);
    for (const prompt of ["first request", "discarded waiting request", "latest waiting request"]) {
      h.begin(prompt); h.settle();
    }
    expect(h.complete).toHaveBeenCalledTimes(1);
    first.resolve(response("null"));
    await until(() => h.complete.mock.calls.length === 2);
    expect(h.complete.mock.calls[1][1].messages[1].content[0].text).toContain("latest waiting request");
    const signal: AbortSignal = h.complete.mock.calls[1][2].signal;
    h.emit("session_shutdown");
    expect(signal.aborted).toBe(true);
    last.resolve(response(JSON.stringify(decision("Not saved"))));
    await new Promise(setImmediate);
    expect(Object.keys(await registry())).toEqual(["_meta"]);
  });

  it.each(["opt-out", "Plan transition"])("cancels in-flight capture on %s", async (reason) => {
    const h = harness();
    const model = Promise.withResolvers<ReturnType<typeof response>>();
    h.complete.mockImplementationOnce(() => model.promise);
    h.begin(); h.settle();
    if (reason === "opt-out") h.begin("Do not save anything from this session.");
    else h.events.get("pi:mode-changed")!({ mode: "plan", active: true });
    expect(h.complete.mock.calls[0][2].signal.aborted).toBe(true);
    model.resolve(response(JSON.stringify(decision("Discarded"))));
    await new Promise(setImmediate);
    expect(await titles()).toEqual([]);
    if (reason === "opt-out") {
      h.settle(); h.begin(); h.settle();
      expect(h.complete).toHaveBeenCalledTimes(1);
    }
  });

  it("drops a candidate returned after the capture deadline", async () => {
    const h = harness();
    const deadline = AbortSignal.timeout;
    AbortSignal.timeout = () => AbortSignal.abort();
    try {
      h.complete.mockResolvedValueOnce(response(JSON.stringify(decision("Too late"))));
      h.begin(); h.settle();
      expect(h.complete.mock.calls[0][2].signal.aborted).toBe(true);
      await new Promise(setImmediate);
      expect(await titles()).toEqual([]);
    } finally {
      AbortSignal.timeout = deadline;
    }
  });

  it("recovers a stale Pi lock once its owner has exited", async () => {
    const child = Bun.spawn(["/usr/bin/true"]);
    await child.exited;
    await writeFile(`${registryFile()}.pi-lock`, `${child.pid}\n`);
    const report = await harness().save("After a process exit");
    expect(report.content[0].text).toStartWith("Saved redacted decision memory:");
    expect(await titles()).toEqual(["After a process exit"]);
  });

  it("preserves concurrent registry writes and reports explicit saves", async () => {
    const first = harness();
    const second = harness();
    const reports = await Promise.all([first.save("First result"), second.save("Second result")]);
    expect(reports.every((result) => result.content[0].text.startsWith("Saved redacted decision memory:"))).toBe(true);
    expect(Object.values(await registry()).flatMap((entry: any) => entry.title ?? []).sort()).toEqual(["First result", "Second result"]);
    expect(await readdir(path.join(root, "20 Knowledge"))).toHaveLength(2);
  });
});
