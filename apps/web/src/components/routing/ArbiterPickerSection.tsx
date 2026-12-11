import type { RoutingAliasSummary, RoutingAliasesResponse } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { RouteIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/** The alias Arbiter classifies freely, with no forced axes or pinned target. */
const ARBITER_AUTO_ALIAS = "auto";

type Translate = ReturnType<typeof useGT>;

interface ArbiterAliasOption {
  readonly name: string;
  readonly label: string;
  readonly description: string;
}

function aliasDisplayLabel(alias: RoutingAliasSummary): string {
  const label = alias.label.trim();
  return label.length > 0 ? label : alias.name;
}

function aliasDescription(alias: RoutingAliasSummary, gt: Translate): string {
  if (alias.description !== undefined && alias.description.trim().length > 0) {
    return alias.description;
  }
  if (alias.type === "pinned" && alias.targetModel !== undefined) {
    return gt`Always routes to ${{ model: alias.targetModel }}.`;
  }
  return gt`Arbiter picks a model using the ${{ alias: aliasDisplayLabel(alias) }} alias.`;
}

/** `auto` first (synthesized when the config does not list it), then the configured aliases. */
function arbiterAliasOptions(
  response: RoutingAliasesResponse | null,
  gt: Translate,
): ReadonlyArray<ArbiterAliasOption> {
  const aliases = response?.aliases ?? [];
  const auto = aliases.find((alias) => alias.name === ARBITER_AUTO_ALIAS);
  return [
    {
      name: ARBITER_AUTO_ALIAS,
      label: gt({ context: "Arbiter picks the model for each message" })`Auto`,
      description:
        auto?.description ?? gt`Arbiter classifies the message and picks a model for it.`,
    },
    ...aliases
      .filter((alias) => alias.name !== ARBITER_AUTO_ALIAS)
      .map((alias) => ({
        name: alias.name,
        label: aliasDisplayLabel(alias),
        description: aliasDescription(alias, gt),
      })),
  ];
}

/** The composer trigger's text while an Arbiter alias is pending, e.g. "Arbiter (Auto)". */
export function formatArbiterAliasLabel(
  alias: string,
  response: RoutingAliasesResponse | null,
  gt: Translate,
): string {
  if (alias === ARBITER_AUTO_ALIAS) {
    return gt({ context: "composer model picker label: Arbiter picks the model" })`Arbiter (Auto)`;
  }
  const summary = response?.aliases.find((candidate) => candidate.name === alias);
  const label = summary ? aliasDisplayLabel(summary) : alias;
  return gt({
    context: "composer model picker label: Arbiter routes with this alias",
  })`Arbiter · ${{
    alias: label,
  }}`;
}

/**
 * The Arbiter row at the top of the composer's model picker. Picking an alias only marks the
 * composer's next send; the concrete model list below stays as it was.
 */
export function ArbiterPickerSection(props: {
  aliases: RoutingAliasesResponse | null;
  selectedAlias: string | null;
  disabled?: boolean | undefined;
  onSelectAlias: (alias: string) => void;
}) {
  const gt = useGT();
  if (props.aliases === null || !props.aliases.enabled) return null;
  const options = arbiterAliasOptions(props.aliases, gt);
  return (
    <div
      data-model-picker-arbiter
      role="group"
      aria-label={gt`Arbiter routing`}
      className="flex shrink-0 flex-col gap-1.5 border-b border-border/70 px-3 py-2"
    >
      <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <RouteIcon aria-hidden className="size-3.5 shrink-0" />
        <T context="section of the model picker that routes messages automatically">Arbiter</T>
      </div>
      <div className="flex flex-wrap gap-1">
        {options.map((option) => {
          const selected = props.selectedAlias === option.name;
          return (
            <SharedTooltipTrigger
              key={option.name}
              label={option.description}
              render={
                <button
                  type="button"
                  aria-pressed={selected}
                  disabled={props.disabled}
                  data-arbiter-alias={option.name}
                  onClick={() => props.onSelectAlias(option.name)}
                  className={cn(
                    "inline-flex max-w-full items-center truncate rounded-md border px-2 py-0.5 text-xs leading-5 transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-64",
                    selected
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border bg-background text-foreground hover:bg-accent",
                  )}
                />
              }
            >
              {option.label}
            </SharedTooltipTrigger>
          );
        })}
      </div>
    </div>
  );
}
