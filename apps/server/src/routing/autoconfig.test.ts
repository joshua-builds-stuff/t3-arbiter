import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import * as Result from "effect/Result";
import { stringify } from "yaml";

import { fetchArtificialAnalysisLeaderboard, generateRoutingConfig } from "./autoconfig.ts";
import { parseRoutingConfigYaml } from "./config.ts";
import { DEFAULT_STARTER_ROUTING_YAML } from "./schema.ts";

const atlas = {
  id: "atlas-high",
  release: { slug: "gpt-6-2-atlas", name: "GPT-6.2 Atlas" },
  name: "GPT-6.2 Atlas (High)",
  shortName: "Atlas",
  modelCreatorName: "OpenAI",
  contextWindowTokens: 800_000,
  intelligenceIndex: 60,
  price1mInputTokens: 12,
  price1mOutputTokens: 40,
  cacheHitPrice: 1.2,
  cacheWritePrice: 15,
  intelligenceIndexTimePerTask: 2_000,
  omniscience: 20,
  scores: {
    "frontiercode-2-0": 0.7,
    "terminalbench-4-1": 0.8,
    "terminal-bench-science": 0.68,
    "mlcr-aa": 0.5,
  },
};
const nova = {
  ...atlas,
  id: "nova",
  release: { slug: "claude-nova-5-2", name: "Claude Nova 5.2" },
  name: "Claude Nova 5.2",
  shortName: "Nova",
  modelCreatorName: "Anthropic",
  contextWindowTokens: 200_000,
  intelligenceIndex: 40,
  price1mInputTokens: 0.2,
  price1mOutputTokens: 0.8,
  cacheHitPrice: null,
  cacheWritePrice: null,
  intelligenceIndexTimePerTask: 100,
  scores: {
    "frontiercode-2-0": 0.56,
    "terminalbench-4-1": 0.55,
    "terminal-bench-science": 0.5,
    "mmmu-pro": 0.85,
  },
};

const row = `4e:${JSON.stringify([
  "$",
  "div",
  null,
  {
    children: [["$", "$L50", null, { initialModels: [atlas, nova] }]],
  },
])}\n`;
const fixture = `<html><script>self.__next_f.push([0])</script>${[row.slice(0, 93), row.slice(93)]
  .map((chunk) => `<script>self.__next_f.push([1,${JSON.stringify(chunk)}])</script>`)
  .join("")}</html>`;

function provider(driver: "codex" | "claudeAgent", slug: string, enabled = true): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(driver),
    driver: ProviderDriverKind.make(driver),
    enabled,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-10T00:00:00.000Z",
    models: [{ slug, name: slug, isCustom: false, capabilities: null }],
    skills: [],
    slashCommands: [],
  };
}

