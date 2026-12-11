import type {
  RoutingFlowEdge,
  RoutingOverviewKpis,
  RoutingRecentThreadLink,
  UsageCostSource,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import { SqlError, UnknownError } from "effect/sql/SqlError";

import { ServerConfig } from "../config.ts";
import type { RoutingUsageStatus, TurnCost, TurnCostInput } from "./pricing.ts";
import type { ClassifierStage, RoutingBilling } from "./schema.ts";

type TerminalStatus = "completed" | "failed" | "interrupted" | "cancelled" | "rolled_back";

export interface RoutingDecision {
  readonly commandId: string;
  readonly requestedAlias: string;
  readonly resolvedProvider: string;
  readonly resolvedModel: string;
  readonly rationale: string;
  readonly axesJson: string | null;
  readonly classifierStage: ClassifierStage;
  readonly classifierModel: string | null;
  readonly classifierLatencyMs: number | null;
  readonly billing: RoutingBilling;
  readonly configEpoch: string;
  readonly ts: number;
  readonly excludedProvidersJson?: string | null;
  readonly fallbackFrom?: string | null;
}

export interface ThreadRoutingRecord {
  readonly threadId: string;
  readonly lastSequence: number;
  readonly lastAlias: string;
  readonly resolvedProvider: string;
  readonly resolvedModel: string;
  readonly rationale: string;
  readonly axesJson: string | null;
  readonly updatedAt: number;
}

export interface RoutingEventInput {
  readonly commandId: string;
  readonly runId: string;
  readonly threadId: string;
  readonly projectId?: string | null;
  readonly ts: number;
  readonly completedAt?: number | null;
  readonly requestedAlias: string;
  readonly resolvedProvider: string;
  readonly resolvedModel: string;
  readonly rationale: string;
  readonly domain?: string | null;
  readonly difficulty?: string | null;
  readonly capabilitiesJson?: string | null;
  readonly tagsJson?: string | null;
  readonly classifierStage: ClassifierStage;
  readonly classifierModel?: string | null;
  readonly classifierLatencyMs?: number | null;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly cacheCreationTokens?: number;
  readonly reasoningTokens?: number;
  readonly usageStatus?: RoutingUsageStatus | null;
  readonly latencyMs?: number | null;
  readonly status: "dispatched" | TerminalStatus;
  readonly errorClass?: string | null;
  readonly errorMessage?: string | null;
  readonly billing: RoutingBilling;
  readonly costSource?: UsageCostSource | null;
  readonly virtualCostUsd?: number;
  readonly actualCostUsd?: number;
}

export interface RoutingEvent extends Required<RoutingEventInput> {
  readonly id: number;
}

export interface RoutingTurnUsage {
  readonly providerTurnId: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly cacheCreationTokens?: number;
  readonly reasoningTokens?: number;
  readonly usageStatus?: RoutingUsageStatus | null;
  readonly durationMs?: number | null;
}

export interface RoutingThreadDetail {
  readonly threadId: string;
  readonly current: ThreadRoutingRecord | null;
  readonly recentEvents: ReadonlyArray<RoutingEvent>;
}

export interface RoutingOverview {
  readonly kpis: RoutingOverviewKpis;
  readonly edges: ReadonlyArray<RoutingFlowEdge>;
}

const schema = [
  `CREATE TABLE IF NOT EXISTS routing_schema_version (
    version INTEGER PRIMARY KEY,
    applied_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS routing_cursor (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    last_sequence INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS routing_decisions (
    command_id TEXT PRIMARY KEY,
    requested_alias TEXT NOT NULL,
    resolved_provider TEXT NOT NULL,
    resolved_model TEXT NOT NULL,
    rationale TEXT NOT NULL,
    axes_json TEXT,
    classifier_stage TEXT NOT NULL,
    classifier_model TEXT,
    classifier_latency_ms INTEGER,
    billing TEXT NOT NULL,
    config_epoch TEXT NOT NULL,
    ts INTEGER NOT NULL,
    excluded_providers_json TEXT,
    fallback_from TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS routing_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    command_id TEXT NOT NULL UNIQUE,
    run_id TEXT NOT NULL UNIQUE,
    thread_id TEXT NOT NULL,
    project_id TEXT,
    ts INTEGER NOT NULL,
    completed_at INTEGER,
    requested_alias TEXT NOT NULL,
    resolved_provider TEXT NOT NULL,
    resolved_model TEXT NOT NULL,
    rationale TEXT NOT NULL,
    domain TEXT,
    difficulty TEXT,
    capabilities_json TEXT,
    tags_json TEXT,
    classifier_stage TEXT NOT NULL,
    classifier_model TEXT,
    classifier_latency_ms INTEGER,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cached_input_tokens INTEGER NOT NULL DEFAULT 0,
    cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
    usage_status TEXT,
    latency_ms INTEGER,
    status TEXT NOT NULL,
    error_class TEXT,
    error_message TEXT,
    billing TEXT NOT NULL,
    cost_source TEXT,
    virtual_cost_usd REAL NOT NULL DEFAULT 0,
    actual_cost_usd REAL NOT NULL DEFAULT 0
  )`,
  "CREATE INDEX IF NOT EXISTS routing_events_ts ON routing_events (ts)",
  "CREATE INDEX IF NOT EXISTS routing_events_thread_ts ON routing_events (thread_id, ts)",
  `CREATE INDEX IF NOT EXISTS routing_events_route_ts
    ON routing_events (requested_alias, resolved_provider, resolved_model, ts)`,
  `CREATE TABLE IF NOT EXISTS routing_run_root_nodes (
    run_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    PRIMARY KEY (run_id, node_id)
  )`,
  `CREATE TABLE IF NOT EXISTS routing_turn_usage (
    run_id TEXT NOT NULL,
    provider_turn_id TEXT NOT NULL,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cached_input_tokens INTEGER NOT NULL DEFAULT 0,
    cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
    usage_status TEXT,
    duration_ms INTEGER,
    PRIMARY KEY (run_id, provider_turn_id)
  )`,
  `CREATE TABLE IF NOT EXISTS thread_routing (
    thread_id TEXT PRIMARY KEY,
    last_sequence INTEGER NOT NULL,
    last_alias TEXT NOT NULL,
    resolved_provider TEXT NOT NULL,
    resolved_model TEXT NOT NULL,
    rationale TEXT NOT NULL,
    axes_json TEXT,
    updated_at INTEGER NOT NULL
  )`,
];

const TOP_ROUTES = 12;
const RECENT_THREADS_PER_ROUTE = 5;
const RECENT_EVENTS_PER_THREAD = 20;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`PRAGMA busy_timeout = 5000`;
  yield* sql`PRAGMA journal_mode = WAL`;
  yield* sql`PRAGMA foreign_keys = ON`;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* Effect.forEach(schema, (statement) => sql.unsafe(statement), { discard: true });
      const columns = yield* sql<{ name: string }>`PRAGMA table_info(routing_decisions)`;
      if (!columns.some(({ name }) => name === "excluded_providers_json")) {
        yield* sql`ALTER TABLE routing_decisions ADD COLUMN excluded_providers_json TEXT`;
      }
      if (!columns.some(({ name }) => name === "fallback_from")) {
        yield* sql`ALTER TABLE routing_decisions ADD COLUMN fallback_from TEXT`;
      }
      const appliedAt = yield* Clock.currentTimeMillis;
      yield* sql`
        INSERT OR IGNORE INTO routing_schema_version (version, applied_at) VALUES (1, ${appliedAt})
      `;
    }),
  );

  const getCursor = Effect.fn("RoutingStore.getCursor")(function* () {
    const [row] = yield* sql<{ lastSequence: number }>`
      SELECT last_sequence AS lastSequence FROM routing_cursor WHERE id = 1
    `;
    return row?.lastSequence ?? null;
  });

  const initCursorIfMissing = Effect.fn("RoutingStore.initCursorIfMissing")(function* (
    sequence: number,
  ) {
    yield* sql`
      INSERT OR IGNORE INTO routing_cursor (id, last_sequence) VALUES (1, ${sequence})
    `;
    return (yield* getCursor()) ?? sequence;
  });

  const withCursorTransaction = Effect.fn("RoutingStore.withCursorTransaction")(function* <A, E, R>(
    sequence: number,
    fn: () => Effect.Effect<A, E, R>,
  ) {
    const cursor = yield* getCursor();
    if (cursor !== null && sequence <= cursor) return undefined;

    const result = yield* fn();
    yield* sql`
        INSERT INTO routing_cursor (id, last_sequence) VALUES (1, ${sequence})
        ON CONFLICT (id) DO UPDATE SET last_sequence = excluded.last_sequence
        WHERE excluded.last_sequence > routing_cursor.last_sequence
      `;
    return result;
  }, sql.withTransaction);

  const getDecision = Effect.fn("RoutingStore.getDecision")(function* (commandId: string) {
    const [row] = yield* sql<RoutingDecision>`
      SELECT command_id AS commandId, requested_alias AS requestedAlias,
        resolved_provider AS resolvedProvider, resolved_model AS resolvedModel, rationale,
        axes_json AS axesJson, classifier_stage AS classifierStage,
        classifier_model AS classifierModel, classifier_latency_ms AS classifierLatencyMs,
        billing, config_epoch AS configEpoch, ts,
        excluded_providers_json AS excludedProvidersJson, fallback_from AS fallbackFrom
      FROM routing_decisions
      WHERE command_id = ${commandId}
    `;
    return row ?? null;
  });

  const insertDecisionIgnore = Effect.fn("RoutingStore.insertDecisionIgnore")(function* (
    decision: RoutingDecision,
  ) {
    yield* sql`
      INSERT OR IGNORE INTO routing_decisions ${sql.insert({
        command_id: decision.commandId,
        requested_alias: decision.requestedAlias,
        resolved_provider: decision.resolvedProvider,
        resolved_model: decision.resolvedModel,
        rationale: decision.rationale,
        axes_json: decision.axesJson,
        classifier_stage: decision.classifierStage,
        classifier_model: decision.classifierModel,
        classifier_latency_ms: decision.classifierLatencyMs,
        billing: decision.billing,
        config_epoch: decision.configEpoch,
        ts: decision.ts,
        excluded_providers_json: decision.excludedProvidersJson ?? null,
        fallback_from: decision.fallbackFrom ?? null,
      })}
    `;
  });

  const getOrInsertDecision = Effect.fn("RoutingStore.getOrInsertDecision")(function* (
    decision: RoutingDecision,
  ) {
    yield* insertDecisionIgnore(decision);
    const persisted = yield* getDecision(decision.commandId);
    if (persisted === null) {
      return yield* new SqlError({
        reason: new UnknownError({
          cause: new Error("Routing decision was missing after insert."),
          operation: "getOrInsertDecision",
        }),
      });
    }
    return persisted;
  }, sql.withTransaction);

  const upsertThreadRoutingMonotonic = Effect.fn("RoutingStore.upsertThreadRoutingMonotonic")(
    function* (record: ThreadRoutingRecord) {
      yield* sql`
        INSERT INTO thread_routing ${sql.insert({
          thread_id: record.threadId,
          last_sequence: record.lastSequence,
          last_alias: record.lastAlias,
          resolved_provider: record.resolvedProvider,
          resolved_model: record.resolvedModel,
          rationale: record.rationale,
          axes_json: record.axesJson,
          updated_at: record.updatedAt,
        })}
        ON CONFLICT (thread_id) DO UPDATE SET
          last_sequence = excluded.last_sequence,
          last_alias = excluded.last_alias,
          resolved_provider = excluded.resolved_provider,
          resolved_model = excluded.resolved_model,
          rationale = excluded.rationale,
          axes_json = excluded.axes_json,
          updated_at = excluded.updated_at
        WHERE excluded.last_sequence >= thread_routing.last_sequence
      `;
    },
  );

  const clearThreadRoutingMonotonic = Effect.fn("RoutingStore.clearThreadRoutingMonotonic")(
    function* (threadId: string, sequence: number) {
      yield* sql`
        DELETE FROM thread_routing WHERE thread_id = ${threadId} AND last_sequence <= ${sequence}
      `;
    },
  );

  const getThreadRouting = Effect.fn("RoutingStore.getThreadRouting")(function* (threadId: string) {
    const [row] = yield* sql<ThreadRoutingRecord>`
      SELECT thread_id AS threadId, last_sequence AS lastSequence, last_alias AS lastAlias,
        resolved_provider AS resolvedProvider, resolved_model AS resolvedModel,
        rationale, axes_json AS axesJson, updated_at AS updatedAt
      FROM thread_routing WHERE thread_id = ${threadId}
    `;
    return row ?? null;
  });

  const insertRoutingEventIgnore = Effect.fn("RoutingStore.insertRoutingEventIgnore")(function* (
    event: RoutingEventInput,
  ) {
    yield* sql`
      INSERT OR IGNORE INTO routing_events ${sql.insert({
        command_id: event.commandId,
        run_id: event.runId,
        thread_id: event.threadId,
        project_id: event.projectId ?? null,
        ts: event.ts,
        completed_at: event.completedAt ?? null,
        requested_alias: event.requestedAlias,
        resolved_provider: event.resolvedProvider,
        resolved_model: event.resolvedModel,
        rationale: event.rationale,
        domain: event.domain ?? null,
        difficulty: event.difficulty ?? null,
        capabilities_json: event.capabilitiesJson ?? null,
        tags_json: event.tagsJson ?? null,
        classifier_stage: event.classifierStage,
        classifier_model: event.classifierModel ?? null,
        classifier_latency_ms: event.classifierLatencyMs ?? null,
        input_tokens: event.inputTokens ?? 0,
        output_tokens: event.outputTokens ?? 0,
        cached_input_tokens: event.cachedInputTokens ?? 0,
        cache_creation_tokens: event.cacheCreationTokens ?? 0,
        reasoning_tokens: event.reasoningTokens ?? 0,
        usage_status: event.usageStatus ?? null,
        latency_ms: event.latencyMs ?? null,
        status: event.status,
        error_class: event.errorClass ?? null,
        error_message: event.errorMessage ?? null,
        billing: event.billing,
        cost_source: event.costSource ?? null,
        virtual_cost_usd: event.virtualCostUsd ?? 0,
        actual_cost_usd: event.actualCostUsd ?? 0,
      })}
    `;
  });

  const eventColumns = sql.literal(`
    id, command_id AS commandId, run_id AS runId, thread_id AS threadId, project_id AS projectId,
    ts, completed_at AS completedAt, requested_alias AS requestedAlias,
    resolved_provider AS resolvedProvider, resolved_model AS resolvedModel, rationale,
    domain, difficulty, capabilities_json AS capabilitiesJson, tags_json AS tagsJson,
    classifier_stage AS classifierStage, classifier_model AS classifierModel,
    classifier_latency_ms AS classifierLatencyMs, input_tokens AS inputTokens,
    output_tokens AS outputTokens, cached_input_tokens AS cachedInputTokens,
    cache_creation_tokens AS cacheCreationTokens, reasoning_tokens AS reasoningTokens,
    usage_status AS usageStatus, latency_ms AS latencyMs, status, error_class AS errorClass,
    error_message AS errorMessage, billing, cost_source AS costSource,
    virtual_cost_usd AS virtualCostUsd, actual_cost_usd AS actualCostUsd
  `);

  const getRoutingEventByRunId = Effect.fn("RoutingStore.getRoutingEventByRunId")(function* (
    runId: string,
  ) {
    const [event] = yield* sql<RoutingEvent>`
      SELECT ${eventColumns} FROM routing_events WHERE run_id = ${runId}
    `;
    return event ?? null;
  });

  const addRunRootNode = Effect.fn("RoutingStore.addRunRootNode")(function* (
    runId: string,
    nodeId: string,
  ) {
    yield* sql`
      INSERT OR IGNORE INTO routing_run_root_nodes (run_id, node_id) VALUES (${runId}, ${nodeId})
    `;
  });

  const hasRunRootNodes = Effect.fn("RoutingStore.hasRunRootNodes")(function* (runId: string) {
    const [row] = yield* sql`
      SELECT 1 FROM routing_run_root_nodes WHERE run_id = ${runId} LIMIT 1
    `;
    return row !== undefined;
  });

  const isRunRootNode = Effect.fn("RoutingStore.isRunRootNode")(function* (
    runId: string,
    nodeId: string,
  ) {
    const [row] = yield* sql`
      SELECT 1 FROM routing_run_root_nodes WHERE run_id = ${runId} AND node_id = ${nodeId}
    `;
    return row !== undefined;
  });

  const updateRunTargetModel = Effect.fn("RoutingStore.updateRunTargetModel")(function* (
    runId: string,
    provider: string,
    model: string,
  ) {
    yield* sql`
      UPDATE routing_events SET resolved_provider = ${provider}, resolved_model = ${model}
      WHERE run_id = ${runId}
    `;
  });

  const finalizeRunStatus = Effect.fn("RoutingStore.finalizeRunStatus")(function* (
    runId: string,
    { status, completedAt }: { readonly status: TerminalStatus; readonly completedAt: number },
  ) {
    yield* sql`
      UPDATE routing_events
      SET status = ${status}, completed_at = ${completedAt}, latency_ms = MAX(0, ${completedAt} - ts)
      WHERE run_id = ${runId}
    `;
  });

  const recordRunError = Effect.fn("RoutingStore.recordRunError")(function* (
    runId: string,
    {
      errorClass,
      errorMessage,
    }: {
      readonly errorClass: string | null;
      readonly errorMessage: string | null;
    },
  ) {
    yield* sql`
      UPDATE routing_events SET error_class = ${errorClass}, error_message = ${errorMessage}
      WHERE run_id = ${runId}
    `;
  });

  const upsertTurnUsageAndRecompute = Effect.fn("RoutingStore.upsertTurnUsageAndRecompute")(
    function* (
      runId: string,
      turnUsage: RoutingTurnUsage,
      pricingFn: (input: TurnCostInput) => TurnCost,
    ) {
      const event = yield* getRoutingEventByRunId(runId);
      if (event === null) return;
      yield* sql`
        INSERT OR REPLACE INTO routing_turn_usage ${sql.insert({
          run_id: runId,
          provider_turn_id: turnUsage.providerTurnId,
          input_tokens: turnUsage.inputTokens ?? 0,
          output_tokens: turnUsage.outputTokens ?? 0,
          cached_input_tokens: turnUsage.cachedInputTokens ?? 0,
          cache_creation_tokens: turnUsage.cacheCreationTokens ?? 0,
          reasoning_tokens: turnUsage.reasoningTokens ?? 0,
          usage_status: turnUsage.usageStatus ?? null,
          duration_ms: turnUsage.durationMs ?? null,
        })}
      `;

      const [row] = yield* sql<
        Pick<
          TurnCostInput,
          | "inputTokens"
          | "outputTokens"
          | "cachedInputTokens"
          | "cacheCreationTokens"
          | "reasoningTokens"
          | "usageStatus"
        >
      >`
        SELECT SUM(input_tokens) AS inputTokens, SUM(output_tokens) AS outputTokens,
          SUM(cached_input_tokens) AS cachedInputTokens,
          SUM(cache_creation_tokens) AS cacheCreationTokens,
          SUM(reasoning_tokens) AS reasoningTokens,
          CASE
            WHEN COUNT(*) = COUNT(*) FILTER (WHERE usage_status = 'complete') THEN 'complete'
            WHEN COUNT(*) FILTER (WHERE usage_status IN ('complete', 'partial')) > 0 THEN 'partial'
            WHEN COUNT(*) FILTER (WHERE usage_status = 'unavailable') > 0 THEN 'unavailable'
          END AS usageStatus
        FROM routing_turn_usage WHERE run_id = ${runId}
      `;
      const totals = row!;
      const cost = pricingFn({
        ...totals,
        provider: event.resolvedProvider,
        model: event.resolvedModel,
        billing: event.billing,
        reportedCostUsd: null,
      });
      yield* sql`
        UPDATE routing_events SET input_tokens = ${totals.inputTokens},
          output_tokens = ${totals.outputTokens}, cached_input_tokens = ${totals.cachedInputTokens},
          cache_creation_tokens = ${totals.cacheCreationTokens},
          reasoning_tokens = ${totals.reasoningTokens}, usage_status = ${totals.usageStatus},
          cost_source = ${cost.costSource}, virtual_cost_usd = ${cost.virtualCostUsd},
          actual_cost_usd = ${cost.actualCostUsd}
        WHERE run_id = ${runId}
      `;
    },
    sql.withTransaction,
  );

  const getThreadRoutingDetail = Effect.fn("RoutingStore.getThreadRoutingDetail")(function* (
    threadId: string,
  ): Effect.fn.Return<RoutingThreadDetail, SqlError> {
    const current = yield* getThreadRouting(threadId);
    const recentEvents = yield* sql<RoutingEvent>`
        SELECT ${eventColumns} FROM routing_events
        WHERE thread_id = ${threadId} ORDER BY ts DESC, id DESC LIMIT ${RECENT_EVENTS_PER_THREAD}
      `;
    return { threadId, current, recentEvents };
  }, sql.withTransaction);

  const cacheEligible = sql.literal("usage_status IN ('complete', 'partial') AND input_tokens > 0");
  const aggregateMetrics = sql.literal(`
    COUNT(*) AS requests,
    COUNT(DISTINCT thread_id) AS sessions,
    COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens,
    COALESCE(SUM(actual_cost_usd), 0) AS actualCostUsd,
    COALESCE(SUM(virtual_cost_usd), 0) AS virtualCostUsd,
    COALESCE(1.0 * COUNT(*) FILTER (WHERE status = 'failed') / NULLIF(COUNT(*), 0), 0)
      AS errorRate
  `);
  const cacheHitRate = sql`
    1.0 * SUM(cached_input_tokens) FILTER (WHERE ${cacheEligible}) /
      NULLIF(SUM(input_tokens) FILTER (WHERE ${cacheEligible}), 0) AS cacheHitRate
  `;

  const getOverview = Effect.fn("RoutingStore.getOverview")(function* (
    windowMs: number,
    nowMs: number,
  ): Effect.fn.Return<RoutingOverview, SqlError> {
    const since = nowMs - windowMs;
    const inWindow = sql`ts BETWEEN ${since} AND ${nowMs}`;
    const [totals] = yield* sql<
      Omit<RoutingOverviewKpis, "usageCoverage"> & {
        reportedRequests: number;
      }
    >`
        SELECT ${aggregateMetrics}, ${cacheHitRate},
          COALESCE(SUM(input_tokens), 0) AS inputTokens,
          COALESCE(SUM(output_tokens), 0) AS outputTokens,
          COALESCE(SUM(cached_input_tokens), 0) AS cachedInputTokens,
          COUNT(*) FILTER (WHERE usage_status IN ('complete', 'partial')) AS reportedRequests
        FROM routing_events WHERE ${inWindow}
      `;

    type EdgeRow = Omit<RoutingFlowEdge, "isRemainder" | "recentThreads"> & {
      readonly bucket: number;
      readonly recentThreadId: RoutingRecentThreadLink["threadId"];
      readonly recentTs: number;
      readonly recentRationale: string;
      readonly recentStatus: string;
    };

    const remainderBucket = TOP_ROUTES + 1;
    const rows = yield* sql<EdgeRow>`
        WITH window_events AS (
          SELECT id, thread_id, ts, requested_alias, resolved_provider, resolved_model,
            rationale, status, input_tokens, output_tokens, cached_input_tokens, usage_status,
            actual_cost_usd, virtual_cost_usd
          FROM routing_events WHERE ${inWindow}
        ), ranked_routes AS (
          SELECT requested_alias, resolved_provider, resolved_model,
            ROW_NUMBER() OVER (
              ORDER BY COUNT(*) DESC, SUM(virtual_cost_usd) DESC,
                requested_alias, resolved_provider, resolved_model
            ) AS route_rank
          FROM window_events
          GROUP BY requested_alias, resolved_provider, resolved_model
        ), bucket_events AS (
          SELECT MIN(route_rank, ${remainderBucket}) AS bucket, window_events.*
          FROM window_events JOIN ranked_routes
            USING (requested_alias, resolved_provider, resolved_model)
        ), edge_metrics AS (
          SELECT bucket,
            CASE WHEN bucket = ${remainderBucket} THEN '__other__' ELSE MIN(requested_alias) END
              AS requestedAlias,
            CASE WHEN bucket = ${remainderBucket} THEN 'other' ELSE MIN(resolved_provider) END
              AS resolvedProvider,
            CASE WHEN bucket = ${remainderBucket} THEN 'other' ELSE MIN(resolved_model) END
              AS resolvedModel,
            ${aggregateMetrics}, ${cacheHitRate}
          FROM bucket_events GROUP BY bucket
        ), latest_by_thread AS (
          SELECT bucket, thread_id, ts, id, rationale, status,
            ROW_NUMBER() OVER (PARTITION BY bucket, thread_id ORDER BY ts DESC, id DESC) AS rank
          FROM bucket_events
        ), recent_threads AS (
          SELECT *, ROW_NUMBER() OVER (PARTITION BY bucket ORDER BY ts DESC, id DESC) AS recency
          FROM latest_by_thread WHERE rank = 1
        )
        SELECT edge_metrics.*, thread_id AS recentThreadId, ts AS recentTs,
          rationale AS recentRationale, status AS recentStatus
        FROM edge_metrics JOIN recent_threads
          ON edge_metrics.bucket = recent_threads.bucket AND recency <= ${RECENT_THREADS_PER_ROUTE}
        ORDER BY edge_metrics.bucket, recency
      `;

    const edges = new Map<number, RoutingFlowEdge & { recentThreads: RoutingRecentThreadLink[] }>();
    for (const row of rows) {
      const { bucket, recentThreadId, recentTs, recentRationale, recentStatus, ...metrics } = row;
      let edge = edges.get(bucket);
      if (edge === undefined) {
        edge = { ...metrics, isRemainder: bucket === remainderBucket, recentThreads: [] };
        edges.set(bucket, edge);
      }
      edge.recentThreads.push({
        threadId: recentThreadId,
        ts: recentTs,
        rationale: recentRationale,
        status: recentStatus,
      });
    }

    const { reportedRequests, ...kpis } = totals!;
    return {
      kpis: { ...kpis, usageCoverage: { reportedRequests, totalRequests: kpis.requests } },
      edges: [...edges.values()],
    };
  }, sql.withTransaction);

  return {
    getCursor,
    initCursorIfMissing,
    withCursorTransaction,
    getDecision,
    insertDecisionIgnore,
    getOrInsertDecision,
    upsertThreadRoutingMonotonic,
    clearThreadRoutingMonotonic,
    getThreadRouting,
    insertRoutingEventIgnore,
    addRunRootNode,
    getRoutingEventByRunId,
    hasRunRootNodes,
    isRunRootNode,
    updateRunTargetModel,
    finalizeRunStatus,
    recordRunError,
    upsertTurnUsageAndRecompute,
    getThreadRoutingDetail,
    getOverview,
  };
});

export class RoutingStore extends Context.Service<RoutingStore, Effect.Success<typeof make>>()(
  "t3/routing/store/RoutingStore",
) {
  static readonly layerForFile = (filename: string) =>
    Layer.effect(RoutingStore, make).pipe(Layer.provide(NodeSqliteClient.layer({ filename })));

  static readonly layer = Layer.unwrap(
    Effect.gen(function* () {
      const { stateDir } = yield* ServerConfig;
      const path = yield* Path.Path;
      return RoutingStore.layerForFile(path.join(stateDir, "routing.sqlite"));
    }),
  );
}
