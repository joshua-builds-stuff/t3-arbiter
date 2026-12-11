import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import { parseRoutingConfigYaml, updateRoutingBehaviorYaml } from "./config.ts";
import { makeCooldownStore } from "./cooldown.ts";
import { makeProviderAvailabilityChecker, resolveRoute } from "./engine.ts";
import { computeConfigEpoch } from "./schema.ts";
import {
  buildRoutingUsageSummary,
  makeCandidateUsageReader,
  measureProviderUsage,
} from "./usageMonitor.ts";

const NOW = Date.parse("2026-12-10T20:00:00.000Z");
const FRESH_CHECKED_AT = "2026-12-10T19:59:00.000Z";
const STALE_CHECKED_AT = "2026-12-10T19:20:00.000Z";
const FUTURE_RESET = "2026-12-11T00:00:00.000Z";
const PAST_RESET = "2026-12-10T19:00:00.000Z";

function makeProvider(
  instanceId: string,
  driver: string,
  windows: readonly ServerProviderUsageWindow[],
  overrides?: Partial<ServerProvider> & { checkedAt?: string },
): ServerProvider {
  const checkedAt = overrides?.checkedAt ?? FRESH_CHECKED_AT;
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    slashCommands: [],
    skills: [],
    models: [],
    ...(windows.length > 0 ? { usageLimits: { checkedAt, windows } } : {}),
    ...overrides,
  };
}

const BALANCE_YAML = `
version: 1
behavior:
  balance_usage: true
  balance_usage_delta_percent: 5
providers:
  claudeAgent: { billing: subscription }
  codex: { billing: subscription }
  antigravity: { billing: subscription }
  cursor: { billing: subscription }
targets:
  auto: { type: auto, force: {} }
  fable:
    type: pinned
    provider: claudeAgent
    model: claude-fable-5-2
    fallback:
      - { provider: codex, model: gpt-6.2-astra }
axes:
  domain: [coding, docs]
  difficulty: [low, high]
  capabilities: [vision]
  tags: []
classifiers:
  - type: heuristic
    keywords:
      domain:
        coding: [implement, refactor]
        docs: [readme]
      difficulty:
        high: [complex]
        low: [quick]
policies:
  - when: { domain: coding, difficulty: high }
    target: { provider: claudeAgent, model: claude-fable-5-2 }
    fallback:
      - { provider: codex, model: gpt-6.2-astra }
      - { provider: antigravity, model: gemini-4-neon }
  - when: {}
    target: { provider: claudeAgent, model: claude-fable-5-2 }
fallback_chain:
  - { provider: cursor, model: grok-4.7 }
`;

function loadYaml(yaml: string) {
  const parsed = parseRoutingConfigYaml(yaml);
  if (Result.isFailure(parsed)) throw new Error(parsed.failure.message);
  return { config: parsed.success, configEpoch: computeConfigEpoch(parsed.success) };
}

