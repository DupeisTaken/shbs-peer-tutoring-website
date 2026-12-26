"use client";

import { usePathname } from "next/navigation";

/** Reads the active Next.js pathname, returning `null` in isolated unit tests outside an App Router context. */
export function useOptionalPathname(): string | null {
  try {
    return usePathname();
  } catch {
    return null;
  }
}
