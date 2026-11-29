// src/pages/ProvidersPage.test.ts — the edit form's plugin-help lookup must
// never crash on an unknown plugin. The engine is plugin-agnostic and surfaces
// auto-seeded zero-config providers (geph/tor/openrung) and external plugins
// that the form's tailored EXAMPLES map does not enumerate; indexing it
// directly used to throw ("can't access property urlPlaceholder … undefined")
// and white-screen the page when editing such a provider.

import { describe, expect, it } from "vitest";
import {
  catalogReady,
  isProviderFed,
  pluginHelp,
  providerPrefixes,
  upstreamOptions,
  withPrefix,
  type RouteCatalog,
} from "./ProvidersPage";

describe("pluginHelp", () => {
  it("returns tailored guidance for every built-in zero-config network", () => {
    for (const name of ["psiphon", "geph", "tor", "openrung"]) {
      const info = pluginHelp(name);
      expect(info).toBeDefined();
      expect(info.title).toContain(name);
      expect(typeof info.urlPlaceholder).toBe("string");
      expect(info.paragraphs.length).toBeGreaterThan(0);
      expect(info.example).toBeDefined();
    }
  });

  it("returns tailored guidance for the subscription plugins", () => {
    for (const name of ["subscription", "mihomo", "singbox"]) {
      expect(pluginHelp(name).title).toContain(name);
    }
  });

  it("falls back instead of crashing on an unknown plugin", () => {
    const info = pluginHelp("some-external-plugin");
    expect(info).toBeDefined();
    expect(typeof info.urlPlaceholder).toBe("string");
    expect(info.paragraphs.length).toBeGreaterThan(0);
    expect(info.example).toBeDefined();
  });

  it("falls back on undefined/empty plugin names", () => {
    expect(pluginHelp(undefined)).toBeDefined();
    expect(pluginHelp("")).toBeDefined();
    expect(typeof pluginHelp(undefined).urlPlaceholder).toBe("string");
  });

  it("falls back on Object.prototype-colliding names, not inherited members", () => {
    // A plain object literal inherits Object.prototype, so a bare ?? fallback
    // would return truthy prototype members for these names and crash the
    // render. Each must yield the generic help, never a function.
    for (const name of ["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__"]) {
      const info = pluginHelp(name);
      expect(info).toBeDefined();
      expect(Array.isArray(info.paragraphs)).toBe(true);
      expect(info.paragraphs.length).toBeGreaterThan(0);
      expect(typeof info.urlPlaceholder).toBe("string");
    }
  });
});

describe("withPrefix", () => {
  it("sets the prefix without touching other keys", () => {
    expect(withPrefix({ username: "u", password: "p" }, "geph")).toEqual({
      username: "u",
      password: "p",
      prefix: "geph",
    });
  });

  it("clearing the prefix removes only that key, keeping the rest", () => {
    // The regression: clearing prefix used to replace the whole config with
    // {url}, silently dropping credentials / limit / broker_url on save.
    expect(withPrefix({ username: "u", password: "p", prefix: "geph" }, "")).toEqual({
      username: "u",
      password: "p",
    });
    expect(withPrefix({ limit: 20, broker_url: "https://b", prefix: "openrung" }, "")).toEqual({
      limit: 20,
      broker_url: "https://b",
    });
  });

  it("clearing an absent prefix leaves an empty config empty", () => {
    expect(withPrefix({}, "")).toEqual({});
  });

  it("does not mutate the input config", () => {
    const cfg = { username: "u", prefix: "old" };
    withPrefix(cfg, "");
    expect(cfg).toEqual({ username: "u", prefix: "old" });
  });
});

