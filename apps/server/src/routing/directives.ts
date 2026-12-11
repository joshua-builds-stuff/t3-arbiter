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
  return `${text}\n\n${parallelismMarker}\nMaximize parallel execution: decompose this task into independent workstreams and deploy as many non-overlapping parallel subagents / delegated agents as practical to complete the work faster, then synthesize their results.`;
}

const REASONING_OPTION_IDS: ReadonlyArray<string> = [
  "reasoningEffort",
  "effort",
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
};

const EFFORT_LADDERS: Readonly<
  Record<Exclude<RoutingDefaultEffort, "default">, ReadonlyArray<string>>
> = {
  low: ["low", "minimal", "none", "medium", "auto"],
  medium: ["medium", "med", "default", "auto", "high", "low"],
  high: ["high", "xhigh", "medium"],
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
 * Applies the global default reasoning effort to a concrete model selection when the caller has
 * not already chosen an explicit effort option. Clamps gracefully to each model's supported values.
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

  // Respect explicit caller-specified reasoning effort options.
  if (
    existingOptions.some(
      (option) =>
        REASONING_OPTION_ID_SET.has(option.id) ||
        (descriptor !== undefined && option.id === descriptor.id),
    )
  ) {
    return selection;
  }

  if (descriptor !== undefined) {
    const matched = matchSupportedEffort(descriptor, defaultEffort);
    if (matched === undefined) return selection;
    return {
      ...selection,
      options: [...existingOptions, { id: descriptor.id, value: matched }],
    };
  }

  // If catalog descriptors are unavailable (e.g. unprobed/custom model), fall back to driver default.
  const fallbackId = provider ? FALLBACK_OPTION_ID_BY_DRIVER[provider.driver] : undefined;
  if (fallbackId === undefined) return selection;
  return {
    ...selection,
    options: [...existingOptions, { id: fallbackId, value: defaultEffort }],
  };
}
