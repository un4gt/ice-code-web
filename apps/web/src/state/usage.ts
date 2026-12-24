import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  AuthDiagnosticsReadScope,
  USAGE_CONTRACT_VERSION,
  WS_METHODS,
  EnvironmentId,
  UsageReadError,
  type AuthSessionId,
  type SharedSessionEnvironments,
  type UsageBucket,
  type UsageSummary,
  type UsageProviderKind,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import { isSupportedWsOperation } from "@t3tools/client-runtime/rpc";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import { refreshUsage, usageSummaryInput } from "@t3tools/client-runtime/state/usage";
import { resolveUsageAccess } from "@t3tools/client-runtime/state/usage-access";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-react";
import { useContext, useState } from "react";

import { mergeUsage, type EnvironmentUsage, type MergedUsage } from "@t3tools/shared/usageMerge";
import { readSharedUsage } from "../environments/primary/sharedSession";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentSession, sessionHasScope } from "./session";
import { m } from "../i18n/messages";

export interface EnvironmentUsageStatus {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isPending: boolean;
  readonly canReadDiagnostics: boolean;
  readonly isConnected: boolean;
  readonly sharedOnly: boolean;
  readonly sessionId?: AuthSessionId | undefined;
  readonly error: string | null;
  readonly summary: UsageSummary | null;
}

function usageWindow(input: UsageSummaryInput) {
  return {
    sinceDay: input.sinceDay,
    untilDay: input.untilDay,
    timeZone: input.timeZone,
    resolution: input.resolution,
    sinceTime: input.sinceTime,
    untilTime: input.untilTime,
  };
}

const sharedSummaryAtom = Atom.family((key: string) => {
  const { environmentId, input } = JSON.parse(key) as {
    environmentId: EnvironmentId;
    input: UsageSummaryInput;
  };
  // Keep a scan alive across React's handoff from reading a new selection to subscribing to it.
  return Atom.make(
    Effect.tryPromise({
      try: (signal) => readSharedUsage(environmentId, input, signal),
      catch: (cause) =>
        new UsageReadError({
          reason: "scanFailed",
          detail: "Could not read shared usage",
          cause,
        }),
    }),
  ).pipe(Atom.setIdleTTL(1_000));
});

function sharedSummary(
  environmentId: EnvironmentId,
  input: UsageSummaryInput,
  sessionId: AuthSessionId | undefined,
) {
  return sharedSummaryAtom(JSON.stringify({ environmentId, input: usageWindow(input), sessionId }));
}

