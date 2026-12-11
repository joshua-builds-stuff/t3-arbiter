import { formatDateTimeShort } from "@t3tools/shared/usageFormat";

/** `provider/model`, or just the model when it already names its provider. */
export function formatRoutingTarget(provider: string, model: string): string {
  if (provider.length === 0) return model;
  if (model.length === 0) return provider;
  return model.startsWith(`${provider}/`) ? model : `${provider}/${model}`;
}

/** Routing timestamps are epoch milliseconds. */
export function formatRoutingTime(epochMs: number, hour12: boolean, locale: string): string {
  if (!Number.isFinite(epochMs)) return "";
  return formatDateTimeShort(new Date(epochMs).toISOString(), undefined, hour12, locale);
}
