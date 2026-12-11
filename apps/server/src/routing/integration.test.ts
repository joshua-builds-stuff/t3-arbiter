import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  ARBITER_VIRTUAL_INSTANCE_ID,
  AuthDiagnosticsReadScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  AuthSettingsWriteScope,
  CommandId,
  EnvironmentHttpApi,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ServerProvider,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as SqlClient from "effect/sql/SqlClient";
import { LockTimeoutError, SqlError } from "effect/sql/SqlError";

import { EnvironmentAuth, ServerAuthMissingCredentialError } from "../auth/EnvironmentAuth.ts";
import { layerAuthenticatedAuth } from "../auth/http.ts";
import { ServerConfig } from "../config.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { ProviderSessionManagerV2 } from "../orchestration-v2/ProviderSessionManager.ts";
import { layerEventSink } from "../orchestration-v2/runtimeLayer.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import type { Stage2Classifier } from "./claudeClassifier.ts";
import { CooldownStore, layer as cooldownLayer } from "./cooldown.ts";
import * as RoutingHttp from "./http.ts";
import { RoutingService } from "./service.ts";
import { RoutingStore } from "./store.ts";
import { TelemetryReactorLayer } from "./telemetryReactor.ts";
import { layerFromPath } from "./watcher.ts";

const threadId = ThreadId.make("routing-thread");
const projectId = ProjectId.make("routing-project");
const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex");
const now = DateTime.makeUnsafe("2026-12-10T10:00:00Z");
const doneAt = DateTime.add(now, { seconds: 2 });
const sonnet = { instanceId: claude, model: "claude-sonnet-5-5" };
const opus = { instanceId: claude, model: "claude-opus-5-5" };
const thread: OrchestrationV2AppThread = {
  id: threadId,
  projectId,
  title: "Arbiter integration",
  createdBy: "user",
  creationSource: "web",
  providerInstanceId: sonnet.instanceId,
  modelSelection: sonnet,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  deletedAt: null,
  settledOverride: null,
  settledAt: null,
  snoozedUntil: null,
  snoozedAt: null,
  lastVisitedAt: null,
};
const run = (id: string, override: Partial<OrchestrationV2Run> = {}): OrchestrationV2Run => ({
  id: RunId.make(id),
  threadId,
  ordinal: 1,
  providerInstanceId: sonnet.instanceId,
  modelSelection: sonnet,
  providerThreadId: null,
  userMessageId: MessageId.make(`message-${id}`),
  rootNodeId: NodeId.make(`node-${id}`),
  activeAttemptId: null,
  status: "queued",
  requestedAt: now,
  startedAt: null,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
  ...override,
});

const finishedTurn = (
  run: OrchestrationV2Run,
  key: string,
  inputTokens: number,
  overrides: Partial<OrchestrationV2ProviderTurn> = {},
): OrchestrationV2ProviderTurn => ({
  id: ProviderTurnId.make(key),
  providerThreadId: ProviderThreadId.make(`provider-thread-${key}`),
  nodeId: run.rootNodeId ?? NodeId.make("missing-root"),
  runAttemptId: RunAttemptId.make(`attempt-${key}`),
  nativeTurnRef: null,
  ordinal: 1,
  status: "completed",
  startedAt: now,
  completedAt: doneAt,
  turnTokenUsage: {
    usageScope: "main_agent",
    usageStatus: "complete",
    hasSubagents: false,
    inputTokens,
    outputTokens: 11,
    cachedInputTokens: Math.floor(inputTokens / 2),
  },
  ...overrides,
});

