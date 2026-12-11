import type { RoutingConfig } from "./schema.ts";

const parallelismMarker = "[Arbiter Parallelism Mode]";

export function applyRoutingPromptDirectives(text: string, config: RoutingConfig): string {
  if (!config.behavior.always_maximize_agents || !text.trim() || text.includes(parallelismMarker)) {
    return text;
  }
  return `${text}\n\n${parallelismMarker}\nMaximize parallel execution: decompose this task into independent workstreams and deploy as many non-overlapping parallel subagents / delegated agents as practical to complete the work faster, then synthesize their results.`;
}
