import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";

import {
  buildClassifierArgs,
  type ClassifierCommand,
  type ClassifierRunOutput,
  makeStage2Classifier,
  parseClassifierOutput,
  type Stage2Classifier,
  type Stage2Request,
} from "./claudeClassifier.ts";
import { loadRoutingConfig, parseRoutingConfigYaml, redactRoutingYaml } from "./config.ts";
import { applyDefaultEffortOption, applyRoutingPromptDirectives } from "./directives.ts";
import { isRefusalFailure, isRefusalNotice } from "./refusal.ts";
import { makeCooldownStore } from "./cooldown.ts";
import {
  listRoutingAliases,
  makeProviderAvailabilityChecker,
  NoRoutingCandidateError,
  resolveRoute,
  type ResolveRouteDeps,
  UnknownRoutingAliasError,
} from "./engine.ts";
import {
  detectCapabilities,
  evaluateHeuristics,
  keywordConfidence,
  stripDispatchPreamble,
} from "./heuristics.ts";
import {
  computeConfigEpoch,
  DEFAULT_STARTER_ROUTING_YAML,
  type ProviderAvailabilityChecker,
  type RoutingConfig,
} from "./schema.ts";
import { makeRoutingConfigStore } from "./watcher.ts";

const parseOrThrow = (yaml: string): RoutingConfig => {
  const parsed = parseRoutingConfigYaml(yaml);
  if (Result.isFailure(parsed)) throw new Error(parsed.failure.message);
  return parsed.success;
};

const issuesOf = (yaml: string): string => {
  const parsed = parseRoutingConfigYaml(yaml);
  if (Result.isSuccess(parsed)) throw new Error("expected routing.yaml to be rejected");
  return parsed.failure.message;
};

const STARTER = parseOrThrow(DEFAULT_STARTER_ROUTING_YAML);
const loaded = (config: RoutingConfig = STARTER) => ({
  config,
  configEpoch: computeConfigEpoch(config),
});

const MINIMAL_YAML = `
version: 1
providers:
  claudeAgent: { billing: subscription }
  codex: { billing: metered }
axes:
  domain: [coding, ui]
  difficulty: [low, high]
  capabilities: [vision]
  tags: [security]
targets:
  auto: { type: auto }
classifiers: []
policies:
  - when: {}
    target: { provider: claudeAgent, model: claude-sonnet-5-5 }
`;

const allAvailable: ProviderAvailabilityChecker = () => null;

const baseDeps = (overrides: Partial<ResolveRouteDeps> = {}): ResolveRouteDeps => ({
  loaded: loaded(),
  availability: allAvailable,
  ...overrides,
});

const NOW = Date.parse("2026-12-10T12:00:00.000Z");

const snapshot = (
  instanceId: string,
  driver: string,
  overrides: Record<string, unknown> = {},
): ServerProvider =>
  ({
    instanceId,
    driver,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-10T12:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  }) as unknown as ServerProvider;

const ALL_SNAPSHOTS = [
  snapshot("claudeAgent", "claudeAgent"),
  snapshot("codex", "codex"),
  snapshot("cursor", "cursor"),
  snapshot("antigravity", "antigravity"),
];

/** A Stage 2 fake that records calls and answers with fixed axes. */
const fakeStage2 = (answer: { domain?: string; difficulty?: string } | { error: string }) => {
  const calls: Stage2Request[] = [];
  const classifier: Stage2Classifier = (request) =>
    Effect.sync(() => {
      calls.push(request);
      return "error" in answer
        ? { ok: false as const, error: answer.error, model: request.model, latencyMs: 7 }
        : { ok: true as const, ...answer, model: request.model, latencyMs: 7 };
    });
  return { classifier, calls };
};

/** A Stage 2 over a fake process runner, exercising arg building and output parsing. */
const runnerStage2 = (
  run: (command: ClassifierCommand) => Effect.Effect<ClassifierRunOutput, string>,
  options: { managedMcpConfig?: boolean } = {},
) => {
  const commands: ClassifierCommand[] = [];
  const classifier = makeStage2Classifier({
    cwd: "/state/routing-classifier-cwd",
    managedMcpConfig: options.managedMcpConfig ?? false,
    resolveApiModelId: (model) => `api:${model}`,
    runner: (command) => {
      commands.push(command);
      return run(command);
    },
  });
  return { classifier, commands };
};

const stage2Request: Stage2Request = {
  prompt: "x".repeat(10_000),
  domains: ["coding", "ui"],
  difficulties: ["low", "high"],
  model: "claude-haiku-5-5",
  timeoutMs: 5_000,
  maxInputChars: 4_000,
};

