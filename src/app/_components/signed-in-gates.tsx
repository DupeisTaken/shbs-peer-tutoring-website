"use client";

import dynamic from "next/dynamic";
import { OptionalChunkBoundary } from "./optional-chunk-boundary";

const DynamicSignedInGates = dynamic(
  () => import("./signed-in-gates-inner").then((m) => m.SignedInGatesInner),
  { ssr: false },
);

/** Coordinates global signed-in gates so policy review and required profile
 * completion never open competing top-level dialogs simultaneously.
 * Dynamically code-split so anonymous/initial routes never download `zod`,
 * `react-markdown`, `AcademicPanel`, or gate dialogs. */
export function SignedInGates({ identity }: { identity?: string }) {
  return (
    <OptionalChunkBoundary>
      <DynamicSignedInGates identity={identity} />
    </OptionalChunkBoundary>
  );
}
