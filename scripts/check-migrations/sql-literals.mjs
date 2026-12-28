import { DOLLAR_TAG_RE, IDENT_CONT_RE } from "./identifiers.mjs";

/**
 * Decode a PostgreSQL `E'...'` escape string body (between opening `E'` and closing `'`).
 * @param {string} body
 * @returns {string}
 */
export function decodeEscapeStringBody(body) {
  let out = "";
  let i = 0;
  while (i < body.length) {
    const ch = body[i];
    if (ch === "'" && body[i + 1] === "'") {
      out += "'";
      i += 2;
      continue;
    }
    if (ch === "\\" && i + 1 < body.length) {
      const next = body[i + 1];
      if (next === "b") {
        out += "\b";
        i += 2;
      } else if (next === "f") {
        out += "\f";
        i += 2;
      } else if (next === "n") {
        out += "\n";
        i += 2;
      } else if (next === "r") {
        out += "\r";
        i += 2;
      } else if (next === "t") {
        out += "\t";
        i += 2;
      } else if (next === "x") {
        const hex = /^[0-9A-Fa-f]{1,2}/.exec(body.slice(i + 2));
        if (hex) {
          out += String.fromCharCode(parseInt(hex[0], 16));
          i += 2 + hex[0].length;
        } else {
          out += next;
          i += 2;
        }
      } else if (next === "u") {
        const hex = /^[0-9A-Fa-f]{4}/.exec(body.slice(i + 2));
        if (hex) {
          out += String.fromCharCode(parseInt(hex[0], 16));
          i += 6;
        } else {
          out += next;
          i += 2;
        }
      } else if (next === "U") {
        const hex = /^[0-9A-Fa-f]{8}/.exec(body.slice(i + 2));
        if (hex) {
          const cp = parseInt(hex[0], 16);
          out += cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
          i += 10;
        } else {
          out += next;
          i += 2;
        }
      } else if (next >= "0" && next <= "7") {
        const oct = /^[0-7]{1,3}/.exec(body.slice(i + 1));
        if (oct) {
          out += String.fromCharCode(parseInt(oct[0], 8) & 0xff);
          i += 1 + oct[0].length;
        } else {
          out += next;
          i += 2;
        }
      } else {
        out += next;
        i += 2;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Decode a PostgreSQL Unicode escape body (`U&"..."` or `U&'...'`) using the
 * given delimiter quote char (`"` or `'`) and escape character (default `\`).
 * Malformed escapes fail closed by preserving the escape char verbatim.
 *
 * @param {string} body
 * @param {'"' | "'"} quoteChar
 * @param {string} escapeChar
 * @returns {string}
 */
export function decodePgUnicodeBody(body, quoteChar, escapeChar) {
  let out = "";
  let i = 0;
  while (i < body.length) {
    const ch = body[i];
    if (ch === quoteChar && body[i + 1] === quoteChar) {
      out += quoteChar;
      i += 2;
      continue;
    }
    if (ch === escapeChar) {
      if (i + 1 < body.length && body[i + 1] === escapeChar) {
        out += escapeChar;
        i += 2;
        continue;
      }
      if (i + 1 < body.length && body[i + 1] === "+") {
        const hex6 = /^[0-9A-Fa-f]{6}/.exec(body.slice(i + 2));
        if (hex6) {
          const cp = parseInt(hex6[0], 16);
          if (cp <= 0x10ffff) {
            out += String.fromCodePoint(cp);
          }
          i += 8;
          continue;
        }
      } else {
        const hex4 = /^[0-9A-Fa-f]{4}/.exec(body.slice(i + 1));
        if (hex4) {
          out += String.fromCharCode(parseInt(hex4[0], 16));
          i += 5;
          continue;
        }
      }
      out += ch;
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Consume an optional trailing `UESCAPE '<char>'` clause starting at `pos`.
 * Only advances `pos` / updates `lineDelta` / `newlines` when a `UESCAPE '...'`
 * clause is actually present.
 *
 * @param {string} sql
 * @param {number} pos
 * @returns {{ escapeChar: string, endPos: number, lineDelta: number, newlines: string }}
 */
export function consumeOptionalUescape(sql, pos) {
  const len = sql.length;
  let k = pos;
  let lineDelta = 0;
  let newlines = "";
  while (k < len && /\s/.test(sql[k])) {
    if (sql[k] === "\n") {
      lineDelta += 1;
      newlines += "\n";
    }
    k += 1;
  }
  if (
    !/^UESCAPE\b/i.test(sql.slice(k)) ||
    (k + 7 < len && IDENT_CONT_RE.test(sql[k + 7]))
  ) {
    return { escapeChar: "\\", endPos: pos, lineDelta: 0, newlines: "" };
  }
  k += 7;
  while (k < len && /\s/.test(sql[k])) {
    if (sql[k] === "\n") {
      lineDelta += 1;
      newlines += "\n";
    }
    k += 1;
  }
  if (k >= len || sql[k] !== "'") {
    return { escapeChar: "\\", endPos: pos, lineDelta: 0, newlines: "" };
  }
  k += 1;
  let escRaw = "";
  while (k < len) {
    if (sql[k] === "'" && sql[k + 1] === "'") {
      escRaw += "'";
      k += 2;
    } else if (sql[k] === "'") {
      k += 1;
      break;
    } else {
      if (sql[k] === "\n") {
        lineDelta += 1;
        newlines += "\n";
      }
      escRaw += sql[k];
      k += 1;
    }
  }
  const escapeChar = escRaw.length === 1 ? escRaw : "\\";
  return { escapeChar, endPos: k, lineDelta, newlines };
}

/**
 * Decode a single-quoted (`'...'`), escape (`E'...'`/`e'...'`), Unicode
 * (`U&'...' [UESCAPE '...']`), or dollar-quoted (`$$...$$` / `$tag$...$tag$`)
 * SQL string literal. Returns `null` if `raw` is not a string literal.
 *
 * @param {string} raw
 * @returns {string | null}
 */
export function decodeSqlStringLiteral(raw) {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (
    s.length >= 3 &&
    (s[0] === "E" || s[0] === "e") &&
    s[1] === "'" &&
    s.endsWith("'")
  ) {
    return decodeEscapeStringBody(s.slice(2, -1));
  }
  if (
    s.length >= 4 &&
    (s[0] === "U" || s[0] === "u") &&
    s[1] === "&" &&
    s[2] === "'"
  ) {
    let k = 3;
    while (k < s.length) {
      if (s[k] === "'" && s[k + 1] === "'") {
        k += 2;
      } else if (s[k] === "'") {
        const body = s.slice(3, k);
        k += 1;
        const uesc = consumeOptionalUescape(s, k);
        if (uesc.endPos === s.length) {
          return decodePgUnicodeBody(body, "'", uesc.escapeChar);
        }
        return null;
      } else {
        k += 1;
      }
    }
    return null;
  }
  if (s.startsWith("$")) {
    const tagMatch = DOLLAR_TAG_RE.exec(s);
    if (tagMatch) {
      const tag = tagMatch[0];
      if (s.length >= tag.length * 2 && s.endsWith(tag)) {
        return s.slice(tag.length, s.length - tag.length);
      }
    }
  }
  return null;
}

/**
 * Consume PostgreSQL SQL-standard newline-separated string literal
 * continuations (`'a'\n'b'`, `E'a'\n'b'`, `U&'a'\n'b'`).
 * Per PostgreSQL's lexer (`scan.l`), adjacent quoted string chunks are
 * concatenated ONLY when separated by whitespace/comments containing at
 * least one newline (`\n`).
 *
 * @param {string} sql
 * @param {number} pos
 * @param {"single" | "escape" | "unicode"} kind
 * @returns {{ endPos: number, lineDelta: number, newlines: string, extraBodies: string[], chunkCount: number }}
 */
export function consumeSqlStringContinuations(sql, pos, kind) {
  const len = sql.length;
  let cur = pos;
  let totalLineDelta = 0;
  let totalNewlines = "";
  /** @type {string[]} */
  const extraBodies = [];

  while (cur < len) {
    let probe = cur;
    let sawNewline = false;
    let sepLineDelta = 0;
    let sepNewlines = "";

    while (probe < len) {
      const c = sql[probe];
      if (c === "\n") {
        sawNewline = true;
        sepLineDelta += 1;
        sepNewlines += "\n";
        probe += 1;
      } else if (/\s/.test(c)) {
        probe += 1;
      } else if (c === "-" && sql[probe + 1] === "-") {
        probe += 2;
        while (probe < len && sql[probe] !== "\n") probe += 1;
        if (probe < len && sql[probe] === "\n") {
          sawNewline = true;
          sepLineDelta += 1;
          sepNewlines += "\n";
          probe += 1;
        }
      } else if (c === "/" && sql[probe + 1] === "*") {
        let depth = 1;
        probe += 2;
        while (probe < len && depth > 0) {
          if (sql[probe] === "/" && sql[probe + 1] === "*") {
            depth += 1;
            probe += 2;
          } else if (sql[probe] === "*" && sql[probe + 1] === "/") {
            depth -= 1;
            probe += 2;
          } else {
            if (sql[probe] === "\n") {
              sawNewline = true;
              sepLineDelta += 1;
              sepNewlines += "\n";
            }
            probe += 1;
          }
        }
      } else {
        break;
      }
    }

    if (!sawNewline || probe >= len || sql[probe] !== "'") {
      break;
    }

    const bodyStart = probe + 1;
    let chunkLineDelta = 0;
    let chunkNewlines = "";
    probe += 1;
    while (probe < len) {
      if (kind === "escape" && sql[probe] === "\\") {
        if (probe + 1 < len) {
          if (sql[probe + 1] === "\n") {
            chunkLineDelta += 1;
            chunkNewlines += "\n";
          }
          probe += 2;
        } else {
          probe += 1;
        }
      } else if (sql[probe] === "'" && sql[probe + 1] === "'") {
        probe += 2;
      } else if (sql[probe] === "'") {
        probe += 1;
        break;
      } else {
        if (sql[probe] === "\n") {
          chunkLineDelta += 1;
          chunkNewlines += "\n";
        }
        probe += 1;
      }
    }
    const bodyEnd =
      probe > bodyStart && sql[probe - 1] === "'" ? probe - 1 : probe;
    extraBodies.push(sql.slice(bodyStart, bodyEnd));
    totalLineDelta += sepLineDelta + chunkLineDelta;
    totalNewlines += sepNewlines + chunkNewlines;
    cur = probe;
  }

  return {
    endPos: cur,
    lineDelta: totalLineDelta,
    newlines: totalNewlines,
    extraBodies,
    chunkCount: extraBodies.length,
  };
}

/**
 * Parse a PostgreSQL array literal string (e.g. `'{a, "b", new}'`, `'{{a,b}}'`,
 * `'[1:2]={a,b}'`) into its decoded element strings. Returns `null` if `str`
 * is not a syntactically recognizable `{...}` array literal.
 *
 * @param {string} str
 * @returns {string[] | null}
 */
export function parsePgArrayLiteralElements(str) {
  let s = str.trim();
  // Strip optional PG explicit array dimension prefix (e.g. `[1:2][1:3]=`)
  s = s.replace(/^(?:\[\s*-?\d+\s*:\s*-?\d+\s*\])+\s*=\s*/, "");
  if (!s.startsWith("{") || !s.endsWith("}")) return null;

  /** @type {string[]} */
  const elements = [];
  let i = 0;
  const len = s.length;
  let braceDepth = 0;

  while (i < len) {
    const ch = s[i];
    if (ch === "{") {
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (ch === "}") {
      braceDepth -= 1;
      if (braceDepth < 0) return null;
      i += 1;
      continue;
    }
    if (ch === "," || /\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '"') {
      i += 1;
      let val = "";
      let closed = false;
      while (i < len) {
        if (s[i] === "\\" && i + 1 < len) {
          val += s[i + 1];
          i += 2;
        } else if (s[i] === '"') {
          i += 1;
          closed = true;
          break;
        } else {
          val += s[i];
          i += 1;
        }
      }
      if (!closed) return null;
      elements.push(val);
      continue;
    }
    let rawElem = "";
    let sawBackslash = false;
    while (i < len && s[i] !== "," && s[i] !== "}" && s[i] !== "{") {
      if (s[i] === "\\" && i + 1 < len) {
        sawBackslash = true;
        rawElem += s[i + 1];
        i += 2;
      } else {
        rawElem += s[i];
        i += 1;
      }
    }
    const trimmedElem = rawElem.trim();
    if (trimmedElem && (sawBackslash || !/^NULL$/i.test(trimmedElem))) {
      elements.push(trimmedElem);
    }
  }

  return braceDepth === 0 ? elements : null;
}
