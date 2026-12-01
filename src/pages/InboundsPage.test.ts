// src/pages/InboundsPage.test.ts — the routing column's label: it must mirror
// the engine's resolution order (chain > outbound > pool > any) so the table
// shows the route traffic actually takes, not just the fields that are set.
// Also the sticky-session badge, the session-route check (which must mirror
// the engine's validator exactly), and normalize's session round-trip.

import { describe, expect, it } from "vitest";
import { normalize, routingLabel, sessionLabel, sessionRouteError } from "./InboundsPage";
import type { Inbound } from "@goose-network/goose-sdk";

describe("routingLabel", () => {
  it("labels unset policies as any", () => {
    expect(routingLabel(undefined)).toBe("any");
    expect(routingLabel({})).toBe("any");
  });

  it("prefers chain over outbound and pool", () => {
    expect(
      routingLabel({ chain_id: "c", outbound_id: "ob", pool_id: "p" }),
    ).toBe("chain c");
  });

  it("ranks a pinned outbound above a pool", () => {
    expect(routingLabel({ outbound_id: "ob", pool_id: "p" })).toBe(
      "outbound ob",
    );
  });

  it("labels pool routes", () => {
    expect(routingLabel({ pool_id: "p" })).toBe("pool p");
  });
});

describe("sessionLabel", () => {
  it("is null when the inbound has no session", () => {
    expect(sessionLabel(undefined)).toBeNull();
  });

  it("badges presence — an empty spec is still sticky", () => {
    expect(sessionLabel({})).toBe("sticky");
    expect(sessionLabel({ exclusive: false })).toBe("sticky");
  });

  it("badges exclusive isolation", () => {
    expect(sessionLabel({ exclusive: true })).toBe("sticky·exclusive");
  });
});

describe("sessionRouteError", () => {
  const base: Inbound = { id: "in", protocol: "http", listen: "127.0.0.1:8080" };

  it("never fires without a session", () => {
    expect(sessionRouteError(base)).toBeNull();
    expect(sessionRouteError({ ...base, users: [{ username: "u" }] })).toBeNull();
  });

  it("rejects a session with no pool anywhere", () => {
    expect(sessionRouteError({ ...base, session: {} })).not.toBeNull();
    expect(
      sessionRouteError({ ...base, session: {}, policy: { outbound_id: "ob" } }),
    ).not.toBeNull();
  });

  it("accepts an inbound-level pool", () => {
    expect(
      sessionRouteError({ ...base, session: {}, policy: { pool_id: "p" } }),
    ).toBeNull();
  });

  it("accepts a per-user pool override even with no inbound pool", () => {
    expect(
      sessionRouteError({
        ...base,
        session: { exclusive: true },
        users: [
          { username: "a", policy: { outbound_id: "ob" } },
          { username: "b", policy: { pool_id: "p" } },
        ],
      }),
    ).toBeNull();
  });

  it("mirrors the engine: chain routes do not excuse a missing pool, and an empty pool id is not a pool", () => {
    expect(
      sessionRouteError({ ...base, session: {}, policy: { chain_id: "c", pool_id: "" } }),
    ).not.toBeNull();
    expect(
      sessionRouteError({
        ...base,
        session: {},
        users: [{ username: "a", policy: { pool_id: "" } }],
      }),
    ).not.toBeNull();
  });
});

describe("normalize session round-trip", () => {
  const base: Inbound = { id: "in", protocol: "http", listen: "127.0.0.1:8080" };

  it("keeps an absent session absent — presence is the opt-in", () => {
    expect("session" in normalize(base)).toBe(false);
  });

  it("round-trips exclusive", () => {
    const out = normalize({ ...base, session: { exclusive: true } });
    expect(out.session).toEqual({ exclusive: true });
  });

  it("keeps a bare sticky spec sticky", () => {
    expect(normalize({ ...base, session: {} }).session).toEqual({});
  });
});
