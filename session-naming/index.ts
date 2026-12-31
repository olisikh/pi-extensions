import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const TOOL = "name_session";
const CHECKPOINT_TOOL = "context_checkpoint";
const MAX_TITLE_LENGTH = 60;
const UNSAFE_TITLE = /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u;
const RESPONSES_APIS = new Set(["openai-codex-responses", "openai-responses", "azure-openai-responses"]);

function hasNamingTool(tools: unknown): boolean {
  return Array.isArray(tools) && tools.some((tool) => tool?.type === "function" && tool.name === TOOL);
}

function namingRequest(payload: unknown): object | undefined {
  if (!payload || typeof payload !== "object") return;
  const request = payload as { tool_choice?: unknown; tools?: unknown; input?: unknown };
  if (request.tool_choice !== undefined && request.tool_choice !== "auto") return;
  // Responses can declare tools at the top level or inline in the conversation.
  const hasInlineTool = Array.isArray(request.input) && request.input.some(
    (item) => item?.type === "additional_tools" && hasNamingTool(item.tools),
  );
  if (!hasNamingTool(request.tools) && !hasInlineTool) return;
  return { ...request, tool_choice: { type: "function", name: TOOL } };
}

function checkpointTitle(name: string): string {
  const words = name.split(UNSAFE_TITLE).join(" ").replace(/[-_\s]+/gu, " ").trim();
  const title = words.replace(/^\p{Ll}/u, (first) => first.toUpperCase());
  // Avoid splitting a surrogate pair when applying the terminal title limit.
  return title.slice(0, MAX_TITLE_LENGTH).replace(/[\uD800-\uDBFF]$/u, "").trimEnd() || "Context checkpoint";
}

export default function sessionNaming(pi: ExtensionAPI): void {
  let offerName = false;
  let requireName = false;

  pi.registerTool({
    name: TOOL,
    label: "Name session",
    description: "Set the required display name for the current unnamed Pi session before replying or using other tools.",
    prepareLoadout: () => offerName ? undefined : { hiddenDeclarations: [TOOL] },
    parameters: Type.Object({ title: Type.String({ minLength: 1, maxLength: MAX_TITLE_LENGTH }) }),
    async execute(_id, { title }, signal, _update, ctx) {
      if (ctx.mode !== "tui" || signal?.aborted || pi.getSessionName()) {
        return { content: [{ type: "text", text: "Session name left unchanged." }], details: undefined };
      }

      const name = title.trim();
      // Pi displays the name in the terminal title, so reject terminal controls
      // and multi-line names as well as blank names.
      if (!name || name.length > MAX_TITLE_LENGTH || UNSAFE_TITLE.test(title)) {
        throw new Error("Use a plain, single-line session title of 1–60 characters.");
      }

      pi.setSessionName(name);
      return { content: [{ type: "text", text: "Session named." }], details: undefined };
    },
  });

  pi.on("before_agent_start", (event, ctx) => {
    const options = event.systemPromptOptions;
    offerName = ctx.mode === "tui" && event.messageType === "user" && !pi.getSessionName();
    requireName = offerName && options.selectedTools?.includes(TOOL) === true;
    if (!requireName) return;

    options.sections.session_naming =
      "This Pi session is unnamed. Your first action must be to call name_session, before replying or using any other tool. " +
      "Use a descriptive 2–5 word title without sensitive details, or ‘General conversation’ if the topic is unclear. " +
      "Then continue normally without announcing the name.";
  });

  pi.on("before_provider_request", ({ payload }, ctx) => {
    if (!requireName || ctx.mode !== "tui" || pi.getSessionName()) return;
    if (!ctx.model || !RESPONSES_APIS.has(ctx.model.api)) return;
    const request = namingRequest(payload);
    if (request) requireName = false;  // Constrain the opening request only.
    return request;
  });

  pi.on("tool_result", (event, ctx) => {
    if (ctx.mode !== "tui" || event.toolName !== CHECKPOINT_TOOL || event.isError) return;
    const name = event.input.name;
    if (typeof name !== "string") return;
    // pi-context reports duplicate checkpoints in text without setting isError.
    if (!event.content.some((item) => item.type === "text" && item.text.startsWith(`Created checkpoint '${name}' at `))) return;
    pi.setSessionName(checkpointTitle(name));
  });

  pi.on("agent_end", () => { requireName = false; });
}
