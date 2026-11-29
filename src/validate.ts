// src/validate.ts — client-side field checks.
//
// The admin API rejects bad configs with a 400 after a round trip; catching
// the obvious mistakes in the form means the reader learns about them at the
// field, immediately, instead of in an error banner later.

/** Non-empty after trimming. */
export function required(value: string | undefined, message: string): string | null {
  return value === undefined || value.trim() === "" ? message : null;
}

const HOST_PORT = /^[^\s:]+(\.[^\s:]+)*:(\d+)$|^\[[0-9a-fA-F:]+]:(\d+)$/;

/** `host:port` or `[v6]:port` with a plausible port number. */
export function hostPort(value: string | undefined, message: string): string | null {
  if (value === undefined || value.trim() === "") return message;
  const v = value.trim();
  if (!HOST_PORT.test(v)) return message;
  const port = Number(v.split(":").pop());
  if (!Number.isInteger(port) || port < 1 || port > 65535) return message;
  return null;
}

/** Absolute http(s) URL. */
export function httpUrl(value: string | undefined, message: string): string | null {
  if (value === undefined || value.trim() === "") return message;
  try {
    const u = new URL(value.trim());
    return u.protocol === "http:" || u.protocol === "https:" ? null : message;
  } catch {
    return message;
  }
}

/**
 * upstream_proxy route on a provider spec: empty (fetch direct, the default),
 * "direct", "outbound:<id>", "pool:<id>", "chain:<id>", or a bare pool/outbound
 * id — exactly the forms the engine's dialUpstream resolves. Whitespace, a
 * prefix with no id, or any OTHER colon prefix (a socks5:// URL, "a:b") are
 * rejected here: the engine's splitRoute takes everything before the first ':'
 * as the kind and errors "unknown prefix" on anything else, so such a value
 * would save cleanly and then fail every fetch at dial time. The raw socks5://
 * addr knob lives in some plugins' own config maps, never this spec field.
 */
export function upstreamRoute(
  value: string | undefined,
  message: string,
): string | null {
  if (value === undefined || value.trim() === "") return null;
  const v = value.trim();
  if (/\s/.test(v)) return message;
  for (const prefix of ["outbound:", "pool:", "chain:"]) {
    if (v.startsWith(prefix)) return v.length === prefix.length ? message : null;
  }
  if (v.includes(":")) return message;
  return null;
}

/** Merge field errors, dropping nulls; empty object means "valid". */
export function collect(
  entries: Record<string, string | null>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(entries)) {
    if (v !== null) out[k] = v;
  }
  return out;
}

/**
 * cleanList normalizes a string-list field for the wire: trimmed, empties
 * dropped, duplicates removed with the first occurrence kept.
 *
 * Every list in this app is pasted or typed one row at a time, so all three
 * happen routinely. Deduplicating is not just tidiness: a repeated check site
 * doubles the load on one host, and a repeated probe target doubles the
 * round, for no extra information.
 */
export function cleanList(values: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    const v = raw.trim();
    if (v === "" || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out;
}
