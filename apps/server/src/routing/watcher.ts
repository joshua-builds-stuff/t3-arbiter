// @effect-diagnostics nodeBuiltinImport:off - parent-directory watches need native filename filtering.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Clock from "effect/Clock";
import * as Semaphore from "effect/Semaphore";
import * as Duration from "effect/Duration";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { loadRoutingConfig, parseRoutingConfigYaml, resolveRoutingConfigPath } from "./config.ts";
import {
  computeConfigEpoch,
  DEFAULT_STARTER_ROUTING_YAML,
  type LoadedRoutingConfig,
} from "./schema.ts";

const ROUTING_WATCH_DEBOUNCE_MS = 150;

export interface RoutingRuntimeState {
  /** The last-known-good config; an invalid edit never replaces it. */
  readonly current: LoadedRoutingConfig;
  readonly filePath: string;
  readonly lastError: string | null;
  readonly lastErrorAt: number | null;
}

export type RoutingReloadResult =
  | { readonly ok: true; readonly configEpoch: string; readonly changed: boolean }
  | { readonly ok: false; readonly error: string };

export class RoutingConfigStore extends Context.Service<
  RoutingConfigStore,
  {
    readonly filePath: string;
    /** The active (last-known-good) config. */
    readonly current: Effect.Effect<LoadedRoutingConfig>;
    readonly state: Effect.Effect<RoutingRuntimeState>;
    /** Re-reads routing.yaml. Never fails: invalid files keep the current config. */
    readonly reload: Effect.Effect<RoutingReloadResult>;
  }
>()("t3/routing/watcher/RoutingConfigStore") {}

export interface RoutingConfigStoreOptions {
  /** Watch the parent directory for changes (default true). */
  readonly watch?: boolean;
  readonly debounceMs?: number;
  /** Called after each watch-triggered reload (logging, Config Viewer, tests). */
  readonly onReload?: (result: RoutingReloadResult) => Effect.Effect<void>;
}

const starterFallback = (loadedAt: number): LoadedRoutingConfig => {
  const parsed = parseRoutingConfigYaml(DEFAULT_STARTER_ROUTING_YAML);
  if (Result.isFailure(parsed)) {
    // The starter config is covered by tests; this only guards against a broken build.
    throw new Error(`Bundled starter routing.yaml is invalid: ${parsed.failure.message}`);
  }
  return {
    config: parsed.success,
    rawYaml: DEFAULT_STARTER_ROUTING_YAML,
    configEpoch: computeConfigEpoch(parsed.success),
    loadedAt,
  };
};

export const makeRoutingConfigStore = Effect.fn("routing.makeRoutingConfigStore")(function* (
  filePath: string,
  options: RoutingConfigStoreOptions = {},
) {
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const load = loadRoutingConfig(filePath);

  const initial = yield* load.pipe(Effect.result);
  const now = yield* Clock.currentTimeMillis;
  const ref = yield* Ref.make<RoutingRuntimeState>(
    Result.isSuccess(initial)
      ? { current: initial.success, filePath, lastError: null, lastErrorAt: null }
      : {
          // No valid config yet: serve the bundled starter rules and surface the error.
          current: starterFallback(now),
          filePath,
          lastError: initial.failure.message,
          lastErrorAt: now,
        },
  );
  if (Result.isFailure(initial)) {
    yield* Effect.logWarning("routing.yaml is invalid; serving bundled starter rules", {
      filePath,
      error: initial.failure.message,
    });
  }

  const reloadLock = yield* Semaphore.make(1);
  const reload: Effect.Effect<RoutingReloadResult> = reloadLock.withPermits(1)(
    Effect.gen(function* () {
      const loaded = yield* load.pipe(Effect.provide(services), Effect.result);
      const at = yield* Clock.currentTimeMillis;
      if (Result.isFailure(loaded)) {
        const error = loaded.failure.message;
        yield* Ref.update(ref, (state) => ({ ...state, lastError: error, lastErrorAt: at }));
        yield* Effect.logWarning("routing.yaml reload rejected; keeping last-known-good config", {
          filePath,
          error,
        });
        return { ok: false, error } as const;
      }
      const previous = yield* Ref.get(ref);
      const changed = previous.current.configEpoch !== loaded.success.configEpoch;
      yield* Ref.set(ref, {
        current: changed
          ? loaded.success
          : { ...previous.current, rawYaml: loaded.success.rawYaml },
        filePath,
        lastError: null,
        lastErrorAt: null,
      });
      if (changed) {
        yield* Effect.logInfo("routing.yaml reloaded", {
          filePath,
          configEpoch: loaded.success.configEpoch,
        });
      }
      return { ok: true, configEpoch: loaded.success.configEpoch, changed } as const;
    }),
  );

  if (options.watch !== false) {
    const debounceMs = options.debounceMs ?? ROUTING_WATCH_DEBOUNCE_MS;
    const directory = NodePath.dirname(filePath);
    const name = NodePath.basename(filePath);
    const changes = yield* Queue.sliding<void>(1);
    // Editors save via temp file + rename, which a watch on the file itself would lose.
    const watcher = yield* Effect.sync(() => {
      try {
        const handle = NodeFS.watch(directory, { persistent: false }, (_event, filename) => {
          if (filename === null || filename.toString() === name) {
            Queue.offerUnsafe(changes, undefined);
          }
        });
        handle.on("error", () => undefined);
        return handle;
      } catch (cause) {
        return cause instanceof Error ? cause : new Error(String(cause));
      }
    });
    if (watcher instanceof Error) {
      yield* Effect.logWarning("routing.yaml watch failed; hot reload disabled", {
        directory,
        error: watcher.message,
      });
    } else {
      yield* Effect.addFinalizer(() => Effect.sync(() => watcher.close()));
      yield* Stream.fromQueue(changes).pipe(
        Stream.debounce(Duration.millis(debounceMs)),
        Stream.runForEach(() =>
          reload.pipe(Effect.flatMap((result) => options.onReload?.(result) ?? Effect.void)),
        ),
        Effect.forkScoped,
      );
    }
  }

  return RoutingConfigStore.of({
    filePath,
    current: Ref.get(ref).pipe(Effect.map((state) => state.current)),
    state: Ref.get(ref),
    reload,
  });
});

/** A store for an explicit path (tests, tools). */
export const layerFromPath = (filePath: string, options?: RoutingConfigStoreOptions) =>
  Layer.effect(RoutingConfigStore, makeRoutingConfigStore(filePath, options));

/** `T3_ARBITER_CONFIG`, else `<stateDir>/routing.yaml`, watched for edits. */
export const layer = Layer.effect(
  RoutingConfigStore,
  Effect.gen(function* () {
    const serverConfig = yield* ServerConfig.ServerConfig;
    const filePath = yield* resolveRoutingConfigPath(serverConfig.stateDir);
    return yield* makeRoutingConfigStore(filePath);
  }),
);
