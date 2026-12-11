import type { ReactNode } from "react";
import { auth } from "~/server/auth";
import { sessionIdentity } from "~/lib/session-identity";
import { TRPCReactProvider } from "~/trpc/react";

/**
 * Server Component wrapper that mounts `TRPCReactProvider` only on interactive
 * and authenticated routes rather than in `RootLayout`, keeping `@trpc`,
 * `@tanstack/react-query`, `superjson`, and `SessionViewProvider` completely
 * out of pure public SSR routes (`/`, `/about`, `/privacy`, `/p/[slug]`, `/help`, `/signin`).
 */
export async function TRPCLayoutBoundary({
  children,
  identity,
}: {
  children: ReactNode;
  /** Optional pre-resolved session identity to avoid an extra `auth()` call. */
  identity?: string;
}) {
  const resolvedIdentity = identity ?? sessionIdentity(await auth());
  return (
    <TRPCReactProvider identity={resolvedIdentity}>
      {children}
    </TRPCReactProvider>
  );
}
