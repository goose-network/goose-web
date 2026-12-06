// src/pages/InboundsPage.test.ts — the routing column's label: it must mirror
// the engine's resolution order (chain > outbound > pool > any) so the table
// shows the route traffic actually takes, not just the fields that are set.
// Also the sticky-session badge, the session-route check (which must mirror
// the engine's validator exactly), the anti-scraping pacing badge/validation
// (mirroring PacingSpec.Active and validateInboundPacing, total budgets
// included), and normalize's session/pacing round-trip.

import { describe, expect, it } from "vitest";
import {
  normalize,
  pacingError,
  pacingLabel,
  routingLabel,
  sessionLabel,
  sessionRouteError,
} from "./InboundsPage";
import type { Inbound, components } from "@goose-network/goose-sdk";

type PacingDraft = components["schemas"]["config.PacingSpec"];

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

  it("rejects a session with no pool or chain anywhere", () => {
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

  it("mirrors the engine: a chain route counts (its last layer distributes when it is a pool), but an empty id is not a route", () => {
    // Inbound-level chain: accepted, shape-only — even with an empty pool id
    // alongside it (the chain alone is a route).
    expect(
      sessionRouteError({ ...base, session: {}, policy: { chain_id: "c", pool_id: "" } }),
    ).toBeNull();
    // Per-user chain override with no inbound route at all.
    expect(
      sessionRouteError({
        ...base,
        session: { exclusive: true },
        users: [
          { username: "a", policy: { outbound_id: "ob" } },
          { username: "b", policy: { chain_id: "c" } },
        ],
      }),
    ).toBeNull();
    // Empty-string ids are not routes, at either level.
    expect(
      sessionRouteError({
        ...base,
        session: {},
        users: [{ username: "a", policy: { pool_id: "" } }],
      }),
    ).not.toBeNull();
    expect(
      sessionRouteError({ ...base, session: {}, policy: { chain_id: "" } }),
    ).not.toBeNull();
    expect(
      sessionRouteError({
        ...base,
        session: {},
        users: [{ username: "a", policy: { chain_id: "" } }],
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

describe("pacingLabel", () => {
  it("is null when the inbound has no pacing", () => {
    expect(pacingLabel(undefined)).toBeNull();
  });

  it("is null for an inert spec — presence alone does not pace (mirrors Active())", () => {
    expect(pacingLabel({})).toBeNull();
    expect(pacingLabel({ concurrency: 0, rate_per_second: 0 })).toBeNull();
    // A burst alone sizes a bucket that does not exist: still inert.
    expect(pacingLabel({ burst: 5 })).toBeNull();
    expect(pacingLabel({ delay_max_ms: 100 })).toBeNull();
    // total_burst alone is the same story at the aggregate level.
    expect(pacingLabel({ total_burst: 5 })).toBeNull();
    expect(
      pacingLabel({ total_concurrency: 0, total_rate_per_second: 0, total_burst: 3 }),
    ).toBeNull();
  });

  it("badges any single positive shaping knob", () => {
    expect(pacingLabel({ concurrency: 1 })).toBe("paced");
    expect(pacingLabel({ rate_per_second: 0.5 })).toBe("paced");
    expect(pacingLabel({ delay_mean_ms: 1 })).toBe("paced");
    expect(pacingLabel({ delay_stddev_ms: 1 })).toBe("paced");
  });

  it("badges a total-only spec — the aggregate gate paces with no per-exit knob", () => {
    expect(pacingLabel({ total_concurrency: 1 })).toBe("paced");
    expect(pacingLabel({ total_rate_per_second: 0.5 })).toBe("paced");
  });
});

describe("pacingError", () => {
  const base: Inbound = { id: "in", protocol: "http", listen: "127.0.0.1:8080" };

  it("never fires without pacing", () => {
    expect(pacingError(base)).toBeNull();
  });

  it("accepts an all-zero spec — inert is valid, the form is not stricter than the API", () => {
    expect(pacingError({ ...base, pacing: {} })).toBeNull();
    expect(pacingError({ ...base, pacing: { burst: 5 } })).toBeNull();
  });

  it("rejects each negative knob with the engine's message", () => {
    expect(pacingError({ ...base, pacing: { concurrency: -1 } })).toBe(
      "pacing.concurrency must not be negative",
    );
    expect(pacingError({ ...base, pacing: { rate_per_second: -0.5 } })).toBe(
      "pacing.rate_per_second must not be negative",
    );
    expect(pacingError({ ...base, pacing: { burst: -2 } })).toBe(
      "pacing.burst must not be negative",
    );
    expect(pacingError({ ...base, pacing: { delay_mean_ms: -10 } })).toBe(
      "pacing delay parameters must not be negative",
    );
    expect(pacingError({ ...base, pacing: { delay_stddev_ms: -10 } })).toBe(
      "pacing delay parameters must not be negative",
    );
    expect(pacingError({ ...base, pacing: { delay_max_ms: -10 } })).toBe(
      "pacing delay parameters must not be negative",
    );
  });

  it("names the first offending knob in the engine's switch order", () => {
    expect(
      pacingError({ ...base, pacing: { concurrency: -1, rate_per_second: -1 } }),
    ).toBe("pacing.concurrency must not be negative");
  });

  it("rejects each negative total knob with the engine's message", () => {
    expect(pacingError({ ...base, pacing: { total_concurrency: -1 } })).toBe(
      "pacing.total_concurrency must not be negative",
    );
    expect(pacingError({ ...base, pacing: { total_rate_per_second: -0.5 } })).toBe(
      "pacing.total_rate_per_second must not be negative",
    );
    expect(pacingError({ ...base, pacing: { total_burst: -2 } })).toBe(
      "pacing.total_burst must not be negative",
    );
  });

  it("ranks the total knobs after burst, before the delay group (engine switch order)", () => {
    expect(
      pacingError({ ...base, pacing: { burst: -1, total_concurrency: -1 } }),
    ).toBe("pacing.burst must not be negative");
    expect(
      pacingError({ ...base, pacing: { total_burst: -1, delay_mean_ms: -10 } }),
    ).toBe("pacing.total_burst must not be negative");
  });

  it("accepts a valid total-only spec", () => {
    expect(
      pacingError({
        ...base,
        pacing: { total_concurrency: 2, total_rate_per_second: 0.5, total_burst: 1 },
      }),
    ).toBeNull();
  });

  it("accepts a valid fractional spec", () => {
    expect(
      pacingError({
        ...base,
        pacing: { concurrency: 2, rate_per_second: 0.5, burst: 1, delay_mean_ms: 1200, delay_stddev_ms: 400 },
      }),
    ).toBeNull();
  });
});

describe("normalize pacing round-trip", () => {
  const base: Inbound = { id: "in", protocol: "http", listen: "127.0.0.1:8080" };

  it("keeps an absent pacing absent — presence is the opt-in", () => {
    expect("pacing" in normalize(base)).toBe(false);
  });

  it("round-trips the knobs untouched", () => {
    const pacing = { concurrency: 2, rate_per_second: 0.5, delay_mean_ms: 1200, delay_stddev_ms: 400 };
    expect(normalize({ ...base, pacing }).pacing).toEqual(pacing);
  });

  it("round-trips the total knobs untouched", () => {
    const pacing: PacingDraft = { total_concurrency: 2, total_rate_per_second: 0.5, total_burst: 3 };
    expect(normalize({ ...base, pacing }).pacing).toEqual(pacing);
  });

  it("keeps a bare inert spec present (the engine decides activity, not normalize)", () => {
    expect(normalize({ ...base, pacing: {} }).pacing).toEqual({});
  });
});
