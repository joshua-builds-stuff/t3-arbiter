import {
  CAPABILITY_THRESHOLD_DEFAULTS,
  type AxisSelection,
  type ClassificationSignals,
  type HeuristicClassifier,
  type MatchRule,
  type RoutingConfig,
} from "./schema.ts";

export interface StrippedDispatchPrompt {
  readonly prompt: string;
  readonly taskType: string | null;
  readonly task: string | null;
  readonly requestedBy: string | null;
}

// dispatch.py prepends `[S2 dispatch] Task: ... | requested by agent: ... | task type: ...\n\n`.
const DISPATCH_PREAMBLE = /^\s*\[S2 dispatch\]([^\n]*)(?:\r?\n){1,2}/;

const preambleField = (line: string, label: string): string | null => {
  const match = new RegExp(`(?:^|\\|)\\s*${label}:\\s*([^|]*?)\\s*(?=\\||$)`, "i").exec(line);
  const value = match?.[1]?.trim() ?? "";
  return value.length > 0 ? value : null;
};

export function stripDispatchPreamble(prompt: string): StrippedDispatchPrompt {
  const match = DISPATCH_PREAMBLE.exec(prompt);
  if (!match) return { prompt, taskType: null, task: null, requestedBy: null };
  const line = match[1] ?? "";
  return {
    prompt: prompt.slice(match[0].length),
    taskType: preambleField(line, "task type"),
    task: preambleField(line, "Task"),
    requestedBy: preambleField(line, "requested by agent"),
  };
}

export interface RoutingAttachmentHint {
  readonly type: string;
  readonly mimeType?: string | undefined;
}

export interface HeuristicInput {
  /** Prompt with any dispatch preamble already stripped. */
  readonly prompt: string;
  readonly taskType?: string | null | undefined;
  readonly attachments?: ReadonlyArray<RoutingAttachmentHint> | undefined;
  /** Characters of context beyond the prompt (history, attached files). */
  readonly contextChars?: number | undefined;
  readonly projectHints?: { readonly repoWide?: boolean | undefined } | undefined;
}

export interface HeuristicResult {
  readonly signals: ClassificationSignals;
  readonly decisive: boolean;
}

export const emptySignals = (): ClassificationSignals => ({
  domain: null,
  difficulty: null,
  capabilities: [],
  tags: [],
  confidence: { domain: null, difficulty: null },
  taskType: null,
});

/** Keyword scans look at the head of very long prompts only, to bound latency. */
const KEYWORD_SCAN_CHARS = 20_000;

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const keywordPattern = (keyword: string) =>
  new RegExp(
    `(?<![\\p{L}\\p{N}_])${escapeRegExp(keyword.trim()).replace(/\s+/g, "\\s+")}(?![\\p{L}\\p{N}_])`,
    "iu",
  );

const countHits = (text: string, keywords: readonly string[]) =>
  new Set(
    keywords.filter((keyword) => keywordPattern(keyword).test(text)).map((k) => k.toLowerCase()),
  ).size;

export const keywordConfidence = (hits: number) => hits / (hits + 1);

function bestKeywordValue(
  text: string,
  map: Readonly<Record<string, readonly string[]>> | undefined,
): { value: string; hits: number } | null {
  let best: { value: string; hits: number } | null = null;
  for (const [value, keywords] of Object.entries(map ?? {})) {
    const hits = countHits(text, keywords);
    if (hits > 0 && (best === null || hits > best.hits)) best = { value, hits };
  }
  return best;
}

const ruleMatches = (rule: MatchRule, prompt: string) =>
  "prefix" in rule
    ? prompt.trimStart().toLowerCase().startsWith(rule.prefix.toLowerCase())
    : new RegExp(rule.regex, "i").test(prompt);

const REPO_WIDE_CUES =
  /\b(?:entire|whole|across\s+the|all\s+of\s+the|throughout\s+the)\s+(?:repo(?:sitory)?|code\s?base|project|monorepo)\b|\b(?:repo|repository|codebase|project)[- ]wide\b|\b(?:every|all)\s+files?\b|\bacross\s+(?:all\s+)?(?:files|packages|modules|services)\b/i;
const FILE_MENTION =
  /(?:[\w@.-]+\/)*[\w@-][\w.@-]*\.(?:tsx?|jsx?|mjs|cjs|py|go|rs|java|kt|swift|rb|php|cs|cpp|cc|c|h|hpp|css|scss|html|vue|svelte|json|ya?ml|toml|md|sql|sh)\b/g;

const estimateTokens = (chars: number) => Math.ceil(chars / 4);

