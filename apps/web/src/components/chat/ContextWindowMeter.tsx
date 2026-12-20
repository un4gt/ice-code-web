import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import { useGT } from "gt-react";
import { LayersIcon, LoaderCircleIcon, Minimize2Icon } from "lucide-react";
import { useState } from "react";

import { formatContextWindowTokens } from "~/lib/contextWindow";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { ComposerControl } from "./ComposerControl";
import { composerFloatingLayerProps } from "./composerEventScope";

export interface ContextMeterState {
  readonly threadKey: string;
  readonly usage: ContextWindowSnapshot | null;
  readonly compacting: boolean;
  readonly supportsCompaction: boolean;
  readonly queued: boolean;
  readonly automatic: boolean;
}

function Detail({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-1.5">
      <span>{label}</span>
      <span className="text-right font-medium text-foreground tabular-nums">{value}</span>
    </div>
  );
}

export function ContextWindowMeter({
  state,
  disabled,
  hidden,
  onCompact,
}: {
  state: ContextMeterState;
  disabled: boolean;
  hidden: boolean;
  onCompact: () => void;
}) {
  const gt = useGT();
  const [mode, setMode] = useState<"closed" | "hover" | "pinned">("closed");
  if (hidden && mode !== "closed") setMode("closed");
  const { usage, compacting } = state;
  const limit = usage?.maxTokens;
  const percent =
    usage && limit && limit > 0 ? Math.min(100, (usage.usedTokens / limit) * 100) : null;
  const used = formatContextWindowTokens(usage?.usedTokens ?? null);
  const summary = !usage
    ? compacting
      ? gt("Compacting…")
      : gt("Context compacted")
    : percent === null
      ? gt("{usedTokens} tokens used", { usedTokens: used })
      : `${percent < 10 ? Math.round(percent * 10) / 10 : Math.round(percent)}%  ·  ${used}/${formatContextWindowTokens(limit ?? null)}`;
  const color = percent !== null && percent > 90 ? "text-destructive" : "text-muted-foreground/72";
  const cost = usage?.cost;
  const threshold = usage?.autoCompactThreshold;
  const note = !usage
    ? gt("Waiting for the next context usage report.")
    : !limit
      ? gt("Window size not reported")
      : threshold && threshold > 0 && threshold < limit
        ? gt("Auto-compacts at {tokens} tokens.", { tokens: formatContextWindowTokens(threshold) })
        : state.automatic || usage.compactsAutomatically
          ? gt("Context compacts automatically when needed.")
          : null;
  const title = gt("Context window");
  return (
    <Popover
      open={!hidden && mode !== "closed"}
      onOpenChange={(nextOpen, details) => {
        // A click pins a hover preview even after Base UI's quick-click window.
        if (details.reason === "trigger-press" && mode === "hover") {
          if (!nextOpen) details.cancel();
          setMode("pinned");
          return;
        }
        if (details.reason === "trigger-hover" && mode === "pinned") {
          details.cancel();
          return;
        }
        setMode(!nextOpen ? "closed" : details.reason === "trigger-hover" ? "hover" : "pinned");
      }}
    >
      <PopoverTrigger
        openOnHover={mode !== "pinned"}
        delay={150}
        closeDelay={150}
        data-context-meter=""
        data-composer-context-control=""
        aria-label={`${title} · ${compacting ? gt("Compacting…") : summary}`}
        render={<ComposerControl type="button" className="size-7 p-0 data-popup-open:bg-accent" />}
      >
        {compacting ? (
          <LoaderCircleIcon aria-hidden className="size-4 motion-safe:animate-spin" />
        ) : percent === null ? (
          <LayersIcon aria-hidden className="size-4" />
        ) : (
          <svg
            aria-hidden
            className="size-5 -rotate-90 text-muted-foreground"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="3"
          >
            <circle cx="12" cy="12" r="9.75" opacity="0.24" />
            <circle
              cx="12"
              cy="12"
              r="9.75"
              pathLength="100"
              strokeLinecap={percent > 0 ? "round" : "butt"}
              strokeDasharray="100 100"
              strokeDashoffset={100 - percent}
              className={`${color} motion-safe:transition-[stroke-dashoffset] motion-safe:duration-500 motion-safe:ease-out`}
            />
          </svg>
        )}
      </PopoverTrigger>
      <PopoverPopup
        {...composerFloatingLayerProps}
        aria-label={title}
        side="top"
        sideOffset={7}
        align="end"
        padding="none"
        initialFocus={false}
      >
        <div className="grid w-[min(268px,calc(100vw-20px))] gap-2 p-3 text-xs leading-4 text-muted-foreground">
          <Detail label={title} value={summary} />
          {percent !== null && (
            <div className="h-1.5 overflow-hidden rounded-full bg-muted-foreground/16" aria-hidden>
              <div
                className={`h-full rounded-full bg-current motion-safe:transition-[width] motion-safe:duration-500 motion-safe:ease-out ${color}`}
                style={{ width: `${percent}%` }}
              />
            </div>
          )}
          {usage?.totalProcessedTokens != null && usage.totalProcessedTokens > 0 && (
            <Detail
              label={gt("Total processed")}
              value={formatContextWindowTokens(usage.totalProcessedTokens)}
            />
          )}
          {cost && (
            <Detail
              label={gt("Cost")}
              value={
                cost.currency.toUpperCase() === "USD"
                  ? `$${cost.amount.toFixed(2)}`
                  : `${cost.amount.toFixed(2)} ${cost.currency}`
              }
            />
          )}
          {note && <span>{note}</span>}
          {usage && state.supportsCompaction && (
            <>
              <button
                type="button"
                onClick={onCompact}
                disabled={disabled || compacting || state.queued}
                className="flex min-h-7.5 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-border bg-background px-2 py-1.5 font-medium text-foreground outline-none hover:enabled:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:opacity-55"
              >
                <Minimize2Icon aria-hidden className="size-3.5" />
                {compacting ? gt("Compacting…") : gt("Compact context")}
              </button>
              {!compacting && state.queued ? (
                <span>{gt("Wait for queued messages to finish before compacting.")}</span>
              ) : !compacting && disabled ? (
                <span>{gt("Wait for the current turn to finish before compacting.")}</span>
              ) : null}
            </>
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
