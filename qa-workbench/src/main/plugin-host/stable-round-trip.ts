import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

// Preflight a format conversion on copies, never a user edit. Inspect the
// original JSON before any version-specific reader can strip stable metadata.
const storedState = z.object({
  automationCollections: z.array(z.record(z.string(), z.unknown())),
});

function stableCollections(input: unknown) {
  return storedState
    .parse(input)
    .automationCollections.filter((entry) => Object.hasOwn(entry, "stable"));
}

export function assertStableRoundTrip(original: unknown, roundTrip: unknown) {
  if (
    !isDeepStrictEqual(
      stableCollections(original),
      stableCollections(roundTrip),
    )
  )
    throw new Error("稳定修订或来源与原数据不一致，不能覆盖原数据");
}