describe("upstreamOptions", () => {
  const values = (groups: ReturnType<typeof upstreamOptions>) =>
    groups.flatMap((g) => g.options.map((o) => o.value));

  it("offers exactly one special route: direct", () => {
    const groups = upstreamOptions([], [], "");
    expect(groups.find((g) => g.label === "Special")?.options).toEqual([
      { value: "direct", label: "direct — the engine host's network" },
    ]);
  });

  it("lists pools and outbounds as explicit prefixed refs, sorted", () => {
    const groups = upstreamOptions(["zeta", "alpha"], ["relay-b", "relay-a"], "");
    expect(groups.find((g) => g.label === "Pools")?.options.map((o) => o.value)).toEqual([
      "pool:alpha",
      "pool:zeta",
    ]);
    expect(groups.find((g) => g.label === "Outbounds")?.options.map((o) => o.value)).toEqual([
      "outbound:relay-a",
      "outbound:relay-b",
    ]);
  });

  it("does not shadow an outbound whose id is also a pool (prefixes disambiguate)", () => {
    // Unlike a bare chain layer, "pool:shared" and "outbound:shared" are distinct
    // upstream routes, so both stay offerable.
    const v = values(upstreamOptions(["shared"], ["shared"], ""));
    expect(v).toContain("pool:shared");
    expect(v).toContain("outbound:shared");
  });

  it("keeps a stored value the engine no longer knows selectable, badged dead once loaded", () => {
    const groups = upstreamOptions(["fast"], ["relay-a"], "gone-9");
    expect(groups.find((g) => g.label === "Current")?.options).toEqual([
      { value: "gone-9", label: "gone-9 — missing from engine, route dead" },
    ]);
  });

  it("does not badge a ghost dead before the engine lists load (ready=false)", () => {
    const groups = upstreamOptions(["fast"], ["relay-a"], "gone-9", {
      ready: false,
      providerPrefixes: [],
    });
    expect(groups.find((g) => g.label === "Current")?.options).toEqual([
      { value: "gone-9", label: "gone-9" },
    ]);
  });

  it("does not re-list a stored value already among the choices", () => {
    for (const current of ["direct", "pool:fast", "outbound:relay-a", ""]) {
      const groups = upstreamOptions(["fast"], ["relay-a"], current);
      expect(groups.some((g) => g.label === "Current")).toBe(false);
    }
  });

  it("ignores missing and empty ids", () => {
    const groups = upstreamOptions([undefined, ""], [undefined, ""], "");
    expect(groups.some((g) => g.label === "Pools")).toBe(false);
    expect(groups.some((g) => g.label === "Outbounds")).toBe(false);
  });

  it("badges a stored outbound: pin whose relay rotated away as dead", () => {
    // The reported incident: geph pinned outbound:openrung-relay_<hash>-<ip>,
    // openrung republished a different slice, the pin dangles.
    const dead = "outbound:openrung-relay_36bce-2.29.113.205:443";
    const groups = upstreamOptions(["default"], ["openrung-relay_999-1.2.3.4:443"], dead, {
      ready: true,
      providerPrefixes: ["openrung"],
    });
    expect(groups.find((g) => g.label === "Current")?.options).toEqual([
      { value: dead, label: `${dead} — missing from engine, route dead` },
    ]);
  });

  it("badges a raw scheme URL as 'not an engine route' — the engine rejects the form", () => {
    // A socks5:// addr is a PLUGIN-config knob, never valid in this spec-level
    // field: dialUpstream's splitRoute takes everything before the first ':' as
    // the kind and errors "unknown prefix" on socks5/http/a:b. Saving one used
    // to pass and fail every fetch at dial time, so the picker flags the form.
    for (const current of ["socks5://127.0.0.1:7890", "http://proxy:8080", "a:b"]) {
      const groups = upstreamOptions(["default"], ["relay-a"], current, {
        ready: true,
        providerPrefixes: [],
      });
      expect(groups.find((g) => g.label === "Current")?.options).toEqual([
        {
          value: current,
          label: `${current} — not an engine route (want outbound:, pool:, chain:, or direct)`,
        },
      ]);
    }
  });

  it("does not re-list or badge a stored BARE id naming a live pool/outbound", () => {
    // The engine resolves a bare id pool-first then outbound, so a live one is a
    // healthy route — not a ghost. Badging it dead was the false-positive bug.
    for (const current of ["fast", "relay-a"]) {
      const groups = upstreamOptions(["fast"], ["relay-a"], current, {
        ready: true,
        providerPrefixes: [],
      });
      expect(groups.some((g) => g.label === "Current")).toBe(false);
    }
  });

  it("badges a BARE colon-bearing fleet id 'not an engine route' even when that outbound is live", () => {
    // splitRoute takes everything before the FIRST ':' as the kind, so a bare
    // "psiphon-1.2.3.4:443" hits "unknown prefix" even though the outbound is
    // live — the universal fleet format embeds host:port. The known set must
    // not mask it as healthy; the prefixed outbound: form IS resolvable.
    const bare = "psiphon-1.2.3.4:443";
    const groups = upstreamOptions([], [bare], bare, { ready: true, providerPrefixes: ["psiphon"] });
    expect(groups.find((g) => g.label === "Current")?.options).toEqual([
      { value: bare, label: `${bare} — not an engine route (want outbound:, pool:, chain:, or direct)` },
    ]);
    // The explicit outbound: reference to the same live id stays healthy.
    const prefixed = upstreamOptions([], [bare], `outbound:${bare}`, {
      ready: true,
      providerPrefixes: ["psiphon"],
    });
    expect(prefixed.some((g) => g.label === "Current")).toBe(false);
  });

  it("badges an invalid form even while the catalog is NOT ready (syntactic, list-independent)", () => {
    // "not an engine route" needs no engine lists: socks5:// is rejected by
    // splitRoute regardless of what loaded. Gating it on ready left an invalid
    // stored route unbadged during load, engine switch, or a failed fetch.
    for (const ready of [true, false]) {
      const groups = upstreamOptions(["fast"], ["relay-a"], "socks5://127.0.0.1:7890", {
        ready,
        providerPrefixes: [],
      });
      expect(groups.find((g) => g.label === "Current")?.options).toEqual([
        {
          value: "socks5://127.0.0.1:7890",
          label: "socks5://127.0.0.1:7890 — not an engine route (want outbound:, pool:, chain:, or direct)",
        },
      ]);
    }
    // The list-DEPENDENT judgement (missing object) still waits for ready.
    const ghost = upstreamOptions(["fast"], ["relay-a"], "outbound:gone", {
      ready: false,
      providerPrefixes: [],
    });
    expect(ghost.find((g) => g.label === "Current")?.options).toEqual([
      { value: "outbound:gone", label: "outbound:gone" },
    ]);
  });

  it("does not badge a chain: ref dead (chains aren't enumerated in these lists)", () => {
    const groups = upstreamOptions(["default"], ["relay-a"], "chain:hop", {
      ready: true,
      providerPrefixes: [],
    });
    expect(groups.find((g) => g.label === "Current")?.options).toEqual([
      { value: "chain:hop", label: "chain:hop" },
    ]);
  });

  it("marks provider-fed outbounds as rotating and sinks them below static ones", () => {
    const groups = upstreamOptions([], ["tor-exit-1", "static-b", "openrung-relay_x", "static-a"], "", {
      ready: true,
      providerPrefixes: ["openrung", "tor"],
    });
    const opts = groups.find((g) => g.label === "Outbounds")?.options ?? [];
    expect(opts.map((o) => o.value)).toEqual([
      "outbound:static-a",
      "outbound:static-b",
      "outbound:openrung-relay_x",
      "outbound:tor-exit-1",
    ]);
    expect(opts.find((o) => o.value === "outbound:openrung-relay_x")?.label).toContain("rotates");
    expect(opts.find((o) => o.value === "outbound:static-a")?.label).toBe("outbound:static-a");
  });
});

