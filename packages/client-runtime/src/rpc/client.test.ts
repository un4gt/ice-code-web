import {
  AuthFilesystemReadScope,
  clientRpcRequiredScopes,
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  type ServerConfig,
  type ServerLifecycleStreamEvent,
  type TerminalAttachInput,
  WS_METHODS,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { RpcClientError } from "effect/rpc";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as RpcSession from "../rpc/session.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import { subscribeTerminalBuffer, terminalOutputText } from "../state/terminal.ts";
import {
  ICE_SUPPORTED_WS_OPERATIONS,
  isSupportedDispatchCommand,
  isSupportedWsOperation,
  refreshVcsBranch,
  request,
  requestGuarded,
  RpcPermissionGuard,
  runStream,
  runStreamGuarded,
  subscribe,
  subscribeDynamicWithSession,
} from "./client.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const decodeNumber = Schema.decodeUnknownEffect(Schema.Number);

function session(client: WsRpcProtocolClient): RpcSession.RpcSession {
  return {
    client,
    initialConfig: Effect.never,
    subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    closed: Effect.never,
  };
}

const makeHarness = Effect.fn("TestEnvironmentRpc.makeHarness")(function* () {
  const state = yield* SubscriptionRef.make<SupervisorConnectionState>(AVAILABLE_CONNECTION_STATE);
  const activeSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
    Option.none(),
  );
  const prepared = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none());
  const retryCount = yield* Ref.make(0);
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state,
    session: activeSession,
    prepared,
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Ref.update(retryCount, (count) => count + 1),
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  return {
    activeSession,
    retryCount,
    supervisor,
  };
});

