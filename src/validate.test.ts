// src/validate.test.ts — field validators catch bad input before it reaches
// the engine, so the boundary cases here are the ones the forms rely on.

import { describe, expect, it } from "vitest";
import { cleanList, collect, hostPort, httpUrl, required, upstreamRoute } from "./validate";

const MSG = "bad";

describe("required", () => {
  it("rejects undefined and whitespace", () => {
    expect(required(undefined, MSG)).toBe(MSG);
    expect(required("   ", MSG)).toBe(MSG);
  });

  it("accepts any non-blank value", () => {
    expect(required("x", MSG)).toBeNull();
  });
});

describe("hostPort", () => {
  it("accepts host:port and [v6]:port", () => {
    expect(hostPort("127.0.0.1:9090", MSG)).toBeNull();
    expect(hostPort("localhost:80", MSG)).toBeNull();
    expect(hostPort("[::1]:9090", MSG)).toBeNull();
  });

  it("rejects missing or out-of-range ports", () => {
    expect(hostPort("not-a-host", MSG)).toBe(MSG);
    expect(hostPort("host:", MSG)).toBe(MSG);
    expect(hostPort("host:0", MSG)).toBe(MSG);
    expect(hostPort("host:65536", MSG)).toBe(MSG);
    expect(hostPort("host:port", MSG)).toBe(MSG);
    expect(hostPort("", MSG)).toBe(MSG);
  });
});

describe("httpUrl", () => {
  it("accepts absolute http(s) URLs only", () => {
    expect(httpUrl("http://127.0.0.1:8080/list.txt", MSG)).toBeNull();
    expect(httpUrl("https://example.com/", MSG)).toBeNull();
    expect(httpUrl("ftp://example.com/", MSG)).toBe(MSG);
    expect(httpUrl("example.com/list.txt", MSG)).toBe(MSG);
    expect(httpUrl("", MSG)).toBe(MSG);
  });
});

describe("upstreamRoute", () => {
  it("is optional: empty and undefined pass", () => {
    expect(upstreamRoute(undefined, MSG)).toBeNull();
    expect(upstreamRoute("", MSG)).toBeNull();
    expect(upstreamRoute("   ", MSG)).toBeNull();
  });

  it("accepts every route form the engine's dialUpstream resolves", () => {
    expect(upstreamRoute("direct", MSG)).toBeNull();
    expect(upstreamRoute("outbound:my-proxy", MSG)).toBeNull();
    expect(upstreamRoute("pool:relays", MSG)).toBeNull();
    expect(upstreamRoute("chain:hop", MSG)).toBeNull();
    // Bare ids resolve as a pool first, else an outbound.
    expect(upstreamRoute("relays", MSG)).toBeNull();
    // A provider-fed outbound id carries its own host:port tail; the kind
    // prefix is what the engine splits on, so the inner colon is legal.
    expect(upstreamRoute("outbound:relay_x-1.2.3.4:443", MSG)).toBeNull();
  });

  it("rejects whitespace and a prefix with no id", () => {
    expect(upstreamRoute("outbound: my-proxy", MSG)).toBe(MSG);
    expect(upstreamRoute("my pool", MSG)).toBe(MSG);
    expect(upstreamRoute("outbound:", MSG)).toBe(MSG);
    expect(upstreamRoute("pool:", MSG)).toBe(MSG);
    expect(upstreamRoute("chain:", MSG)).toBe(MSG);
  });

  it("rejects any other colon prefix — the engine errors 'unknown prefix' on it", () => {
    // A raw socks5:// addr belongs in a plugin's own config map, never this
    // spec-level field; saving one used to pass validation and fail every
    // fetch at dial time. splitRoute takes everything before the FIRST ':'.
    expect(upstreamRoute("socks5://127.0.0.1:7890", MSG)).toBe(MSG);
    expect(upstreamRoute("http://proxy:8080", MSG)).toBe(MSG);
    expect(upstreamRoute("a:b", MSG)).toBe(MSG);
    expect(upstreamRoute("[::1]:1080", MSG)).toBe(MSG);
    // Leading colon = empty kind: splitRoute yields kind "" → "unknown prefix".
    // Pins includes(":") over indexOf(":") > 0, which would accept ":foo".
    expect(upstreamRoute(":foo", MSG)).toBe(MSG);
    expect(upstreamRoute(":", MSG)).toBe(MSG);
  });
});

describe("collect", () => {
  it("drops nulls and keeps messages", () => {
    expect(collect({ a: null, b: MSG })).toEqual({ b: MSG });
    expect(collect({ a: null })).toEqual({});
  });
});

describe("cleanList", () => {
  it("trims, drops empties and keeps the first of a duplicate", () => {
    expect(cleanList([" b ", "", "a", "b", "   ", "a"])).toEqual(["b", "a"]);
  });

  it("leaves an empty list empty rather than inventing values", () => {
    // Empty is meaningful to the engine (its own defaults), so a list field
    // must stay empty rather than get filled in on the way out.
    expect(cleanList([])).toEqual([]);
    expect(cleanList(["", "  "])).toEqual([]);
  });
});