const snapshot = Schema.decodeSync(ServerProvider)({
  instanceId: claude,
  driver: "claudeAgent",
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: DateTime.formatIso(now),
  models: [{ slug: sonnet.model, name: "Claude Sonnet", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
});
const testSettings = ServerSettingsService.layerTest({
  providerInstances: {
    [ProviderInstanceId.make("cursor")]: {
      driver: ProviderDriverKind.make("cursor"),
      enabled: true,
    },
    [ProviderInstanceId.make("antigravity")]: {
      driver: ProviderDriverKind.make("antigravity"),
      enabled: true,
    },
  },
});
const testLayers = Layer.mergeAll(
  NodeServices.layer,
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-routing-integration-" }).pipe(
    Layer.provide(NodeServices.layer),
  ),
  Layer.mergeAll(layerEventSink, ProjectionStore.layer).pipe(
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provide(NodeCrypto.layerDigest),
  ),
  testSettings,
);

const harness = Effect.fnUntraced(function* (
  classifier: Stage2Classifier = (request) =>
    Effect.succeed({
      ok: true,
      domain: "ui",
      difficulty: "med",
      latencyMs: 0,
      model: request.model,
    }),
  snapshots: readonly ServerProvider[] = [snapshot],
  leaderboardFetcher?: typeof fetch,
) {
  const base = yield* Layer.build(
    Layer.merge(
      testLayers,
      Layer.mock(ProviderRegistry)({
        getProviders: Effect.succeed(snapshots),
        refreshUsageLimits: () => Effect.void,
      }),
    ),
  );
  const eventSink = Context.get(base, EventSinkV2);
  const config = Context.get(base, ServerConfig);
  const path = Context.get(base, Path.Path);
  const filename = path.join(config.stateDir, "routing.sqlite");
  const persistence = Layer.mergeAll(
    cooldownLayer,
    RoutingStore.layerForFile(filename),
    layerFromPath(path.join(config.stateDir, "routing.yaml"), { watch: false }),
  );
  const routingLayer = RoutingService.layerWithClassifier(classifier, leaderboardFetcher).pipe(
    Layer.provideMerge(persistence),
    Layer.provideMerge(Layer.succeedContext(base)),
  );

  let nextEventId = 0;
  const eventBase = () => ({
    id: EventId.make(`routing-test-${++nextEventId}`),
    occurredAt: now,
    threadId,
  });
  const threadCreated = (): OrchestrationV2DomainEvent => ({
    ...eventBase(),
    type: "thread.created",
    payload: thread,
  });
  const runEvent = (
    type: "run.created" | "run.updated",
    payload: OrchestrationV2Run,
  ): OrchestrationV2DomainEvent => ({
    ...eventBase(),
    type,
    runId: payload.id,
    payload,
  });
  const providerTurn = (
    run: OrchestrationV2Run,
    payload: OrchestrationV2ProviderTurn,
  ): OrchestrationV2DomainEvent => ({
    ...eventBase(),
    type: "provider-turn.updated",
    runId: run.id,
    payload,
  });
  const write = (commandId: string | null, ...events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
    eventSink.write({
      events,
      ...(commandId === null ? {} : { commandId: CommandId.make(commandId) }),
    });
  const waitForLedger = (routing: RoutingService["Service"]) =>
    eventSink
      .latestSequence()
      .pipe(Effect.flatMap(routing.awaitCursor), Effect.timeout("4 seconds"));

  const startReactor = (
    services: Context.Context<Layer.Success<typeof routingLayer>>,
    store = Context.get(services, RoutingStore),
    dispatch?: ThreadManagement.ThreadManagementService["Service"]["dispatch"],
  ) =>
    Layer.build(
      TelemetryReactorLayer.pipe(
        Layer.provide(Layer.succeedContext(Context.add(services, RoutingStore, store))),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)(dispatch ? { dispatch } : {}),
        ),
      ),
    );

  return {
    eventSink,
    routingLayer,
    startReactor,
    write,
    threadCreated,
    runEvent,
    providerTurn,
    eventBase,
    waitForLedger,
  };
});

const route = (routing: RoutingService["Service"], commandId: string, alias: string) =>
  routing.resolveForCommand(commandId, { alias, prompt: "Begin the work", projectId });

