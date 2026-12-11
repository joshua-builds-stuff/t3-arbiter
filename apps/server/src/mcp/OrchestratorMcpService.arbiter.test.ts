import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  ARBITER_VIRTUAL_INSTANCE_ID,
  CommandId,
  EnvironmentId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2ServerCommand,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { RoutingService } from "../routing/service.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

const environmentId = EnvironmentId.make("env:arbiter-mcp-test");
const projectId = ProjectId.make("project:arbiter-mcp-test");
const parentThreadId = ThreadId.make("thread:arbiter-mcp-parent");
const parentRunId = RunId.make("run:arbiter-mcp-parent");
const parentRootNodeId = NodeId.make("node:arbiter-mcp-parent-root");
const codexId = ProviderInstanceId.make("codex");
const claudeId = ProviderInstanceId.make("claudeAgent");

const providers: ReadonlyArray<ServerProvider> = [
  {
    instanceId: codexId,
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-10T00:00:00.000Z",
    models: [{ slug: "gpt-6.2-astra", name: "GPT-6.2 Astra", isCustom: false, capabilities: null }],
    skills: [],
    slashCommands: [],
  },
  {
    instanceId: claudeId,
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-10T00:00:00.000Z",
    models: [
      { slug: "claude-fable-5-2", name: "Claude Fable 5.2", isCustom: false, capabilities: null },
    ],
    skills: [],
    slashCommands: [],
  },
];

