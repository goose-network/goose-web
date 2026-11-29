// @vitest-environment happy-dom
//
// src/pages/ProvidersPage.catalog.wiring.test.tsx — the component-level wiring
// of the catalogReady gate. The pure suite (ProvidersPage.test.ts) proves the
// RULE (a load is ready only for the current engineKey with no error); this
// proves the PAGE actually applies it: that the dead-badge on a stored upstream
// route is suppressed while a NEW engine's catalog fetch is in flight or after
// it fails, even though useAsync keeps the PREVIOUS engine's lists on screen.
//
// This is the regression a pure helper test cannot see: replacing the call site
// with `catalog.data !== undefined` (ignoring catalogReady) leaves every pure
// test green, yet a route live on engine B gets badged "missing from engine,
// route dead" against engine A's stale lists. Only rendering the page across an
// engine switch exposes it.

import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ToastProvider } from "../components/Notice";
import { ProvidersPage } from "./ProvidersPage";
import type { OutboundSpec, Pool, ProviderSpec } from "@goose-network/goose-sdk";

// useSdk is the page's only seam onto the engine; swap the whole module for a
// holder the test drives, so an engine switch is just a new {goose, engineKey}.
const h = vi.hoisted(() => ({ sdk: null as unknown }));
vi.mock("../sdk", () => ({ useSdk: () => h.sdk }));

afterEach(cleanup);

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const PROVIDERS: ProviderSpec[] = [
  {
    id: "p1",
    provider: "subscription",
    config: { url: "https://example.com/sub" },
    pool_ids: [],
    // A route that engine A's lists do NOT contain, so a ready catalog badges it
    // dead — the signal we watch flip on/off as the engine changes.
    upstream_proxy: "outbound:ghost",
  },
];

/** A stub Goose covering every call the page + status card + probe fetch make.
 *  listPools/listOutbounds return the supplied (possibly pending) promises so
 *  the test controls exactly when a engine's catalog lands. */
function makeGoose(pools: Promise<Pool[]>, outbounds: Promise<OutboundSpec[]>) {
  return {
    listProviders: () => Promise.resolve(PROVIDERS),
    createProvider: (d: ProviderSpec) => Promise.resolve(d),
    deleteProvider: () => Promise.resolve(),
    listProviderStatus: () => Promise.resolve([]),
    listPools: () => pools,
    listOutbounds: () => outbounds,
    // No probe history: listProbeResults resolves [] → ok:true, empty metrics →
    // the picker stays a plain keyword filter (no "unprobed" pills to confuse).
    client: { get: () => Promise.resolve(null) },
  };
}

function setSdk(goose: unknown, engineKey: string) {
  h.sdk = {
    goose,
    engineKey,
    connection: { baseUrl: engineKey },
    setConnection: () => {},
    connecting: false,
    connectionError: null,
  };
}

/** The upstream picker's input, targeted by its accessible label (the page
 *  renders other comboboxes — KvEditor rows — so getByRole alone is ambiguous). */
function upstreamInput(): HTMLInputElement {
  return screen.getByLabelText("Upstream proxy") as HTMLInputElement;
}

function pageTree() {
  return (
    <ToastProvider>
      <ProvidersPage />
    </ToastProvider>
  );
}

function renderPage() {
  const utils = render(pageTree());
  // A FRESH element each rerender: reusing one element object lets React bail
  // out of the subtree (same reference), so the engine switch would never
  // re-render the page — the real app re-renders because SdkProvider's context
  // value changes.
  return { ...utils, rerenderPage: () => utils.rerender(pageTree()) };
}

/** Open p1's edit form and wait for the upstream picker's dead pill to reflect
 *  engine A's ready catalog (ghost is absent from A's lists). */
async function openEditExpectDead() {
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  // The closed FilterSelect shows the raw route plus a "dead" pill once the
  // catalog is ready and ghost is missing.
  await waitFor(() => expect(screen.getByText("dead")).toBeTruthy());
  expect(upstreamInput().value).toBe("outbound:ghost");
}

describe("ProvidersPage catalog gate wiring", () => {
  it("suppresses the dead badge while a NEW engine's catalog fetch is in flight", async () => {
    // Engine A: catalog lands immediately, ghost absent → dead pill.
    setSdk(
      makeGoose(Promise.resolve([{ id: "pool-a" }]), Promise.resolve([{ id: "other-a" }])),
      "http://a",
    );
    const { rerenderPage } = renderPage();
    await openEditExpectDead();

    // Switch to engine B whose catalog fetch never resolves yet. useAsync keeps
    // A's lists on screen; the gate must demote them (engineKey mismatch) so the
    // badge disappears rather than judging B's route against A's stale lists.
    const poolsB = deferred<Pool[]>();
    const outboundsB = deferred<OutboundSpec[]>();
    setSdk(makeGoose(poolsB.promise, outboundsB.promise), "http://b");
    rerenderPage();

    await waitFor(() => expect(screen.queryByText("dead")).toBeNull());
    // The stored route is still shown raw — only the judgement is withheld.
    expect(upstreamInput().value).toBe("outbound:ghost");

    // B's catalog lands WITH ghost live → ready for B, ghost present → no badge.
    await act(async () => {
      poolsB.resolve([{ id: "pool-a" }]);
      outboundsB.resolve([{ id: "ghost" }]);
    });
    await waitFor(() => expect(screen.queryByText("dead")).toBeNull());
  });

  it("suppresses the dead badge after the NEW engine's catalog fetch FAILS", async () => {
    setSdk(
      makeGoose(Promise.resolve([{ id: "pool-a" }]), Promise.resolve([{ id: "other-a" }])),
      "http://a",
    );
    const { rerenderPage } = renderPage();
    await openEditExpectDead();

    // Engine B's fetch rejects: useAsync sets error and keeps A's stale data.
    // The error half of the gate must demote those lists too.
    const poolsB = deferred<Pool[]>();
    const outboundsB = deferred<OutboundSpec[]>();
    setSdk(makeGoose(poolsB.promise, outboundsB.promise), "http://b");
    rerenderPage();
    await act(async () => {
      poolsB.reject(new Error("connection refused"));
      outboundsB.reject(new Error("connection refused"));
    });

    await waitFor(() => expect(screen.queryByText("dead")).toBeNull());
  });

  it("re-badges dead once the CURRENT engine's catalog lands without the route", async () => {
    // Convergence sanity: the suppression is not permanent. Engine B's catalog
    // lands without ghost → ready for B → the dead pill returns.
    setSdk(
      makeGoose(Promise.resolve([{ id: "pool-a" }]), Promise.resolve([{ id: "other-a" }])),
      "http://a",
    );
    const { rerenderPage } = renderPage();
    await openEditExpectDead();

    const poolsB = deferred<Pool[]>();
    const outboundsB = deferred<OutboundSpec[]>();
    setSdk(makeGoose(poolsB.promise, outboundsB.promise), "http://b");
    rerenderPage();
    await waitFor(() => expect(screen.queryByText("dead")).toBeNull());

    await act(async () => {
      poolsB.resolve([{ id: "pool-a" }]);
      outboundsB.resolve([{ id: "still-not-ghost" }]);
    });
    await waitFor(() => expect(screen.getByText("dead")).toBeTruthy());
  });
});