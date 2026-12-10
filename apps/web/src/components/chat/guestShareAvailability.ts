import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

/** Guest sharing relies on cloud tunnels and is disabled in Ice Code. */
export const canShareWithGuestAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(false).pipe(Atom.withLabel(`guest-share:available:${environmentId}`)),
);