describe("routing usage monitor & balanced selection", () => {
  it("computes per-driver binding remaining % across Claude, Codex, Antigravity, Cursor, and expired resets", () => {
    // Claude: picks tighter of five_hour/seven_day, ignores monthly_spend, scopes seven_day_<model>.
    const claude = makeProvider("claudeAgent", "claudeAgent", [
      {
        id: "five_hour",
        kind: "session",
        label: "Session",
        usedPercent: 10,
        resetsAt: FUTURE_RESET,
      },
      { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 20, resetsAt: FUTURE_RESET },
      {
        id: "seven_day_fable",
        kind: "weekly",
        label: "Weekly · Fable",
        usedPercent: 35,
        resetsAt: FUTURE_RESET,
      },
      { id: "monthly_spend", kind: "monthly", label: "Monthly spend", usedPercent: 95 },
    ]);
    const fableReading = measureProviderUsage(claude, NOW, "claude-fable-5-2");
    assert.isNotNull(fableReading);
    expect(fableReading.remainingPercent).toBe(65);
    expect(fableReading.windowId).toBe("seven_day_fable");

    const opusReading = measureProviderUsage(claude, NOW, "claude-opus-5-5");
    assert.isNotNull(opusReading);
    expect(opusReading.remainingPercent).toBe(80);
    expect(opusReading.windowId).toBe("seven_day");

    // Codex: ignores individual credit cap when plan windows exist.
    const codex = makeProvider("codex", "codex", [
      { id: "primary", kind: "session", label: "Session", usedPercent: 10, resetsAt: FUTURE_RESET },
      { id: "secondary", kind: "weekly", label: "Weekly", usedPercent: 25, resetsAt: FUTURE_RESET },
      { id: "individual", kind: "monthly", label: "Monthly credit limit", usedPercent: 90 },
    ]);
    const codexReading = measureProviderUsage(codex, NOW, "gpt-6.2-astra");
    assert.isNotNull(codexReading);
    expect(codexReading.remainingPercent).toBe(75);
    expect(codexReading.windowId).toBe("secondary");

    // Antigravity: gemini-* vs 3p-* buckets stay isolated by model family.
    const ag = makeProvider("antigravity", "antigravity", [
      {
        id: "gemini-5h",
        kind: "session",
        label: "Gemini · 5-hour",
        usedPercent: 12,
        resetsAt: FUTURE_RESET,
      },
      {
        id: "3p-5h",
        kind: "session",
        label: "Claude/GPT · 5-hour",
        usedPercent: 70,
        resetsAt: FUTURE_RESET,
      },
    ]);
    expect(measureProviderUsage(ag, NOW, "gemini-4-neon")?.remainingPercent).toBe(88);
    expect(measureProviderUsage(ag, NOW, "claude-fable-5-2")?.remainingPercent).toBe(30);

    // Cursor: autoPercentUsed for Grok/Auto/Composer, apiPercentUsed for third-party models.
    const cursor = makeProvider("cursor", "cursor", [
      {
        id: "autoPercentUsed",
        kind: "monthly",
        label: "Cursor Models",
        usedPercent: 15,
        resetsAt: FUTURE_RESET,
      },
      {
        id: "apiPercentUsed",
        kind: "monthly",
        label: "Other Models",
        usedPercent: 60,
        resetsAt: FUTURE_RESET,
      },
    ]);
    expect(measureProviderUsage(cursor, NOW, "grok-4.7")?.remainingPercent).toBe(85);
    expect(measureProviderUsage(cursor, NOW, "claude-sonnet-5-5")?.remainingPercent).toBe(40);

    // Expired reset window refills to 0% used (100% remaining).
    const resetCodex = makeProvider("codex", "codex", [
      { id: "primary", kind: "session", label: "Session", usedPercent: 85, resetsAt: PAST_RESET },
    ]);
    expect(measureProviderUsage(resetCodex, NOW, "gpt-6.2-astra")?.remainingPercent).toBe(100);
  });

  it.effect(
    "shifts from Fable (80% left) to Astra (90% left) when delta is 5%, and stays on Fable within delta",
    () =>
      Effect.gen(function* () {
        const loaded = loadYaml(BALANCE_YAML);
        const providersShift = [
          makeProvider("claudeAgent", "claudeAgent", [
            {
              id: "seven_day",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 20,
              resetsAt: FUTURE_RESET,
            },
          ]),
          makeProvider("codex", "codex", [
            {
              id: "secondary",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 10,
              resetsAt: FUTURE_RESET,
            },
          ]),
          makeProvider("antigravity", "antigravity", [
            {
              id: "gemini-5h",
              kind: "session",
              label: "Gemini · 5-hour",
              usedPercent: 18,
              resetsAt: FUTURE_RESET,
            },
          ]),
          makeProvider("cursor", "cursor", [
            {
              id: "autoPercentUsed",
              kind: "monthly",
              label: "Cursor Models",
              usedPercent: 0,
              resetsAt: FUTURE_RESET,
            },
          ]),
        ];

        const shifted = yield* resolveRoute(
          { requestedAlias: "auto", prompt: "implement a complex distributed queue", now: NOW },
          {
            loaded,
            availability: makeProviderAvailabilityChecker({ providers: providersShift }),
            usageReader: makeCandidateUsageReader(providersShift),
          },
        );
        expect(shifted.resolvedProvider).toBe("codex");
        expect(shifted.resolvedModel).toBe("gpt-6.2-astra");
        expect(shifted.rationale).toContain("usage-balance:");
        expect(shifted.rationale).toContain("80% left -> codex/gpt-6.2-astra 90% left");
        expect(shifted.rationale).toContain("+10% >= 5% delta");

        // Within 5% delta (Fable 80% left vs Astra 84% left -> +4% < 5%): stays on primary Fable.
        const providersWithinDelta = [
          makeProvider("claudeAgent", "claudeAgent", [
            {
              id: "seven_day",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 20,
              resetsAt: FUTURE_RESET,
            },
          ]),
          makeProvider("codex", "codex", [
            {
              id: "secondary",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 16,
              resetsAt: FUTURE_RESET,
            },
          ]),
          makeProvider("antigravity", "antigravity", [
            {
              id: "gemini-5h",
              kind: "session",
              label: "Gemini · 5-hour",
              usedPercent: 18,
              resetsAt: FUTURE_RESET,
            },
          ]),
        ];
        const kept = yield* resolveRoute(
          { requestedAlias: "auto", prompt: "implement a complex distributed queue", now: NOW },
          {
            loaded,
            availability: makeProviderAvailabilityChecker({ providers: providersWithinDelta }),
            usageReader: makeCandidateUsageReader(providersWithinDelta),
          },
        );
        expect(kept.resolvedProvider).toBe("claudeAgent");
        expect(kept.resolvedModel).toBe("claude-fable-5-2");
        expect(kept.rationale).not.toContain("usage-balance:");

        // Exact threshold boundary (Fable 80% left vs Astra 85% left -> +5% >= 5%): shifts to Astra.
        const providersBoundary = [
          makeProvider("claudeAgent", "claudeAgent", [
            {
              id: "seven_day",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 20,
              resetsAt: FUTURE_RESET,
            },
          ]),
          makeProvider("codex", "codex", [
            {
              id: "secondary",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 15,
              resetsAt: FUTURE_RESET,
            },
          ]),
          makeProvider("antigravity", "antigravity", [
            {
              id: "gemini-5h",
              kind: "session",
              label: "Gemini · 5-hour",
              usedPercent: 15,
              resetsAt: FUTURE_RESET,
            },
          ]),
        ];
        const boundary = yield* resolveRoute(
          { requestedAlias: "auto", prompt: "implement a complex distributed queue", now: NOW },
          {
            loaded,
            availability: makeProviderAvailabilityChecker({ providers: providersBoundary }),
            usageReader: makeCandidateUsageReader(providersBoundary),
          },
        );
        // Tie between Astra (85%) and Neon (85%) breaks by policy priority order -> Astra.
        expect(boundary.resolvedProvider).toBe("codex");
        expect(boundary.resolvedModel).toBe("gpt-6.2-astra");
      }),
  );

  it.effect(
    "respects pinned aliases, disabled flag, policy-tier boundaries, and ignores stale/unmeasured peers",
    () =>
      Effect.gen(function* () {
        const loaded = loadYaml(BALANCE_YAML);
        const providers = [
          makeProvider("claudeAgent", "claudeAgent", [
            {
              id: "seven_day",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 30,
              resetsAt: FUTURE_RESET,
            },
          ]),
          makeProvider("codex", "codex", [
            {
              id: "secondary",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 5,
              resetsAt: FUTURE_RESET,
            },
          ]),
          // Cursor is only in global fallback_chain at 100% remaining — must not hijack a matched policy!
          makeProvider("cursor", "cursor", [
            {
              id: "autoPercentUsed",
              kind: "monthly",
              label: "Cursor Models",
              usedPercent: 0,
              resetsAt: FUTURE_RESET,
            },
          ]),
        ];

        // Auto route balances across policy peers (codex 95% > claude 70%), NOT global fallback (cursor 100%).
        const autoRes = yield* resolveRoute(
          { requestedAlias: "auto", prompt: "implement a complex distributed queue", now: NOW },
          {
            loaded,
            availability: makeProviderAvailabilityChecker({ providers }),
            usageReader: makeCandidateUsageReader(providers),
          },
        );
        expect(autoRes.resolvedProvider).toBe("codex");
        expect(autoRes.resolvedModel).toBe("gpt-6.2-astra");

        // Pinned alias stays pinned to Fable even when Astra has +25% more headroom.
        const pinnedRes = yield* resolveRoute(
          { requestedAlias: "fable", prompt: "implement a complex distributed queue", now: NOW },
          {
            loaded,
            availability: makeProviderAvailabilityChecker({ providers }),
            usageReader: makeCandidateUsageReader(providers),
          },
        );
        expect(pinnedRes.resolvedProvider).toBe("claudeAgent");
        expect(pinnedRes.resolvedModel).toBe("claude-fable-5-2");

        // Disabled balance_usage keeps primary even with a large gap.
        const disabledLoaded = loadYaml(
          updateRoutingBehaviorYaml(BALANCE_YAML, { balanceUsage: false }),
        );
        const disabledRes = yield* resolveRoute(
          { requestedAlias: "auto", prompt: "implement a complex distributed queue", now: NOW },
          {
            loaded: disabledLoaded,
            availability: makeProviderAvailabilityChecker({ providers }),
            usageReader: makeCandidateUsageReader(providers),
          },
        );
        expect(disabledRes.resolvedProvider).toBe("claudeAgent");

        // Stale or unmeasured fallback candidates never override a fresh primary.
        const staleProviders = [
          makeProvider("claudeAgent", "claudeAgent", [
            {
              id: "seven_day",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 40,
              resetsAt: FUTURE_RESET,
            },
          ]),
          makeProvider(
            "codex",
            "codex",
            [
              {
                id: "secondary",
                kind: "weekly",
                label: "Weekly",
                usedPercent: 0,
                resetsAt: FUTURE_RESET,
              },
            ],
            { checkedAt: STALE_CHECKED_AT },
          ),
          makeProvider("antigravity", "antigravity", []),
        ];
        const staleRes = yield* resolveRoute(
          { requestedAlias: "auto", prompt: "implement a complex distributed queue", now: NOW },
          {
            loaded,
            availability: makeProviderAvailabilityChecker({ providers: staleProviders }),
            usageReader: makeCandidateUsageReader(staleProviders),
          },
        );
        expect(staleRes.resolvedProvider).toBe("claudeAgent");
      }),
  );

  it("builds a sorted RoutingUsageResponse with status, windows, cooldowns, and model breakdowns", () => {
    const { config } = loadYaml(BALANCE_YAML);
    const cooldowns = makeCooldownStore();
    cooldowns.recordUsageLimit({
      providerInstanceId: "cursor",
      resetAt: NOW + 600_000,
      now: NOW,
    });
    const providers = [
      makeProvider("claudeAgent", "claudeAgent", [
        {
          id: "five_hour",
          kind: "session",
          label: "Session",
          usedPercent: 12,
          resetsAt: FUTURE_RESET,
        },
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 20,
          resetsAt: FUTURE_RESET,
        },
      ]),
      makeProvider("codex", "codex", [
        {
          id: "secondary",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 10,
          resetsAt: FUTURE_RESET,
        },
      ]),
      makeProvider("antigravity", "antigravity", []),
      makeProvider("cursor", "cursor", [
        {
          id: "autoPercentUsed",
          kind: "monthly",
          label: "Cursor Models",
          usedPercent: 5,
          resetsAt: FUTURE_RESET,
        },
      ]),
    ];
    const summary = buildRoutingUsageSummary({
      config,
      providers,
      cooldowns,
      now: NOW,
      monitorActive: true,
    });
    expect(summary.balanceUsage).toBe(true);
    expect(summary.balanceUsageDeltaPercent).toBe(5);
    expect(summary.monitorActive).toBe(true);
    // Ordered: ok (highest remaining first: codex 90%, claude 80%), cooling_down (cursor), unmeasured (antigravity).
    expect(
      summary.providers.map((entry) => [entry.provider, entry.status, entry.remainingPercent]),
    ).toEqual([
      ["codex", "ok", 90],
      ["claudeAgent", "ok", 80],
      ["cursor", "cooling_down", 95],
      ["antigravity", "unmeasured", null],
    ]);
    expect(summary.providers.find((entry) => entry.provider === "cursor")?.cooldownUntil).toBe(
      NOW + 600_000,
    );
  });
});
