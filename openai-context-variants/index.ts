/* @ts-expect-error Pi provides this module to extensions at runtime. */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import gptCatalog from "./gpt-catalog.json";

type ProviderRequestEvent = {
  payload: object;
};

type ProviderRequestContext = {
  model?: {
    provider: string;
    id: string;
  } | null;
};

const CONTEXT_VARIANT_SUFFIX = "-large";
const GPT_MODELS = new Set(gptCatalog.map(({ id }) => id));

export default function openaiContextVariants(pi: ExtensionAPI): void {
  pi.on(
    "before_provider_request",
    (event: ProviderRequestEvent, ctx: ProviderRequestContext) => {
      const model = ctx.model;
      if (!model || model.provider !== "openai") return;
      if (!model.id.endsWith(CONTEXT_VARIANT_SUFFIX)) return;

      const baseModel = model.id.slice(0, -CONTEXT_VARIANT_SUFFIX.length);
      if (!GPT_MODELS.has(baseModel)) return;

      return { ...event.payload, model: baseModel };
    },
  );
}
