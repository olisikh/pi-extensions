import { readFileSync } from "node:fs";
import { parseFrontmatter, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function skillCommandVisibility(pi: ExtensionAPI): void {
  const flags = new Map<string, boolean>();

  function isHidden(path: string): boolean {
    const cached = flags.get(path);
    if (cached !== undefined) return cached;
    try {
      const { frontmatter } = parseFrontmatter(readFileSync(path, "utf8"));
      const hidden = frontmatter["user-invocable"] === false;
      flags.set(path, hidden);
      return hidden;
    } catch {
      // A missing or invalid file isn't an explicit opt-out.
      return false;
    }
  }

  pi.on("session_start", (_event, ctx) => {
    flags.clear();
    if (ctx.mode !== "tui") return;
    ctx.ui.addAutocompleteProvider((current) => ({
      triggerCharacters: current.triggerCharacters,
      async getSuggestions(lines, line, col, options) {
        const result = await current.getSuggestions(lines, line, col, options);
        const input = (lines[line] ?? "").slice(0, col).trimStart();
        // Only filter command names, not argument suggestions or file paths.
        if (!result || options.force || result.prefix !== input || !input.startsWith("/") || input.includes(" ")) {
          return result;
        }
        if (!result.items.some((item) => item.value.startsWith("skill:"))) return result;

        const skillPaths = new Map(
          pi.getCommands().filter((cmd) => cmd.source === "skill").map((cmd) => [cmd.name, cmd.sourceInfo.path]),
        );
        const items = result.items.filter((item) => {
          const path = skillPaths.get(item.value);
          return path === undefined || !isHidden(path);
        });
        return items.length ? { ...result, items } : null;
      },
      applyCompletion: (...args) => current.applyCompletion(...args),
      shouldTriggerFileCompletion: (...args) => current.shouldTriggerFileCompletion?.(...args) ?? true,
    }));
  });

  pi.on("input", (event, ctx) => {
    if (event.source === "extension" || !event.text.startsWith("/skill:")) return;
    // Match Pi's skill expander: arguments start at the first literal space.
    const name = event.text.slice(1).split(" ", 1)[0];
    const skill = pi.getCommands().find((cmd) => cmd.source === "skill" && cmd.name === name);
    if (!skill || !isHidden(skill.sourceInfo.path)) return;
    ctx.ui.notify(`/${name} is model-only (user-invocable: false).`, "warning");
    return { action: "handled" };
  });
}