export function detectCapabilities(
  input: HeuristicInput,
  thresholds: HeuristicClassifier["capabilities_thresholds"],
): string[] {
  const longContextTokens =
    thresholds?.long_context_tokens ?? CAPABILITY_THRESHOLD_DEFAULTS.long_context_tokens;
  const repoWideMentions =
    thresholds?.repo_wide_file_mentions ?? CAPABILITY_THRESHOLD_DEFAULTS.repo_wide_file_mentions;
  const capabilities: string[] = [];
  if (
    (input.attachments ?? []).some(
      (attachment) =>
        attachment.type === "image" || attachment.mimeType?.toLowerCase().startsWith("image/"),
    )
  ) {
    capabilities.push("vision");
  }
  if (
    estimateTokens(input.prompt.length + Math.max(0, input.contextChars ?? 0)) >= longContextTokens
  ) {
    capabilities.push("long_context");
  }
  const head = input.prompt.slice(0, KEYWORD_SCAN_CHARS);
  const fileMentions = new Set(head.match(FILE_MENTION) ?? []).size;
  if (
    input.projectHints?.repoWide === true ||
    REPO_WIDE_CUES.test(head) ||
    fileMentions >= repoWideMentions
  ) {
    capabilities.push("repo_wide");
  }
  return capabilities;
}

interface SignalBuilder {
  domain: string | null;
  difficulty: string | null;
  capabilities: Set<string>;
  tags: Set<string>;
  confidence: { domain: number | null; difficulty: number | null };
  taskType: string | null;
}

/** Fills unset scalar axes and adds set-valued axes from a selection (force / match `set`). */
export function applySelection(
  signals: ClassificationSignals,
  selection: AxisSelection | undefined,
  confidence = 1,
): ClassificationSignals {
  if (selection === undefined) return signals;
  const builder = toBuilder(signals);
  applyToBuilder(builder, selection, confidence);
  return fromBuilder(builder);
}

function applyToBuilder(builder: SignalBuilder, selection: AxisSelection, confidence: number) {
  if (builder.domain === null && selection.domain !== undefined) {
    builder.domain = selection.domain;
    builder.confidence.domain = confidence;
  }
  if (builder.difficulty === null && selection.difficulty !== undefined) {
    builder.difficulty = selection.difficulty;
    builder.confidence.difficulty = confidence;
  }
  for (const capability of selection.capabilities ?? []) builder.capabilities.add(capability);
  for (const tag of selection.tags ?? []) builder.tags.add(tag);
}

const toBuilder = (signals: ClassificationSignals): SignalBuilder => ({
  domain: signals.domain,
  difficulty: signals.difficulty,
  capabilities: new Set(signals.capabilities),
  tags: new Set(signals.tags),
  confidence: { ...signals.confidence },
  taskType: signals.taskType,
});

const fromBuilder = (builder: SignalBuilder): ClassificationSignals => ({
  domain: builder.domain,
  difficulty: builder.difficulty,
  capabilities: [...builder.capabilities],
  tags: [...builder.tags],
  confidence: { ...builder.confidence },
  taskType: builder.taskType,
});

/**
 * Runs every `heuristic` classifier in config order on top of `initial` (alias `force` axes,
 * which always win). Match rules apply in order; a `decisive` match stops further rule and
 * keyword evaluation. Structural capabilities are always detected.
 */
export function evaluateHeuristics(
  config: RoutingConfig,
  input: HeuristicInput,
  initial: ClassificationSignals = emptySignals(),
): HeuristicResult {
  const builder = toBuilder(initial);
  builder.taskType = input.taskType ?? builder.taskType;
  const heuristics = config.classifiers.filter(
    (classifier): classifier is HeuristicClassifier => classifier.type === "heuristic",
  );
  const head = input.prompt.slice(0, KEYWORD_SCAN_CHARS);
  let decisive = false;

  for (const classifier of heuristics) {
    for (const rule of classifier.match ?? []) {
      if (!ruleMatches(rule, head)) continue;
      applyToBuilder(builder, rule.set, 1);
      if (rule.decisive === true) {
        decisive = true;
        break;
      }
    }
    if (decisive) break;
  }

  if (!decisive) {
    // A dispatch task type naming a declared domain is a strong hint.
    const hinted = builder.taskType?.trim().toLowerCase();
    const hintedDomain = config.axes.domain.find((domain) => domain.toLowerCase() === hinted);
    if (builder.domain === null && hintedDomain !== undefined) {
      builder.domain = hintedDomain;
      builder.confidence.domain = 1;
    }
    for (const classifier of heuristics) {
      const keywords = classifier.keywords;
      if (keywords === undefined) continue;
      if (builder.domain === null) {
        const best = bestKeywordValue(head, keywords.domain);
        if (best) {
          builder.domain = best.value;
          builder.confidence.domain = keywordConfidence(best.hits);
        }
      }
      if (builder.difficulty === null) {
        const best = bestKeywordValue(head, keywords.difficulty);
        if (best) {
          builder.difficulty = best.value;
          builder.confidence.difficulty = keywordConfidence(best.hits);
        }
      }
      for (const [tag, tagKeywords] of Object.entries(keywords.tags ?? {})) {
        if (countHits(head, tagKeywords) > 0) builder.tags.add(tag);
      }
    }
  }

  if (heuristics.length > 0) {
    const thresholds = heuristics.find(
      (classifier) => classifier.capabilities_thresholds,
    )?.capabilities_thresholds;
    const declared = new Set(config.axes.capabilities);
    for (const capability of detectCapabilities(input, thresholds)) {
      if (declared.has(capability)) builder.capabilities.add(capability);
    }
  }

  return { signals: fromBuilder(builder), decisive };
}