describe("routing.yaml schema", () => {
  it("accepts the starter config with all four providers and the starter aliases", () => {
    expect(Object.keys(STARTER.providers).toSorted()).toEqual([
      "antigravity",
      "claudeAgent",
      "codex",
      "cursor",
    ]);
    expect(listRoutingAliases(STARTER).map((alias) => alias.name)).toEqual([
      "auto",
      "coding-fast",
      "coding-heavy",
      "opus",
      "research",
      "ui",
    ]);
    const models = new Set(
      STARTER.policies.flatMap((policy) => [
        typeof policy.target === "string" ? policy.target : policy.target.model,
        ...(policy.fallback ?? []).map((ref) => (typeof ref === "string" ? ref : ref.model)),
      ]),
    );
    for (const model of [
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "claude-haiku-5-5",
      "gpt-6.2-sol",
      "gpt-6.2-astra",
      "gpt-6-luna",
      "grok-4.7",
      "gemini-4-neon",
      "gemini-4-carbon",
    ]) {
      expect(models.has(model), model).toBe(true);
    }
  });

  it("computes a stable 16-char hex epoch independent of key order", () => {
    const epoch = computeConfigEpoch(STARTER);
    expect(epoch).toMatch(/^[0-9a-f]{16}$/);
    expect(computeConfigEpoch({ b: 1, a: [{ y: 2, x: 1 }] })).toBe(
      computeConfigEpoch({ a: [{ x: 1, y: 2 }], b: 1 }),
    );
    expect(computeConfigEpoch(parseOrThrow(MINIMAL_YAML))).not.toBe(epoch);
  });

  it("rejects unknown top-level and nested keys", () => {
    expect(issuesOf(`${MINIMAL_YAML}\nextra: true\n`)).toMatch(/extra/);
    expect(
      issuesOf(MINIMAL_YAML.replace("auto: { type: auto }", "auto: { type: auto, forse: {} }")),
    ).toMatch(/forse/);
    expect(
      issuesOf(
        MINIMAL_YAML.replace(
          "claudeAgent: { billing: subscription }",
          "claudeAgent: { billing: free }",
        ),
      ),
    ).toMatch(/billing/);
  });

  it("rejects undeclared when.tags and axis values", () => {
    expect(issuesOf(MINIMAL_YAML.replace("  - when: {}", "  - when: { tags: [perf] }"))).toMatch(
      /tags "perf" is not declared/,
    );
    expect(issuesOf(MINIMAL_YAML.replace("  - when: {}", "  - when: { domain: ops }"))).toMatch(
      /domain "ops" is not declared/,
    );
  });

  it("rejects unknown target references, undeclared providers and a missing auto target", () => {
    expect(
      issuesOf(
        MINIMAL_YAML.replace(
          "target: { provider: claudeAgent, model: claude-sonnet-5-5 }",
          "target: nope",
        ),
      ),
    ).toMatch(/unknown target "nope"/);
    expect(
      issuesOf(MINIMAL_YAML.replace("provider: claudeAgent, model:", "provider: grok, model:")),
    ).toMatch(/undeclared provider "grok"/);
    expect(
      issuesOf(MINIMAL_YAML.replace("  auto: { type: auto }", "  main: { type: auto }")),
    ).toMatch(/targets.auto is required/);
  });

  it("rejects alias cycles between pinned targets", () => {
    const yaml = MINIMAL_YAML.replace(
      "  auto: { type: auto }",
      [
        "  auto: { type: auto }",
        "  a: { type: pinned, provider: claudeAgent, model: m1, fallback: [b] }",
        "  b: { type: pinned, provider: codex, model: m2, fallback: [c] }",
        "  c: { type: pinned, provider: codex, model: m3, fallback: [a] }",
      ].join("\n"),
    );
    expect(issuesOf(yaml)).toMatch(/alias cycle: a -> b -> c -> a/);
  });

  it("reports YAML syntax errors", () => {
    expect(issuesOf("version: 1\nproviders: [unclosed\n")).toMatch(/YAML parse error/);
  });

  it("redacts secret-looking keys and values but keeps routing fields", () => {
    const redacted = redactRoutingYaml(
      [
        "api_key: hunter2",
        "  token: abc",
        "note: sk-abcdefghijklmnopqrstuvwxyz",
        "    long_context_tokens: 100000",
        "    max_input_chars: 4000",
      ].join("\n"),
    );
    expect(redacted).toContain("api_key: [redacted]");
    expect(redacted).toContain("  token: [redacted]");
    expect(redacted).toContain("note: [redacted]");
    expect(redacted).toContain("long_context_tokens: 100000");
    expect(redacted).toContain("max_input_chars: 4000");
    expect(redacted).not.toContain("hunter2");
  });
});

