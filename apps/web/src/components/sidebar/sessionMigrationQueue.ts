import {
  AgentSessionMigrationProbe,
  AgentSessionMigrationTarget,
  type ScopedThreadRef,
  type AgentSessionImportResult,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import {
  readLocalStorageValue,
  useLocalStorage,
  writeLocalStorageValue,
} from "~/hooks/useLocalStorage";
import { randomUUID } from "~/lib/utils";
import { sameProbe, sameTarget } from "./sessionTargets";

// Only identifiers and the confirmed destination survive a reload. Never persist the transfer.
const Pending = Schema.Array(
  Schema.Struct({
    id: Schema.NonEmptyString,
    probe: AgentSessionMigrationProbe,
    target: AgentSessionMigrationTarget,
  }),
);
export type MigrationIntent = (typeof Pending.Type)[number];
const key = "ice-code.session-migrations.v1";
const empty: typeof Pending.Type = [];
let foreground: { id: string; open: (result: AgentSessionImportResult) => boolean } | null = null;

export function useMigrationIntents() {
  return useLocalStorage(key, empty, Pending)[0];
}

export function pendingMigration(ref: ScopedThreadRef) {
  return readLocalStorageValue(key, empty, Pending).find(
    ({ probe }) => probe.environmentId === ref.environmentId && probe.threadId === ref.threadId,
  );
}

export function stillPending(intent: MigrationIntent) {
  const current = pendingMigration(intent.probe);
  return (
    current?.id === intent.id &&
    sameProbe(current.probe, intent.probe) &&
    sameTarget(current.target, intent.target)
  );
}

export function scheduleMigration(
  probe: AgentSessionMigrationProbe,
  target: AgentSessionMigrationTarget,
  open?: (result: AgentSessionImportResult) => boolean,
) {
  if (pendingMigration(probe)) return false;
  const intent = { id: randomUUID(), probe, target };
  foreground = open ? { id: intent.id, open } : null;
  writeLocalStorageValue(key, (current) => [...current, intent], empty, Pending);
  if (stillPending(intent)) return true;
  foreground = null;
  return false;
}

export function dropAutoOpen(intent: MigrationIntent) {
  if (foreground?.id === intent.id) foreground = null;
}

export function removeMigration(intent: MigrationIntent, result?: AgentSessionImportResult) {
  if (!stillPending(intent)) return false;
  const open = foreground?.id === intent.id ? foreground.open : undefined;
  dropAutoOpen(intent);
  writeLocalStorageValue(
    key,
    (current) => current.filter((entry) => entry.id !== intent.id),
    empty,
    Pending,
  );
  return !!result && !!open?.(result);
}
