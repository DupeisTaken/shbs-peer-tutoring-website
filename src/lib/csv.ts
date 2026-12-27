const CSV_DECIMAL_BRAND = Symbol("CsvDecimal");

/** Branded exact finite decimal quantity (e.g. `"-0.25"`, `"0.083333333333334"`).
 * Allows exact decimal strings to remain unprefixed numeric CSV cells without
 * relaxing OWASP formula neutralization on untrusted string cells. */
export interface CsvDecimal {
  readonly [CSV_DECIMAL_BRAND]: string;
}

export type CsvCell = string | number | CsvDecimal | null;

const STRICT_FINITE_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;

/** Mark a validated exact finite decimal string as a numeric CSV cell. Any
 * non-numeric string falls back to a regular sanitized string cell. */
export function csvDecimal(value: string | null | undefined): CsvCell {
  if (value == null) return null;
  if (STRICT_FINITE_DECIMAL_RE.test(value)) {
    return Object.freeze({ [CSV_DECIMAL_BRAND]: value });
  }
  return value;
}

function readCsvDecimal(cell: CsvCell): string | null {
  if (
    typeof cell !== "object" ||
    cell === null ||
    !Object.hasOwn(cell, CSV_DECIMAL_BRAND)
  ) {
    return null;
  }
  const value = cell[CSV_DECIMAL_BRAND];
  return typeof value === "string" && STRICT_FINITE_DECIMAL_RE.test(value)
    ? value
    : null;
}

/** Export user-supplied text as spreadsheet text, never an executable formula.
 * CSV quoting alone does not neutralize a formula. Prefix risky strings before quoting,
 * including whitespace/control-prefixed and full-width formula markers. Numeric values
 * remain numeric; callers should pass quantities as numbers or `csvDecimal(...)`, not
 * raw formatted strings. This protects the initial export; later spreadsheet edits/re-saves
 * are outside our control. See https://owasp.org/www-community/attacks/CSV_Injection.
 */
export function toCsv(rows: readonly (readonly CsvCell[])[]): string {
  const controlPrefix = (text: string) => {
    if (!text.length) return false;
    const code = text.charCodeAt(0);
    return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
  };
  return rows
    .map((row) =>
      row
        .map((cell) => {
          const decimalText = readCsvDecimal(cell);
          if (decimalText !== null) {
            return decimalText;
          }
          const value =
            typeof cell === "string"
              ? cell
              : typeof cell === "number"
                ? String(cell)
                : "";
          // Strip invisible Unicode format/zero-width/bidi characters (\p{Cf}) and
          // whitespace when inspecting for formula leaders or hidden control bytes.
          const afterFormat = value.replace(/^\p{Cf}+/u, "");
          const prefix = afterFormat.replace(/^[\s\p{Cf}]+/u, "");
          const unsafeText =
            typeof cell === "string" &&
            (/^[=+\-@＝＋－＠]/u.test(prefix) ||
              controlPrefix(value) ||
              controlPrefix(afterFormat) ||
              controlPrefix(prefix));
          const text = unsafeText ? `'${value}` : value;
          return unsafeText || /[",\n\r]/u.test(text)
            ? `"${text.replaceAll('"', '""')}"`
            : text;
        })
        .join(","),
    )
    .join("\r\n");
}