describe("routing.yaml loading and hot reload", () => {
  it.live("creates the starter routing.yaml on first boot", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-routing-" });
      const filePath = path.join(dir, "nested", "routing.yaml");
      const result = yield* loadRoutingConfig(filePath);
      expect(yield* fileSystem.readFileString(filePath)).toBe(DEFAULT_STARTER_ROUTING_YAML);
      expect(result.rawYaml).toBe(DEFAULT_STARTER_ROUTING_YAML);
      expect(result.configEpoch).toBe(computeConfigEpoch(STARTER));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("keeps the last-known-good config when an edit is invalid", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-routing-" });
      const filePath = path.join(dir, "routing.yaml");
      yield* fileSystem.writeFileString(filePath, MINIMAL_YAML);
      const store = yield* makeRoutingConfigStore(filePath, { watch: false });
      const initial = yield* store.current;
      expect(initial.configEpoch).toBe(computeConfigEpoch(parseOrThrow(MINIMAL_YAML)));

      yield* fileSystem.writeFileString(filePath, `${MINIMAL_YAML}\nbogus: 1\n`);
      const rejected = yield* store.reload;
      expect(rejected.ok).toBe(false);
      const afterBad = yield* store.state;
      expect(afterBad.current.configEpoch).toBe(initial.configEpoch);
      expect(afterBad.lastError).toMatch(/bogus/);
      expect(afterBad.lastErrorAt).not.toBeNull();

      yield* fileSystem.writeFileString(filePath, DEFAULT_STARTER_ROUTING_YAML);
      const accepted = yield* store.reload;
      expect(accepted).toMatchObject({ ok: true, changed: true });
      const afterGood = yield* store.state;
      expect(afterGood.current.configEpoch).toBe(computeConfigEpoch(STARTER));
      expect(afterGood.lastError).toBeNull();
      expect(afterGood.lastErrorAt).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("serves the starter rules when the file is invalid at boot", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-routing-" });
      const filePath = path.join(dir, "routing.yaml");
      yield* fileSystem.writeFileString(filePath, "version: 2\n");
      const store = yield* makeRoutingConfigStore(filePath, { watch: false });
      const state = yield* store.state;
      expect(state.current.configEpoch).toBe(computeConfigEpoch(STARTER));
      expect(state.lastError).toMatch(/version/);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("hot-reloads an atomic save (temp file + rename) via the directory watch", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-routing-" });
      const filePath = path.join(dir, "routing.yaml");
      yield* fileSystem.writeFileString(filePath, MINIMAL_YAML);
      const reloaded = yield* Deferred.make<string>();
      const store = yield* makeRoutingConfigStore(filePath, {
        debounceMs: 50,
        onReload: (result) =>
          result.ok && result.changed
            ? Deferred.succeed(reloaded, result.configEpoch).pipe(Effect.asVoid)
            : Effect.void,
      });
      expect((yield* store.current).configEpoch).toBe(
        computeConfigEpoch(parseOrThrow(MINIMAL_YAML)),
      );

      const tempPath = path.join(dir, ".routing.yaml.tmp");
      yield* fileSystem.writeFileString(tempPath, DEFAULT_STARTER_ROUTING_YAML);
      yield* fileSystem.rename(tempPath, filePath);

      const epoch = yield* Deferred.await(reloaded).pipe(Effect.timeout("10 seconds"));
      expect((yield* store.current).configEpoch).toBe(epoch);
      expect(epoch).toBe(computeConfigEpoch(STARTER));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("Stage 1 heuristics", () => {
  it("strips the [S2 dispatch] preamble and extracts the task type", () => {
    const stripped = stripDispatchPreamble(
      "[S2 dispatch] Task: Fix login | requested by agent: donna | task type: debugging\n\nThe login button crashes.",
    );
    expect(stripped).toEqual({
      prompt: "The login button crashes.",
      taskType: "debugging",
      task: "Fix login",
      requestedBy: "donna",
    });
    expect(stripDispatchPreamble("plain prompt")).toEqual({
      prompt: "plain prompt",
      taskType: null,
      task: null,
      requestedBy: null,
    });
  });

  it("matches prefix rules after preamble stripping and short-circuits on decisive", () => {
    const result = evaluateHeuristics(STARTER, {
      prompt: stripDispatchPreamble(
        "[S2 dispatch] Task: t | requested by agent: a | task type: coding\n\nui: make the button complex",
      ).prompt,
    });
    expect(result.decisive).toBe(true);
    expect(result.signals.domain).toBe("ui");
    // Decisive stops keyword scoring, so "complex" never sets difficulty.
    expect(result.signals.difficulty).toBeNull();
  });

  it("matches regex rules", () => {
    const result = evaluateHeuristics(STARTER, { prompt: "Fix the typo in the header" });
    expect(result).toMatchObject({
      decisive: true,
      signals: { domain: "docs", difficulty: "low" },
    });
  });

  it("scores keywords case-insensitively with hits / (hits + 1) confidence", () => {
    const result = evaluateHeuristics(STARTER, {
      prompt: "Quick TWEAK: the Button CSS on the modal is off",
    });
    expect(result.decisive).toBe(false);
    expect(result.signals.domain).toBe("ui");
    expect(result.signals.confidence.domain).toBe(keywordConfidence(3));
    expect(result.signals.difficulty).toBe("low");
    expect(result.signals.confidence.difficulty).toBe(2 / 3);
  });

  it("does not match keywords inside other words", () => {
    // "ci" must not match "decision"; "ui" must not match "build".
    const result = evaluateHeuristics(STARTER, { prompt: "write a decision about the build" });
    expect(result.signals.domain).toBeNull();
  });

  it("uses the dispatch task type as a domain hint", () => {
    const result = evaluateHeuristics(STARTER, { prompt: "look at this", taskType: "Research" });
    expect(result.signals.domain).toBe("research");
  });

  it("adds tags from keywords", () => {
    const result = evaluateHeuristics(STARTER, { prompt: "check for an XSS vulnerability" });
    expect(result.signals.tags).toEqual(["security"]);
  });

  it("detects structural capabilities: vision, long_context and repo_wide", () => {
    expect(
      detectCapabilities({ prompt: "what is this", attachments: [{ type: "image" }] }, undefined),
    ).toEqual(["vision"]);
    expect(
      detectCapabilities(
        { prompt: "x", attachments: [{ type: "file", mimeType: "IMAGE/png" }] },
        undefined,
      ),
    ).toEqual(["vision"]);
    expect(detectCapabilities({ prompt: "summarize", contextChars: 400_000 }, undefined)).toEqual([
      "long_context",
    ]);
    expect(detectCapabilities({ prompt: "x".repeat(400) }, { long_context_tokens: 100 })).toEqual([
      "long_context",
    ]);
    expect(
      detectCapabilities({ prompt: "rename this across the entire codebase" }, undefined),
    ).toEqual(["repo_wide"]);
    expect(
      detectCapabilities({ prompt: "touch src/a.ts, src/b.ts, lib/c.py and docs/d.md" }, undefined),
    ).toEqual(["repo_wide"]);
    expect(
      detectCapabilities({ prompt: "small fix", projectHints: { repoWide: true } }, undefined),
    ).toEqual(["repo_wide"]);
    expect(detectCapabilities({ prompt: "small fix in src/a.ts" }, undefined)).toEqual([]);
  });
});

describe("Stage 2 classifier", () => {
  it("builds the isolated Claude CLI invocation", () => {
    const args = buildClassifierArgs({
      jsonSchema: "{}",
      apiModelId: "m",
      managedMcpConfig: false,
    });
    expect(args).toEqual([
      "-p",
      "--output-format",
      "json",
      "--json-schema",
      "{}",
      "--model",
      "m",
      "--tools",
      "",
      "--setting-sources",
      "",
      "--settings",
      '{"disableAllHooks":true}',
      "--disable-slash-commands",
      "--strict-mcp-config",
      "--no-session-persistence",
      "--permission-mode",
      "dontAsk",
    ]);
    expect(
      buildClassifierArgs({ jsonSchema: "{}", apiModelId: "m", managedMcpConfig: true }),
    ).not.toContain("--strict-mcp-config");
  });

  it("parses structured output (object and message-array forms) and rejects off-list values", () => {
    const request = { domains: ["coding", "ui"], difficulties: ["low", "high"] };
    expect(
      parseClassifierOutput(
        JSON.stringify({ structured_output: { domain: "ui", difficulty: "low" } }),
        request,
      ),
    ).toEqual({ domain: "ui", difficulty: "low" });
    expect(
      parseClassifierOutput(
        JSON.stringify([
          { type: "system" },
          { type: "result", structured_output: { domain: "coding", difficulty: "high" } },
        ]),
        request,
      ),
    ).toEqual({ domain: "coding", difficulty: "high" });
    expect(
      parseClassifierOutput(
        JSON.stringify({ structured_output: { domain: "cooking", difficulty: "low" } }),
        request,
      ),
    ).toMatchObject({ error: expect.stringMatching(/off-list domain/) });
    expect(
      parseClassifierOutput(JSON.stringify({ is_error: true, result: "auth failed" }), request),
    ).toMatchObject({ error: expect.stringMatching(/auth failed/) });
    expect(parseClassifierOutput("not json", request)).toMatchObject({
      error: expect.stringMatching(/non-JSON/),
    });
  });

  it.effect("runs from the neutral cwd with capped stdin and the resolved model id", () =>
    Effect.gen(function* () {
      const { classifier, commands } = runnerStage2(() =>
        Effect.succeed({
          exitCode: 0,
          stdout: JSON.stringify({ structured_output: { domain: "ui", difficulty: "high" } }),
          stderr: "",
        }),
      );
      const result = yield* classifier(stage2Request);
      expect(result).toMatchObject({ ok: true, domain: "ui", difficulty: "high" });
      expect(commands).toHaveLength(1);
      expect(commands[0]!.cwd).toBe("/state/routing-classifier-cwd");
      expect(commands[0]!.args).toContain("api:claude-haiku-5-5");
      expect(commands[0]!.stdin).toContain("x".repeat(4_000));
      expect(commands[0]!.stdin).not.toContain("x".repeat(4_001));
    }),
  );

  it.effect("reports flag rejection without retrying", () =>
    Effect.gen(function* () {
      const { classifier, commands } = runnerStage2(() =>
        Effect.succeed({
          exitCode: 1,
          stdout: "",
          stderr: "error: unknown option '--no-session-persistence'",
        }),
      );
      const result = yield* classifier(stage2Request);
      expect(result).toMatchObject({ ok: false, model: "claude-haiku-5-5" });
      expect(!result.ok && result.error).toMatch(/unknown option '--no-session-persistence'/);
      expect(commands).toHaveLength(1);
    }),
  );

  it.live("times out and interrupts a hung process", () =>
    Effect.gen(function* () {
      let interrupted = false;
      const { classifier } = runnerStage2(() =>
        Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => (interrupted = true)))),
      );
      const result = yield* classifier({ ...stage2Request, timeoutMs: 30 });
      expect(result).toMatchObject({ ok: false });
      expect(!result.ok && result.error).toMatch(/timed out after 30ms/);
      expect(interrupted).toBe(true);
    }),
  );

  it.effect("turns runner failures into a result instead of failing", () =>
    Effect.gen(function* () {
      const { classifier } = runnerStage2(() => Effect.fail("spawn ENOENT"));
      const result = yield* classifier(stage2Request);
      expect(result).toMatchObject({ ok: false });
      expect(!result.ok && result.error).toMatch(/ENOENT/);
    }),
  );
});

describe("resolveRoute", () => {
  it.effect(
    "routes domain=ui difficulty=low to cursor/grok-4.7 with a deterministic rationale",
    () =>
      Effect.gen(function* () {
        const resolution = yield* resolveRoute(
          { requestedAlias: "auto", prompt: "quick tweak to the button css", now: NOW },
          baseDeps(),
        );
        expect(resolution).toMatchObject({
          requestedAlias: "auto",
          resolvedProvider: "cursor",
          resolvedModel: "grok-4.7",
          rationale: "domain=ui difficulty=low -> cursor/grok-4.7",
          axes: { domain: "ui", difficulty: "low", capabilities: [], tags: [] },
          classifierStage: "heuristic",
          classifierModel: null,
          classifierLatencyMs: null,
          billing: "subscription",
          configEpoch: computeConfigEpoch(STARTER),
          policyIndex: 2,
        });
      }),
  );

  it.effect("treats arbiter and empty aliases as auto, and rejects unknown aliases", () =>
    Effect.gen(function* () {
      const viaArbiter = yield* resolveRoute(
        { requestedAlias: "Arbiter", prompt: "quick tweak to the button css", now: NOW },
        baseDeps(),
      );
      expect(viaArbiter.requestedAlias).toBe("auto");
      const empty = yield* resolveRoute(
        { requestedAlias: "", prompt: "hello", now: NOW },
        baseDeps(),
      );
      expect(empty.requestedAlias).toBe("auto");
      const unknown = yield* resolveRoute(
        { requestedAlias: "nope", prompt: "hello", now: NOW },
        baseDeps(),
      ).pipe(Effect.flip);
      expect(unknown).toBeInstanceOf(UnknownRoutingAliasError);
      expect(unknown).toMatchObject({ known: expect.arrayContaining(["coding-fast"]) });
    }),
  );

  it.effect("applies alias force axes and formats alias rationales", () =>
    Effect.gen(function* () {
      const stage2 = fakeStage2({ domain: "ui", difficulty: "high" });
      const resolution = yield* resolveRoute(
        { requestedAlias: "coding-fast", prompt: "make the css complex", now: NOW },
        baseDeps({ stage2: stage2.classifier }),
      );
      expect(resolution.rationale).toBe("alias=coding-fast -> claudeAgent/claude-sonnet-5-5");
      expect(resolution.axes).toMatchObject({ domain: "coding", difficulty: "low" });
      // Both target axes are forced, so Stage 2 never runs.
      expect(stage2.calls).toHaveLength(0);
    }),
  );

  it.effect("resolves pinned aliases without classification", () =>
    Effect.gen(function* () {
      const stage2 = fakeStage2({ domain: "ui", difficulty: "low" });
      const resolution = yield* resolveRoute(
        { requestedAlias: "opus", prompt: "anything", now: NOW },
        baseDeps({ stage2: stage2.classifier }),
      );
      expect(resolution).toMatchObject({
        resolvedProvider: "claudeAgent",
        resolvedModel: "claude-opus-5-5",
        classifierStage: "pinned",
        rationale: "alias=opus -> claudeAgent/claude-opus-5-5",
        policyIndex: null,
      });
      expect(stage2.calls).toHaveLength(0);
    }),
  );

  it.effect(
    "runs Stage 2 only when an axis is unset (only_if_unset) and keeps Stage 1 values",
    () =>
      Effect.gen(function* () {
        // Stage 1 sets domain=ui but no difficulty: Stage 2 fills difficulty only.
        const partial = fakeStage2({ domain: "coding", difficulty: "low" });
        const filled = yield* resolveRoute(
          { requestedAlias: "auto", prompt: "restyle the modal layout", now: NOW },
          baseDeps({ stage2: partial.classifier }),
        );
        expect(partial.calls).toHaveLength(1);
        expect(partial.calls[0]).toMatchObject({
          model: "claude-haiku-5-5",
          timeoutMs: 5_000,
          maxInputChars: 4_000,
        });
        expect(filled).toMatchObject({
          axes: { domain: "ui", difficulty: "low" },
          classifierStage: "llm",
          classifierModel: "claude-haiku-5-5",
          classifierLatencyMs: 7,
          resolvedProvider: "cursor",
          resolvedModel: "grok-4.7",
        });

        // Both axes set by Stage 1: Stage 2 is skipped.
        const skipped = fakeStage2({ domain: "docs", difficulty: "high" });
        const full = yield* resolveRoute(
          { requestedAlias: "auto", prompt: "quick tweak to the button css", now: NOW },
          baseDeps({ stage2: skipped.classifier }),
        );
        expect(skipped.calls).toHaveLength(0);
        expect(full.classifierStage).toBe("heuristic");

        // Decisive Stage 1 match: Stage 2 is skipped even with difficulty unset.
        const decisive = fakeStage2({ domain: "docs", difficulty: "high" });
        const matched = yield* resolveRoute(
          { requestedAlias: "auto", prompt: "ui: restyle it", now: NOW },
          baseDeps({ stage2: decisive.classifier }),
        );
        expect(decisive.calls).toHaveLength(0);
        expect(matched.axes.domain).toBe("ui");
        expect(matched.axes.difficulty).toBeNull();
      }),
  );

  it.effect("skips Stage 2 when it is disabled in config", () =>
    Effect.gen(function* () {
      const config = parseOrThrow(
        DEFAULT_STARTER_ROUTING_YAML.replace("    enabled: true\n", "    enabled: false\n"),
      );
      const stage2 = fakeStage2({ domain: "ui", difficulty: "low" });
      yield* resolveRoute(
        { requestedAlias: "auto", prompt: "hello there", now: NOW },
        baseDeps({ loaded: loaded(config), stage2: stage2.classifier }),
      );
      expect(stage2.calls).toHaveLength(0);
    }),
  );

  it.live("falls back to Stage 1 signals when Stage 2 times out", () =>
    Effect.gen(function* () {
      const config = parseOrThrow(
        DEFAULT_STARTER_ROUTING_YAML.replace("    timeout_ms: 5000\n", "    timeout_ms: 30\n"),
      );
      const { classifier } = runnerStage2(() => Effect.never);
      const resolution = yield* resolveRoute(
        { requestedAlias: "auto", prompt: "restyle the modal layout", now: NOW },
        baseDeps({ loaded: loaded(config), stage2: classifier }),
      );
      expect(resolution).toMatchObject({
        classifierStage: "fallback",
        classifierModel: "claude-haiku-5-5",
        axes: { domain: "ui", difficulty: null },
        // policies: { domain: ui } -> claudeAgent/claude-sonnet-5-5
        resolvedProvider: "claudeAgent",
        resolvedModel: "claude-sonnet-5-5",
        rationale: "domain=ui -> claudeAgent/claude-sonnet-5-5",
      });
      expect(resolution.classifierError).toMatch(/timed out/);
    }),
  );

  it.effect("falls back to Stage 1 signals when Claude rejects an isolation flag", () =>
    Effect.gen(function* () {
      const { classifier, commands } = runnerStage2(() =>
        Effect.succeed({
          exitCode: 1,
          stdout: "",
          stderr: "error: unknown option '--setting-sources'",
        }),
      );
      const resolution = yield* resolveRoute(
        { requestedAlias: "auto", prompt: "hello there", now: NOW },
        baseDeps({ stage2: classifier }),
      );
      expect(commands).toHaveLength(1);
      expect(resolution).toMatchObject({
        classifierStage: "fallback",
        axes: { domain: null, difficulty: null },
        // Catch-all policy.
        resolvedProvider: "claudeAgent",
        resolvedModel: "claude-sonnet-5-5",
        rationale: "unclassified -> claudeAgent/claude-sonnet-5-5",
        policyIndex: STARTER.policies.length - 1,
      });
      expect(resolution.classifierError).toMatch(/--setting-sources/);
    }),
  );

  it.effect("matches ordered policies first-match-wins with additive capability/tag subsets", () =>
    Effect.gen(function* () {
      const route = (prompt: string, extra: Record<string, unknown> = {}) =>
        resolveRoute({ requestedAlias: "auto", prompt, now: NOW, ...extra }, baseDeps());

      // vision beats the later ui policies.
      const vision = yield* route("quick tweak to the button css", {
        attachments: [{ type: "image" }],
      });
      expect(vision).toMatchObject({
        resolvedProvider: "antigravity",
        resolvedModel: "gemini-4-neon",
        policyIndex: 0,
        rationale: "domain=ui difficulty=low capabilities=vision -> antigravity/gemini-4-neon",
      });

      // ui without difficulty skips { domain: ui, difficulty: low } and takes { domain: ui }.
      const ui = yield* route("restyle the modal layout");
      expect(ui).toMatchObject({ resolvedModel: "claude-sonnet-5-5", policyIndex: 3 });

      // tags: [security] routes to the pinned opus alias.
      const security = yield* route("look for xss problems");
      expect(security).toMatchObject({
        resolvedProvider: "claudeAgent",
        resolvedModel: "claude-opus-5-5",
        axes: { tags: ["security"] },
      });
    }),
  );

  it.effect("skips cooling-down providers with a fallback rationale", () =>
    Effect.gen(function* () {
      const cooldowns = makeCooldownStore();
      cooldowns.recordUsageLimit({
        providerInstanceId: "claudeAgent",
        resetAt: NOW + 60_000,
        now: NOW,
      });
      const resolution = yield* resolveRoute(
        {
          requestedAlias: "auto",
          prompt: "implement a complex concurrency change in the scheduler",
          now: NOW,
        },
        baseDeps({ cooldowns }),
      );
      expect(resolution).toMatchObject({
        resolvedProvider: "codex",
        resolvedModel: "gpt-6.2-sol",
        rationale:
          "domain=coding difficulty=high (fallback: claudeAgent rate-limited) -> codex/gpt-6.2-sol",
        skipped: [{ provider: "claudeAgent", model: "claude-opus-5-5", reason: "rate-limited" }],
      });

      // After the cooldown expires the primary is used again.
      const later = yield* resolveRoute(
        {
          requestedAlias: "auto",
          prompt: "implement a complex concurrency change in the scheduler",
          now: NOW + 61_000,
        },
        baseDeps({ cooldowns }),
      );
      expect(later.rationale).toBe("domain=coding difficulty=high -> claudeAgent/claude-opus-5-5");
    }),
  );

  it.effect("skips quota-exhausted, unauthenticated and disabled providers via snapshots", () =>
    Effect.gen(function* () {
      const exhausted = snapshot("claudeAgent", "claudeAgent", {
        usageLimits: {
          checkedAt: "2026-12-10T12:00:00.000Z",
          windows: [
            {
              id: "five_hour",
              kind: "session",
              label: "Session",
              usedPercent: 100,
              resetsAt: "2026-12-10T14:00:00.000Z",
            },
          ],
        },
      });
      const availability = makeProviderAvailabilityChecker({
        providers: [
          exhausted,
          snapshot("codex", "codex", { auth: { status: "unauthenticated" } }),
          snapshot("cursor", "cursor", { enabled: false }),
          snapshot("antigravity", "antigravity"),
        ],
      });
      const resolution = yield* resolveRoute(
        { requestedAlias: "coding-heavy", prompt: "do it", now: NOW },
        baseDeps({ availability }),
      );
      // [opus, sol] -> global [astra(codex), sonnet(claude), carbon(antigravity), grok(cursor)]
      expect(resolution).toMatchObject({
        resolvedProvider: "antigravity",
        resolvedModel: "gemini-4-carbon",
        rationale:
          "alias=coding-heavy (fallback: claudeAgent quota-exhausted, codex unauthenticated) -> antigravity/gemini-4-carbon",
      });

      // A reset in the past no longer blocks.
      const afterReset = yield* resolveRoute(
        {
          requestedAlias: "coding-heavy",
          prompt: "do it",
          now: Date.parse("2026-12-10T15:00:00Z"),
        },
        baseDeps({ availability }),
      );
      expect(afterReset.resolvedProvider).toBe("claudeAgent");
    }),
  );

  it.effect("fails with NoRoutingCandidateError when every candidate is unavailable", () =>
    Effect.gen(function* () {
      const error = yield* resolveRoute(
        { requestedAlias: "auto", prompt: "hello", now: NOW },
        baseDeps({ availability: makeProviderAvailabilityChecker({ providers: [] }) }),
      ).pipe(Effect.flip);
      expect(error).toBeInstanceOf(NoRoutingCandidateError);
      expect(error).toMatchObject({
        rationale: expect.stringMatching(/-> no available provider$/),
      });
    }),
  );

  it.effect("reports metered billing from the provider config", () =>
    Effect.gen(function* () {
      const config = parseOrThrow(MINIMAL_YAML.replace("provider: claudeAgent", "provider: codex"));
      const resolution = yield* resolveRoute(
        { requestedAlias: "auto", prompt: "hello", now: NOW },
        baseDeps({
          loaded: loaded(config),
          availability: makeProviderAvailabilityChecker({ providers: ALL_SNAPSHOTS }),
        }),
      );
      expect(resolution).toMatchObject({ resolvedProvider: "codex", billing: "metered" });
    }),
  );
});

describe("CooldownStore", () => {
  it("extends but never shortens, honoring resetAt or the default backoff", () => {
    const store = makeCooldownStore();
    expect(
      store.recordUsageLimit({ providerInstanceId: "codex", defaultCooldownMs: 10_000, now: 0 }),
    ).toBe(10_000);
    // A shorter report keeps the longer cooldown.
    expect(
      store.recordUsageLimit({ providerInstanceId: "codex", defaultCooldownMs: 1_000, now: 0 }),
    ).toBe(10_000);
    // A later reset extends it (ISO strings accepted).
    expect(
      store.recordUsageLimit({
        providerInstanceId: "codex",
        resetAt: DateTime.formatIso(DateTime.makeUnsafe(50_000)),
        now: 0,
      }),
    ).toBe(50_000);
    // A reset in the past falls back to the default backoff.
    expect(
      store.recordUsageLimit({
        providerInstanceId: "cursor",
        resetAt: -5,
        defaultCooldownMs: 2_000,
        now: 100,
      }),
    ).toBe(2_100);
    expect(store.getCooldownUntil("codex", 0)).toBe(50_000);
    expect(store.isCoolingDown("codex", 49_999)).toBe(true);
    expect(store.isCoolingDown("codex", 50_000)).toBe(false);
  });

  it("scopes model-level cooldowns and lists active entries", () => {
    const store = makeCooldownStore();
    store.recordUsageLimit({
      providerInstanceId: "antigravity",
      model: "gemini-4-neon",
      defaultCooldownMs: 5_000,
      now: 0,
    });
    store.recordUsageLimit({ providerInstanceId: "codex", defaultCooldownMs: 1_000, now: 0 });
    expect(store.isCoolingDown("antigravity", 10, "gemini-4-neon")).toBe(true);
    expect(store.isCoolingDown("antigravity", 10, "gemini-4-carbon")).toBe(false);
    expect(store.isCoolingDown("antigravity", 10)).toBe(false);
    expect(store.listActive(10)).toEqual([
      { providerInstanceId: "codex", model: null, until: 1_000 },
      { providerInstanceId: "antigravity", model: "gemini-4-neon", until: 5_000 },
    ]);
    expect(store.listActive(2_000)).toEqual([
      { providerInstanceId: "antigravity", model: "gemini-4-neon", until: 5_000 },
    ]);
    store.clear("antigravity");
    expect(store.listActive(0)).toEqual([]);
  });
});

describe("routing behavior", () => {
  it("defaults omitted behavior fields and appends the parallelism directive once", () => {
    const prompt = "Implement the renderer.";
    expect(applyRoutingPromptDirectives(prompt, STARTER)).toBe(prompt);
    const enabled = parseOrThrow(`${MINIMAL_YAML}
behavior: { always_maximize_agents: true }
`);
    expect(enabled.behavior).toEqual({
      fallback_on_refusal: true,
      max_refusal_fallbacks: 2,
      always_maximize_agents: true,
      default_effort: "default",
      balance_usage: false,
      balance_usage_delta_percent: 5,
    });
    const directed = applyRoutingPromptDirectives(prompt, enabled);
    expect(directed).toContain(
      `${prompt}\n\n[Arbiter Parallelism Mode]\nMaximize parallel execution`,
    );
    expect(applyRoutingPromptDirectives(directed, enabled)).toBe(directed);
    expect(applyRoutingPromptDirectives("", enabled)).toBe("");
    expect(
      issuesOf(`${MINIMAL_YAML}
behavior: { max_refusal_fallbacks: 4 }
`),
    ).toContain("max_refusal_fallbacks");
  });

  it("recognizes provider safeguards and structured ACP refusals", () => {
    expect(
      isRefusalNotice(
        "Fable 5.2's safeguards stopped the response above · continuing once with that noted",
      ),
    ).toBe(true);
    expect(
      isRefusalNotice(
        "The agent refused this request. The agent's next turn won't include this message or its reply.",
      ),
    ).toBe(true);
    expect(isRefusalFailure(new Error("API Error: 400 Request rejected by a safeguard."))).toBe(
      true,
    );
    expect(isRefusalFailure({ details: { stopReason: "refusal" } })).toBe(true);
    expect(isRefusalFailure({ code: "content_filter" })).toBe(true);
    expect(isRefusalFailure({ code: "ECONNREFUSED", message: "Connection refused" })).toBe(false);
  });

  it("enforces effort override across providers, clamps unsupported levels, and preserves non-effort options", () => {
    const providers: ReadonlyArray<ServerProvider> = [
      snapshot("codex", "codex", {
        models: [
          {
            slug: "gpt-6.2-astra",
            name: "GPT-6.2 Astra",
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "reasoningEffort",
                  label: "Reasoning effort",
                  type: "select",
                  role: "reasoning",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High" },
                    { id: "xhigh", label: "Extra high" },
                    { id: "max", label: "Max" },
                  ],
                },
              ],
            },
          },
        ],
      }),
      snapshot("antigravity", "antigravity", {
        models: [
          {
            slug: "gemini-4-neon",
            name: "Gemini 4 Neon",
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "thought_level",
                  label: "Thought level",
                  type: "select",
                  role: "reasoning",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High" },
                    { id: "xhigh", label: "Extra high" },
                  ],
                },
              ],
            },
          },
        ],
      }),
      snapshot("cursor", "cursor", {
        models: [
          {
            slug: "grok-4.7",
            name: "Grok 4.7",
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "reasoning_effort",
                  label: "Reasoning effort",
                  type: "select",
                  role: "reasoning",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High" },
                    { id: "xhigh", label: "Extra high" },
                  ],
                },
              ],
            },
          },
        ],
      }),
      snapshot("claudeAgent", "claudeAgent"),
    ];

    const codexSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.2-astra" };
    expect(applyDefaultEffortOption(codexSelection, providers, "default")).toBe(codexSelection);
    expect(applyDefaultEffortOption(codexSelection, providers, "high")).toEqual({
      ...codexSelection,
      options: [{ id: "reasoningEffort", value: "high" }],
    });

    // Clamps "max" to highest supported value ("xhigh") on Antigravity and Grok Build.
    const agSelection = {
      instanceId: ProviderInstanceId.make("antigravity"),
      model: "gemini-4-neon",
    };
    expect(applyDefaultEffortOption(agSelection, providers, "max")).toEqual({
      ...agSelection,
      options: [{ id: "thought_level", value: "xhigh" }],
    });

    const grokSelection = {
      instanceId: ProviderInstanceId.make("cursor"),
      model: "grok-4.7",
      options: [
        { id: "fastMode", value: true },
        { id: "reasoning_effort", value: "low" },
      ],
    };
    expect(applyDefaultEffortOption(grokSelection, providers, "max")).toEqual({
      instanceId: ProviderInstanceId.make("cursor"),
      model: "grok-4.7",
      options: [
        { id: "fastMode", value: true },
        { id: "reasoning_effort", value: "xhigh" },
      ],
    });

    // Replaces prior/inherited effort while preserving non-reasoning options, and returns same ref when unchanged.
    const priorLow = {
      ...codexSelection,
      options: [
        { id: "serviceTier", value: "priority" },
        { id: "reasoningEffort", value: "low" },
      ],
    };
    const overridden = applyDefaultEffortOption(priorLow, providers, "high");
    expect(overridden).toEqual({
      ...codexSelection,
      options: [
        { id: "serviceTier", value: "priority" },
        { id: "reasoningEffort", value: "high" },
      ],
    });
    expect(applyDefaultEffortOption(overridden, providers, "high")).toBe(overridden);

    // Falls back to driver default option id when catalog descriptors are absent.
    const claudeSelection = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus-5-5",
    };
    expect(applyDefaultEffortOption(claudeSelection, providers, "xhigh")).toEqual({
      ...claudeSelection,
      options: [{ id: "effort", value: "xhigh" }],
    });
  });

  it("treats models hidden in providerModelPreferences as disabled during availability checks", () => {
    const checker = makeProviderAvailabilityChecker({
      providers: [
        snapshot("cursor", "cursor", {
          models: [
            { slug: "grok-4.7", name: "Grok 4.7", isCustom: false, capabilities: null },
            { slug: "muse-ember-1.1", name: "Muse Ember 1.1", isCustom: false, capabilities: null },
          ],
        }),
      ],
      settings: {
        providerInstances: {
          [ProviderInstanceId.make("cursor")]: {
            driver: ProviderDriverKind.make("cursor"),
            enabled: true,
            config: {},
          },
        },
        projectSettingsOverrides: {},
        providerModelPreferences: {
          [ProviderInstanceId.make("cursor")]: {
            hiddenModels: ["muse-ember-1.1"],
            modelOrder: [],
          },
        },
      },
    });
    expect(checker({ provider: "cursor", model: "grok-4.7", source: "policy" }, NOW)).toBeNull();
    expect(checker({ provider: "cursor", model: "muse-ember-1.1", source: "policy" }, NOW)).toBe(
      "disabled",
    );
  });
});