describe("environment RPC", () => {
  it.effect(
    "waits for the matching terminal snapshot on a replacement socket before accepting input or output",
    () =>
      Effect.gen(function* () {
        const { activeSession, supervisor } = yield* makeHarness();
        const target = { threadId: "thread", terminalId: "term-1" };
        const snapshot = {
          ...target,
          cwd: "/home/remote",
          worktreePath: null,
          status: "running",
          pid: 5,
          exitCode: null,
          exitSignal: null,
          label: "Shell",
          updatedAt: "2026-12-01T00:00:00.000Z",
        };
        const inputs: TerminalAttachInput[] = [];
        const connected = yield* Deferred.make<void>();
        const socket = (reconnected: boolean) =>
          session({
            [WS_METHODS.terminalAttach]: (input: TerminalAttachInput) => {
              inputs.push(input);
              return Stream.fromIterable([
                ...(reconnected
                  ? [
                      { type: "output", ...target, data: "before snapshot" },
                      {
                        type: "snapshot",
                        snapshot: { ...snapshot, threadId: "foreign", history: "wrong" },
                      },
                    ]
                  : []),
                {
                  type: "snapshot",
                  snapshot: { ...snapshot, history: reconnected ? "new" : "original" },
                },
              ]);
            },
          } as unknown as WsRpcProtocolClient);
        yield* SubscriptionRef.set(activeSession, Option.some(socket(false)));
        const result = yield* subscribeTerminalBuffer(
          { ...target, cwd: "/home/remote" },
          WS_METHODS.terminalAttach,
        ).pipe(
          Stream.tap((buffer) =>
            buffer.version > 0 ? Deferred.succeed(connected, undefined) : Effect.void,
          ),
          Stream.take(4),
          Stream.runCollect,
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.forkChild,
        );
        yield* Deferred.await(connected);
        yield* SubscriptionRef.set(activeSession, Option.some(socket(true)));
        const buffers = yield* Fiber.join(result);
        expect(inputs.map((input) => input.resume)).toEqual([undefined, true]);
        expect(
          buffers.map((buffer) => [buffer.version, terminalOutputText(buffer.output)]),
        ).toEqual([
          [0, ""],
          [1, "original"],
          [0, ""],
          [1, "new"],
        ]);
        expect(buffers[1]!.output.generation).not.toEqual(buffers[3]!.output.generation);
      }),
  );

  it.effect("rejects unsupported streaming commands without invoking the socket client", () =>
    Effect.gen(function* () {
      let called = false;
      const client = {
        [WS_METHODS.cloudInstallRelayClient]: () => {
          called = true;
          return Stream.empty;
        },
      } as unknown as WsRpcProtocolClient;
      const { activeSession, supervisor } = yield* makeHarness();

      yield* SubscriptionRef.set(activeSession, Option.some(session(client)));
      const exit = yield* runStream(WS_METHODS.cloudInstallRelayClient, {}).pipe(
        Stream.runCollect,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.exit,
      );

      expect(exit._tag).toBe("Failure");
      expect(called).toBe(false);
    }),
  );

  it.effect("switches durable subscriptions when the supervisor replaces the session", () =>
    Effect.gen(function* () {
      const subscriptions: string[] = [];
      const subscriptionChanges = yield* Queue.make<void>();
      const firstClient = {
        [WS_METHODS.subscribeTerminalMetadata]: () => {
          subscriptions.push("first");
          Queue.offerUnsafe(subscriptionChanges, undefined);
          return Stream.never;
        },
      } as unknown as WsRpcProtocolClient;
      const secondClient = {
        [WS_METHODS.subscribeTerminalMetadata]: () => {
          subscriptions.push("second");
          Queue.offerUnsafe(subscriptionChanges, undefined);
          return Stream.never;
        },
      } as unknown as WsRpcProtocolClient;
      const { activeSession, retryCount, supervisor } = yield* makeHarness();
      const awaitSubscriptions = Effect.fn("TestEnvironmentRpc.awaitSubscriptions")(function* (
        count: number,
      ) {
        for (;;) {
          if (subscriptions.length >= count) {
            return;
          }
          yield* Queue.take(subscriptionChanges);
        }
      });

      const subscriptionFiber = yield* subscribe(WS_METHODS.subscribeTerminalMetadata, {}).pipe(
        Stream.runDrain,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );
      yield* SubscriptionRef.set(activeSession, Option.some(session(firstClient)));
      yield* awaitSubscriptions(1);
      yield* SubscriptionRef.set(activeSession, Option.some(session(secondClient)));
      yield* awaitSubscriptions(2);
      yield* Fiber.interrupt(subscriptionFiber);

      expect(subscriptions).toEqual(["first", "second"]);
      expect(yield* Ref.get(retryCount)).toBe(0);
    }),
  );

  it.effect("keeps the producer session on an old value buffered across a session switch", () =>
    Effect.gen(function* () {
      const firstSubscribed = yield* Deferred.make<void>();
      const secondSubscribed = yield* Deferred.make<void>();
      const firstValueBlocked = yield* Deferred.make<void>();
      const releaseFirstValue = yield* Deferred.make<void>();
      const firstValue = { source: "first", index: 1 } as unknown as ServerLifecycleStreamEvent;
      const bufferedFirstValue = {
        source: "first",
        index: 2,
      } as unknown as ServerLifecycleStreamEvent;
      const secondValue = { source: "second", index: 1 } as unknown as ServerLifecycleStreamEvent;
      const firstClient = {
        [WS_METHODS.subscribeServerLifecycle]: () =>
          Stream.fromEffect(Deferred.succeed(firstSubscribed, undefined)).pipe(
            Stream.drain,
            Stream.concat(Stream.fromIterable([firstValue, bufferedFirstValue])),
            Stream.concat(Stream.never),
          ),
      } as unknown as WsRpcProtocolClient;
      const secondClient = {
        [WS_METHODS.subscribeServerLifecycle]: () =>
          Stream.fromEffect(Deferred.succeed(secondSubscribed, undefined)).pipe(
            Stream.drain,
            Stream.concat(Stream.make(secondValue)),
            Stream.concat(Stream.never),
          ),
      } as unknown as WsRpcProtocolClient;
      const firstSession = session(firstClient);
      const secondSession = session(secondClient);
      const { activeSession, supervisor } = yield* makeHarness();

      const resultFiber = yield* subscribeDynamicWithSession(
        WS_METHODS.subscribeServerLifecycle,
        () => Effect.succeed({}),
      ).pipe(
        Stream.mapEffect(([producerSession, value]) =>
          value === firstValue
            ? Deferred.succeed(firstValueBlocked, undefined).pipe(
                Effect.andThen(Deferred.await(releaseFirstValue)),
                Effect.as([producerSession, value] as const),
              )
            : Effect.succeed([producerSession, value] as const),
        ),
        Stream.take(3),
        Stream.runCollect,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );

      yield* SubscriptionRef.set(activeSession, Option.some(firstSession));
      yield* Deferred.await(firstSubscribed);
      yield* Deferred.await(firstValueBlocked);
      yield* SubscriptionRef.set(activeSession, Option.some(secondSession));
      yield* Deferred.await(secondSubscribed);
      yield* Deferred.succeed(releaseFirstValue, undefined);

      const result = yield* Fiber.join(resultFiber);
      expect(result).toEqual([
        [firstSession, firstValue],
        [firstSession, bufferedFirstValue],
        [secondSession, secondValue],
      ]);
    }),
  );

  it.effect("keeps durable subscriptions alive across a transport failure and new session", () =>
    Effect.gen(function* () {
      const subscriptions: string[] = [];
      const subscriptionChanges = yield* Queue.make<void>();
      const firstClient = {
        [WS_METHODS.subscribeTerminalMetadata]: () => {
          subscriptions.push("first");
          Queue.offerUnsafe(subscriptionChanges, undefined);
          return Stream.fail(
            new RpcClientError.RpcClientError({
              reason: new RpcClientError.RpcClientDefect({
                message: "socket closed",
                cause: new Error("socket closed"),
              }),
            }),
          );
        },
      } as unknown as WsRpcProtocolClient;
      const secondClient = {
        [WS_METHODS.subscribeTerminalMetadata]: () => {
          subscriptions.push("second");
          Queue.offerUnsafe(subscriptionChanges, undefined);
          return Stream.never;
        },
      } as unknown as WsRpcProtocolClient;
      const { activeSession, retryCount, supervisor } = yield* makeHarness();

      const subscriptionFiber = yield* subscribe(WS_METHODS.subscribeTerminalMetadata, {}).pipe(
        Stream.runDrain,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );
      yield* SubscriptionRef.set(activeSession, Option.some(session(firstClient)));
      while (subscriptions.length < 1) {
        yield* Queue.take(subscriptionChanges);
      }
      yield* SubscriptionRef.set(activeSession, Option.none());
      yield* SubscriptionRef.set(activeSession, Option.some(session(secondClient)));

      while (subscriptions.length < 2) {
        yield* Queue.take(subscriptionChanges);
      }
      // The pending same-session retry must not resubscribe the replaced session.
      yield* TestClock.adjust("1 minute");
      yield* Fiber.interrupt(subscriptionFiber);

      expect(subscriptions).toEqual(["first", "second"]);
      expect(yield* Ref.get(retryCount)).toBe(0);
    }),
  );

  // The session stays healthy (`closed` never resolves), as when one stream chunk fails to decode,
  // so the supervisor will not replace it and only resubscribing restores delivery.
  const resumesOnTheSameSession = Effect.fn("TestEnvironmentRpc.resumesOnTheSameSession")(
    function* (streamFailure: Stream.Stream<never, unknown>) {
      const resumedValue = { source: "resumed" } as unknown as ServerLifecycleStreamEvent;
      const firstSubscribed = yield* Deferred.make<void>();
      let subscriptions = 0;
      const client = {
        [WS_METHODS.subscribeServerLifecycle]: () => {
          subscriptions += 1;
          return subscriptions === 1
            ? Stream.fromEffect(Deferred.succeed(firstSubscribed, undefined)).pipe(
                Stream.drain,
                Stream.concat(streamFailure),
              )
            : Stream.make(resumedValue).pipe(Stream.concat(Stream.never));
        },
      } as unknown as WsRpcProtocolClient;
      const { activeSession, retryCount, supervisor } = yield* makeHarness();

      yield* SubscriptionRef.set(activeSession, Option.some(session(client)));
      const resultFiber = yield* subscribe(WS_METHODS.subscribeServerLifecycle, {}).pipe(
        Stream.runHead,
        Effect.timeoutOption("2 seconds"),
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );
      yield* Deferred.await(firstSubscribed);
      yield* TestClock.adjust("2 seconds");

      expect(
        yield* Fiber.join(resultFiber),
        "durable subscription stopped delivering after its stream ended on a healthy session",
      ).toEqual(Option.some(Option.some(resumedValue)));
      expect(subscriptions).toBe(2);
      expect(yield* Ref.get(retryCount)).toBe(0);
    },
  );

  it.effect("resubscribes on the same session after a transport failure", () =>
    resumesOnTheSameSession(
      Stream.fail(
        new RpcClientError.RpcClientError({
          reason: new RpcClientError.RpcClientDefect({
            message: "stream failed",
            cause: new Error("stream failed"),
          }),
        }),
      ),
    ),
  );

  it.effect("resubscribes on the same session after a stream chunk fails to decode", () =>
    // Mirrors RpcClient, which decodes each chunk with `Effect.orDie`.
    resumesOnTheSameSession(
      Stream.fromEffect(decodeNumber("not a number").pipe(Effect.orDie)).pipe(Stream.drain),
    ),
  );

  it.effect(
    "backs off a same-session stream that keeps failing to decode after its first value",
    () =>
      Effect.gen(function* () {
        // Like the shell stream: a valid value (metadata) arrives, then a chunk fails to decode.
        const value = { source: "metadata" } as unknown as ServerLifecycleStreamEvent;
        const decodeDefect = decodeNumber("not a number").pipe(Effect.orDie);
        const subscriptions = yield* Queue.unbounded<{
          readonly session: "first" | "second";
          readonly at: number;
        }>();
        let secondSubscriptions = 0;
        const failingClient = (name: "first" | "second") =>
          ({
            [WS_METHODS.subscribeServerLifecycle]: () =>
              Stream.unwrap(
                Effect.gen(function* () {
                  yield* Queue.offer(subscriptions, {
                    session: name,
                    at: yield* Clock.currentTimeMillis,
                  });
                  if (name === "second" && ++secondSubscriptions > 2) return Stream.never;
                  return Stream.make(value).pipe(
                    Stream.concat(Stream.fromEffect(decodeDefect).pipe(Stream.drain)),
                  );
                }),
              ),
          }) as unknown as WsRpcProtocolClient;
        const { activeSession, retryCount, supervisor } = yield* makeHarness();

        yield* SubscriptionRef.set(activeSession, Option.some(session(failingClient("first"))));
        const subscriptionFiber = yield* subscribe(
          WS_METHODS.subscribeServerLifecycle,
          {},
          {
            onExpectedFailure: () => Effect.void,
            retryExpectedFailureAfter: "250 millis",
          },
        ).pipe(
          Stream.runDrain,
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.forkChild,
        );

        const expectedFirstSessionDelays = [250, 500, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000];
        const firstSessionDelays: number[] = [];
        let previous = yield* Queue.take(subscriptions);
        for (const delay of expectedFirstSessionDelays) {
          yield* TestClock.adjust(delay);
          const next = yield* Queue.take(subscriptions);
          firstSessionDelays.push(next.at - previous.at);
          previous = next;
        }

        // A replacement session starts a fresh backoff.
        yield* SubscriptionRef.set(activeSession, Option.some(session(failingClient("second"))));
        const replaced = yield* Queue.take(subscriptions);
        yield* TestClock.adjust(250);
        const retried = yield* Queue.take(subscriptions);
        yield* Fiber.interrupt(subscriptionFiber);

        expect(
          firstSessionDelays,
          "same-session decode retries reset to the base delay after every first value",
        ).toEqual(expectedFirstSessionDelays);
        expect([replaced.session, retried.session]).toEqual(["second", "second"]);
        expect(retried.at - replaced.at).toBe(250);
        expect(yield* Ref.get(retryCount)).toBe(0);
      }),
  );

  it.effect("surfaces domain subscription failures without reconnecting", () =>
    Effect.gen(function* () {
      const domainError = new Error("terminal subscription rejected");
      const client = {
        [WS_METHODS.subscribeTerminalMetadata]: () => Stream.fail(domainError),
      } as unknown as WsRpcProtocolClient;
      const { activeSession, retryCount, supervisor } = yield* makeHarness();

      yield* SubscriptionRef.set(activeSession, Option.some(session(client)));
      const error = yield* subscribe(WS_METHODS.subscribeTerminalMetadata, {}).pipe(
        Stream.runDrain,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.flip,
      );

      expect(error).toBe(domainError);
      expect(yield* Ref.get(retryCount)).toBe(0);
    }),
  );

  it.effect("keeps handled domain failures dormant until a replacement session arrives", () =>
    Effect.gen(function* () {
      const domainError = new Error("terminal subscription rejected");
      const subscriptions: string[] = [];
      const subscriptionChanges = yield* Queue.make<void>();
      const observedFailures: Error[] = [];
      const failureObserved = yield* Deferred.make<void>();
      const firstClient = {
        [WS_METHODS.subscribeTerminalMetadata]: () => {
          subscriptions.push("first");
          Queue.offerUnsafe(subscriptionChanges, undefined);
          return Stream.fail(domainError);
        },
      } as unknown as WsRpcProtocolClient;
      const secondClient = {
        [WS_METHODS.subscribeTerminalMetadata]: () => {
          subscriptions.push("second");
          Queue.offerUnsafe(subscriptionChanges, undefined);
          return Stream.never;
        },
      } as unknown as WsRpcProtocolClient;
      const { activeSession, retryCount, supervisor } = yield* makeHarness();

      yield* SubscriptionRef.set(activeSession, Option.some(session(firstClient)));
      const subscriptionFiber = yield* subscribe(
        WS_METHODS.subscribeTerminalMetadata,
        {},
        {
          onExpectedFailure: (cause) =>
            Effect.sync(() => {
              observedFailures.push(Cause.squash(cause) as Error);
              Deferred.doneUnsafe(failureObserved, Effect.void);
            }),
        },
      ).pipe(
        Stream.runDrain,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );
      yield* Deferred.await(failureObserved);

      expect(subscriptions).toEqual(["first"]);
      expect(observedFailures).toEqual([domainError]);

      yield* SubscriptionRef.set(activeSession, Option.some(session(secondClient)));
      while (subscriptions.length < 2) {
        yield* Queue.take(subscriptionChanges);
      }
      yield* Fiber.interrupt(subscriptionFiber);

      expect(subscriptions).toEqual(["first", "second"]);
      expect(yield* Ref.get(retryCount)).toBe(0);
    }),
  );

  it.effect.each(["input", "stream"] as const)(
    "reports %s subscription defects and resubscribes on the next session",
    (where) =>
      Effect.gen(function* () {
        const defect = new Error("subscription invariant failed");
        let expectedFailureCount = 0;
        let inputs = 0;
        let streams = 0;
        const observedDefects: unknown[] = [];
        const defectObserved = yield* Deferred.make<void>();
        const resubscribed = yield* Deferred.make<void>();
        const firstClient = {
          [WS_METHODS.subscribeTerminalMetadata]: () => {
            streams += 1;
            return where === "stream" ? Stream.die(defect) : Stream.never;
          },
        } as unknown as WsRpcProtocolClient;
        const secondClient = {
          [WS_METHODS.subscribeTerminalMetadata]: () => {
            Deferred.doneUnsafe(resubscribed, Effect.void);
            return Stream.never;
          },
        } as unknown as WsRpcProtocolClient;
        const { activeSession, supervisor } = yield* makeHarness();

        yield* SubscriptionRef.set(activeSession, Option.some(session(firstClient)));
        const subscriptionFiber = yield* subscribeDynamicWithSession(
          WS_METHODS.subscribeTerminalMetadata,
          () =>
            Effect.suspend(() => {
              inputs += 1;
              return where === "input" && inputs === 1 ? Effect.die(defect) : Effect.succeed({});
            }),
          {
            onDefect: (cause) =>
              Effect.sync(() => {
                observedDefects.push(Cause.squash(cause));
                Deferred.doneUnsafe(defectObserved, Effect.void);
              }),
            onExpectedFailure: () =>
              Effect.sync(() => {
                expectedFailureCount += 1;
              }),
            retryExpectedFailureAfter: "250 millis",
          },
        ).pipe(
          Stream.runDrain,
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.forkChild,
        );
        yield* Deferred.await(defectObserved);

        expect(inputs).toBe(1);
        expect(streams).toBe(where === "input" ? 0 : 1);
        expect(expectedFailureCount).toBe(0);
        expect(observedDefects).toEqual([defect]);

        // Let the defect settle before the next session arrives, as it does on a real device.
        yield* TestClock.adjust("1 second");
        expect(subscriptionFiber.pollUnsafe()).toBeUndefined();
        yield* SubscriptionRef.set(activeSession, Option.some(session(secondClient)));
        yield* Deferred.await(resubscribed);
        yield* Fiber.interrupt(subscriptionFiber);

        expect(inputs).toBe(2);
      }),
  );
});

