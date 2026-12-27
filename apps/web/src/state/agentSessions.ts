import { WS_METHODS } from "@t3tools/contracts";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";

import { connectionAtomRuntime } from "../connection/runtime";

export const agentSessionScan = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:agent-sessions:scan",
  tag: WS_METHODS.agentSessionsScan,
});

export const prepareSessionMigration = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:agent-sessions:prepare-migration",
  tag: WS_METHODS.agentSessionsPrepareMigration,
});

export const preflightSessionMigration = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:agent-sessions:preflight-migration",
  tag: WS_METHODS.agentSessionsPreflightMigration,
});

export const sessionMigrationReady = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:agent-sessions:migration-ready",
  tag: WS_METHODS.agentSessionsMigrationReady,
});

export const agentSessionImport = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:agent-sessions:import",
  tag: WS_METHODS.agentSessionsImport,
});

export const releaseNative = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:agent-sessions:release-native",
  tag: WS_METHODS.agentSessionsReleaseNative,
});

export const reclaimNative = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:agent-sessions:reclaim-native",
  tag: WS_METHODS.agentSessionsReclaimNative,
});