const callerScope: McpInvocationScope = {
  environmentId,
  requestNamespace: "provider-session:arbiter-mcp-test",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider-session:arbiter-mcp-test",
    providerInstanceId: codexId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const parentShell = {
  ...liveThreadShell(parentThreadId, {
    runtimeMode: "full-access",
    interactionMode: "default",
    activeRunId: parentRunId,
  }),
  projectId,
  title: "Parent",
  modelSelection: { instanceId: codexId, model: "gpt-6.2-astra" },
};

describe("OrchestratorMcpService Arbiter support", () => {
  it.effect(
    "advertises arbiter in orchestrator_capabilities and routes delegate_task and create_threads",
    () =>
      Effect.gen(function* () {
        const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
        const resolveCalls = yield* Ref.make(0);
        const subagents: Array<Record<string, unknown>> = [];
        const storedDecisions = new Map<
          string,
          {
            commandId: string;
            requestedAlias: string;
            resolvedProvider: string;
            resolvedModel: string;
            rationale: string;
            axesJson: string | null;
            classifierStage: "heuristic";
            classifierModel: null;
            classifierLatencyMs: null;
            billing: "subscription";
            configEpoch: string;
            ts: number;
            excludedProvidersJson: null;
            fallbackFrom: null;
          }
        >();

        const makeParentProjection = () => ({
          thread: parentShell,
          runs: [
            {
              id: parentRunId,
              threadId: parentThreadId,
              rootNodeId: parentRootNodeId,
              providerInstanceId: codexId,
              modelSelection: parentShell.modelSelection,
              status: "running",
              requestedAt: DateTime.makeUnsafe("2026-12-10T00:00:00.000Z"),
            },
          ],
          subagents: [...subagents],
          nodes: [],
          turnItems: [],
          providerTurns: [],
          pendingRequests: [],
        });

        const mockRouting = Layer.mock(RoutingService)({
          listAliases: () =>
            Effect.succeed({
              enabled: true,
              configEpoch: "epoch-test",
              aliases: [
                { name: "auto", type: "auto", label: "Arbiter (Auto)", description: "Auto route" },
                {
                  name: "coding-heavy",
                  type: "auto",
                  label: "coding-heavy",
                  description: "Hard coding",
                },
              ],
            }),
          getStoredDecision: (commandId) => Effect.succeed(storedDecisions.get(commandId) ?? null),
          resolveForCommand: (commandId, input) =>
            Effect.gen(function* () {
              yield* Ref.update(resolveCalls, (count) => count + 1);
              const decision = {
                commandId,
                requestedAlias: input.alias,
                resolvedProvider: String(claudeId),
                resolvedModel: "claude-fable-5-2",
                rationale: `alias=${input.alias} -> claudeAgent/claude-fable-5-2`,
                axesJson: null,
                classifierStage: "heuristic" as const,
                classifierModel: null,
                classifierLatencyMs: null,
                billing: "subscription" as const,
                configEpoch: "epoch-test",
                ts: 1,
                excludedProvidersJson: null,
                fallbackFrom: null,
              };
              storedDecisions.set(commandId, decision);
              return {
                modelSelection: { instanceId: claudeId, model: "claude-fable-5-2" },
                decision,
              };
            }),
          applyPromptDirectives: (text) => Effect.succeed(`${text}\n\n[Arbiter Parallelism Mode]`),
        });

        const layer = OrchestratorMcpService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeCrypto.layer,
              mockRouting,
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: (threadId) =>
                  Effect.succeed(threadId === parentThreadId ? parentShell : null),
                getThreadRecords: (threadId) =>
                  Effect.sync(() =>
                    threadId === parentThreadId
                      ? (makeParentProjection() as never)
                      : ({
                          thread: {
                            ...liveThreadShell(threadId, {
                              runtimeMode: "full-access",
                              interactionMode: "default",
                            }),
                            projectId,
                            title: "Child",
                            providerInstanceId: claudeId,
                            modelSelection: { instanceId: claudeId, model: "claude-fable-5-2" },
                          },
                          runs: [],
                          subagents: [],
                          nodes: [],
                          turnItems: [],
                          providerTurns: [],
                          pendingRequests: [],
                          messages: [],
                          contextTransfers: [],
                          providerThreads: [],
                          runtimeRequests: [],
                        } as never),
                  ),
                hasReceipt: (commandId) => Effect.succeed(storedDecisions.has(commandId)),
                isProviderInstanceEnabledForProject: () => Effect.succeed(true),
                assertProviderInstanceEnabled: () => Effect.void,
                dispatch: (command) =>
                  Ref.update(dispatched, (list) => [...list, command]).pipe(
                    Effect.map(() => {
                      if (command.type === "delegated_task.request") {
                        const taskId = NodeId.make(`node:delegated-task:${command.commandId}`);
                        const childThreadId = ThreadId.make(`thread:${command.commandId}`);
                        const subagent = {
                          id: taskId,
                          threadId: parentThreadId,
                          runId: parentRunId,
                          parentNodeId: parentRootNodeId,
                          origin: "app_owned",
                          createdBy: "agent",
                          driver: ProviderDriverKind.make("claudeAgent"),
                          providerInstanceId: command.modelSelection.instanceId,
                          providerThreadId: null,
                          childThreadId,
                          nativeTaskRef: null,
                          prompt: command.task,
                          title: command.title ?? null,
                          model: command.modelSelection.model,
                          modelSelection: command.modelSelection,
                          status: "running",
                          result: null,
                          startedAt: DateTime.makeUnsafe("2026-12-10T00:00:00.000Z"),
                          completedAt: null,
                          updatedAt: DateTime.makeUnsafe("2026-12-10T00:00:00.000Z"),
                        };
                        if (!subagents.some((existing) => existing.id === taskId)) {
                          subagents.push(subagent);
                        }
                        return {
                          sequence: 1,
                          storedEvents: [
                            { event: { type: "subagent.updated", payload: subagent } },
                          ],
                        } as never;
                      }
                      return { sequence: 1, storedEvents: [] } as never;
                    }),
                  ),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed(providers),
                refreshWorkspaceSnapshot: () => Effect.succeed(providers),
              }),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () => Effect.succeed([codexId, claudeId]),
              }),
              Layer.mock(ServerSettings.ServerSettingsService)({
                getSettings: Effect.succeed({
                  providerInstances: {
                    [codexId]: {
                      driver: ProviderDriverKind.make("codex"),
                      enabled: true,
                      config: {},
                    },
                    [claudeId]: {
                      driver: ProviderDriverKind.make("claudeAgent"),
                      enabled: true,
                      config: {},
                    },
                  },
                  projectSettingsOverrides: {},
                  favorites: [],
                  providerModelPreferences: null,
                } as never),
              }),
              Layer.mock(ProjectService.ProjectService)({
                getById: () =>
                  Effect.succeedSome({
                    id: projectId,
                    title: "Test",
                    workspaceRoot: "/tmp/arbiter-mcp-test",
                  } as never),
                workspaceScanDirectory: (cwd) => Effect.succeed(cwd),
              }),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
              Layer.mock(GitVcsDriver.GitVcsDriver)({}),
              Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
              Layer.mock(SecretRequests.SecretRequests)({}),
              Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            ),
          ),
        );

        const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(layer),
        );

        const caps = yield* service.capabilities(callerScope, {});
        const arbiterCap = caps.providers.find(
          (provider) => provider.providerInstanceId === ARBITER_VIRTUAL_INSTANCE_ID,
        );
        assert.isDefined(arbiterCap);
        assert.equal(arbiterCap!.driverKind, "arbiter");
        assert.equal(arbiterCap!.canRunChildTask, true);
        assert.deepEqual(
          arbiterCap!.models.map((model) => model.id),
          ["auto", "coding-heavy"],
        );

        const filteredCaps = yield* service.capabilities(callerScope, { search: "coding-heavy" });
        const filteredArbiter = filteredCaps.providers.find(
          (provider) => provider.providerInstanceId === ARBITER_VIRTUAL_INSTANCE_ID,
        );
        assert.deepEqual(
          filteredArbiter?.models.map((model) => model.id),
          ["coding-heavy"],
        );

        // delegate_task with providerInstanceId: "arbiter" resolves via RoutingService and applies directives
        const delegated = yield* service.delegateTask(callerScope, {
          task: "Audit auth middleware",
          target: { providerInstanceId: ARBITER_VIRTUAL_INSTANCE_ID, model: "coding-heavy" },
          clientRequestId: "req-delegate-arbiter-1",
        });
        assert.equal(delegated.providerInstanceId, claudeId);
        assert.equal(delegated.model, "claude-fable-5-2");

        // Retry with same clientRequestId reuses stored decision without re-classifying
        yield* service.delegateTask(callerScope, {
          task: "Audit auth middleware",
          target: { providerInstanceId: ARBITER_VIRTUAL_INSTANCE_ID, model: "coding-heavy" },
          clientRequestId: "req-delegate-arbiter-1",
        });
        assert.equal(yield* Ref.get(resolveCalls), 1);

        // create_threads with driverKind: "arbiter" resolves cleanly to concrete provider/model
        yield* service.createThreads(callerScope, {
          clientRequestId: "req-create-arbiter-1",
          threads: [
            {
              title: "Arbiter batch thread",
              prompt: "Design the caching layer",
              target: { driverKind: ProviderDriverKind.make("arbiter") },
            },
          ],
        });

        const commands = yield* Ref.get(dispatched);
        const delegateCmd = commands.find((cmd) => cmd.type === "delegated_task.request");
        assert.isDefined(delegateCmd);
        assert.equal(delegateCmd!.modelSelection.instanceId, claudeId);
        assert.equal(delegateCmd!.modelSelection.model, "claude-fable-5-2");
        assert.include(delegateCmd!.task, "[Arbiter Parallelism Mode]");

        const createCmd = commands.find((cmd) => cmd.type === "thread.create");
        assert.isDefined(createCmd);
        assert.equal(createCmd!.modelSelection.instanceId, claudeId);
        assert.equal(createCmd!.modelSelection.model, "claude-fable-5-2");
        assert.include(createCmd!.initialMessage?.text ?? "", "[Arbiter Parallelism Mode]");
        assert.equal(CommandId.make(createCmd!.commandId), createCmd!.commandId);
      }),
  );
});
