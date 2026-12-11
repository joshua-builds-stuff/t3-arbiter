// @effect-diagnostics nodeBuiltinImport:off - the config epoch needs a synchronous SHA-256.
import * as NodeCrypto from "node:crypto";

import {
  type RoutingBehaviorConfig,
  RoutingDefaultEffort,
  UsageModelPriceOverride,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

const NonEmpty = Schema.NonEmptyString;
const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));
const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** Target (alias) names as they appear in `modelSelection.model` for `instanceId: "arbiter"`. */
const ROUTING_ALIAS_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

/** The alias every `auto` / `arbiter` request resolves to. */
export const AUTO_ALIAS = "auto";
/** The virtual provider instance id that requests routing. Reserved: never a target name. */
export const ARBITER_INSTANCE_ID = "arbiter";

export const RoutingBilling = Schema.Literals(["subscription", "metered"]);
export type RoutingBilling = typeof RoutingBilling.Type;

export const RoutingProviderConfig = Schema.Struct({
  billing: RoutingBilling,
  cooldown_default_ms: Schema.optionalKey(NonNegativeInt),
});

export const ConcreteTarget = Schema.Struct({
  provider: NonEmpty,
  model: NonEmpty,
});
export type ConcreteTarget = typeof ConcreteTarget.Type;

/** A concrete `{ provider, model }`, or the name of a `pinned` target. */
export const CandidateRef = Schema.Union([ConcreteTarget, NonEmpty]);
export type CandidateRef = typeof CandidateRef.Type;

/** Shared shape of alias `force`, policy `when` and match-rule `set`. */
export const AxisSelection = Schema.Struct({
  domain: Schema.optionalKey(NonEmpty),
  difficulty: Schema.optionalKey(NonEmpty),
  capabilities: Schema.optionalKey(Schema.Array(NonEmpty)),
  tags: Schema.optionalKey(Schema.Array(NonEmpty)),
});
export type AxisSelection = typeof AxisSelection.Type;

export const PinnedTarget = Schema.Struct({
  type: Schema.Literal("pinned"),
  description: Schema.optionalKey(Schema.String),
  provider: NonEmpty,
  model: NonEmpty,
  fallback: Schema.optionalKey(Schema.Array(CandidateRef)),
});
export type PinnedTarget = typeof PinnedTarget.Type;

export const AutoTarget = Schema.Struct({
  type: Schema.Literal("auto"),
  description: Schema.optionalKey(Schema.String),
  force: Schema.optionalKey(AxisSelection),
});
export type AutoTarget = typeof AutoTarget.Type;

export const RoutingTarget = Schema.Union([PinnedTarget, AutoTarget]);
export type RoutingTarget = typeof RoutingTarget.Type;

export const RoutingAxes = Schema.Struct({
  domain: Schema.Array(NonEmpty),
  difficulty: Schema.Array(NonEmpty),
  capabilities: Schema.Array(NonEmpty),
  tags: Schema.optionalKey(Schema.Array(NonEmpty)),
});
export type RoutingAxes = typeof RoutingAxes.Type;

const MatchRuleFields = {
  set: AxisSelection,
  decisive: Schema.optionalKey(Schema.Boolean),
};
export const PrefixMatchRule = Schema.Struct({ prefix: NonEmpty, ...MatchRuleFields });
export const RegexMatchRule = Schema.Struct({ regex: NonEmpty, ...MatchRuleFields });
export const MatchRule = Schema.Union([PrefixMatchRule, RegexMatchRule]);
export type MatchRule = typeof MatchRule.Type;

const KeywordMap = Schema.Record(Schema.String, Schema.Array(NonEmpty));
export const KeywordRules = Schema.Struct({
  domain: Schema.optionalKey(KeywordMap),
  difficulty: Schema.optionalKey(KeywordMap),
  tags: Schema.optionalKey(KeywordMap),
});
export type KeywordRules = typeof KeywordRules.Type;

export const CapabilitiesThresholds = Schema.Struct({
  /** Estimated tokens (chars / 4) of prompt + context at which `long_context` is set. */
  long_context_tokens: Schema.optionalKey(PositiveInt),
  /** Distinct file paths named in the prompt at which `repo_wide` is set. */
  repo_wide_file_mentions: Schema.optionalKey(PositiveInt),
});
export type CapabilitiesThresholds = typeof CapabilitiesThresholds.Type;

