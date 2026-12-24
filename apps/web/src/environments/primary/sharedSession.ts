import {
  SharedSessionEnvironments,
  UsageSummary,
  type EnvironmentId,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useEffect, useRef, useState } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { resolvePrimaryEnvironmentHttpUrl } from "./target";

const decodeEnvironments = Schema.decodeUnknownSync(SharedSessionEnvironments);
const decodeUsage = Schema.decodeUnknownSync(UsageSummary);

export async function readSharedUsage(
  environmentId: EnvironmentId,
  input: UsageSummaryInput,
  signal: AbortSignal,
) {
  const url = new URL(
    resolvePrimaryEnvironmentHttpUrl(
      `/api/auth/environments/${encodeURIComponent(environmentId)}/usage`,
    ),
  );
  if (url.origin !== window.location.origin || window.desktopBridge !== undefined) {
    throw new Error("Shared usage requires a same-origin browser session");
  }
  const response = await fetch(url, {
    method: "POST",
    credentials: "same-origin",
    redirect: "error",
    cache: "no-store",
    signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...input, awaitRefresh: true }),
  });
  return {
    status: response.status,
    summary: response.ok ? decodeUsage(await response.json()) : null,
  };
}

export function useSharedEnvironmentDirectory(enabled: boolean) {
  const [session, setSession] = useState<SharedSessionEnvironments | null>(null);
  const pending = useRef<AbortController | null>(null);
  const refresh = useStableCallback(async () => {
    if (!enabled || window.desktopBridge !== undefined || pending.current) return;
    const request = new AbortController();
    pending.current = request;
    try {
      const url = new URL(resolvePrimaryEnvironmentHttpUrl("/api/auth/environments"));
      if (url.origin !== window.location.origin) return;
      const response = await fetch(url, { signal: request.signal, cache: "no-store" });
      const next = response.ok ? decodeEnvironments(await response.json()) : null;
      if (!request.signal.aborted) setSession(next);
    } catch {
      // Older hosts do not expose shared environments. Keep the normal client navigation.
    } finally {
      if (pending.current === request) pending.current = null;
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The sharing host owns the pairing grant and online status.
  useEffect(() => {
    if (!enabled || window.desktopBridge !== undefined) return;
    void refresh();
    window.addEventListener("focus", refresh);
    return () => {
      pending.current?.abort();
      pending.current = null;
      window.removeEventListener("focus", refresh);
    };
  }, [enabled, refresh]);
  return { session: enabled ? session : null, refresh };
}

export function useSharedEnvironments(enabled: boolean) {
  return useSharedEnvironmentDirectory(enabled).session;
}

export async function selectSharedEnvironment(environmentId: string) {
  const response = await fetch("/api/auth/environment", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ environmentId }),
  });
  if (!response.ok) return false;
  const data: unknown = await response.json();
  return (
    typeof data === "object" &&
    data !== null &&
    "activeEnvironmentId" in data &&
    data.activeEnvironmentId === environmentId
  );
}