describe("providerPrefixes", () => {
  it("uses a custom config prefix when set, else the plugin's fleet default", () => {
    const prefixes = providerPrefixes([
      { id: "sub1", provider: "subscription", config: { prefix: "mine" } },
      { id: "openrung", provider: "openrung", config: {} },
      { id: "geph", provider: "geph" },
    ]);
    expect(prefixes.sort()).toEqual(["geph", "mine", "openrung"]);
  });

  it("defaults subscription to 'sub' — the engine's defaultPrefix, not the plugin name", () => {
    // A zero-config subscription provider names its fleet sub-…; keying off the
    // plugin name would miss every one of those outbounds and never flag them.
    expect(providerPrefixes([{ id: "s", provider: "subscription", config: {} }])).toEqual(["sub"]);
    expect(providerPrefixes([{ id: "s", provider: "subscription" }])).toEqual(["sub"]);
    expect(
      providerPrefixes([{ id: "s", provider: "subscription", config: { url: "https://x" } }]),
    ).toEqual(["sub"]);
  });

  it("reads outbound_id (not prefix) for geph/tor/psiphon", () => {
    const prefixes = providerPrefixes([
      { id: "g", provider: "geph", config: { outbound_id: "my-geph" } },
      { id: "t", provider: "tor", config: { outbound_id: "my-tor" } },
      { id: "p", provider: "psiphon", config: { outbound_id: "my-psi" } },
    ]);
    expect(prefixes.sort()).toEqual(["my-geph", "my-psi", "my-tor"]);
  });

  it("ignores a prefix typed on geph/tor/psiphon — those plugins never read it", () => {
    // The fleet-naming key differs by plugin family; honouring `prefix` here
    // would flag the wrong ids and miss the real outbound_id fleet.
    expect(providerPrefixes([{ id: "g", provider: "geph", config: { prefix: "decoy" } }])).toEqual([
      "geph",
    ]);
    expect(
      providerPrefixes([{ id: "t", provider: "tor", config: { prefix: "decoy", outbound_id: "real" } }]),
    ).toEqual(["real"]);
    expect(
      providerPrefixes([{ id: "p", provider: "psiphon", config: { prefix: "decoy", outbound_id: "real" } }]),
    ).toEqual(["real"]);
  });

  it("reads prefix (not outbound_id) for mihomo/singbox — the prefix family", () => {
    // mihomo/singbox name their fleet from config.prefix like subscription and
    // openrung; classifying them as outbound_id plugins would read a key they
    // never set and miss the real rotating ids.
    const prefixes = providerPrefixes([
      { id: "m", provider: "mihomo", config: { prefix: "my-mihomo", outbound_id: "decoy" } },
      { id: "s", provider: "singbox", config: { prefix: "my-singbox", outbound_id: "decoy" } },
    ]);
    expect(prefixes.sort()).toEqual(["my-mihomo", "my-singbox"]);
    // Defaults fall back to the plugin name, not subscription's "sub".
    expect(providerPrefixes([{ id: "m", provider: "mihomo", config: {} }])).toEqual(["mihomo"]);
    expect(providerPrefixes([{ id: "s", provider: "singbox" }])).toEqual(["singbox"]);
  });

  it("dedupes prefixes and ignores empty/missing plugin names", () => {
    const prefixes = providerPrefixes([
      { id: "a", provider: "tor", config: {} },
      { id: "b", provider: "tor", config: {} },
      { id: "c", provider: "", config: { prefix: "  " } },
      { id: "d" },
    ]);
    expect(prefixes).toEqual(["tor"]);
  });
});