export const HeuristicClassifier = Schema.Struct({
  type: Schema.Literal("heuristic"),
  match: Schema.optionalKey(Schema.Array(MatchRule)),
  keywords: Schema.optionalKey(KeywordRules),
  capabilities_thresholds: Schema.optionalKey(CapabilitiesThresholds),
});
export type HeuristicClassifier = typeof HeuristicClassifier.Type;

export const LlmClassifier = Schema.Struct({
  type: Schema.Literal("llm"),
  enabled: Schema.optionalKey(Schema.Boolean),
  only_if_unset: Schema.optionalKey(Schema.Boolean),
  model: Schema.optionalKey(NonEmpty),
  timeout_ms: Schema.optionalKey(PositiveInt),
  max_input_chars: Schema.optionalKey(PositiveInt),
});
export type LlmClassifier = typeof LlmClassifier.Type;

export const RoutingClassifier = Schema.Union([HeuristicClassifier, LlmClassifier]);
export type RoutingClassifier = typeof RoutingClassifier.Type;

export const RoutingPolicy = Schema.Struct({
  when: AxisSelection,
  target: CandidateRef,
  fallback: Schema.optionalKey(Schema.Array(CandidateRef)),
});
export type RoutingPolicy = typeof RoutingPolicy.Type;

const behaviorDefaults = {
  fallback_on_refusal: true,
  max_refusal_fallbacks: 2,
  always_maximize_agents: false,
  default_effort: "default" as const,
  balance_usage: false,
  balance_usage_delta_percent: 5,
};

const RoutingBehaviorSchema = Schema.Struct({
  fallback_on_refusal: Schema.Boolean.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(behaviorDefaults.fallback_on_refusal)),
  ),
  max_refusal_fallbacks: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(behaviorDefaults.max_refusal_fallbacks)),
  ),
  always_maximize_agents: Schema.Boolean.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(behaviorDefaults.always_maximize_agents)),
  ),
  default_effort: RoutingDefaultEffort.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(behaviorDefaults.default_effort)),
  ),
  balance_usage: Schema.Boolean.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(behaviorDefaults.balance_usage)),
  ),
  balance_usage_delta_percent: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 })).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(behaviorDefaults.balance_usage_delta_percent)),
  ),
});

export const RoutingConfigSchema = Schema.Struct({
  version: Schema.Literal(1),
  behavior: RoutingBehaviorSchema.pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  providers: Schema.Record(Schema.String, RoutingProviderConfig),
  targets: Schema.Record(Schema.String, RoutingTarget),
  axes: RoutingAxes,
  classifiers: Schema.Array(RoutingClassifier),
  policies: Schema.Array(RoutingPolicy),
  fallback_chain: Schema.optionalKey(Schema.Array(CandidateRef)),
  pricing_overrides: Schema.optionalKey(Schema.Record(Schema.String, UsageModelPriceOverride)),
});
export type RoutingConfig = typeof RoutingConfigSchema.Type;

export function toRoutingBehaviorConfig(config: RoutingConfig): RoutingBehaviorConfig {
  return {
    fallbackOnRefusal: config.behavior.fallback_on_refusal,
    maxRefusalFallbacks: config.behavior.max_refusal_fallbacks,
    alwaysMaximizeAgents: config.behavior.always_maximize_agents,
    defaultEffort: config.behavior.default_effort,
    balanceUsage: config.behavior.balance_usage,
    balanceUsageDeltaPercent: config.behavior.balance_usage_delta_percent,
  };
}

export const LLM_CLASSIFIER_DEFAULTS = {
  enabled: true,
  only_if_unset: true,
  model: "claude-haiku-5-5",
  timeout_ms: 5_000,
  max_input_chars: 4_000,
} as const;

export const CAPABILITY_THRESHOLD_DEFAULTS = {
  long_context_tokens: 100_000,
  repo_wide_file_mentions: 4,
} as const;

export class RoutingConfigError extends Schema.TaggedError<RoutingConfigError>()(
  "RoutingConfigError",
  { issues: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `Invalid routing.yaml: ${this.issues.join("; ")}`;
  }
}

