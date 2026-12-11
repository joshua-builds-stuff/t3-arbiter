import type {
  ModelSelection,
  RoutingDefaultEffort,
  SelectProviderOptionDescriptor,
  ServerProvider,
} from "@t3tools/contracts";

import type { RoutingConfig } from "./schema.ts";

const parallelismMarker = "[Arbiter Parallelism Mode]";

export function applyRoutingPromptDirectives(text: string, config: RoutingConfig): string {
  if (!config.behavior.always_maximize_agents || !text.trim() || text.includes(parallelismMarker)) {
    return text;
  }
  return `${text}\n\n${parallelismMarker}\nMaximize parallel execution: the user explicitly enabled "Always deploy max agents" mode. Do NOT execute this sequentially in a single agent. Immediately decompose the request into multiple independent, non-overlapping workstreams and launch parallel subagents right away (using your native subagent tool such as Agent / spawn_agent / invoke_subagent, or delegate_task for cross-provider / specialized work) to run concurrently, then synthesize their results.`;
}

const REASONING_OPTION_IDS: ReadonlyArray<string> = [
  "reasoningEffort",
  "effort",
  "effortLevel",
  "reasoning_effort",
  "thought_level",
  "thinking_level",
  "thinking",
  "reasoning",
  "variant",
];

const REASONING_OPTION_ID_SET = new Set(REASONING_OPTION_IDS);

const FALLBACK_OPTION_ID_BY_DRIVER: Readonly<Record<string, string>> = {
  codex: "reasoningEffort",
  claudeAgent: "effort",
  cursor: "reasoning_effort",
  antigravity: "thought_level",
  fx: "effort",
  kiro: "effortLevel",
};

const EFFORT_LADDERS: Readonly<
  Record<Exclude<RoutingDefaultEffort, "default">, ReadonlyArray<string>>
> = {
  low: ["low", "minimal", "medium", "none", "auto"],
  medium: ["medium", "med", "high", "low", "default", "auto"],
  high: ["high", "xhigh", "medium", "max", "low"],
  xhigh: ["xhigh", "max", "high", "ultrathink", "ultra", "medium"],
  max: ["max", "ultrathink", "ultra", "xhigh", "high", "medium"],
};

function findReasoningDescriptor(
  provider: ServerProvider | undefined,
  modelSlug: string,
): SelectProviderOptionDescriptor | undefined {
  const descriptors = provider?.models
    .find((model) => model.slug === modelSlug)
    ?.capabilities?.optionDescriptors?.filter(
      (descriptor): descriptor is SelectProviderOptionDescriptor => descriptor.type === "select",
    );
  if (!descriptors || descriptors.length === 0) return undefined;
  return (
    descriptors.find((descriptor) => descriptor.role === "reasoning") ??
    REASONING_OPTION_IDS.map((id) => descriptors.find((descriptor) => descriptor.id === id)).find(
      (descriptor) => descriptor !== undefined,
    )
  );
}

function matchSupportedEffort(
  descriptor: SelectProviderOptionDescriptor,
  effort: Exclude<RoutingDefaultEffort, "default">,
): string | undefined {
  const byLower = new Map(descriptor.options.map((choice) => [choice.id.toLowerCase(), choice.id]));
  for (const candidate of EFFORT_LADDERS[effort]) {
    const matched = byLower.get(candidate);
    if (matched !== undefined) return matched;
  }
  return undefined;
}

/**
 * Enforces the configured effort override on a concrete model selection, replacing any prior or
 * inherited reasoning effort while preserving all non-reasoning options (fastMode, contextWindow,
 * serviceTier, etc.). Clamps gracefully to each model's closest supported level.
 */
export function applyDefaultEffortOption(
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
  defaultEffort: RoutingDefaultEffort,
): ModelSelection {
  if (defaultEffort === "default") return selection;
  const existingOptions = selection.options ?? [];
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  const descriptor = findReasoningDescriptor(provider, selection.model);

  let targetOptionId: string | undefined;
  let targetValue: string | undefined;
  if (descriptor !== undefined) {
    targetValue = matchSupportedEffort(descriptor, defaultEffort);
    if (targetValue !== undefined) {
      targetOptionId = descriptor.id;
    }
  } else {
    // If catalog descriptors are unavailable (e.g. unprobed/custom model), fall back to driver default.
    const fallbackId = provider ? FALLBACK_OPTION_ID_BY_DRIVER[provider.driver] : undefined;
    if (fallbackId !== undefined) {
      targetOptionId = fallbackId;
      targetValue = defaultEffort;
    }
  }
  if (targetOptionId === undefined || targetValue === undefined) return selection;

  const preservedOptions = existingOptions.filter(
    (option) =>
      !REASONING_OPTION_ID_SET.has(option.id) &&
      option.id !== targetOptionId &&
      (descriptor === undefined || option.id !== descriptor.id),
  );
  const nextOptions = [...preservedOptions, { id: targetOptionId, value: targetValue }];
  if (
    existingOptions.length === nextOptions.length &&
    existingOptions.every(
      (option, index) =>
        option.id === nextOptions[index]!.id && option.value === nextOptions[index]!.value,
    )
  ) {
    return selection;
  }
  return {
    ...selection,
    options: nextOptions,
  };
}
