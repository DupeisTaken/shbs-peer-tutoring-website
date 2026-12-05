"use client";

import { useEffect } from "react";

function sanitizeDigest(digest: unknown): string | null {
  if (typeof digest !== "string") return null;
  const trimmed = digest.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, 64);
}

/** Standalone root-layout safety net; renders without relying on providers, router context, or stylesheets. */
export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const digest = sanitizeDigest(error?.digest);

  useEffect(() => {
    if (digest) {
      console.error("[GlobalError]", { digest });
    }
  }, [digest]);

  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          minHeight: "100vh",
          display: "grid",
          placeItems: "center",
          background: "#f8fafc",
          color: "#0f172a",
          fontFamily: "system-ui, -apple-system, sans-serif",
          padding: "24px",
        }}
      >
        <main
          style={{
            maxWidth: "440px",
            width: "100%",
            background: "#ffffff",
            border: "1px solid #e2e8f0",
            borderRadius: "12px",
            padding: "24px",
          }}
        >
          <div role="alert">
            <h1
              style={{ margin: "0 0 8px", fontSize: "20px", fontWeight: 700 }}
            >
              Something Went Wrong
            </h1>
            <p
              style={{
                margin: "0 0 12px",
                fontSize: "14px",
                color: "#475569",
              }}
            >
              We could not load this page. Try again or return to the home page.
            </p>
            {digest && (
              <p
                style={{
                  margin: "0 0 16px",
                  fontSize: "12px",
                  fontFamily: "ui-monospace, SFMono-Regular, monospace",
                  color: "#64748b",
                }}
              >
                {digest}
              </p>
            )}
          </div>
          <div
            style={{
              display: "flex",
              gap: "10px",
              flexWrap: "wrap",
              marginTop: "16px",
            }}
          >
            <button
              type="button"
              onClick={() => reset()}
              style={{
                minHeight: "44px",
                padding: "8px 16px",
                borderRadius: "6px",
                border: "none",
                background: "#4338ca",
                color: "#ffffff",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Try again
            </button>
            {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- root error boundary must not depend on Next router context */}
            <a
              href="/"
              style={{
                minHeight: "44px",
                padding: "8px 16px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: "#334155",
                fontWeight: 600,
                textDecoration: "none",
                display: "inline-flex",
                alignItems: "center",
              }}
            >
              Home
            </a>
          </div>
        </main>
      </body>
    </html>
  );
}