describe("Artificial Analysis autoconfiguration", () => {
  it("decodes split Flight rows and generates validated policies and pricing for ready models", async () => {
    const models = await fetchArtificialAnalysisLeaderboard(async () => new Response(fixture));
    expect(models[0]).toMatchObject({
      slug: "gpt-6-2-atlas",
      name: atlas.name,
      shortName: atlas.shortName,
      creator: "OpenAI",
      contextWindowTokens: 800_000,
      scores: { "frontiercode-2-0": 0.7, "mlcr-aa": 0.5 },
    });
    const current = Result.getOrThrow(
      parseRoutingConfigYaml(
        `${DEFAULT_STARTER_ROUTING_YAML}\nbehavior: { always_maximize_agents: true }\n`,
      ),
    );
    const providers = [
      provider("codex", "gpt-6.2-atlas-2026-12-05"),
      provider("claudeAgent", "claude-nova-5.2"),
      {
        ...provider("codex", "gpt-6-2-atlas"),
        instanceId: ProviderInstanceId.make("disabled"),
        enabled: false,
      },
    ];
    const generated = generateRoutingConfig(current, providers, models);
    const config = Result.getOrThrow(parseRoutingConfigYaml(stringify(generated.config)));
    expect(generated).toMatchObject({
      matchedModelsCount: 2,
      providersUsed: ["codex", "claudeAgent"],
    });
    expect(config.behavior).toEqual(current.behavior);
    expect(config.providers.claudeAgent).toEqual(current.providers.claudeAgent);
    expect(config.classifiers).toEqual(current.classifiers);
    expect(config.fallback_chain).toEqual([
      { provider: "codex", model: "gpt-6.2-atlas-2026-12-05" },
      { provider: "claudeAgent", model: "claude-nova-5.2" },
    ]);
    expect(
      config.policies.find(({ when }) => when.capabilities?.includes("long_context")),
    ).toMatchObject({
      target: { provider: "codex" },
      fallback: [],
    });
    expect(config.pricing_overrides?.["gpt-6.2-atlas-2026-12-05"]).toEqual({
      inputCostPerMillionTokens: 12,
      outputCostPerMillionTokens: 40,
      cacheReadCostPerMillionTokens: 1.2,
      cacheWriteCostPerMillionTokens: 15,
    });
    const value = generateRoutingConfig(
      current,
      providers,
      models,
      "Prefer a fast, cheap provider.",
    );
    expect(value.providersUsed[0]).toBe("claudeAgent");
    const preferred = generateRoutingConfig(current, providers, models, "Prioritize Anthropic.");
    expect(preferred.config.fallback_chain[0]?.provider).toBe("claudeAgent");
  });

  it("does not match older version prefixes and diversifies fallbacks across model creators", async () => {
    const models = await fetchArtificialAnalysisLeaderboard(async () => new Response(fixture));
    const current = Result.getOrThrow(parseRoutingConfigYaml(DEFAULT_STARTER_ROUTING_YAML));
    const providers: ServerProvider[] = [
      {
        ...provider("claudeAgent", "claude-nova-5-2"),
        models: [
          { slug: "claude-nova-5", name: "claude-nova-5", isCustom: false, capabilities: null },
          {
            slug: "claude-nova-5-2",
            name: "claude-nova-5-2",
            isCustom: false,
            capabilities: null,
          },
        ],
      },
      {
        ...provider("codex", "gpt-6.2-atlas"),
        instanceId: ProviderInstanceId.make("cursor"),
        driver: ProviderDriverKind.make("cursor"),
        models: [
          {
            slug: "claude-nova-5-2",
            name: "claude-nova-5-2",
            isCustom: false,
            capabilities: null,
          },
        ],
      },
      provider("codex", "gpt-6.2-atlas"),
    ];
    const generated = generateRoutingConfig(current, providers, models, "Prioritize Anthropic.");
    // claude-nova-5 must not inherit claude-nova-5-2's leaderboard entry
    expect(generated.matchedModelsCount).toBe(3);
    // Native claudeAgent beats cursor proxy for Anthropic, and fallback #1 jumps to OpenAI (codex) before cursor
    expect(generated.config.fallback_chain[0]).toEqual({
      provider: "claudeAgent",
      model: "claude-nova-5-2",
    });
    expect(generated.config.fallback_chain[1]).toEqual({
      provider: "codex",
      model: "gpt-6.2-atlas",
    });
  });

  it("excludes models hidden in providerModelPreferences", async () => {
    const models = await fetchArtificialAnalysisLeaderboard(async () => new Response(fixture));
    const current = Result.getOrThrow(parseRoutingConfigYaml(DEFAULT_STARTER_ROUTING_YAML));
    const providers: ServerProvider[] = [
      {
        ...provider("codex", "gpt-6.2-atlas"),
        instanceId: ProviderInstanceId.make("cursor"),
        driver: ProviderDriverKind.make("cursor"),
        models: [
          {
            slug: "gpt-6.2-atlas",
            name: "GPT-6.2 Atlas",
            isCustom: false,
            capabilities: null,
          },
          {
            slug: "claude-nova-5.2",
            name: "Claude Nova 5.2",
            isCustom: false,
            capabilities: null,
          },
        ],
      },
      provider("codex", "gpt-6.2-atlas"),
    ];
    const generated = generateRoutingConfig(current, providers, models, "", {
      [ProviderInstanceId.make("cursor")]: {
        hiddenModels: ["gpt-6.2-atlas"],
        modelOrder: [],
      },
    });
    expect(generated.matchedModelsCount).toBe(2);
    // cursor must only ever use its single non-hidden model (claude-nova-5.2), never gpt-6.2-atlas
    const cursorRefs = [
      ...generated.config.fallback_chain,
      ...generated.config.policies.flatMap((policy) => [policy.target, ...(policy.fallback ?? [])]),
    ].filter((ref) => typeof ref !== "string" && ref.provider === "cursor");
    expect(cursorRefs.length).toBeGreaterThan(0);
    expect(
      cursorRefs.every((ref) => typeof ref !== "string" && ref.model === "claude-nova-5.2"),
    ).toBe(true);

    // If every model on cursor is hidden, cursor is excluded completely.
    const allHidden = generateRoutingConfig(current, providers, models, "", {
      [ProviderInstanceId.make("cursor")]: {
        hiddenModels: ["gpt-6.2-atlas", "claude-nova-5.2"],
        modelOrder: [],
      },
    });
    expect(allHidden.providersUsed).toEqual(["codex"]);
  });

  it("handles a challenge, an HTTP error, and an unrecognized page", async () => {
    await expect(
      fetchArtificialAnalysisLeaderboard(
        async () =>
          new Response("<title>Just a moment...</title><form id='challenge-form'></form>"),
      ),
    ).rejects.toThrow("CAPTCHA or bot challenge");
    await expect(
      fetchArtificialAnalysisLeaderboard(
        async () => new Response("<title>Maintenance</title>", { status: 503 }),
      ),
    ).rejects.toThrow("HTTP 503");
    await expect(
      fetchArtificialAnalysisLeaderboard(
        async () => new Response("<title>Unexpected page</title>"),
      ),
    ).rejects.toThrow("no model data");
  });
});
