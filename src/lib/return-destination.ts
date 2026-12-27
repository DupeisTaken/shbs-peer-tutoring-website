/** Only local page destinations may survive authentication or enter email actions.
 * Auth.js supplies absolute callback URLs, accepted only against the configured origin.
 * Reject ambiguous separators/control characters before URL normalization. */
export function returnDestination(value: unknown, origin?: string): string {
  if (
    typeof value !== "string" ||
    !value ||
    /[\\\s\u0000-\u001f\u007f-\u009f]/.test(value) ||
    /%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(value)
  )
    return "/";
  // Reject encoded path separators in the path portion only so query params
  // containing encoded slashes (e.g. `?search=A%2FB`, `?returnTo=%2Fmy-account`)
  // survive deep-link redirects intact.
  const pathPart = value.split(/[?#]/, 1)[0] ?? "";
  if (/%(?:2f|5c)/i.test(pathPart)) return "/";
  try {
    const base = new URL(origin ?? "https://internal.invalid");
    if (
      (base.protocol !== "http:" && base.protocol !== "https:") ||
      base.origin === "null"
    )
      return "/";
    if (!value.startsWith("/") && !origin) return "/";
    if (value.startsWith("//")) return "/";
    const url = new URL(value, base);
    if (url.origin !== base.origin || url.username || url.password) return "/";
    // Dot-segment normalization can turn a local path into //host. Returning that
    // string would let the redirect consumer reinterpret it as an external URL.
    if (
      !url.pathname.startsWith("/") ||
      url.pathname.startsWith("//") ||
      /%(?:2f|5c)/i.test(url.pathname)
    )
      return "/";
    // Decode before checking blocked prefixes so percent-encoded variants like
    // `/%61pi/auth/signout` and malformed encodings fail closed to `/`.
    const decodedPathname = decodeURIComponent(url.pathname);
    if (
      !decodedPathname.startsWith("/") ||
      decodedPathname.startsWith("//") ||
      /[\\\u0000-\u001f\u007f-\u009f]/.test(decodedPathname) ||
      /^\/(?:api|login|signin|signout|logout)(?:\/|$)/i.test(decodedPathname)
    )
      return "/";
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return "/";
  }
}