const decodeStrict = Schema.decodeUnknownResult(RoutingConfigSchema, {
  onExcessProperty: "error",
  errors: "all",
});

const isPinnedRef = (ref: CandidateRef): ref is string => typeof ref === "string";

/** Collects cross-reference problems that the structural schema cannot express. */
function collectRoutingConfigIssues(config: RoutingConfig): string[] {
  const issues: string[] = [];
  const declared = {
    domain: new Set(config.axes.domain),
    difficulty: new Set(config.axes.difficulty),
    capabilities: new Set(config.axes.capabilities),
    tags: new Set(config.axes.tags ?? []),
  };

  for (const [axis, values] of Object.entries({
    "axes.domain": config.axes.domain,
    "axes.difficulty": config.axes.difficulty,
    "axes.capabilities": config.axes.capabilities,
    "axes.tags": config.axes.tags ?? [],
  })) {
    if (new Set(values).size !== values.length) issues.push(`${axis} has duplicate values`);
  }
  if (config.axes.domain.length === 0) issues.push("axes.domain must declare at least one value");
  if (config.axes.difficulty.length === 0) {
    issues.push("axes.difficulty must declare at least one value");
  }

  const checkSelection = (where: string, selection: AxisSelection) => {
    if (selection.domain !== undefined && !declared.domain.has(selection.domain)) {
      issues.push(`${where}.domain "${selection.domain}" is not declared in axes.domain`);
    }
    if (selection.difficulty !== undefined && !declared.difficulty.has(selection.difficulty)) {
      issues.push(
        `${where}.difficulty "${selection.difficulty}" is not declared in axes.difficulty`,
      );
    }
    for (const capability of selection.capabilities ?? []) {
      if (!declared.capabilities.has(capability)) {
        issues.push(`${where}.capabilities "${capability}" is not declared in axes.capabilities`);
      }
    }
    for (const tag of selection.tags ?? []) {
      if (!declared.tags.has(tag)) {
        issues.push(`${where}.tags "${tag}" is not declared in axes.tags`);
      }
    }
  };

  const checkRef = (where: string, ref: CandidateRef) => {
    if (isPinnedRef(ref)) {
      const target = config.targets[ref];
      if (target === undefined) issues.push(`${where} references unknown target "${ref}"`);
      else if (target.type !== "pinned") {
        issues.push(`${where} references "${ref}", which is not a pinned target`);
      }
      return;
    }
    if (!Object.hasOwn(config.providers, ref.provider)) {
      issues.push(`${where} references undeclared provider "${ref.provider}"`);
    }
  };

  for (const provider of Object.keys(config.providers)) {
    if (provider === ARBITER_INSTANCE_ID) {
      issues.push(`providers.${provider}: "${ARBITER_INSTANCE_ID}" is reserved`);
    }
  }

  const auto = config.targets[AUTO_ALIAS];
  if (auto === undefined) issues.push(`targets.${AUTO_ALIAS} is required`);
  else if (auto.type !== "auto") issues.push(`targets.${AUTO_ALIAS} must have type "auto"`);

  for (const [name, target] of Object.entries(config.targets)) {
    const where = `targets.${name}`;
    if (!ROUTING_ALIAS_NAME_PATTERN.test(name)) {
      issues.push(`${where}: target names must match ${ROUTING_ALIAS_NAME_PATTERN}`);
    }
    if (name === ARBITER_INSTANCE_ID) issues.push(`${where}: "${name}" is reserved`);
    if (target.type === "pinned") {
      checkRef(where, { provider: target.provider, model: target.model });
      target.fallback?.forEach((ref, index) => checkRef(`${where}.fallback[${index}]`, ref));
    } else if (target.force !== undefined) {
      checkSelection(`${where}.force`, target.force);
    }
  }

  config.classifiers.forEach((classifier, index) => {
    const where = `classifiers[${index}]`;
    if (classifier.type !== "heuristic") return;
    classifier.match?.forEach((rule, ruleIndex) => {
      const ruleWhere = `${where}.match[${ruleIndex}]`;
      checkSelection(`${ruleWhere}.set`, rule.set);
      if ("regex" in rule) {
        try {
          new RegExp(rule.regex, "i").test("");
        } catch (cause) {
          issues.push(`${ruleWhere}.regex is invalid: ${String(cause)}`);
        }
      }
    });
    const keywords = classifier.keywords;
    for (const value of Object.keys(keywords?.domain ?? {})) {
      if (!declared.domain.has(value)) {
        issues.push(`${where}.keywords.domain "${value}" is not declared in axes.domain`);
      }
    }
    for (const value of Object.keys(keywords?.difficulty ?? {})) {
      if (!declared.difficulty.has(value)) {
        issues.push(`${where}.keywords.difficulty "${value}" is not declared in axes.difficulty`);
      }
    }
    for (const value of Object.keys(keywords?.tags ?? {})) {
      if (!declared.tags.has(value)) {
        issues.push(`${where}.keywords.tags "${value}" is not declared in axes.tags`);
      }
    }
  });

  config.policies.forEach((policy, index) => {
    const where = `policies[${index}]`;
    checkSelection(`${where}.when`, policy.when);
    checkRef(`${where}.target`, policy.target);
    policy.fallback?.forEach((ref, refIndex) => checkRef(`${where}.fallback[${refIndex}]`, ref));
  });
  config.fallback_chain?.forEach((ref, index) => checkRef(`fallback_chain[${index}]`, ref));

  issues.push(...findAliasCycles(config));
  return issues;
}

