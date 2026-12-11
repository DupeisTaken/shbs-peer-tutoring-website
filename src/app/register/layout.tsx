import type { ReactNode } from "react";
import { TRPCLayoutBoundary } from "~/app/_components/trpc-layout-boundary";

export default function Layout({ children }: { children: ReactNode }) {
  return <TRPCLayoutBoundary>{children}</TRPCLayoutBoundary>;
}
