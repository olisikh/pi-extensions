import { describe, expect, it, mock } from "bun:test";
import yoloMode from "./index.ts";

type Handler = (...args: any[]) => any;

function harness(available = true) {
  const commands = new Map<string, Handler>();
  const shortcuts = new Map<string, Handler>();
  const sent: unknown[] = [];
  const notices: string[] = [];
  let selection: string | undefined;
  const ctx = { ui: {
    select: async () => selection,
    notify: (message: string) => notices.push(message),
  } };
  yoloMode({
    registerCommand: (name: string, command: { handler: Handler }) => commands.set(name, command.handler),
    registerShortcut: (name: string, shortcut: { handler: Handler }) => shortcuts.set(name, shortcut.handler),
    getCommands: () => available ? [{ name: "permission-system:auto-approve", source: "extension" }] : [],
    sendUserMessage: (text: string, options: unknown) => sent.push({ text, options }),
  } as never);
  return {
    sent, notices,
    select: (value: string | undefined) => { selection = value; },
    command: (args: string) => commands.get("yolo")!(args, ctx),
    shortcut: () => shortcuts.get("ctrl+alt+y")!(ctx),
  };
}

describe("session auto-approve alias", () => {
  it("dispatches explicit actions through the native command", async () => {
    const h = harness();
    for (const action of ["on", "off", "status"]) await h.command(action);
    expect(h.sent).toEqual(["on", "off", "status"].map((action) => ({
      text: `/permission-system:auto-approve ${action}`,
      options: { expandPromptTemplates: true },
    })));
  });

  it("asks for an explicit action for the command and shortcut", async () => {
    const h = harness();
    await h.command("");
    expect(h.sent).toEqual([]);
    h.select("off");
    await h.shortcut();
    expect(h.sent).toEqual([{ text: "/permission-system:auto-approve off", options: { expandPromptTemplates: true } }]);
  });

  it("does not dispatch invalid requests or when the native command is missing", async () => {
    const h = harness(false);
    await h.command("invalid");
    await h.command("on");
    expect(h.sent).toEqual([]);
    expect(h.notices).toEqual([
      "Usage: /yolo [on|off|status]",
      "Unable to change auto-approve: permission system is not available",
    ]);
  });
});
