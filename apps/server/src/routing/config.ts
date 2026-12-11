import type { RoutingBehaviorUpdateRequest } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import { parse as parseYaml, parseDocument } from "yaml";

import {
  computeConfigEpoch,
  decodeRoutingConfig,
  DEFAULT_STARTER_ROUTING_YAML,
  type LoadedRoutingConfig,
  type RoutingConfig,
  RoutingConfigError,
} from "./schema.ts";

const ROUTING_CONFIG_FILENAME = "routing.yaml";
const ROUTING_CONFIG_PATH_ENV = "T3_ARBITER_CONFIG";

/** `T3_ARBITER_CONFIG` when set, else `<stateDir>/routing.yaml`. */
export const resolveRoutingConfigPath = Effect.fn("routing.resolveRoutingConfigPath")(function* (
  stateDir: string,
  environment: NodeJS.ProcessEnv = process.env,
) {
  const path = yield* Path.Path;
  const override = environment[ROUTING_CONFIG_PATH_ENV]?.trim() ?? "";
  return override.length > 0
    ? path.resolve(override)
    : path.join(stateDir, ROUTING_CONFIG_FILENAME);
});

/** Parses and strictly validates routing.yaml text. */
export function parseRoutingConfigYaml(
  rawYaml: string,
): Result.Result<RoutingConfig, RoutingConfigError> {
  let parsed: unknown;
  try {
    parsed = parseYaml(rawYaml);
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    return Result.fail(new RoutingConfigError({ issues: [`YAML parse error: ${detail}`] }));
  }
  return decodeRoutingConfig(parsed);
}

export function updateRoutingBehaviorYaml(rawYaml: string, patch: RoutingBehaviorUpdateRequest) {
  if (Object.keys(patch).length === 0) return rawYaml;
  const doc = parseDocument(rawYaml);
  if (patch.fallbackOnRefusal !== undefined) {
    doc.setIn(["behavior", "fallback_on_refusal"], patch.fallbackOnRefusal);
  }
  if (patch.maxRefusalFallbacks !== undefined) {
    doc.setIn(
      ["behavior", "max_refusal_fallbacks"],
      Math.min(3, Math.max(0, patch.maxRefusalFallbacks)),
    );
  }
  if (patch.alwaysMaximizeAgents !== undefined) {
    doc.setIn(["behavior", "always_maximize_agents"], patch.alwaysMaximizeAgents);
  }
  if (patch.defaultEffort !== undefined) {
    doc.setIn(["behavior", "default_effort"], patch.defaultEffort);
  }
  if (patch.balanceUsage !== undefined) {
    doc.setIn(["behavior", "balance_usage"], patch.balanceUsage);
  }
  if (patch.balanceUsageDeltaPercent !== undefined) {
    doc.setIn(
      ["behavior", "balance_usage_delta_percent"],
      Math.min(50, Math.max(1, Math.round(patch.balanceUsageDeltaPercent))),
    );
  }
  return doc.toString();
}

/**
 * Reads, parses and validates routing.yaml. On first boot (file missing) the documented
 * starter config is written first.
 */
export const loadRoutingConfig = Effect.fn("routing.loadRoutingConfig")(function* (
  filePath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const ioError = (detail: string) => (cause: unknown) =>
    new RoutingConfigError({ issues: [`${detail}: ${String(cause)}`] });

  const exists = yield* fileSystem
    .exists(filePath)
    .pipe(Effect.mapError(ioError(`failed to stat ${filePath}`)));
  if (!exists) {
    yield* fileSystem
      .makeDirectory(path.dirname(filePath), { recursive: true })
      .pipe(Effect.mapError(ioError(`failed to create ${path.dirname(filePath)}`)));
    yield* writeFileStringAtomically({
      filePath,
      contents: DEFAULT_STARTER_ROUTING_YAML,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.mapError(ioError(`failed to write starter ${filePath}`)),
    );
  }

  const rawYaml = yield* fileSystem
    .readFileString(filePath)
    .pipe(Effect.mapError(ioError(`failed to read ${filePath}`)));
  const config = yield* Effect.fromResult(parseRoutingConfigYaml(rawYaml));
  const loadedAt = yield* Clock.currentTimeMillis;
  const loaded: LoadedRoutingConfig = {
    config,
    rawYaml,
    configEpoch: computeConfigEpoch(config),
    loadedAt,
  };
  return loaded;
});

const SECRET_KEY_PATTERN =
  /^(\s*-?\s*["']?[\w.-]*(?:secret|token(?!s)|password|passwd|api[_-]?key|apikey|credential|bearer|private[_-]?key)[\w.-]*["']?\s*:\s*)(.+)$/i;
const SECRET_VALUE_PATTERN =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[abposr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b|(?<=\bBearer\s+)[A-Za-z0-9._~+/=-]{16,}/g;

/** Masks secret-looking keys and values so routing.yaml can be shown in the Config Viewer. */
export function redactRoutingYaml(rawYaml: string): string {
  return rawYaml
    .split("\n")
    .map((line) => {
      if (/^\s*#/.test(line)) return line.replace(SECRET_VALUE_PATTERN, "[redacted]");
      const keyed = SECRET_KEY_PATTERN.exec(line);
      if (keyed) return `${keyed[1]}[redacted]`;
      return line.replace(SECRET_VALUE_PATTERN, "[redacted]");
    })
    .join("\n");
}