describe("isProviderFed", () => {
  it("matches a provider prefix followed by the id separator", () => {
    expect(isProviderFed("openrung-relay_abc", ["openrung"])).toBe(true);
    expect(isProviderFed("tor-exit-1", ["tor"])).toBe(true);
    expect(isProviderFed("geph_exit", ["geph"])).toBe(true);
  });

  it("does not flag a static outbound that merely shares a prefix substring", () => {
    expect(isProviderFed("toronto", ["tor"])).toBe(false);
    expect(isProviderFed("static-a", ["openrung", "tor"])).toBe(false);
    expect(isProviderFed("relay-a", [])).toBe(false);
  });
});

describe("catalogReady", () => {
  const cat = (engineKey: string): RouteCatalog => ({
    pools: [],
    outbounds: [],
    probe: { rows: [], ok: false },
    engineKey,
  });

  it("is ready only for a load that landed for the CURRENT engine with no error", () => {
    expect(catalogReady(cat("http://b"), "http://b", null)).toBe(true);
  });

  it("is not ready before the first load lands (data undefined)", () => {
    // useAsync starts with data === undefined; nothing to judge routes against.
    expect(catalogReady(undefined, "http://b", null)).toBe(false);
  });

  it("is not ready while a NEW engine's fetch is in flight (stale engineKey)", () => {
    // useAsync keeps engine A's lists while B's fetch runs. Badging against A
    // would call a route live on B dead — the exact cross-engine false positive.
    expect(catalogReady(cat("http://a"), "http://b", null)).toBe(false);
  });

  it("is not ready after a failed refresh, even for the current engineKey", () => {
    // A failed reload leaves the previous (current-engine) data in place but
    // sets error; those lists must be demoted, not keep marking routes dead.
    expect(catalogReady(cat("http://b"), "http://b", "connection refused")).toBe(false);
  });

  it("is not ready for a stale engineKey AND an error together", () => {
    expect(catalogReady(cat("http://a"), "http://b", "timeout")).toBe(false);
  });
});