const usageByWindowAtom = Atom.family((windowKey: string) =>
  Atom.make((get): readonly EnvironmentUsageStatus[] => {
    const { input, ids, shared } = JSON.parse(windowKey) as {
      input: UsageSummaryInput;
      ids: EnvironmentId[] | null;
      shared: SharedSessionEnvironments | null;
    };
    const selected = ids === null ? null : new Set(ids);
    const presentations = get(environmentPresentations.presentationsAtom);
    const targets = new Map(
      [...presentations].map(([id, presentation]) => [
        id,
        {
          label:
            presentation.entry.target.label.trim() ||
            presentation.serverConfig?.environment.label ||
            id,
          phase: presentation.connection.phase,
          sharedOnly: false,
          grantEnvironmentId: id,
        },
      ]),
    );
    const primary = shared && get(primaryEnvironmentIdAtom);
    if (shared && primary !== null) {
      for (const entry of shared.environments) {
        const id = EnvironmentId.make(entry.id);
        const existing = targets.get(id);
        if (existing) {
          if (id === primary && entry.label.trim()) existing.label = entry.label.trim();
          continue;
        }
        targets.set(id, {
          label: entry.label.trim() || id,
          phase: entry.online ? "connected" : "offline",
          sharedOnly: true,
          grantEnvironmentId: primary,
        });
      }
    }

    const statuses: EnvironmentUsageStatus[] = [];
    for (const [environmentId, { label, phase, sharedOnly, grantEnvironmentId }] of targets) {
      const base = {
        environmentId,
        label,
        sharedOnly,
        isConnected: phase === "connected",
        summary: null,
      };
      if (phase !== "connected") {
        const isPending = phase === "connecting" || phase === "reconnecting";
        statuses.push({
          ...base,
          canReadDiagnostics: false,
          isPending,
          error: isPending ? null : m(msg("Offline")),
        });
        continue;
      }
      // The cookie's grant gates shared reads. The gateway checks the requested destination as well.
      const sessionResult = get(environmentSession.sessionStateAtom(grantEnvironmentId));
      const session = AsyncResult.getOrElse(sessionResult, () => null);
      const access = resolveUsageAccess(
        {
          connectionPhase: phase,
          session,
          hasSessionError: sessionResult._tag === "Failure",
        },
        m,
      );
      if (!access.canReadDiagnostics) {
        statuses.push({
          ...base,
          ...access,
          error:
            session && sessionResult._tag !== "Failure"
              ? m(msg("Requires diagnostics:read"))
              : access.error,
        });
        continue;
      }
      if (selected !== null && !selected.has(environmentId)) {
        statuses.push({ ...base, ...access });
        continue;
      }
      if (sharedOnly) {
        const result = get(sharedSummary(environmentId, input, session?.sessionId));
        const response = result._tag === "Success" ? result.value : null;
        const denied = response?.status === 403;
        const expired = response?.status === 401;
        const offline = response?.status === 503;
        const failed = result._tag === "Failure" || response?.summary === null;
        statuses.push({
          ...base,
          sessionId: session?.sessionId,
          isConnected: !offline,
          canReadDiagnostics: !denied && !expired,
          isPending: result.waiting,
          error: denied
            ? m(msg("Requires diagnostics:read"))
            : offline
              ? m(msg("Offline"))
              : failed
                ? m(msg("This environment could not report usage."))
                : null,
          summary: response?.summary ?? null,
        });
        continue;
      }
      if (!isSupportedWsOperation(WS_METHODS.serverGetUsageSummary)) {
        statuses.push({
          ...base,
          isPending: false,
          canReadDiagnostics: false,
          error: m(msg("Usage summaries are not supported by this Ice Code server.")),
        });
        continue;
      }
      const result = get(
        serverEnvironment.usageSummary({
          environmentId,
          input: usageSummaryInput(
            input,
            get(serverEnvironment.usageModelFilterAtom(environmentId)),
          ),
        }),
      );
      statuses.push({
        ...base,
        sessionId: session?.sessionId,
        isPending: result.waiting,
        canReadDiagnostics: true,
        error:
          result._tag === "Failure" ? m(msg("This environment could not report usage.")) : null,
        summary: result._tag === "Success" ? result.value : null,
      });
    }
    return statuses;
  }).pipe(Atom.setIdleTTL(0), Atom.withLabel("web-usage:window")),
);

export interface UsageView {
  readonly merged: MergedUsage;
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly selectedEnvironments: readonly EnvironmentUsageStatus[];
  readonly isPending: boolean;
  readonly shown: { readonly window: UsageSummaryInput; readonly merged: MergedUsage } | null;
  readonly isPartial: boolean;
  readonly refresh: (input?: UsageSummaryInput) => Promise<void>;
}

export function mergeAnsweredUsage(
  environments: readonly EnvironmentUsageStatus[],
  keepBucket?: (bucket: UsageBucket) => boolean,
): MergedUsage {
  const answered: EnvironmentUsage[] = environments.flatMap(({ environmentId, label, summary }) =>
    summary === null
      ? []
      : [
          {
            environmentId,
            label,
            summary:
              keepBucket === undefined
                ? summary
                : { ...summary, buckets: summary.buckets.filter(keepBucket) },
          },
        ],
  );
  return mergeUsage(answered, USAGE_CONTRACT_VERSION);
}

const NO_HIDDEN_PROVIDERS: ReadonlySet<UsageProviderKind> = new Set();