describe("routing integration", () => {
  it.effect("coalesces classification and returns the persisted concrete decision", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let calls = 0;
      const h = yield* harness((request) =>
        Effect.gen(function* () {
          calls++;
          yield* Deferred.succeed(entered, undefined);
          yield* Deferred.await(release);
          return {
            ok: true as const,
            domain: "coding",
            difficulty: "high",
            latencyMs: 10,
            model: request.model,
          };
        }),
      );
      const services = yield* Layer.build(h.routingLayer);
      const routing = Context.get(services, RoutingService);
      const first = yield* route(routing, "same-command", "auto").pipe(Effect.forkScoped);
      yield* Deferred.await(entered);
      const retry = yield* route(routing, "same-command", "auto").pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Deferred.succeed(release, undefined);
      const resolutions = yield* Effect.all([Fiber.join(first), Fiber.join(retry)]);
      expect(calls).toBe(1);
      expect(resolutions[0]).toEqual(resolutions[1]);
      expect(resolutions[0].modelSelection).toEqual(opus);
      expect(resolutions[0].decision).toEqual(yield* routing.getStoredDecision("same-command"));
      expect(yield* route(routing, "same-command", "ui")).toEqual(resolutions[0]);
      expect(calls).toBe(1);
    }),
  );

  it.effect("rejects virtual selections before unsupported commands reach the orchestrator", () =>
    Effect.gen(function* () {
      const blocked = { instanceId: ARBITER_VIRTUAL_INSTANCE_ID, model: "ui" };
      const fields = {
        commandId: CommandId.make("unsupported"),
        threadId,
        modelSelection: blocked,
      };
      const parent = {
        commandId: fields.commandId,
        modelSelection: blocked,
        parentThreadId: threadId,
        parentRunId: RunId.make("parent-run"),
        parentNodeId: NodeId.make("parent-node"),
        task: "A task",
      };
      const commands: ReadonlyArray<OrchestrationV2ServerCommand> = [
        { ...fields, type: "thread.model-selection.set" },
        { ...fields, type: "queued-run.edit", runId: parent.parentRunId, text: "Edit" },
        {
          ...parent,
          type: "delegated_task.request",
          createdBy: "agent",
          creationSource: "mcp",
          runtimeMode: "full-access",
          interactionMode: "default",
        },
        {
          ...parent,
          type: "delegated_task.remote.request",
          driver: ProviderDriverKind.make("codex"),
          remoteChild: { environmentId: EnvironmentId.make("linked"), threadId, label: "Linked" },
        },
        { ...fields, type: "provider.switch" },
      ];
      const threads = yield* ThreadManagement.ThreadManagementService;
      for (const command of commands) {
        const failure = yield* threads.dispatch(command).pipe(Effect.flip);
        expect(failure).toMatchObject({
          _tag: "OrchestratorCommandRejectedError",
          cause: expect.stringContaining("Select a concrete provider and model."),
        });
      }
    }).pipe(
      Effect.provide(
        ThreadManagement.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              testSettings,
              Layer.mock(ProviderSessionManagerV2)({}),
              Layer.mock(OrchestratorV2)({}),
              CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
            ),
          ),
        ),
      ),
    ),
  );

  it.live("recovers a committed initial-message run after restarting from the durable cursor", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      yield* h.write(null, h.threadCreated());
      const initialRun = run("first-run");
      const firstSequence = yield* Effect.gen(function* () {
        const services = yield* Layer.build(h.routingLayer);
        yield* h.startReactor(services);
        const cursor = yield* Context.get(services, RoutingStore).getCursor();
        expect(cursor).toBe(yield* h.eventSink.latestSequence());
        yield* route(Context.get(services, RoutingService), "launch", "coding-heavy");
        return cursor;
      }).pipe(Effect.scoped);
      yield* h.write(
        "launch:initial-message",
        h.runEvent("run.created", { ...initialRun, modelSelection: opus }),
      );
      yield* Effect.gen(function* () {
        const services = yield* Layer.build(h.routingLayer);
        const store = Context.get(services, RoutingStore);
        expect(yield* store.getCursor()).toBe(firstSequence);
        expect(yield* store.getRoutingEventByRunId(initialRun.id)).toBeNull();
        yield* h.startReactor(services);
        const badge = yield* Context.get(services, RoutingService).getThreadRouting(
          threadId,
          h.eventSink,
        );
        expect(badge.current?.lastAlias).toBe("coding-heavy");
        expect(yield* store.getRoutingEventByRunId(initialRun.id)).toMatchObject({
          commandId: "launch",
          runId: initialRun.id,
          projectId,
        });
      }).pipe(Effect.scoped);
    }),
  );

  it.live("skips only the undecodable stored event and replays both neighboring runs", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      yield* Effect.gen(function* () {
        const initial = yield* Layer.build(h.routingLayer);
        yield* h.startReactor(initial);
        const routing = Context.get(initial, RoutingService);
        for (const id of ["before-bad-row", "bad-row", "after-bad-row"]) {
          yield* route(routing, id, "ui");
        }
      }).pipe(Effect.scoped);

      const before = run("before-bad-row");
      const bad = run("bad-row", { ordinal: 2 });
      const after = run("after-bad-row", { ordinal: 3 });
      yield* h.write("before-bad-row", h.threadCreated(), h.runEvent("run.created", before));
      const broken = h.runEvent("run.created", bad);
      yield* h.write("bad-row", broken);
      yield* h.write("after-bad-row", h.runEvent("run.created", after));

      const services = yield* Layer.build(h.routingLayer);
      const sql = Context.get(services, SqlClient.SqlClient);
      yield* sql`UPDATE orchestration_events SET payload_json = '{}' WHERE event_id = ${broken.id}`;
      yield* h.startReactor(services);
      yield* h.waitForLedger(Context.get(services, RoutingService));
      const store = Context.get(services, RoutingStore);
      expect(yield* store.getRoutingEventByRunId(before.id)).toMatchObject({ runId: before.id });
      expect(yield* store.getRoutingEventByRunId(bad.id)).toBeNull();
      expect(yield* store.getRoutingEventByRunId(after.id)).toMatchObject({ runId: after.id });
      expect(yield* store.getCursor()).toBe(yield* h.eventSink.latestSequence());
    }),
  );

  it.live("keeps the newer alias on old launch receipt replay and pins a concrete follow-up", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      const services = yield* Layer.build(h.routingLayer);
      const routing = Context.get(services, RoutingService);
      const store = Context.get(services, RoutingStore);
      yield* h.startReactor(services);

      const oldDecision = yield* route(routing, "old-launch", "auto");
      const initialRun = run("old-run");
      const launch = {
        commandId: CommandId.make("old-launch"),
        commandType: "thread.create",
        threadId,
        acceptedAt: now,
        effects: [],
        events: [h.threadCreated(), h.runEvent("run.created", initialRun)],
      };
      expect((yield* h.eventSink.commitCommand(launch)).committed).toBe(true);
      expect((yield* routing.getThreadRouting(threadId, h.eventSink)).current?.lastAlias).toBe(
        "auto",
      );

      yield* route(routing, "reroute", "ui");
      yield* h.write("reroute", h.runEvent("run.created", run("rerouted", { ordinal: 2 })));
      expect((yield* route(routing, "old-launch", "auto")).decision).toEqual(oldDecision.decision);
      expect((yield* h.eventSink.commitCommand(launch)).committed).toBe(false);
      expect((yield* routing.getThreadRouting(threadId, h.eventSink)).current?.lastAlias).toBe(
        "ui",
      );
      const following = run("pinned", { ordinal: 3 });
      yield* h.write(null, h.runEvent("run.created", following));
      yield* h.waitForLedger(routing);
      expect(yield* store.getRoutingEventByRunId(following.id)).toMatchObject({
        commandId: "run:pinned",
        classifierStage: "pinned",
        requestedAlias: "ui",
        rationale: expect.stringContaining("pinned: "),
      });

      yield* h.write("switch", {
        ...h.eventBase(),
        type: "thread.provider-switched",
        payload: {
          ...thread,
          providerInstanceId: codex,
          modelSelection: { instanceId: codex, model: "gpt-6-luna" },
        },
      });
      expect((yield* routing.getThreadRouting(threadId, h.eventSink)).current).toBeNull();
    }),
  );

  it.live("tracks queued aliases, usage, queued edits and terminal states by run ID", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      const services = yield* Layer.build(h.routingLayer);
      const routing = Context.get(services, RoutingService);
      const store = Context.get(services, RoutingStore);
      yield* h.startReactor(services);
      yield* h.write(null, h.threadCreated());
      yield* route(routing, "heavy", "coding-heavy");
      yield* route(routing, "ui", "ui");
      const heavy = run("heavy-run", { modelSelection: opus });
      const ui = run("ui-run", { ordinal: 2 });
      yield* h.write("heavy", h.runEvent("run.created", heavy));
      yield* h.write("ui", h.runEvent("run.created", ui));
      yield* h.write(
        null,
        h.providerTurn(ui, finishedTurn(ui, "ui-turn", 73)),
        h.providerTurn(heavy, finishedTurn(heavy, "heavy-turn", 137)),
        h.runEvent("run.updated", { ...ui, status: "completed", completedAt: doneAt }),
        h.runEvent("run.updated", { ...heavy, status: "interrupted", completedAt: doneAt }),
      );
      yield* route(routing, "before-provider", "coding-heavy");
      const failed = run("failed-run", { ordinal: 3, modelSelection: opus, rootNodeId: null });
      yield* h.write("before-provider", h.runEvent("run.created", failed));
      yield* h.write(
        "prepared-run.fail",
        h.runEvent("run.updated", { ...failed, status: "failed", completedAt: doneAt }),
      );
      yield* route(routing, "queued", "ui");
      const queued = run("cancelled-run", { ordinal: 4, rootNodeId: null });
      const changed = {
        ...queued,
        providerInstanceId: codex,
        modelSelection: { instanceId: codex, model: "gpt-6-luna" },
      };
      yield* h.write("queued", h.runEvent("run.created", queued));
      yield* h.write("queued-run.edit", h.runEvent("run.updated", changed));
      yield* h.write(
        "queued-run.cancel",
        h.runEvent("run.updated", { ...changed, status: "cancelled", completedAt: doneAt }),
      );
      yield* h.waitForLedger(routing);

      expect(yield* store.getRoutingEventByRunId(heavy.id)).toMatchObject({
        requestedAlias: "coding-heavy",
        status: "interrupted",
        inputTokens: 137,
        latencyMs: 2_000,
      });
      expect(yield* store.getRoutingEventByRunId(ui.id)).toMatchObject({
        requestedAlias: "ui",
        status: "completed",
        inputTokens: 73,
        outputTokens: 11,
      });
      expect(yield* store.getRoutingEventByRunId(failed.id)).toMatchObject({
        status: "failed",
        inputTokens: 0,
        latencyMs: 2_000,
      });
      expect(yield* store.getRoutingEventByRunId(queued.id)).toMatchObject({
        status: "cancelled",
        resolvedProvider: codex,
        resolvedModel: "gpt-6-luna",
      });
    }),
  );

  it.live(
    "counts each steering attempt's root turn once and excludes subagent and local-command turns",
    () =>
      Effect.gen(function* () {
        const h = yield* harness();
        const services = yield* Layer.build(h.routingLayer);
        const routing = Context.get(services, RoutingService);
        const store = Context.get(services, RoutingStore);
        yield* h.startReactor(services);
        yield* route(routing, "launch", "ui");
        const initial = run("steered", { rootNodeId: null });
        const first = { ...initial, rootNodeId: NodeId.make("first-root") };
        const second = { ...initial, rootNodeId: NodeId.make("second-root") };
        const firstTurn = finishedTurn(first, "first-turn", 30);
        const secondTurn = finishedTurn(second, "second-turn", 60);

        yield* h.write("launch", h.threadCreated(), h.runEvent("run.created", initial));
        yield* h.write(
          null,
          h.runEvent("run.updated", first),
          h.providerTurn(first, firstTurn),
          h.runEvent("run.updated", second),
          h.providerTurn(second, secondTurn),
          h.providerTurn(first, firstTurn),
          h.providerTurn(
            second,
            finishedTurn(second, "subagent-turn", 200, { nodeId: NodeId.make("subagent-root") }),
          ),
          h.providerTurn(second, finishedTurn(second, "no-attempt", 222, { runAttemptId: null })),
          h.providerTurn(
            second,
            finishedTurn(second, "local-command", 333, {
              turnTokenUsage: {
                usageScope: "main_agent",
                usageStatus: "complete",
                localCommand: true,
                hasSubagents: false,
                inputTokens: 333,
                outputTokens: 111,
              },
            }),
          ),
          h.runEvent("run.updated", { ...second, status: "completed", completedAt: doneAt }),
        );
        yield* h.waitForLedger(routing);
        expect(yield* store.getRoutingEventByRunId(initial.id)).toMatchObject({
          inputTokens: 90,
          outputTokens: 22,
          cachedInputTokens: 45,
          usageStatus: "complete",
          status: "completed",
        });
      }),
  );

  it.live(
    "falls back across providers only for safe Arbiter turns and stops at the hop limit",
    () =>
      Effect.gen(function* () {
        const h = yield* harness(undefined, [
          snapshot,
          { ...snapshot, instanceId: codex, driver: ProviderDriverKind.make("codex") },
          {
            ...snapshot,
            instanceId: ProviderInstanceId.make("antigravity"),
            driver: ProviderDriverKind.make("antigravity"),
          },
          {
            ...snapshot,
            instanceId: ProviderInstanceId.make("cursor"),
            driver: ProviderDriverKind.make("cursor"),
          },
        ]);
        const services = yield* Layer.build(h.routingLayer);
        const routing = Context.get(services, RoutingService);
        const store = Context.get(services, RoutingStore);
        const sent: Array<Extract<OrchestrationV2ServerCommand, { type: "message.dispatch" }>> = [];
        const dispatch: ThreadManagement.ThreadManagementService["Service"]["dispatch"] = (
          command,
        ) =>
          Effect.gen(function* () {
            if (command.type !== "message.dispatch" || command.modelSelection === undefined) {
              throw new Error("Expected a concrete refusal fallback dispatch.");
            }
            sent.push(command);
            const child = run(command.commandId, {
              ordinal: sent.length + 1,
              userMessageId: command.messageId,
              providerInstanceId: command.modelSelection.instanceId,
              modelSelection: command.modelSelection,
            });
            const committed = yield* h.eventSink
              .commitCommand({
                commandId: command.commandId,
                commandType: command.type,
                threadId,
                acceptedAt: now,
                effects: [],
                events: [
                  h.runEvent("run.created", child),
                  {
                    ...h.eventBase(),
                    type: "message.updated",
                    runId: child.id,
                    payload: {
                      id: command.messageId,
                      threadId,
                      runId: child.id,
                      nodeId: child.rootNodeId,
                      role: "user",
                      text: command.text,
                      attachments: [],
                      streaming: false,
                      createdBy: command.createdBy,
                      creationSource: command.creationSource,
                      createdAt: now,
                      updatedAt: now,
                    },
                  },
                ],
              })
              .pipe(Effect.orDie);
            return {
              sequence: committed.receipt.resultSequence,
              storedEvents: committed.storedEvents,
            };
          });
        const item = (attempt: OrchestrationV2Run, id: string, ordinal: number) => ({
          id: TurnItemId.make(`${attempt.id}:${id}`),
          threadId,
          runId: attempt.id,
          nodeId: attempt.rootNodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal,
          status: "completed" as const,
          title: null,
          startedAt: now,
          completedAt: doneAt,
          updatedAt: doneAt,
        });
        const turnItem = (payload: OrchestrationV2TurnItem): OrchestrationV2DomainEvent => ({
          ...h.eventBase(),
          ...(payload.runId === null ? {} : { runId: payload.runId }),
          type: "turn-item.updated",
          payload,
        });
        const refusalText =
          "Fable 5.2's safeguards stopped the response above · continuing once with that noted";
        const refusal = (attempt: OrchestrationV2Run) =>
          turnItem({
            ...item(attempt, "refusal", 3),
            type: "system_notice",
            message: refusalText,
          });
        const prompt = (attempt: OrchestrationV2Run) =>
          turnItem({
            ...item(attempt, "prompt", 1),
            type: "user_message",
            messageId: attempt.userMessageId,
            createdBy: "user",
            creationSource: "web",
            text: "Write the release notes",
            attachments: [],
            inputIntent: "turn_start",
          });
        const commandItem = (attempt: OrchestrationV2Run, id: string) =>
          turnItem({
            ...item(attempt, id, 2),
            type: "command_execution",
            input: "prepare workspace",
          });
        const complete = (attempt: OrchestrationV2Run) =>
          h.runEvent("run.updated", { ...attempt, status: "completed", completedAt: doneAt });
        const finish = (attempt: OrchestrationV2Run) =>
          h
            .write(null, refusal(attempt), complete(attempt))
            .pipe(Effect.andThen(h.waitForLedger(routing)));

        yield* routing.updateBehavior({ alwaysMaximizeAgents: true });
        const first = run("refused");
        const duplicate = complete(first);

        // Restart after the prompt and refusal have moved behind the durable cursor.
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* h.startReactor(services, store, dispatch);
            yield* route(routing, "refused", "ui");
            yield* h.write("refused", h.threadCreated(), h.runEvent("run.created", first));
            yield* h.write(
              null,
              prompt(first),
              commandItem(first, "workspace-preparation"),
              refusal(first),
            );
            yield* h.waitForLedger(routing);
          }),
        );
        yield* h.startReactor(services, store, dispatch);
        yield* h.write(null, complete(first), duplicate);
        yield* h.waitForLedger(routing);
        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatchObject({
          commandId: `arbiter-refusal-fallback:${first.id}`,
          threadId,
          modelSelection: { instanceId: "cursor", model: "grok-4.7" },
          text: expect.stringContaining("Write the release notes\n\n[Arbiter Parallelism Mode]"),
        });
        const firstFallback = sent[0]!;
        expect(yield* store.getDecision(firstFallback.commandId)).toMatchObject({
          fallbackFrom: first.id,
          excludedProvidersJson: '["claudeAgent"]',
        });
        const firstRetry = run(firstFallback.commandId, {
          ordinal: 2,
          userMessageId: firstFallback.messageId,
          providerInstanceId: ProviderInstanceId.make("cursor"),
          modelSelection: firstFallback.modelSelection ?? sonnet,
        });
        yield* h.waitForLedger(routing);
        expect(yield* store.getRoutingEventByRunId(firstRetry.id)).toMatchObject({
          status: "dispatched",
        });
        const projections = Context.get(services, ProjectionStore.ProjectionStoreV2);
        expect(yield* projections.getRunMessage(threadId, firstRetry.id)).toMatchObject({
          text: firstFallback.text,
        });
        yield* finish(firstRetry);
        expect(sent).toHaveLength(2);
        const secondFallback = sent[1]!;
        expect(secondFallback.text).toBe(firstFallback.text);
        expect(secondFallback.modelSelection).toMatchObject({ instanceId: codex });
        expect(yield* store.getDecision(secondFallback.commandId)).toMatchObject({
          fallbackFrom: firstRetry.id,
          excludedProvidersJson: '["claudeAgent","cursor"]',
        });
        yield* finish(
          run(secondFallback.commandId, {
            ordinal: 3,
            userMessageId: secondFallback.messageId,
            providerInstanceId: codex,
            modelSelection: secondFallback.modelSelection ?? sonnet,
          }),
        );
        expect(sent).toHaveLength(2);

        const mutated = run("mutating", { ordinal: 4 });
        yield* route(routing, "mutating", "ui");
        yield* h.write("mutating", h.runEvent("run.created", mutated));
        yield* h.write(null, prompt(mutated), commandItem(mutated, "tool-command"));
        yield* finish(mutated);
        expect(sent).toHaveLength(2);

        const concrete = run("concrete", { ordinal: 5 });
        yield* h.write("concrete", h.runEvent("run.created", concrete));
        yield* h.write(null, prompt(concrete));
        yield* finish(concrete);
        expect(sent).toHaveLength(2);
      }),
  );

  it.live("records a normalized usage limit and cools down the provider for the next route", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      const services = yield* Layer.build(h.routingLayer);
      const routing = Context.get(services, RoutingService);
      const store = Context.get(services, RoutingStore);
      const cooldowns = Context.get(services, CooldownStore);
      yield* h.startReactor(services);
      yield* route(routing, "limited", "ui");
      const limited = run("limited");
      yield* h.write("limited", h.threadCreated(), h.runEvent("run.created", limited));
      const timestamp = yield* DateTime.now;
      const resetAt = DateTime.add(timestamp, { minutes: 30 });
      const failure = {
        class: "usage_limit" as const,
        message: "Provider quota exhausted",
        code: null,
        retryable: null,
        resetAt: DateTime.formatIso(resetAt),
      };
      yield* h.write(null, {
        ...h.eventBase(),
        type: "turn-item.updated",
        runId: limited.id,
        occurredAt: timestamp,
        payload: {
          type: "error",
          failure,
          id: TurnItemId.make("usage-limit-item"),
          threadId,
          runId: limited.id,
          nodeId: limited.rootNodeId,
          ordinal: 1,
          status: "completed",
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          title: null,
          startedAt: timestamp,
          completedAt: timestamp,
          updatedAt: timestamp,
        },
      });
      yield* h.waitForLedger(routing);
      expect(yield* store.getRoutingEventByRunId(limited.id)).toMatchObject({
        errorClass: "usage_limit",
        errorMessage: failure.message,
      });
      expect(cooldowns.getCooldownUntil(claude, DateTime.toEpochMillis(timestamp))).toBe(
        DateTime.toEpochMillis(resetAt),
      );
      expect(yield* route(routing, "next-route", "ui").pipe(Effect.flip)).toMatchObject({
        _tag: "NoRoutingCandidateError",
        skipped: expect.arrayContaining([
          expect.objectContaining({ provider: claude, reason: "rate-limited" }),
        ]),
      });
    }),
  );

  it.live("retries the same sequence on SQLITE_BUSY and continues after a poisoned decision", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      const services = yield* Layer.build(h.routingLayer);
      const routing = Context.get(services, RoutingService);
      const store = Context.get(services, RoutingStore);
      let attempts = 0;
      yield* h.startReactor(services, {
        ...store,
        insertRoutingEventIgnore: (event) =>
          Effect.suspend(() =>
            ++attempts === 1
              ? Effect.fail(
                  new SqlError({
                    reason: new LockTimeoutError({
                      cause: new Error("SQLITE_BUSY"),
                      message: "SQLITE_BUSY",
                    }),
                  }),
                )
              : store.insertRoutingEventIgnore(event),
          ),
      });
      const routed = yield* route(routing, "first", "ui");
      yield* store.insertDecisionIgnore({
        ...routed.decision,
        commandId: "poison",
        axesJson: "{malformed",
      });
      const skipped = run("poisoned");
      const recovered = run("recovered", { ordinal: 2 });
      yield* h.write("poison", h.runEvent("run.created", skipped));
      yield* h.write("first", h.threadCreated(), h.runEvent("run.created", recovered));
      yield* h.waitForLedger(routing);
      expect(attempts).toBe(2);
      expect(yield* store.getRoutingEventByRunId(skipped.id)).toBeNull();
      expect(yield* store.getRoutingEventByRunId(recovered.id)).toMatchObject({
        commandId: "first",
      });
      expect(yield* store.getCursor()).toBe(yield* h.eventSink.latestSequence());
    }),
  );
});

class RoutingTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.routing) {}

const flight = `4e:${JSON.stringify([
  "$",
  "$L50",
  null,
  {
    initialModels: [
      {
        release: { slug: sonnet.model },
        name: "Claude Sonnet",
        modelCreatorName: "Anthropic",
        intelligenceIndex: 50,
        scores: { "frontiercode-2-0": 0.6 },
        price1mInputTokens: 2,
        price1mOutputTokens: 10,
      },
    ],
  },
])}
`;

it.live(
  "enforces routing HTTP authentication, settings write scope, and deleted-thread visibility",
  () =>
    Effect.gen(function* () {
      let fetchCalls = 0;
      const h = yield* harness(undefined, [snapshot], async () => {
        fetchCalls++;
        return new Response(`<script>self.__next_f.push([1,${JSON.stringify(flight)}])</script>`);
      });
      const services = yield* Layer.build(h.routingLayer);
      yield* h.startReactor(services);
      const routes = HttpApiBuilder.layer(RoutingTestApi).pipe(
        Layer.provide(RoutingHttp.layer),
        Layer.provide(layerAuthenticatedAuth),
        Layer.provide(
          Layer.mock(EnvironmentAuth)({
            authenticateHttpRequest: (request) => {
              const authorization = request.headers.authorization;
              if (authorization === undefined)
                return Effect.fail(new ServerAuthMissingCredentialError());
              return Effect.succeed({
                sessionId: AuthSessionId.make("session"),
                subject: "test",
                method: "bearer-access-token",
                scopes:
                  authorization === "Bearer writer"
                    ? [AuthSettingsWriteScope, AuthDiagnosticsReadScope]
                    : [AuthOrchestrationReadScope],
              });
            },
          }),
        ),
        Layer.provide(Layer.succeedContext(services)),
        Layer.provide([HttpPlatform.layer, Etag.layerWeak]),
        Layer.provide(NodeServices.layer),
      );
      const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const request = (pathname: string, method: "GET" | "POST", token?: string, body?: string) =>
        Effect.promise(() =>
          handler(
            new Request(`http://localhost${pathname}`, {
              method,
              headers: {
                ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
                ...(body === undefined ? {} : { "content-type": "application/json" }),
              },
              ...(body === undefined ? {} : { body }),
            }),
          ),
        );
      expect((yield* request("/api/routing/aliases", "GET")).status).toBe(401);
      expect((yield* request("/api/routing/reload", "POST", "reader")).status).toBe(403);
      const accepted = yield* request("/api/routing/reload", "POST", "writer");
      expect(accepted.status).toBe(200);
      expect(yield* Effect.promise(() => accepted.json())).toMatchObject({ ok: true });

      for (const pathname of ["/api/routing/behavior", "/api/routing/autoconfigure"]) {
        expect((yield* request(pathname, "POST", undefined, "{}")).status).toBe(401);
        expect((yield* request(pathname, "POST", "reader", "{}")).status).toBe(403);
      }
      expect(fetchCalls).toBe(0);
      const before = yield* request("/api/routing/config", "GET", "writer");
      expect(before.status).toBe(200);
      expect(yield* Effect.promise(() => before.json())).toMatchObject({
        behavior: {
          fallbackOnRefusal: true,
          maxRefusalFallbacks: 2,
          alwaysMaximizeAgents: false,
          defaultEffort: "default",
          balanceUsage: false,
          balanceUsageDeltaPercent: 5,
        },
      });
      const updated = yield* request(
        "/api/routing/behavior",
        "POST",
        "writer",
        '{"maxRefusalFallbacks":9,"fallbackOnRefusal":false,"alwaysMaximizeAgents":true,"defaultEffort":"high","balanceUsage":true,"balanceUsageDeltaPercent":8}',
      );
      expect(updated.status).toBe(200);
      const behavior = {
        fallbackOnRefusal: false,
        maxRefusalFallbacks: 3,
        alwaysMaximizeAgents: true,
        defaultEffort: "high",
        balanceUsage: true,
        balanceUsageDeltaPercent: 8,
      };
      expect(yield* Effect.promise(() => updated.json())).toMatchObject({
        ok: true,
        behavior,
        rawYaml: expect.stringContaining("# Stage 1 (heuristic) runs first"),
      });
      const fs = Context.get(services, FileSystem.FileSystem);
      const routing = Context.get(services, RoutingService);
      const updatedConfig = yield* routing.getConfigSnapshot();
      const configured = yield* request(
        "/api/routing/autoconfigure",
        "POST",
        "writer",
        '{"prompt":"Anthropic"}',
      );
      expect(configured.status).toBe(200);
      expect(yield* Effect.promise(() => configured.json())).toMatchObject({
        ok: true,
        matchedModelsCount: 1,
        providersUsed: ["claudeAgent"],
        error: null,
      });
      expect(fetchCalls).toBe(1);
      expect(yield* fs.readFileString(`${updatedConfig.filePath}.bak`)).toBe(updatedConfig.rawYaml);
      expect(yield* routing.getConfigSnapshot()).toMatchObject({ behavior });

      expect((yield* request("/api/routing/usage", "GET")).status).toBe(401);
      expect((yield* request("/api/routing/usage", "GET", "reader")).status).toBe(403);
      const usageRes = yield* request("/api/routing/usage", "GET", "writer");
      expect(usageRes.status).toBe(200);
      expect(yield* Effect.promise(() => usageRes.json())).toMatchObject({
        balanceUsage: true,
        balanceUsageDeltaPercent: 8,
        monitorActive: true,
      });
      const refreshUsageRes = yield* request("/api/routing/usage/refresh", "POST", "writer");
      expect(refreshUsageRes.status).toBe(200);
      expect((yield* request("/api/routing/usage/refresh", "POST", "reader")).status).toBe(403);

      const threadRoute = `/api/routing/threads/${threadId}`;
      expect((yield* request(threadRoute, "GET", "reader")).status).toBe(404);
      yield* route(Context.get(services, RoutingService), "idle-launch", "ui");
      yield* h.write("idle-launch", h.threadCreated());
      const visible = yield* request(threadRoute, "GET", "reader");
      expect(visible.status).toBe(200);
      expect(yield* Effect.promise(() => visible.json())).toMatchObject({
        current: { lastAlias: "ui" },
      });
      yield* h.write(null, {
        ...h.eventBase(),
        type: "thread.deleted",
        payload: { ...thread, deletedAt: doneAt },
      });
      expect((yield* request(threadRoute, "GET", "reader")).status).toBe(404);
    }),
);
