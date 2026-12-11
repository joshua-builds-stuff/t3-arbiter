const refusalPatterns = [
  /safeguards?\s+stopped/i,
  /rejected by (?:a |the )?safeguard/i,
  /safety classifier/i,
  /\b(?:the )?agent refused this request\b/i,
  /\bcontent[_\s-]?filter(?:ed|ing)?(?:[_-]\w+)?\b/i,
  /\b(?:content|usage|safety)[_-]policy[_-](?:violation|rejection)\b/i,
  /blocked by (?:a |the )?safety/i,
  /\bstop[_\s-]?reason["':\s]+refusal\b/i,
  /\brefus(?:ed|al)\b.*\b(?:safety|policy|safeguards?)\b/i,
  /\b(?:violat\w+|reject\w+|block\w+)\b.*\b(?:usage|safety|content)[_\s-]policy\b/i,
  /\b(?:safety|policy|safeguard)[_-](?:refusal|violation|rejected|blocked)\b/i,
];

export function isRefusalNotice(text: string): boolean {
  return refusalPatterns.some((pattern) => pattern.test(text));
}

export function isRefusalFailure(failure: unknown): boolean {
  const seen = new Set<object>();
  const inspect = (value: unknown): boolean => {
    if (typeof value === "string") return /^refusal$/i.test(value.trim()) || isRefusalNotice(value);
    if (typeof value !== "object" || value === null || seen.has(value)) return false;
    seen.add(value);
    if (Array.isArray(value)) return value.some(inspect);
    const fields = value as Readonly<Record<string, unknown>>;
    return (
      [fields.stopReason, fields.stop_reason, fields.code, fields.type, fields.reason].some(
        (field) => typeof field === "string" && /^refusal$/i.test(field.trim()),
      ) || [fields.message, fields.code, fields.details, fields.error, fields.cause].some(inspect)
    );
  };
  return inspect(failure);
}

const nonMutatingTypes = new Set([
  "user_message",
  "reasoning",
  "assistant_message",
  "system_notice",
  "error",
  "checkpoint",
]);

export function isNonMutatingTurnItem(item: { type: string; id?: string }): boolean {
  return (
    nonMutatingTypes.has(item.type) ||
    (item.type === "command_execution" && item.id?.includes("workspace-preparation") === true)
  );
}
