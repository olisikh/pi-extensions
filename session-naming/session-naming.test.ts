import { expect, mock, test } from "bun:test";

mock.module("typebox", () => ({ Type: { Object: () => ({}), String: () => ({}) } }));
const { default: sessionNaming } = await import("./index.ts");

type PromptOptions = { selectedTools: string[]; hiddenTools?: string[]; sections: Record<string, string> };
type PromptHandler = (event: { messageType: string; systemPromptOptions: PromptOptions }, ctx: { mode: string }) => void;
type RequestHandler = (event: { payload: unknown }, ctx: { mode: string; model?: { api: string } }) => unknown;
type ToolResultHandler = (event: {
  toolName: string;
  input: { name: string };
  content: { type: "text"; text: string }[];
  isError: boolean;
}, ctx: { mode: string }) => void;
type Execute = (_id: string, params: { title: string }, signal: AbortSignal | undefined, update: undefined, ctx: { mode: string }) => Promise<unknown>;

function harness(initialName?: string) {
  let name = initialName;
  let beforeAgent!: PromptHandler;
  let beforeRequest!: RequestHandler;
  let toolResult!: ToolResultHandler;
  let end!: () => void;
  let execute!: Execute;
  let prepareLoadout!: () => { hiddenDeclarations: string[] } | undefined;
  const setName = mock((title: string) => { name = title; });
  sessionNaming({
    getSessionName: () => name,
    setSessionName: setName,
    registerTool: (tool: { execute: Execute; prepareLoadout: typeof prepareLoadout }) => {
      execute = tool.execute;
      prepareLoadout = tool.prepareLoadout;
    },
    on: (event: string, handler: never) => {
      if (event === "before_agent_start") beforeAgent = handler;
      if (event === "before_provider_request") beforeRequest = handler;
      if (event === "tool_result") toolResult = handler;
      if (event === "agent_end") end = handler;
    },
  } as never);
  return {
    setName,
    end: () => end(),
    switchSession: (title?: string) => { name = title; },
    prompt(mode = "tui", messageType = "user", selectedTools = ["read", "name_session"]) {
      const options: PromptOptions = { selectedTools, hiddenTools: ["name_session"], sections: {} };
      beforeAgent({ messageType, systemPromptOptions: options }, { mode });
      return { sections: options.sections, loadout: prepareLoadout() };
    },
    request: (payload: unknown, api = "openai-responses", mode = "tui") => beforeRequest({ payload }, { model: { api }, mode }),
    name: (title: string, mode = "tui", signal?: AbortSignal) => execute("id", { title }, signal, undefined, { mode }),
    checkpoint(name: string, { mode = "tui", toolName = "context_checkpoint", isError = false, text = `Created checkpoint '${name}' at aabbccdd.` } = {}) {
      toolResult({ toolName, input: { name }, content: [{ type: "text", text }], isError }, { mode });
    },
  };
}

test("asks the model to name an unnamed interactive session once", async () => {
  const h = harness();
  const instruction = h.prompt().sections.session_naming;
  expect(instruction).toContain("first action must be to call name_session");
  expect(instruction).toContain("General conversation");
  expect(h.prompt().loadout).toBeUndefined();
  await h.name("  Fix login redirect  ");
  expect(h.setName).toHaveBeenCalledWith("Fix login redirect");
  expect(h.prompt()).toEqual({ loadout: { hiddenDeclarations: ["name_session"] }, sections: {} });
  await h.name("Replace previous title");
  expect(h.setName).toHaveBeenCalledTimes(1);
  h.switchSession();
  expect(h.prompt().sections.session_naming).toBeDefined();
});

const namingTool = { type: "function", name: "name_session" };
const responsesPayload = { tools: [namingTool, { type: "function", name: "read" }], tool_choice: "auto" };

test("requires name_session on the first eligible provider request only", async () => {
  const h = harness();
  h.prompt();
  expect(h.request(responsesPayload)).toEqual({
    ...responsesPayload,
    tool_choice: namingTool,
  });
  expect(h.request(responsesPayload)).toBeUndefined();
  expect(h.setName).not.toHaveBeenCalled();

  h.prompt();
  expect(h.request(responsesPayload)).toBeDefined();
  await h.name("Explain Zeta");
  h.prompt();
  expect(h.request(responsesPayload)).toBeUndefined();
});

test("requires a naming tool declared in Codex's additional_tools input", () => {
  const h = harness();
  h.prompt();
  const payload = { input: [{ type: "additional_tools", tools: [namingTool] }], tool_choice: "auto" };
  expect(h.request(payload)).toEqual({ ...payload, tool_choice: namingTool });
});

test("does not force a tool on unsupported, disabled or explicitly constrained requests", () => {
  const h = harness();
  h.prompt();
  expect(h.request(responsesPayload, "unknown-api")).toBeUndefined();
  expect(h.request({ ...responsesPayload, tool_choice: "none" })).toBeUndefined();
  expect(h.request({ tools: [] })).toBeUndefined();
  expect(h.request(responsesPayload, "openai-codex-responses", "rpc")).toBeUndefined();
  h.end();
  expect(h.request(responsesPayload)).toBeUndefined();
  h.prompt("tui", "user", ["read"]);
  expect(h.request(responsesPayload)).toBeUndefined();
});

test("preserves a manual or restored session name", async () => {
  const h = harness("My title");
  expect(h.prompt().loadout?.hiddenDeclarations).toContain("name_session");
  await h.name("Automatic title");
  expect(h.setName).not.toHaveBeenCalled();
});

test("respects unavailable tools and skips print, RPC, and extension-driven prompts", async () => {
  const h = harness();
  expect(h.prompt("tui", "user", ["read"]).sections).toEqual({});
  for (const [mode, type] of [["print", "user"], ["rpc", "user"], ["tui", "custom"]]) {
    expect(h.prompt(mode, type)).toEqual({ loadout: { hiddenDeclarations: ["name_session"] }, sections: {} });
  }
  await h.name("RPC title", "rpc");
  await h.name("Cancelled title", "tui", AbortSignal.abort());
  expect(h.setName).not.toHaveBeenCalled();
});

test("renames the same session after each successful checkpoint", () => {
  const h = harness("Original title");
  h.checkpoint("SQL-investigation-start");
  h.checkpoint("SQL-investigation-done");
  expect(h.setName.mock.calls).toEqual([["SQL investigation start"], ["SQL investigation done"]]);
});

test("ignores duplicate checkpoints, failures, other tools, and non-interactive results", () => {
  const h = harness("Original title");
  h.checkpoint("first-start", { text: "Error: Checkpoint 'first-start' already exists at aabbccdd." });
  h.checkpoint("first-start", { isError: true });
  h.checkpoint("first-start", { toolName: "context_timeline" });
  h.checkpoint("first-start", { mode: "rpc" });
  expect(h.setName).not.toHaveBeenCalled();
});

test("normalizes punctuation and terminal controls and bounds checkpoint titles", () => {
  const h = harness();
  h.checkpoint("run\u202edone\n now");
  h.checkpoint(`${"a".repeat(59)}😀tail`);
  h.checkpoint("--_");
  expect(h.setName.mock.calls).toEqual([["Run done now"], [`A${"a".repeat(58)}`], ["Context checkpoint"]]);
});

test("rejects blank, oversized, and unsafe terminal titles", async () => {
  const h = harness();
  for (const title of ["   ", "x".repeat(61), "line\nbreak", "\x1b]0;title\x07", "A\u202eB", "A\u2028B"]) {
    await expect(h.name(title)).rejects.toThrow("plain, single-line session title");
  }
  expect(h.setName).not.toHaveBeenCalled();
});