function withoutProviders(
  environments: readonly EnvironmentUsageStatus[],
  hiddenProviders: ReadonlySet<UsageProviderKind>,
): readonly EnvironmentUsageStatus[] {
  if (hiddenProviders.size === 0) return environments;
  return environments.map((environment) =>
    environment.summary === null
      ? environment
      : {
          ...environment,
          summary: {
            ...environment.summary,
            buckets: environment.summary.buckets.filter(
              (bucket) => !hiddenProviders.has(bucket.provider),
            ),
            sources: environment.summary.sources.filter(
              (source) => !hiddenProviders.has(source.fingerprint.provider),
            ),
          },
        },
  );
}

export function useUsage(
  input: UsageSummaryInput,
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null = null,
  hiddenProviders: ReadonlySet<UsageProviderKind> = NO_HIDDEN_PROVIDERS,
  shared: SharedSessionEnvironments | null = null,
): UsageView {
  const registry = useContext(RegistryContext);
  const ids = selectedEnvironmentIds === null ? null : [...selectedEnvironmentIds].sort();
  const windowKey = JSON.stringify({ input: usageWindow(input), ids, shared });
  const environments = useAtomValue(usageByWindowAtom(windowKey));
  const selectedEnvironments =
    selectedEnvironmentIds === null
      ? environments
      : environments.filter(({ environmentId }) => selectedEnvironmentIds.has(environmentId));
  const merged = mergeAnsweredUsage(withoutProviders(selectedEnvironments, hiddenProviders));

  const refresh = async (nextInput = input) => {
    const direct: EnvironmentId[] = [];
    const requests = [];
    for (const entry of selectedEnvironments) {
      if (!entry.canReadDiagnostics) continue;
      const grantEnvironmentId = entry.sharedOnly
        ? registry.get(primaryEnvironmentIdAtom)
        : entry.environmentId;
      if (grantEnvironmentId === null) continue;
      const session = registry.get(environmentSession.sessionStateAtom(grantEnvironmentId));
      if (!sessionHasScope(session, AuthDiagnosticsReadScope)) continue;
      if (entry.sharedOnly) {
        if (session._tag !== "Success" || session.value.sessionId !== entry.sessionId) continue;
        requests.push(
          executeAtomQuery(
            registry,
            sharedSummary(entry.environmentId, nextInput, entry.sessionId),
            {
              refresh: true,
              reportFailure: false,
            },
          ),
        );
      } else {
        direct.push(entry.environmentId);
      }
    }
    await Promise.all([
      ...requests,
      refreshUsage({
        registry,
        server: serverEnvironment,
        presentations: environmentPresentations,
        environmentIds: direct,
        input: nextInput,
      }),
    ]);
  };

  const answered = selectedEnvironments.some((entry) => entry.summary !== null);
  const stillReporting = selectedEnvironments.some(
    (entry) => entry.summary === null && entry.error === null,
  );
  const isPending = !answered && stillReporting;
  // A previous window is only safe while the same selection and grants are still reporting.
  const scopeKey = JSON.stringify([
    ids,
    [...hiddenProviders],
    selectedEnvironments
      .filter((entry) => entry.canReadDiagnostics && !entry.error)
      .map((entry) => [entry.environmentId, entry.sharedOnly, entry.sessionId]),
  ]);
  const [lastAnswered, setLastAnswered] = useState<
    | (NonNullable<UsageView["shown"]> & {
        readonly environments: typeof environments;
        readonly scopeKey: string;
      })
    | null
  >(null);
  if (
    answered &&
    (lastAnswered?.environments !== environments ||
      lastAnswered.window !== input ||
      lastAnswered.scopeKey !== scopeKey)
  ) {
    setLastAnswered({ window: input, merged, environments, scopeKey });
  } else if (!answered && lastAnswered && (!isPending || lastAnswered.scopeKey !== scopeKey)) {
    setLastAnswered(null);
  }
  const shown = isPending
    ? lastAnswered?.scopeKey === scopeKey
      ? lastAnswered
      : null
    : { window: input, merged };

  return {
    merged,
    environments,
    selectedEnvironments,
    isPending,
    shown,
    isPartial: answered && stillReporting,
    refresh,
  };
}