/** Pinned targets may fall back to other pinned targets by name; those references must not loop. */
function findAliasCycles(config: RoutingConfig): string[] {
  const issues: string[] = [];
  const state = new Map<string, "visiting" | "done">();
  const reported = new Set<string>();
  const visit = (name: string, path: readonly string[]) => {
    const target = config.targets[name];
    if (target === undefined || target.type !== "pinned") return;
    const current = state.get(name);
    if (current === "done") return;
    if (current === "visiting") {
      const cycle = [...path.slice(path.indexOf(name)), name];
      const key = [...cycle].sort().join(",");
      if (!reported.has(key)) {
        reported.add(key);
        issues.push(`alias cycle: ${cycle.join(" -> ")}`);
      }
      return;
    }
    state.set(name, "visiting");
    for (const ref of target.fallback ?? []) {
      if (isPinnedRef(ref)) visit(ref, [...path, name]);
    }
    state.set(name, "done");
  };
  for (const name of Object.keys(config.targets).toSorted()) visit(name, []);
  return issues;
}

/** Strict decode: rejects unknown keys, undeclared axis values/tags, unknown targets and cycles. */
export function decodeRoutingConfig(
  input: unknown,
): Result.Result<RoutingConfig, RoutingConfigError> {
  const decoded = decodeStrict(input);
  if (Result.isFailure(decoded)) {
    return Result.fail(new RoutingConfigError({ issues: [decoded.failure.message] }));
  }
  const issues = collectRoutingConfigIssues(decoded.success);
  return issues.length > 0
    ? Result.fail(new RoutingConfigError({ issues }))
    : Result.succeed(decoded.success);
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .toSorted()
        .map((key) => [key, canonicalize((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
}

/** Stable 16-char lowercase hex SHA-256 of the canonical (key-sorted) parsed config. */
export function computeConfigEpoch(canonicalConfig: unknown): string {
  return NodeCrypto.createHash("sha256")
    .update(JSON.stringify(canonicalize(canonicalConfig)))
    .digest("hex")
    .slice(0, 16);
}

export interface LoadedRoutingConfig {
  readonly config: RoutingConfig;
  readonly rawYaml: string;
  readonly configEpoch: string;
  readonly loadedAt: number;
}

/** One selectable alias, as the composer picker and `GET /api/routing/aliases` show it. */
export interface RoutingAliasInfo {
  readonly name: string;
  readonly type: "auto" | "pinned";
  readonly description: string | null;
  readonly force: AxisSelection | null;
  readonly provider: string | null;
  readonly model: string | null;
}

export interface ClassificationSignals {
  readonly domain: string | null;
  readonly difficulty: string | null;
  readonly capabilities: readonly string[];
  readonly tags: readonly string[];
  /** Keyword confidence (`hits / (hits + 1)`) or 1 for forced/matched/LLM values. */
  readonly confidence: { readonly domain: number | null; readonly difficulty: number | null };
  /** `task type` hint from an `[S2 dispatch]` preamble, if present. */
  readonly taskType: string | null;
}

export interface ProviderCandidate {
  readonly provider: string;
  readonly model: string;
  /** Where the candidate came from in the chain. */
  readonly source: "pinned" | "policy" | "policy-fallback" | "global-fallback";
}

export type ProviderUnavailableReason =
  | "disabled"
  | "unavailable"
  | "unauthenticated"
  | "quota-exhausted"
  | "rate-limited";

/** Returns why `candidate` cannot serve right now, or null when it can. */
export type ProviderAvailabilityChecker = (
  candidate: ProviderCandidate,
  now: number,
) => ProviderUnavailableReason | null;

export type ClassifierStage = "heuristic" | "llm" | "pinned" | "fallback";

export interface RoutingSkippedCandidate {
  readonly provider: string;
  readonly model: string;
  readonly reason: ProviderUnavailableReason;
}

export interface RoutingResolution {
  /** Canonical alias name (`arbiter` resolves to `auto`). */
  readonly requestedAlias: string;
  readonly resolvedProvider: string;
  readonly resolvedModel: string;
  readonly rationale: string;
  readonly axes: {
    readonly domain: string | null;
    readonly difficulty: string | null;
    readonly capabilities: readonly string[];
    readonly tags: readonly string[];
  };
  /**
   * `pinned` for pinned aliases; `llm` when Stage 2 contributed; `fallback` when Stage 2 was
   * attempted and failed (Stage 1 signals were used); otherwise `heuristic`.
   */
  readonly classifierStage: ClassifierStage;
  readonly classifierModel: string | null;
  readonly classifierLatencyMs: number | null;
  readonly classifierError: string | null;
  readonly billing: RoutingBilling;
  readonly configEpoch: string;
  /** Index of the matched policy, or null for pinned aliases / no match. */
  readonly policyIndex: number | null;
  readonly skipped: readonly RoutingSkippedCandidate[];
  readonly taskType: string | null;
}

export const DEFAULT_STARTER_ROUTING_YAML = `# t3-arbiter routing configuration.
#
# Select an alias with modelSelection { instanceId: "arbiter", model: "<alias>" }
# ("arbiter" alone, or "auto", means the auto target). The server watches this file
# and hot-reloads it on save; an invalid edit is rejected and the last valid
# configuration keeps serving. Unknown keys, undeclared axis values or tags, unknown
# target references and alias cycles are all rejected.
version: 1

# Provider instance ids. billing: subscription (OAuth plan) | metered (pay per token).
# cooldown_default_ms: how long to skip a provider after a usage-limit error that
# carried no reset time.
providers:
  claudeAgent:
    billing: subscription
    cooldown_default_ms: 900000
  codex:
    billing: subscription
    cooldown_default_ms: 900000
  cursor:
    billing: subscription
    cooldown_default_ms: 900000
  antigravity:
    billing: subscription
    cooldown_default_ms: 900000

axes:
  domain: [coding, debugging, architecture, ui, ops, research, docs]
  difficulty: [low, med, high]
  capabilities: [vision, long_context, repo_wide]
  tags: [security]

# Aliases. "auto" targets classify the prompt (force pins some axes first);
# "pinned" targets skip classification entirely.
targets:
  auto:
    type: auto
    description: Arbiter (Auto)
    force: {}
  coding-heavy:
    type: auto
    description: Hard coding work
    force: { domain: coding, difficulty: high }
  coding-fast:
    type: auto
    description: Quick coding edits
    force: { domain: coding, difficulty: low }
  ui:
    type: auto
    description: Frontend and UI work
    force: { domain: ui }
  research:
    type: auto
    description: Research and investigation
    force: { domain: research }
  opus:
    type: pinned
    description: Claude Opus with Codex fallback
    provider: claudeAgent
    model: claude-opus-5-5
    fallback:
      - { provider: codex, model: gpt-6.2-sol }

# Stage 1 (heuristic) runs first. Stage 2 (llm, a short Claude call) runs only when
# Stage 1 was not decisive and domain or difficulty is still unset.
classifiers:
  - type: heuristic
    match:
      - prefix: "ui:"
        set: { domain: ui }
        decisive: true
      - prefix: "research:"
        set: { domain: research }
        decisive: true
      - regex: "^(fix|correct)\\\\s+(a\\\\s+|the\\\\s+)?typos?\\\\b"
        set: { domain: docs, difficulty: low }
        decisive: true
    keywords:
      domain:
        ui: [css, tailwind, component, layout, button, modal, responsive, frontend, styling, ui, ux]
        debugging: [bug, error, stack trace, crash, crashes, failing, broken, regression, exception, debug]
        architecture: [architecture, system design, design doc, tradeoff, tradeoffs, rfc]
        ops: [deploy, docker, kubernetes, ci, pipeline, terraform, launchd, nginx, caddy, infra]
        research: [research, compare, investigate, survey, evaluate, alternatives, benchmark]
        docs: [readme, documentation, docs, changelog, tutorial]
        coding: [implement, function, refactor, typescript, python, endpoint, unit test, code]
      difficulty:
        high: [complex, concurrency, race condition, distributed, migration, redesign, performance]
        low: [typo, rename, small, quick, simple, trivial, one-line, tweak]
      tags:
        security: [security, vulnerability, cve, xss, injection, secret, secrets]
    capabilities_thresholds:
      long_context_tokens: 100000
      repo_wide_file_mentions: 4
  - type: llm
    enabled: true
    only_if_unset: true
    model: claude-haiku-5-5
    timeout_ms: 5000
    max_input_chars: 4000

# Ordered, first match wins. Scalars match exactly; capabilities/tags match when all
# listed values are present. when: {} matches everything.
policies:
  - when: { capabilities: [vision] }
    target: { provider: antigravity, model: gemini-4-neon }
    fallback:
      - { provider: claudeAgent, model: claude-sonnet-5-5 }
  - when: { capabilities: [long_context] }
    target: { provider: antigravity, model: gemini-4-neon }
    fallback:
      - { provider: claudeAgent, model: claude-opus-5-5 }
  - when: { domain: ui, difficulty: low }
    target: { provider: cursor, model: grok-4.7 }
    fallback:
      - { provider: claudeAgent, model: claude-sonnet-5-5 }
  - when: { domain: ui }
    target: { provider: claudeAgent, model: claude-sonnet-5-5 }
    fallback:
      - { provider: cursor, model: grok-4.7 }
  - when: { domain: coding, difficulty: high }
    target: { provider: claudeAgent, model: claude-opus-5-5 }
    fallback:
      - { provider: codex, model: gpt-6.2-sol }
  - when: { domain: coding, difficulty: low }
    target: { provider: claudeAgent, model: claude-sonnet-5-5 }
    fallback:
      - { provider: codex, model: gpt-6.2-astra }
  - when: { domain: coding }
    target: { provider: codex, model: gpt-6.2-astra }
    fallback:
      - { provider: claudeAgent, model: claude-sonnet-5-5 }
  - when: { domain: debugging }
    target: { provider: codex, model: gpt-6.2-sol }
    fallback:
      - { provider: claudeAgent, model: claude-opus-5-5 }
  - when: { domain: architecture }
    target: opus
  - when: { tags: [security] }
    target: opus
  - when: { domain: research }
    target: { provider: antigravity, model: gemini-4-carbon }
    fallback:
      - { provider: claudeAgent, model: claude-opus-5-5 }
  - when: { domain: ops }
    target: { provider: codex, model: gpt-6.2-astra }
  - when: { domain: docs }
    target: { provider: claudeAgent, model: claude-haiku-5-5 }
    fallback:
      - { provider: codex, model: gpt-6-luna }
  - when: { difficulty: low }
    target: { provider: codex, model: gpt-6-luna }
  - when: {}
    target: { provider: claudeAgent, model: claude-sonnet-5-5 }

# Tried, in order, after the matched policy's target and fallbacks.
fallback_chain:
  - { provider: codex, model: gpt-6.2-astra }
  - { provider: claudeAgent, model: claude-sonnet-5-5 }
  - { provider: antigravity, model: gemini-4-carbon }
  - { provider: cursor, model: grok-4.7 }

# Optional per-model list prices layered over the bundled rates (USD per 1M tokens).
# pricing_overrides:
#   grok-4.7:
#     inputCostPerMillionTokens: 3
#     outputCostPerMillionTokens: 15
`;
