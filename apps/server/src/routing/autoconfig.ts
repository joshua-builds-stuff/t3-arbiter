import {
  isProviderAvailable,
  type ServerProvider,
  type ServerSettings,
  type UsageModelPriceOverride,
} from "@t3tools/contracts";

import { ARBITER_INSTANCE_ID, type AxisSelection, type RoutingConfig } from "./schema.ts";

const leaderboardUrl = "https://artificialanalysis.ai/leaderboards/models";
const flightChunk = /self\.__next_f\.push\(\s*\[\s*1\s*,\s*("(?:[^"\\]|\\[\s\S])*")\s*\]\s*\)/g;
const challenge =
  /<title>\s*(?:just a moment|attention required|access denied|captcha)|\/cdn-cgi\/challenge-platform\/|id=["']challenge-form/i;
const benchmarks = [
  "frontiercode-2-0",
  "terminalbench-4-0",
  "terminalbench-4-1",
  "terminal-bench-science",
  "automationbench-aa",
  "itbench-aa",
  "enterprise-ops-gym-aa",
  "mlcr-aa",
  "artificial-analysis-long-context-reasoning",
  "mmmu-pro",
  "aa-3d",
  "aa-briefcase",
] as const;

type Benchmark = (typeof benchmarks)[number];

interface LeaderboardModel {
  readonly slug: string;
  readonly name: string;
  readonly shortName: string;
  readonly creator: string;
  readonly contextWindowTokens: number | null;
  readonly intelligenceIndex: number | null;
  readonly omniscience: number | null;
  readonly price1mInputTokens: number | null;
  readonly price1mOutputTokens: number | null;
  readonly cacheHitPrice: number | null;
  readonly cacheWritePrice: number | null;
  readonly intelligenceIndexTimePerTask: number | null;
  readonly outputSpeed: number | null;
  readonly scores: Partial<Record<Benchmark, number>>;
}

const record = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
const numeric = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : null;
const price = (value: unknown) => {
  const amount = numeric(value);
  return amount !== null && amount >= 0 ? amount : null;
};

function readModel(value: unknown): LeaderboardModel | null {
  const row = record(value);
  if (row === undefined || row.deprecated === true) return null;
  const slug = row.slug ?? record(row.release)?.slug;
  const name = row.name;
  const scores = record(row.scores);
  if (typeof slug !== "string" || !slug || typeof name !== "string" || scores === undefined) {
    return null;
  }
  const creator = row.modelCreatorName ?? row.creator;
  return {
    slug,
    name,
    shortName: typeof row.shortName === "string" ? row.shortName : name,
    creator: typeof creator === "string" ? creator : "",
    contextWindowTokens: numeric(row.contextWindowTokens),
    intelligenceIndex: numeric(row.intelligenceIndex),
    omniscience: numeric(row.omniscience),
    price1mInputTokens: price(row.price1mInputTokens),
    price1mOutputTokens: price(row.price1mOutputTokens),
    cacheHitPrice: price(row.cacheHitPrice),
    cacheWritePrice: price(row.cacheWritePrice),
    intelligenceIndexTimePerTask: numeric(row.intelligenceIndexTimePerTask),
    outputSpeed: numeric(row.outputSpeed),
    scores: Object.fromEntries(
      benchmarks.flatMap((key) => {
        const value = numeric(scores[key]);
        return value === null ? [] : [[key, value] as const];
      }),
    ),
  };
}

export async function fetchArtificialAnalysisLeaderboard(fetcher: typeof fetch = fetch) {
  const signal = AbortSignal.timeout(15_000);
  try {
    const response = await fetcher(leaderboardUrl, { signal });
    if (response.status !== 200) {
      throw new Error(`Artificial Analysis returned HTTP ${response.status}.`);
    }
    const html = await response.text();
    if (challenge.test(html)) {
      throw new Error("Artificial Analysis presented a CAPTCHA or bot challenge.");
    }

    // Flight records can span multiple script tags; join the decoded chunks before parsing rows.
    const flight = Array.from(
      html.matchAll(flightChunk),
      (match) => JSON.parse(match[1]!) as string,
    ).join("");
    const models: LeaderboardModel[] = [];
    const visit = (value: unknown) => {
      const row = record(value);
      if (Array.isArray(row?.initialModels)) {
        for (const entry of row.initialModels) {
          const model = readModel(entry);
          if (model !== null) models.push(model);
        }
      } else if (Array.isArray(value)) {
        value.forEach(visit);
      } else if (row !== undefined) {
        Object.values(row).forEach(visit);
      }
    };
    for (const line of flight.split("\n")) {
      const payload = /^[\da-f]+:(?=[[{])(.+)$/i.exec(line)?.[1];
      if (payload === undefined) continue;
      let value: unknown;
      try {
        value = JSON.parse(payload);
      } catch {
        continue;
      }
      visit(value);
    }
    if (models.length === 0) {
      throw new Error("Artificial Analysis returned no model data in its leaderboard.");
    }
    return models;
  } catch (cause) {
    if (signal.aborted)
      throw new Error("Artificial Analysis leaderboard request timed out.", { cause });
    throw cause;
  }
}

const normalize = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
const normalizeSlug = (slug: string) =>
  normalize(slug.split("/").at(-1) ?? slug).replace(/-(?:20\d{6}|20\d{2}-\d{2}-\d{2})(?=-|$)/g, "");

const nonVersionQualifier =
  /^(?:preview|high|xhigh|max|medium|low|thinking|non-reasoning|adaptive|latest|beta|alpha|fast|default)(?:-(?:preview|high|xhigh|max|medium|low|thinking|non-reasoning|adaptive|latest|beta|alpha|fast|default))*$/;

function matchQuality(slug: string, entry: LeaderboardModel): number {
  if (slug.toLowerCase() === entry.slug.toLowerCase()) return 3;
  const normalized = normalizeSlug(slug);
  const candidate = normalizeSlug(entry.slug);
  if (!normalized || !candidate) return 0;
  if (normalized === candidate) return 2;
  if (normalized.startsWith(`${candidate}-`)) {
    const suffix = normalized.slice(candidate.length + 1);
    if (nonVersionQualifier.test(suffix)) return 1;
  }
  if (candidate.startsWith(`${normalized}-`)) {
    const suffix = candidate.slice(normalized.length + 1);
    if (nonVersionQualifier.test(suffix)) return 1;
  }
  return 0;
}

interface MatchedModel {
  readonly provider: string;
  readonly driver: string;
  readonly model: string;
  readonly entry: LeaderboardModel;
}

function matchModels(
  providers: readonly ServerProvider[],
  leaderboard: readonly LeaderboardModel[],
) {
  const preferredEntries = leaderboard.toSorted(
    (a, b) =>
      (b.intelligenceIndex ?? -Infinity) - (a.intelligenceIndex ?? -Infinity) ||
      a.slug.localeCompare(b.slug) ||
      a.name.localeCompare(b.name),
  );
  const matched: MatchedModel[] = [];
  for (const provider of providers) {
    for (const model of provider.models) {
      let best: LeaderboardModel | undefined;
      let quality = 0;
      for (const entry of preferredEntries) {
        const score = matchQuality(model.slug, entry);
        if (score <= quality) continue;
        best = entry;
        quality = score;
        if (quality === 3) break;
      }
      if (best !== undefined) {
        matched.push({
          provider: provider.instanceId,
          driver: provider.driver,
          model: model.slug,
          entry: best,
        });
      }
    }
  }
  return matched;
}

type Metric = Benchmark | "intelligenceIndex" | "omniscience";
interface Category {
  readonly when: AxisSelection;
  readonly metrics: readonly Metric[];
  readonly value?: boolean;
  readonly minContext?: number;
}

const coding = ["frontiercode-2-0", "terminalbench-4-1", "intelligenceIndex"] as const;
const fastCoding = ["frontiercode-2-0", "terminalbench-4-0"] as const;
const ui = ["aa-3d", "frontiercode-2-0", "intelligenceIndex"] as const;
const ops = ["automationbench-aa", "itbench-aa", "enterprise-ops-gym-aa"] as const;
const docs = ["aa-briefcase", "intelligenceIndex"] as const;
const general = ["intelligenceIndex", "frontiercode-2-0", "terminalbench-4-1"] as const;
const categories: readonly Category[] = [
  { when: { capabilities: ["vision"] }, metrics: ["mmmu-pro", "aa-3d", "intelligenceIndex"] },
  {
    when: { capabilities: ["long_context"] },
    metrics: ["artificial-analysis-long-context-reasoning", "mlcr-aa"],
    minContext: 400_000,
  },
  { when: { tags: ["security"] }, metrics: general },
  { when: { domain: "architecture" }, metrics: general },
  { when: { domain: "coding", difficulty: "high" }, metrics: coding },
  { when: { domain: "coding", difficulty: "low" }, metrics: fastCoding, value: true },
  { when: { domain: "coding" }, metrics: coding },
  {
    when: { domain: "debugging" },
    metrics: ["terminalbench-4-1", "terminalbench-4-0", "frontiercode-2-0"],
  },
  { when: { domain: "ui", difficulty: "low" }, metrics: ui, value: true },
  { when: { domain: "ui" }, metrics: ui },
  { when: { domain: "ops", difficulty: "high" }, metrics: ops },
  { when: { domain: "ops", difficulty: "med" }, metrics: ops },
  {
    when: { domain: "research" },
    metrics: ["terminal-bench-science", "intelligenceIndex", "omniscience"],
  },
  { when: { domain: "docs", difficulty: "low" }, metrics: docs, value: true },
  { when: { domain: "docs", difficulty: "med" }, metrics: docs },
  { when: { difficulty: "low" }, metrics: general, value: true },
  { when: {}, metrics: general },
];

const metricValue = (entry: LeaderboardModel, metric: Metric) =>
  metric === "intelligenceIndex" || metric === "omniscience"
    ? entry[metric]
    : (entry.scores[metric] ?? null);

const nativeCreators: Readonly<Record<string, readonly string[]>> = {
  claudeagent: ["anthropic"],
  codex: ["openai"],
  antigravity: ["google"],
  cursor: ["xai", "cursor"],
};

function isNativeProvider(candidate: MatchedModel): boolean {
  const creator = normalize(candidate.entry.creator);
  const allowed = nativeCreators[candidate.driver.toLowerCase()];
  if (allowed === undefined) return false;
  return (
    allowed.some((item) => creator.includes(item)) ||
    (candidate.driver.toLowerCase() === "claudeagent" &&
      candidate.model.toLowerCase().startsWith("claude-")) ||
    (candidate.driver.toLowerCase() === "codex" &&
      candidate.model.toLowerCase().startsWith("gpt-")) ||
    (candidate.driver.toLowerCase() === "antigravity" &&
      candidate.model.toLowerCase().startsWith("gemini-")) ||
    (candidate.driver.toLowerCase() === "cursor" &&
      candidate.model.toLowerCase().startsWith("grok-"))
  );
}

function modelFamilyKey(candidate: MatchedModel): string {
  const creator = normalize(candidate.entry.creator);
  if (creator.length > 0) return creator;
  const prefix = normalizeSlug(candidate.model).split("-")[0];
  return prefix || normalizeSlug(candidate.model);
}
const preferCost = /\b(?:cost|cheap\w*|budget|affordable|inexpensive|price|economical)\b/i;
const preferSpeed = /\b(?:speed|fast\w*|quick\w*|latency)\b/i;

function rankModels(matched: readonly MatchedModel[], category: Category, prompt: string) {
  const candidates = matched.filter(
    ({ entry }) => (entry.contextWindowTokens ?? 0) >= (category.minContext ?? 0),
  );
  const maxima = category.metrics.map((metric) =>
    Math.max(0, ...candidates.map(({ entry }) => metricValue(entry, metric) ?? 0)),
  );
  const costWeight = preferCost.test(prompt) ? 1 : category.value ? 0.55 : 0;
  const speedWeight = preferSpeed.test(prompt) ? 1 : category.value ? 0.35 : 0;
  const preference = `-${normalize(prompt)}-`;
  const score = ({ entry, model, provider, driver }: MatchedModel) => {
    const quality =
      category.metrics.reduce((total, metric, index) => {
        const max = maxima[index] ?? 0;
        const value = metricValue(entry, metric) ?? 0;
        return total + (max > 0 ? Math.max(0, value) / max : 0);
      }, 0) / category.metrics.length;
    const inputPrice = entry.price1mInputTokens;
    const outputPrice = entry.price1mOutputTokens;
    const value =
      inputPrice === null || outputPrice === null
        ? 0
        : 1 / (1 + Math.log1p(inputPrice + outputPrice));
    const seconds = entry.intelligenceIndexTimePerTask;
    const speed =
      seconds !== null && seconds > 0
        ? 1 / (1 + seconds / 300)
        : Math.min(1, Math.max(0, (entry.outputSpeed ?? 0) / 200));
    const preferred = [
      model,
      entry.slug,
      entry.name,
      entry.shortName,
      provider,
      driver,
      entry.creator,
    ]
      .map(normalize)
      .some((word) => word.length > 0 && preference.includes(`-${word}-`));
    return quality + costWeight * value + speedWeight * speed + (preferred ? 1 : 0);
  };
  return candidates
    .map((candidate) => ({ candidate, score: score(candidate) }))
    .sort(
      (a, b) =>
        b.score - a.score ||
        Number(isNativeProvider(b.candidate)) - Number(isNativeProvider(a.candidate)) ||
        a.candidate.provider.localeCompare(b.candidate.provider) ||
        a.candidate.model.localeCompare(b.candidate.model),
    )
    .map(({ candidate }) => candidate);
}

const concrete = ({ provider, model }: MatchedModel) => ({ provider, model });
function distinctProviders(ranked: readonly MatchedModel[]) {
  const usedProviders = new Set<string>();
  const usedFamilies = new Set<string>();
  const diverse: MatchedModel[] = [];
  for (const candidate of ranked) {
    const family = modelFamilyKey(candidate);
    if (usedProviders.has(candidate.provider) || usedFamilies.has(family)) continue;
    usedProviders.add(candidate.provider);
    usedFamilies.add(family);
    diverse.push(candidate);
  }
  for (const candidate of ranked) {
    if (usedProviders.has(candidate.provider)) continue;
    usedProviders.add(candidate.provider);
    diverse.push(candidate);
  }
  return diverse;
}

export function generateRoutingConfig(
  config: RoutingConfig,
  snapshots: readonly ServerProvider[],
  leaderboard: readonly LeaderboardModel[],
  prompt = "",
  providerModelPreferences?: ServerSettings["providerModelPreferences"],
) {
  const ready = snapshots
    .filter(
      (provider) =>
        provider.instanceId !== ARBITER_INSTANCE_ID &&
        provider.enabled &&
        provider.installed &&
        provider.status === "ready" &&
        isProviderAvailable(provider) &&
        provider.auth.status !== "unauthenticated",
    )
    .map((provider) => {
      const hidden = new Set(providerModelPreferences?.[provider.instanceId]?.hiddenModels ?? []);
      if (hidden.size === 0) return provider;
      return {
        ...provider,
        models: provider.models.filter((model) => model.isCustom || !hidden.has(model.slug)),
      };
    })
    .filter((provider) => provider.models.length > 0);
  const matched = matchModels(ready, leaderboard);
  if (matched.length === 0) {
    throw new Error(
      "No enabled and ready provider models matched the Artificial Analysis leaderboard.",
    );
  }
  const policies = categories.flatMap((category) => {
    const [primary, ...fallback] = distinctProviders(rankModels(matched, category, prompt));
    return primary === undefined
      ? []
      : [{ when: category.when, target: concrete(primary), fallback: fallback.map(concrete) }];
  });
  const fallbackChain = distinctProviders(
    rankModels(matched, { when: {}, metrics: general }, prompt),
  );
  const providersUsed = fallbackChain.map(({ provider }) => provider);
  const livePricing = matched.flatMap(({ model, entry }) => {
    if (entry.price1mInputTokens === null || entry.price1mOutputTokens === null) return [];
    const pricing: UsageModelPriceOverride = {
      inputCostPerMillionTokens: entry.price1mInputTokens,
      outputCostPerMillionTokens: entry.price1mOutputTokens,
      ...(entry.cacheHitPrice === null
        ? {}
        : { cacheReadCostPerMillionTokens: entry.cacheHitPrice }),
      ...(entry.cacheWritePrice === null
        ? {}
        : { cacheWriteCostPerMillionTokens: entry.cacheWritePrice }),
    };
    return [[model.toLowerCase(), pricing] as const];
  });

  const available = new Map(
    ready.map(({ instanceId, models }) => [
      String(instanceId),
      new Set(models.map(({ slug }) => slug)),
    ]),
  );
  const enabledTarget = ({ provider, model }: { provider: string; model: string }) =>
    available.get(provider)?.has(model) === true;
  const targets = Object.fromEntries(
    Object.entries(config.targets).filter(
      ([, target]) => target.type === "auto" || enabledTarget(target),
    ),
  );
  for (const [name, target] of Object.entries(targets)) {
    if (target.type !== "pinned" || target.fallback === undefined) continue;
    targets[name] = {
      ...target,
      fallback: target.fallback.filter((ref) =>
        typeof ref === "string" ? Object.hasOwn(targets, ref) : enabledTarget(ref),
      ),
    };
  }

  return {
    matchedModelsCount: matched.length,
    providersUsed,
    config: {
      ...config,
      providers: {
        ...Object.fromEntries(
          ready.map(({ instanceId }) => [instanceId, { billing: "subscription" }] as const),
        ),
        ...config.providers,
      },
      targets,
      axes: {
        domain: [
          ...new Set([
            ...config.axes.domain,
            ...categories.flatMap(({ when }) => when.domain ?? []),
          ]),
        ],
        difficulty: [...new Set([...config.axes.difficulty, "low", "med", "high"])],
        capabilities: [...new Set([...config.axes.capabilities, "vision", "long_context"])],
        tags: [...new Set([...(config.axes.tags ?? []), "security"])],
      },
      policies,
      fallback_chain: fallbackChain.map(concrete),
      pricing_overrides: { ...config.pricing_overrides, ...Object.fromEntries(livePricing) },
    } satisfies RoutingConfig,
  };
}
