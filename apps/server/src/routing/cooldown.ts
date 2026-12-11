import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/** Synthetic backoff when a usage-limit error carries no reset time and the config sets none. */
const DEFAULT_COOLDOWN_MS = 15 * 60_000;

export interface CooldownEntry {
  readonly providerInstanceId: string;
  /** Null when the whole provider instance is cooling down. */
  readonly model: string | null;
  readonly until: number;
}

export interface RecordUsageLimitInput {
  readonly providerInstanceId: string;
  readonly model?: string | null | undefined;
  /** Provider-reported reset (epoch ms or ISO string); ignored unless in the future. */
  readonly resetAt?: number | string | null | undefined;
  readonly defaultCooldownMs?: number | undefined;
  readonly now: number;
}

const keyOf = (providerInstanceId: string, model: string | null) =>
  model === null ? providerInstanceId : `${providerInstanceId}\u0000${model}`;

const parseResetAt = (resetAt: RecordUsageLimitInput["resetAt"]): number | null => {
  if (resetAt === null || resetAt === undefined) return null;
  const value = typeof resetAt === "number" ? resetAt : Date.parse(resetAt);
  return Number.isFinite(value) ? value : null;
};

/**
 * In-memory usage-limit cooldowns, applied on the next alias resolution. An entry only ever
 * extends: a later, shorter report never shortens an existing cooldown.
 */
export class CooldownStoreImpl {
  readonly #entries = new Map<string, CooldownEntry>();

  /** Records a usage-limit hit and returns the effective `until`. */
  recordUsageLimit(input: RecordUsageLimitInput): number {
    const model = input.model ?? null;
    const reset = parseResetAt(input.resetAt);
    const until =
      reset !== null && reset > input.now
        ? reset
        : input.now + Math.max(0, input.defaultCooldownMs ?? DEFAULT_COOLDOWN_MS);
    const key = keyOf(input.providerInstanceId, model);
    const existing = this.#entries.get(key);
    const effective = existing !== undefined && existing.until > until ? existing.until : until;
    this.#entries.set(key, {
      providerInstanceId: input.providerInstanceId,
      model,
      until: effective,
    });
    return effective;
  }

  /** Latest active cooldown covering the instance (and `model`, when given), or null. */
  getCooldownUntil(providerInstanceId: string, now: number, model?: string | null): number | null {
    const candidates = [this.#entries.get(keyOf(providerInstanceId, null))];
    if (model !== undefined && model !== null) {
      candidates.push(this.#entries.get(keyOf(providerInstanceId, model)));
    }
    let until: number | null = null;
    for (const entry of candidates) {
      if (entry !== undefined && entry.until > now && (until === null || entry.until > until)) {
        until = entry.until;
      }
    }
    return until;
  }

  isCoolingDown(providerInstanceId: string, now: number, model?: string | null): boolean {
    return this.getCooldownUntil(providerInstanceId, now, model) !== null;
  }

  /** Active entries, soonest expiry first. Expired entries are pruned. */
  listActive(now: number): CooldownEntry[] {
    for (const [key, entry] of this.#entries) {
      if (entry.until <= now) this.#entries.delete(key);
    }
    return [...this.#entries.values()].toSorted(
      (left, right) =>
        left.until - right.until ||
        left.providerInstanceId.localeCompare(right.providerInstanceId) ||
        (left.model ?? "").localeCompare(right.model ?? ""),
    );
  }

  /** Clears an instance's cooldowns (e.g. after a usage reset credit is redeemed). */
  clear(providerInstanceId: string): void {
    for (const [key, entry] of this.#entries) {
      if (entry.providerInstanceId === providerInstanceId) this.#entries.delete(key);
    }
  }
}

export const makeCooldownStore = () => new CooldownStoreImpl();

/** Process-wide cooldown store shared by the routing engine and the telemetry reactor. */
export class CooldownStore extends Context.Service<CooldownStore, CooldownStoreImpl>()(
  "t3/routing/cooldown/CooldownStore",
) {}

export const layer = Layer.effect(CooldownStore, Effect.sync(makeCooldownStore));
