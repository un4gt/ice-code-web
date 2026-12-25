import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";
import * as iceOperations from "./iceOperations.ts";
import type { WsRpcProtocolClient } from "./protocol.ts";

// Legacy state tests use an in-memory server with its own protocol. Keep the real permission guard.
export const useMockRpcMethods = Effect.fn("TestRpc.useMockRpcMethods")(function* (
  ...methods: ReadonlyArray<keyof WsRpcProtocolClient>
) {
  const supported = new Set<string>(methods);
  const mock = vi
    .spyOn(iceOperations, "isSupportedWsOperation")
    .mockImplementation((method) => supported.has(method));
  yield* Effect.addFinalizer(() => Effect.sync(() => mock.mockRestore()));
});
