import { expect, it, mock } from "bun:test";

type Handler = (...args: any[]) => any;

it("shows and hides the YOLO badge from native permission status", async () => {
  mock.module("@earendil-works/pi-tui", () => ({
    truncateToWidth: (text: string) => text,
    visibleWidth: (text: string) => text.length,
  }));
  const { default: statusline } = await import("../packages/statusline/index.ts");
  const { default: upperStatusline } = await import("../packages/upper-statusline/index.ts");
  const handlers = new Map<string, Handler[]>();
  const listeners = new Map<string, Handler[]>();
  const statuses = new Map<string, string>();
  let footer: any;
  let widget: any;
  const theme = { fg: (_color: string, text: string) => text, bold: (s: string) => s, italic: (s: string) => s, inverse: (s: string) => s };
  const tui = { requestRender: () => undefined };
  const footerData = { getExtensionStatuses: () => statuses, getGitBranch: () => null, onBranchChange: () => () => undefined };
  const ctx = {
    cwd: "/tmp", getContextUsage: () => undefined,
    sessionManager: { getBranch: () => [], getEntries: () => [] },
    ui: {
      setFooter: (factory: Handler) => { footer = factory(tui, theme, footerData); },
      setWidget: (_key: string, factory: Handler | undefined) => { if (factory) widget = factory(tui, theme); },
    },
  };
  const pi = {
    on: (name: string, handler: Handler) => handlers.set(name, [...handlers.get(name) ?? [], handler]),
    events: {
      on: (name: string, handler: Handler) => { listeners.set(name, [...listeners.get(name) ?? [], handler]); return () => undefined; },
      emit: (name: string, value: unknown) => { for (const handler of listeners.get(name) ?? []) handler(value); },
    },
    getThinkingLevel: () => "off",
  };
  statusline(pi as never);
  upperStatusline(pi as never);
  for (const handler of handlers.get("session_start") ?? []) handler({}, ctx);
  footer.render(200);
  expect(widget.render(200)[0]).not.toContain("YOLO");
  statuses.set("pi-permission-system", "auto-approve");
  footer.render(200);
  expect(widget.render(200)[0]).toContain("YOLO");
  statuses.delete("pi-permission-system");
  footer.render(200);
  expect(widget.render(200)[0]).not.toContain("YOLO");
});
