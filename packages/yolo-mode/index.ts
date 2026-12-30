// @ts-ignore Pi provides this module at runtime.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { PI_THEME_COLORS } from "./lib/pi-theme.ts";

const COMMAND = "permission-system:auto-approve";

export default function (pi: ExtensionAPI): void {
  const handleYolo = async (args: string, ctx: ExtensionContext) => {
    let action = args.trim().toLowerCase();
    if (!action) {
      const selected = await ctx.ui.select("Auto-approve for this session", ["on", "off", "status"]);
      if (!selected) return;
      action = selected;
    }
    if (!["on", "off", "status"].includes(action)) {
      ctx.ui.notify("Usage: /yolo [on|off|status]", PI_THEME_COLORS.warning);
      return;
    }
    if (!pi.getCommands().some((command) => command.name === COMMAND && command.source === "extension")) {
      ctx.ui.notify("Unable to change auto-approve: permission system is not available", PI_THEME_COLORS.error);
      return;
    }
    pi.sendUserMessage(`/${COMMAND} ${action}`, { expandPromptTemplates: true });
  };

  pi.registerCommand("yolo", {
    description: "Control permission-system auto-approve for this session",
    getArgumentCompletions: (prefix: string) =>
      ["on", "off", "status"].filter((value) => value.startsWith(prefix.trim().toLowerCase()))
        .map((value) => ({ value, label: value })),
    handler: handleYolo,
  });
  pi.registerShortcut("ctrl+alt+y", {
    description: "Choose permission-system auto-approve setting",
    handler: (ctx: ExtensionContext) => handleYolo("", ctx),
  });
}
