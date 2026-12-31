/* @ts-expect-error Bun supplies this module while running tests. */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import catalog from "./gpt-catalog.json";
import register from "./index.ts";

type CatalogEntry = Omit<(typeof catalog)[number], "cost"> & {
  input?: string[];
  maxTokens?: number;
  reasoning?: boolean;
  cost: (typeof catalog)[number]["cost"] & { tiers?: unknown[] };
};

function requestHandler() {
  let handler: ((event: any, context: any) => unknown) | undefined;
  register({
    on(name: string, callback: (event: any, context: any) => unknown) {
      expect(name).toBe("before_provider_request");
      handler = callback;
    },
  } as never);
  if (!handler) throw new Error("Request handler was not registered");
  return handler;
}

describe("OpenAI context variants", () => {
  it.skipIf(!process.env.PI_TEST_CONFIGS_JSON)("generates OpenAI large aliases for every catalog entry", () => {
    const configsFile = process.env.PI_TEST_CONFIGS_JSON;
    if (!configsFile) throw new Error("Generated Pi test configuration is required");
    const configs = JSON.parse(readFileSync(configsFile, "utf8"));
    expect(configs.length).toBeGreaterThan(0);
    expect(catalog.length).toBeGreaterThan(0);
    expect(new Set(catalog.map((model) => model.id)).size).toBe(catalog.length);

    for (const { providers, enabledModels, openaiCodexConfigured } of configs) {
      expect(openaiCodexConfigured).toBe(false);
      expect(providers.openai.models).toHaveLength(catalog.length);
      for (const entry of catalog as CatalogEntry[]) {
        expect(enabledModels).toContain(`openai/${entry.id}`);
        expect(enabledModels).toContain(`openai/${entry.id}-large`);
        const variants = providers.openai.models.filter(
          (model: { id: string }) => model.id === `${entry.id}-large`,
        );
        expect(variants).toHaveLength(1);
        expect(variants[0]).toEqual({
          id: `${entry.id}-large`,
          name: `${entry.name} (large)`,
          api: "openai-responses",
          contextWindow: 872_000,
          maxTokens: entry.maxTokens ?? 128_000,
          input: entry.input ?? ["text", "image"],
          reasoning: entry.reasoning ?? true,
          thinkingLevelMap: {
            off: null,
            minimal: "low",
            low: "low",
            medium: "medium",
            high: "high",
            xhigh: "xhigh",
            max: "max",
          },
          cost: {
            ...entry.cost,
            tiers: entry.cost.tiers ?? [{
              inputTokensAbove: 272_000,
              input: entry.cost.input * 2,
              output: entry.cost.output * 1.5,
              cacheRead: entry.cost.cacheRead * 2,
              cacheWrite: entry.cost.cacheWrite * 2,
            }],
          },
        });
      }
    }
  });

  it("rewrites every catalog variant while retaining the request payload", () => {
    const handler = requestHandler();
    for (const { id } of catalog) {
      expect(
        handler(
          { payload: { model: `${id}-large`, stream: true } },
          { model: { provider: "openai", id: `${id}-large` } },
        ),
      ).toEqual({ model: id, stream: true });
    }
  });

  it("leaves other models and providers unchanged", () => {
    const handler = requestHandler();
    const id = catalog[0].id;
    expect(handler({ payload: {} }, { model: null })).toBeUndefined();
    expect(handler({ payload: {} }, { model: { provider: "openai-codex", id } })).toBeUndefined();
    expect(handler({ payload: {} }, { model: { provider: "openai-codex", id: "unknown-large" } })).toBeUndefined();
    expect(handler({ payload: {} }, { model: { provider: "openai-codex", id: `${id}-large` } })).toBeUndefined();
    expect(handler({ payload: {} }, { model: { provider: "other", id: `${id}-large` } })).toBeUndefined();
  });
});