it.effect("refreshes a branch only when the host advertises branch status", () =>
  Effect.gen(function* () {
    const { activeSession, supervisor } = yield* makeHarness();
    const inputs: unknown[] = [];
    const client = {
      [WS_METHODS.vcsRefreshBranch]: (input: unknown) => {
        inputs.push(input);
        return Effect.void;
      },
    } as unknown as WsRpcProtocolClient;
    for (const supported of [false, true]) {
      yield* SubscriptionRef.set(
        activeSession,
        Option.some({
          ...session(client),
          initialConfig: Effect.succeed({
            environment: { capabilities: supported ? { vcsBranchStatus: true } : {} },
          } as ServerConfig),
        }),
      );
      yield* refreshVcsBranch({ cwd: "/repo" }).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      );
      expect(inputs).toEqual(supported ? [{ cwd: "/repo" }] : []);
    }
  }),
);

describe("Ice Code WS RPC allowlist", () => {
  it("exposes supported operations including read-only Git and diff queries", () => {
    for (const op of [
      WS_METHODS.assetsCreateUrl,
      WS_METHODS.serverGetUsageSummary,
      WS_METHODS.serverRefreshUsageRates,
      WS_METHODS.subscribeVcsBranch,
      WS_METHODS.subscribeVcsStatus,
      WS_METHODS.vcsListRefs,
      WS_METHODS.vcsRefreshBranch,
      WS_METHODS.vcsRefreshStatus,
      WS_METHODS.reviewGetBranchCommits,
      WS_METHODS.reviewGetDiffPreview,
      WS_METHODS.workspaceListDirectory,
      WS_METHODS.workspacePreviewFile,
      WS_METHODS.workspaceReferenceFiles,
      WS_METHODS.workspaceSaveFile,
      ORCHESTRATION_V2_WS_METHODS.exportCodexCopy,
      ORCHESTRATION_V2_WS_METHODS.getTurnDiff,
      ORCHESTRATION_V2_WS_METHODS.getFullThreadDiff,
      ORCHESTRATION_V2_WS_METHODS.getTurnItem,
      ORCHESTRATION_V2_WS_METHODS.getThreadFamily,
      ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads,
      ORCHESTRATION_V2_WS_METHODS.searchThreads,
      ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot,
    ]) {
      expect(isSupportedWsOperation(op)).toBe(true);
      expect(ICE_SUPPORTED_WS_OPERATIONS.has(op)).toBe(true);
    }
    expect(isSupportedWsOperation(WS_METHODS.reviewGetDiffFileContents)).toBe(false);
    for (const cmd of [
      "thread.archive",
      "thread.unarchive",
      "thread.delete",
      "thread.runtime-mode.set",
      "thread.interaction-mode.set",
      "thread.pin",
      "thread.unpin",
      "thread.pin.reorder",
      "thread.active.reorder",
      "thread.settle",
      "thread.unsettle",
      "thread.snooze",
      "thread.unsnooze",
      "thread.mark-unread",
      "thread.visit",
    ]) {
      expect(isSupportedDispatchCommand(cmd)).toBe(true);
    }
    expect(isSupportedDispatchCommand("thread.auto-settle.set")).toBe(false);
  });

  it.effect("blocks legacy project and peer RPCs and unguarded Ice saves before dispatch", () =>
    Effect.gen(function* () {
      const { activeSession, supervisor } = yield* makeHarness();
      const calls: string[] = [];
      const client = new Proxy({} as WsRpcProtocolClient, {
        get: (_, method) => {
          calls.push(String(method));
          throw new Error(`Unexpected socket call: ${String(method)}`);
        },
      });
      yield* SubscriptionRef.set(activeSession, Option.some(session(client)));
      const provide = Effect.provideService(
        EnvironmentSupervisor.EnvironmentSupervisor,
        supervisor,
      );
      const path = { cwd: "/repo", relativePath: "foo" };
      const peer = { environmentId: EnvironmentId.make("peer") };
      const thread = { ...peer, threadId: ThreadId.make("thread") };
      const failures = yield* Effect.all([
        request(WS_METHODS.projectsReadFile, path).pipe(Effect.flip),
        requestGuarded(WS_METHODS.projectsWriteFile, { ...path, contents: "new" }).pipe(
          Effect.flip,
        ),
        request(WS_METHODS.filesystemGetMetadata, { paths: ["/repo/foo"] }).pipe(Effect.flip),
        request(WS_METHODS.projectsEnsureScratch, {}).pipe(Effect.flip),
        request(WS_METHODS.peerLinksList, {}).pipe(Effect.flip),
        request(WS_METHODS.peerLinksThreadHistoryPage, { ...thread, cursor: "page" }).pipe(
          Effect.flip,
        ),
        requestGuarded(WS_METHODS.peerLinksLink, {
          url: "https://box.example.test",
          pairingCode: "test-code",
          access: "auto",
        }).pipe(Effect.flip),
        requestGuarded(WS_METHODS.peerLinksUnlink, peer).pipe(Effect.flip),
        requestGuarded(WS_METHODS.scheduledTasksDelete, { id: ScheduledTaskId.make("task") }).pipe(
          Effect.flip,
        ),
        runStreamGuarded(WS_METHODS.gitRunStackedAction, {
          actionId: "test-action",
          cwd: "/repo",
          action: "commit",
        }).pipe(Stream.runDrain, Effect.flip),
      ]).pipe(provide);
      for (const failure of failures) {
        expect(failure).toMatchObject({
          _tag: "EnvironmentRpcUnavailableError",
          environmentId: TARGET.environmentId,
        });
      }
      const events = yield* subscribe(WS_METHODS.peerLinksSubscribeThread, thread).pipe(
        Stream.runCollect,
        provide,
      );
      expect(events).toEqual([]);
      const save = yield* requestGuarded(WS_METHODS.workspaceSaveFile, {
        projectId: ProjectId.make("project"),
        path: "foo",
        expectedRevision: "r1",
        text: "new",
      }).pipe(provide, Effect.flip);
      expect(save).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
        requiredPermission: AuthFilesystemReadScope,
      });
      expect(calls).toEqual([]);
    }),
  );

  it.effect("checks the current session and Ice run UUID before exporting a Codex copy", () =>
    Effect.gen(function* () {
      const { activeSession, supervisor } = yield* makeHarness();
      const method = ORCHESTRATION_V2_WS_METHODS.exportCodexCopy;
      const received: unknown[] = [];
      const client = {
        [method]: (input: unknown) => {
          received.push(input);
          return Effect.succeed({ nativeId: "c7e3de2e-dd39-4c91-b661-46ba0b8ecf65", cwd: "/repo" });
        },
      } as unknown as WsRpcProtocolClient;
      const connect = (threadExport: boolean) =>
        SubscriptionRef.set(
          activeSession,
          Option.some({
            ...session(client),
            initialConfig: Effect.succeed({
              environment: { capabilities: { threadExport } },
            } as ServerConfig),
          }),
        );
      const threadId = ThreadId.make("source");
      const runId = RunId.make("e3fee765-fb14-4148-8622-0e7d0cddac4c");
      const send = (expectedLastRunId: RunId) =>
        requestGuarded(method, { threadId, expectedLastRunId }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(RpcPermissionGuard, {
            authorize: (id, tag, input) => {
              expect(id).toBe(TARGET.environmentId);
              expect(clientRpcRequiredScopes(tag, input)).toEqual([
                "orchestration:operate",
                "orchestration:read",
              ]);
              return Effect.void;
            },
          }),
        );
      yield* connect(false);
      expect(yield* send(runId).pipe(Effect.flip)).toMatchObject({
        _tag: "EnvironmentRpcUnavailableError",
      });
      yield* connect(true);
      expect(yield* send(RunId.make("native-turn")).pipe(Effect.flip)).toMatchObject({
        _tag: "EnvironmentRpcUnavailableError",
      });
      expect(received).toEqual([]);
      yield* send(runId);
      expect(received).toEqual([{ threadId, expectedLastRunId: runId }]);
    }),
  );

  it.effect(
    "requires scoped Ice session commands and never accepts migrations through the socket",
    () =>
      Effect.gen(function* () {
        const { activeSession, supervisor } = yield* makeHarness();
        const calls: unknown[] = [];
        const methods = [
          WS_METHODS.agentSessionsScan,
          WS_METHODS.agentSessionsImport,
          WS_METHODS.agentSessionsPrepareMigration,
          WS_METHODS.agentSessionsPreflightMigration,
          WS_METHODS.agentSessionsMigrationReady,
          WS_METHODS.agentSessionsReleaseNative,
          WS_METHODS.agentSessionsReclaimNative,
        ] as const;
        const client = Object.fromEntries(
          methods.map((tag) => [
            tag,
            (input: unknown) => {
              calls.push([tag, input]);
              return Effect.succeed({});
            },
          ]),
        ) as unknown as WsRpcProtocolClient;
        const connect = (
          agentSessions: boolean,
          agentSessionMigrationPreflight = false,
          nativeSessionHandoff = false,
        ) =>
          SubscriptionRef.set(
            activeSession,
            Option.some({
              ...session(client),
              initialConfig: Effect.succeed({
                environment: {
                  capabilities: {
                    agentSessions,
                    agentSessionMigrationPreflight,
                    nativeSessionHandoff,
                  },
                },
              } as ServerConfig),
            }),
          );
        const send = (tag: (typeof methods)[number], input: unknown) =>
          requestGuarded(tag, input as never).pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
          );
        expect(isSupportedWsOperation("agentSessions.acceptMigration")).toBe(false);
        const projectId = ProjectId.make("demo");
        const probe = {
          environmentId: TARGET.environmentId,
          threadId: "source",
          lastRunId: "e3fee765-fb14-4148-8622-0e7d0cddac4c",
          model: { instanceId: "claude", model: "sonnet" },
          driver: "claude",
        };
        const other = { ...probe, environmentId: "other" };
        yield* connect(true);
        expect(
          yield* send(methods[3], { projectId, probe: other }).pipe(Effect.flip),
        ).toMatchObject({ _tag: "EnvironmentRpcUnavailableError" });
        for (const [tag, input, legacy] of [
          [methods[0], { projectId }, {}],
          [
            methods[1],
            { projectId, candidateId: "opaque" },
            { projectId, expectedWorkspaceRoot: "/folder" },
          ],
          [
            methods[2],
            { threadId: "source", expectedLastRunId: probe.lastRunId, includeMetadata: true },
            { threadId: "source", expectedLastRunId: "native", includeMetadata: true },
          ],
          [methods[3], { projectId, probe: other }, { projectId, probe }],
          [methods[4], { probe }, { probe: other }],
          [
            methods[5],
            { threadId: "source", expectedLastRunId: probe.lastRunId },
            { threadId: "source", expectedLastRunId: "bad" },
          ],
          [
            methods[6],
            { threadId: "source", handoffId: probe.lastRunId },
            { threadId: "source", handoffId: "bad" },
          ],
        ] as const) {
          const native = tag === methods[5] || tag === methods[6];
          yield* connect(native);
          expect(yield* send(tag, input).pipe(Effect.flip)).toMatchObject({
            _tag: "EnvironmentRpcUnavailableError",
          });
          yield* connect(!native, tag === methods[3], native);
          expect(yield* send(tag, legacy).pipe(Effect.flip)).toMatchObject({
            _tag: "EnvironmentRpcUnavailableError",
          });
          yield* send(tag, input);
          expect(calls.splice(0)).toEqual([[tag, input]]);
        }
      }),
  );

  it.effect("allows supported assets.createUrl resources and blocks unsupported ones", () =>
    Effect.gen(function* () {
      const { activeSession, supervisor } = yield* makeHarness();
      const received: unknown[] = [];
      const client = {
        [WS_METHODS.assetsCreateUrl]: (input: unknown) => {
          received.push(input);
          return Effect.succeed({ relativeUrl: "/api/assets/tok/a.png", expiresAt: 1 });
        },
      } as unknown as WsRpcProtocolClient;
      yield* SubscriptionRef.set(activeSession, Option.some(session(client)));

      const ok = yield* request(WS_METHODS.assetsCreateUrl, {
        resource: { _tag: "attachment", attachmentId: "att-1" },
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
      expect(ok.relativeUrl).toBe("/api/assets/tok/a.png");

      const blocked = yield* request(WS_METHODS.assetsCreateUrl, {
        resource: { _tag: "native-app-icon", app: { _tag: "app-path", path: "/app" } },
      }).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.exit,
      );
      expect(blocked._tag).toBe("Failure");
      expect(received).toHaveLength(1);
    }),
  );

  it.effect(
    "requires current capabilities and scoped authorization for run forks and worktree launches",
    () =>
      Effect.gen(function* () {
        const { activeSession, supervisor } = yield* makeHarness();
        const calls: unknown[] = [];
        const dispatch = (input: unknown) => {
          calls.push(input);
          return Effect.succeed({ sequence: 1 });
        };
        const client = {
          [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: dispatch,
          [ORCHESTRATION_V2_WS_METHODS.launchThread]: dispatch,
        } as unknown as WsRpcProtocolClient;
        const connect = (capabilities: ServerConfig["environment"]["capabilities"]) =>
          SubscriptionRef.set(
            activeSession,
            Option.some({
              ...session(client),
              initialConfig: Effect.succeed({ environment: { capabilities } } as ServerConfig),
            }),
          );
        const fork = {
          type: "thread.fork",
          targetThreadId: "b1c26f52-1cbe-497e-89f7-97d8038c1de0",
          sourcePoint: { type: "run", runId: "467cfd07-678a-478d-a3d7-e74801105ec4" },
        };
        const workspaceStrategy = { type: "worktree", baseRef: "HEAD" };
        const sideChat = { ...fork, sideChat: true, sourcePoint: { type: "latest_stable" } };
        const isolated = { ...fork, workspaceStrategy };
        const edit = { ...fork, sourcePoint: { ...fork.sourcePoint, type: "before_run" } };
        const rollback = {
          type: "thread.rollback",
          threadId: "source",
          commandId: "rollback",
          beforeRunId: fork.sourcePoint.runId,
          expectedLastRunId: fork.sourcePoint.runId,
        };
        const check = { ...rollback, type: "thread.rollback.check" };
        const send = (input: unknown) =>
          request(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, input as never).pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          );
        const launch = request(ORCHESTRATION_V2_WS_METHODS.launchThread, {
          workspaceStrategy,
        } as never).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        );
        const scopes: (readonly string[])[] = [];
        const authorize = Effect.provideService(RpcPermissionGuard, {
          authorize: (_id, method, input) => {
            scopes.push(clientRpcRequiredScopes(method, input));
            return Effect.void;
          },
        });
        yield* connect({ repositoryIdentity: true, threadFork: true, worktreeLaunch: true });
        expect(
          yield* send({
            type: "thread.auto-settle.set",
            commandId: "disable-auto-settle",
            threadId: "source",
            enabled: false,
          }).pipe(authorize, Effect.flip),
        ).toMatchObject({ _tag: "EnvironmentRpcUnavailableError" });
        expect(calls).toEqual([]);
        expect(yield* send(fork).pipe(Effect.flip)).toMatchObject({
          _tag: "EnvironmentAuthorizationError",
        });
        yield* send(fork).pipe(authorize);
        yield* send(isolated).pipe(authorize);
        yield* launch.pipe(authorize);
        expect(yield* send(edit).pipe(authorize, Effect.flip)).toMatchObject({
          _tag: "EnvironmentRpcUnavailableError",
        });
        yield* connect({ repositoryIdentity: true, editFromHere: true, worktreeLaunch: true });
        expect(yield* send(edit).pipe(authorize, Effect.flip)).toMatchObject({
          _tag: "EnvironmentRpcUnavailableError",
        });
        yield* connect({
          repositoryIdentity: true,
          threadFork: true,
          editFromHere: true,
          worktreeLaunch: true,
        });
        yield* send(edit).pipe(authorize);
        yield* send({ ...edit, workspaceStrategy }).pipe(authorize);
        expect(yield* send(rollback).pipe(authorize, Effect.flip)).toMatchObject({
          _tag: "EnvironmentRpcUnavailableError",
        });
        expect(yield* send(check).pipe(authorize, Effect.flip)).toMatchObject({
          _tag: "EnvironmentRpcUnavailableError",
        });
        yield* connect({
          repositoryIdentity: true,
          conversationRollback: true,
          threadFork: true,
          editFromHere: true,
          worktreeLaunch: true,
        });
        yield* send(check).pipe(authorize);
        yield* send(rollback).pipe(authorize);
        for (const malformed of [
          { ...rollback, expectedLastRunId: undefined },
          { ...rollback, beforeRunId: "not-a-run" },
          { ...rollback, restoreFiles: true },
          { ...edit, sideChat: true },
          { ...edit, sourcePoint: { type: "before_run", runId: "invalid" } },
          { ...fork, targetThreadId: "bad" },
          { ...fork, sourcePoint: { type: "run", runId: "provider-id" } },
          { ...sideChat, workspaceStrategy },
          { ...fork, workspaceStrategy: { type: "root" } },
          { ...fork, workspaceStrategy: { ...workspaceStrategy, repositories: [] } },
        ]) {
          expect(yield* send(malformed).pipe(authorize, Effect.flip)).toMatchObject({
            _tag: "EnvironmentRpcUnavailableError",
          });
        }
        yield* connect({ repositoryIdentity: true, threadFork: true, editFromHere: true });
        expect(
          yield* send({ ...edit, workspaceStrategy }).pipe(authorize, Effect.flip),
        ).toMatchObject({ _tag: "EnvironmentRpcUnavailableError" });
        expect(yield* send(isolated).pipe(authorize, Effect.flip)).toMatchObject({
          _tag: "EnvironmentRpcUnavailableError",
        });
        yield* connect({ repositoryIdentity: true });
        expect(yield* send(fork).pipe(authorize, Effect.flip)).toMatchObject({
          _tag: "EnvironmentRpcUnavailableError",
        });
        expect(yield* launch.pipe(authorize, Effect.flip)).toMatchObject({
          _tag: "EnvironmentRpcUnavailableError",
        });
        yield* send(sideChat);
        expect(scopes).toEqual([
          ["orchestration:operate"],
          ["orchestration:operate", "source-control:write"],
          ["orchestration:operate", "source-control:write"],
          ["orchestration:operate"],
          ["orchestration:operate", "source-control:write"],
          ["orchestration:operate"],
          ["orchestration:operate"],
        ]);
        expect(calls).toEqual([
          fork,
          isolated,
          { workspaceStrategy },
          edit,
          { ...edit, workspaceStrategy },
          check,
          rollback,
          sideChat,
        ]);
      }),
  );

  it.effect(
    "allows non-empty thread.delete and project.delete while blocking worktree launch",
    () =>
      Effect.gen(function* () {
        const { activeSession, supervisor } = yield* makeHarness();
        const dispatched: unknown[] = [];
        const mutated: unknown[] = [];
        const launched: unknown[] = [];
        const client = {
          [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (input: unknown) => {
            dispatched.push(input);
            return Effect.succeed({ sequence: 1 });
          },
          [WS_METHODS.projectsMutate]: (input: unknown) => {
            mutated.push(input);
            return Effect.succeed({});
          },
          [ORCHESTRATION_V2_WS_METHODS.launchThread]: (input: unknown) => {
            launched.push(input);
            return Effect.succeed({ sequence: 2 });
          },
        } as unknown as WsRpcProtocolClient;
        yield* SubscriptionRef.set(
          activeSession,
          Option.some({
            ...session(client),
            initialConfig: Effect.succeed({ environment: { capabilities: {} } } as ServerConfig),
          }),
        );

        yield* request(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
          type: "thread.delete",
          commandId: "cmd-1",
          threadId: "thread-1",
        } as never).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        );
        expect(dispatched).toHaveLength(1);

        yield* request(WS_METHODS.projectsMutate, {
          type: "project.delete",
          commandId: "cmd-2",
          projectId: "proj-1",
          force: true,
        } as never).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        );
        expect(mutated).toHaveLength(1);

        const blockedLaunch = yield* request(ORCHESTRATION_V2_WS_METHODS.launchThread, {
          workspaceStrategy: { type: "worktree", baseRef: "main" },
        } as never).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.exit,
        );
        expect(blockedLaunch._tag).toBe("Failure");
        expect(launched).toHaveLength(0);
      }),
  );
});
