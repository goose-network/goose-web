// @vitest-environment happy-dom
//
// src/pages/InboundsPage.session.wiring.test.tsx — the component-level wiring
// of sticky sessions. The pure suite (InboundsPage.test.ts) proves the RULES
// (badge text, the engine-mirroring pool check, normalize's round-trip); this
// proves the PAGE applies them: the toggle pair actually writes/removes the
// session spec on the save payload, the validation error renders at the field
// and blocks the API call, and the Sessions panel fetches, releases (with the
// no-auth scope riding `undefined`, never ""), re-fetches, and degrades calmly
// on 404/503.

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ToastProvider } from "../components/Notice";
import { InboundsPage } from "./InboundsPage";
import { GooseApiError } from "@goose-network/goose-sdk";
import type { Inbound, StickyView } from "@goose-network/goose-sdk";

// useSdk is the page's only seam onto the engine; swap the whole module for a
// holder the test drives.
const h = vi.hoisted(() => ({ sdk: null as unknown }));
vi.mock("../sdk", () => ({ useSdk: () => h.sdk }));

afterEach(cleanup);

const STICKY: Inbound = {
  id: "in-1",
  protocol: "http",
  listen: "127.0.0.1:18080",
  session: { exclusive: true },
  policy: { pool_id: "p" },
};

const VIEW: StickyView = {
  inboundID: "in-1",
  exclusive: true,
  assignments: [
    {
      scope: "in-1/alice",
      inboundID: "in-1",
      user: "alice",
      outboundID: "direct-1",
      assignedAt: "2026-12-01T10:00:00Z",
    },
    {
      scope: "in-1",
      inboundID: "in-1",
      user: "",
      outboundID: "direct-2",
      assignedAt: "2026-12-01T10:00:01Z",
    },
  ],
  unassigned: [""],
};

interface Calls {
  saved: Inbound[];
  views: string[];
  releases: Array<{ id: string; user: string | undefined }>;
}

/** A stub Goose covering every call the page makes. `view` is what GET
 *  sticky answers — a value, or a thunk that throws (the 404/503 branches). */
function setSdk(opts: {
  inbounds?: Inbound[];
  view?: () => Promise<StickyView>;
  calls: Calls;
}) {
  const goose = {
    listInbounds: () => Promise.resolve(opts.inbounds ?? []),
    createInbound: (d: Inbound) => {
      opts.calls.saved.push(d);
      return Promise.resolve(d);
    },
    deleteInbound: () => Promise.resolve(true),
    getStickySessions: (id: string) => {
      opts.calls.views.push(id);
      return opts.view !== undefined
        ? opts.view()
        : Promise.resolve(VIEW);
    },
    releaseStickySession: (id: string, user?: string) => {
      opts.calls.releases.push({ id, user });
      return Promise.resolve(true);
    },
  };
  h.sdk = {
    goose,
    engineKey: "http://engine",
    connection: { baseUrl: "http://engine" },
    setConnection: () => {},
    connecting: false,
    connectionError: null,
  };
}

function calls(): Calls {
  return { saved: [], views: [], releases: [] };
}

function renderPage() {
  return render(
    <ToastProvider>
      <InboundsPage />
    </ToastProvider>,
  );
}

function stickyToggle(): HTMLInputElement {
  return screen.getByLabelText("Sticky sessions") as HTMLInputElement;
}

function exclusiveToggle(): HTMLInputElement {
  return screen.getByLabelText("Exclusive isolation") as HTMLInputElement;
}

async function openNewForm() {
  fireEvent.click(await screen.findByRole("button", { name: "New inbound" }));
  fireEvent.change(screen.getByLabelText("ID"), { target: { value: "in-new" } });
}

describe("InboundsPage sticky form wiring", () => {
  it("toggle on reveals exclusive; off removes the session from the save payload", async () => {
    const c = calls();
    setSdk({ calls: c });
    renderPage();
    await openNewForm();

    expect(stickyToggle().checked).toBe(false);
    expect(screen.queryByLabelText("Exclusive isolation")).toBeNull();

    fireEvent.click(stickyToggle());
    expect(exclusiveToggle().checked).toBe(false);

    // Off again: the saved JSON must OMIT session entirely (presence is the
    // opt-in), not carry null/undefined.
    fireEvent.click(stickyToggle());
    expect(screen.queryByLabelText("Exclusive isolation")).toBeNull();
    fireEvent.change(screen.getByLabelText("Pool"), { target: { value: "p" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(c.saved.length).toBe(1));
    expect("session" in c.saved[0]!).toBe(false);
  });

  it("exclusive flips the flag, and re-checking sticky restores it", async () => {
    const c = calls();
    setSdk({ calls: c });
    renderPage();
    await openNewForm();
    fireEvent.change(screen.getByLabelText("Pool"), { target: { value: "p" } });

    fireEvent.click(stickyToggle());
    fireEvent.click(exclusiveToggle());
    expect(exclusiveToggle().checked).toBe(true);

    // Uncheck + re-check: the stashed exclusive survives the round trip.
    fireEvent.click(stickyToggle());
    fireEvent.click(stickyToggle());
    expect(exclusiveToggle().checked).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(c.saved.length).toBe(1));
    expect(c.saved[0]!.session).toEqual({ exclusive: true });
  });

  it("never carries one inbound's stashed session into another draft", async () => {
    const c = calls();
    const other: Inbound = {
      id: "in-2",
      protocol: "http",
      listen: "127.0.0.1:18081",
      policy: { pool_id: "p" },
    };
    setSdk({ inbounds: [STICKY, other], calls: c });
    renderPage();

    // Edit the exclusive inbound, uncheck sticky (stashes {exclusive:true}),
    // then open the OTHER inbound without closing this form first.
    fireEvent.click((await screen.findAllByRole("button", { name: "Edit" }))[0]!);
    expect(stickyToggle().checked).toBe(true);
    fireEvent.click(stickyToggle());
    fireEvent.click(screen.getAllByRole("button", { name: "Edit" })[1]!);

    // Opting the other inbound in must start from a clean slate: the previous
    // draft's exclusive flag must NOT ride along.
    fireEvent.click(stickyToggle());
    expect(exclusiveToggle().checked).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(c.saved.length).toBe(1));
    expect(c.saved[0]!.id).toBe("in-2");
    expect(c.saved[0]!.session).toEqual({});
  });

  it("resets the stash between two fresh drafts (New → New)", async () => {
    const c = calls();
    setSdk({ calls: c });
    renderPage();
    await openNewForm();
    fireEvent.click(stickyToggle());
    fireEvent.click(exclusiveToggle());
    fireEvent.click(stickyToggle()); // stashes {exclusive:true}

    // A second "New inbound" without saving must not inherit the stash.
    // (The empty table renders its own "New inbound" action too — take the
    // page-header one.)
    fireEvent.click(screen.getAllByRole("button", { name: "New inbound" })[0]!);
    fireEvent.change(screen.getByLabelText("ID"), { target: { value: "in-new2" } });
    fireEvent.click(stickyToggle());
    expect(exclusiveToggle().checked).toBe(false);
  });

  it("blocks the save with a field error when a session has no pool route", async () => {
    const c = calls();
    setSdk({ calls: c });
    renderPage();
    await openNewForm();
    fireEvent.click(stickyToggle());

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(document.getElementById("inb-session-error")).toBeTruthy(),
    );
    expect(c.saved.length).toBe(0);
    expect(stickyToggle().getAttribute("aria-invalid")).toBe("true");

    // A per-user pool override clears it — the engine accepts that route.
    fireEvent.click(screen.getByRole("button", { name: "Add user" }));
    fireEvent.change(screen.getByLabelText("Per-user pool for user 1"), {
      target: { value: "p2" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(c.saved.length).toBe(1));
    expect(document.getElementById("inb-session-error")).toBeNull();
  });

  it("per-user chain override clears the session route error", async () => {
    const c = calls();
    setSdk({ calls: c });
    renderPage();
    await openNewForm();
    fireEvent.click(stickyToggle());

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(document.getElementById("inb-session-error")).toBeTruthy(),
    );
    expect(c.saved.length).toBe(0);

    // A per-user CHAIN override clears it too: the engine accepts a chain
    // whose last layer distributes when it is a pool, so the form must not
    // demand a pool id here.
    fireEvent.click(screen.getByRole("button", { name: "Add user" }));
    fireEvent.change(screen.getByLabelText("Per-user chain for user 1"), {
      target: { value: "c2" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(c.saved.length).toBe(1));
    expect(document.getElementById("inb-session-error")).toBeNull();
    expect(c.saved[0]!.users?.[0]?.policy?.chain_id).toBe("c2");
  });
});

describe("InboundsPage sticky panel wiring", () => {
  async function openPanel() {
    fireEvent.click(await screen.findByRole("button", { name: "Sessions for in-1" }));
    await screen.findByTestId("sticky-sessions");
  }

  it("badges the sticky row and shows assignments, no-auth scopes and the fail-closed warning", async () => {
    const c = calls();
    setSdk({ inbounds: [STICKY], calls: c });
    renderPage();

    expect(await screen.findByText("sticky·exclusive")).toBeTruthy();
    await openPanel();
    await waitFor(() => expect(c.views).toEqual(["in-1"]));

    expect(await screen.findByText("alice")).toBeTruthy();
    expect(screen.getByText("direct-1")).toBeTruthy();
    expect(screen.getByText("direct-2")).toBeTruthy();
    // The no-auth assignment spells out; the unassigned "" scope rides the
    // fail-closed warning's name list.
    expect(screen.getAllByText("(no auth)").length).toBe(1);
    expect(
      screen.getByText(/Fail closed — no exit assigned: \(no auth\)/),
    ).toBeTruthy();
    expect(screen.getByText("exclusive")).toBeTruthy();
  });

  it("releases the no-auth scope with undefined (never \"\") and re-fetches", async () => {
    const c = calls();
    setSdk({ inbounds: [STICKY], calls: c });
    renderPage();
    await openPanel();
    await screen.findByText("direct-2");

    // Two Release buttons: alice's row first, the no-auth row second.
    const releases = screen.getAllByRole("button", { name: "Release" });
    fireEvent.click(releases[1]!);
    fireEvent.click(screen.getByRole("button", { name: "Confirm release" }));

    await waitFor(() =>
      expect(c.releases).toEqual([{ id: "in-1", user: undefined }]),
    );
    // The panel re-fetches after the release, and the toast confirms it.
    await waitFor(() => expect(c.views.length).toBe(2));
    expect(await screen.findByText(/Released \(no auth\) on/)).toBeTruthy();
  });

  it("releases a named user with the username", async () => {
    const c = calls();
    setSdk({ inbounds: [STICKY], calls: c });
    renderPage();
    await openPanel();
    await screen.findByText("alice");

    fireEvent.click(screen.getAllByRole("button", { name: "Release" })[0]!);
    fireEvent.click(screen.getByRole("button", { name: "Confirm release" }));
    await waitFor(() =>
      expect(c.releases).toEqual([{ id: "in-1", user: "alice" }]),
    );
  });

  it("answers a 404 with a calm notice and a close offer", async () => {
    const c = calls();
    setSdk({
      inbounds: [STICKY],
      view: () => Promise.reject(new GooseApiError(404, {}, "not found")),
      calls: c,
    });
    renderPage();
    await openPanel();

    expect(await screen.findByText(/has no sticky sessions/)).toBeTruthy();
    // Both the head and the notice offer Close; either dismisses the panel.
    fireEvent.click(screen.getAllByRole("button", { name: "Close" })[0]!);
    await waitFor(() => expect(screen.queryByTestId("sticky-sessions")).toBeNull());
  });

  it("answers a 503 with the older-engine notice", async () => {
    const c = calls();
    setSdk({
      inbounds: [STICKY],
      view: () =>
        Promise.reject(new GooseApiError(503, {}, "sticky sessions unavailable")),
      calls: c,
    });
    renderPage();
    await openPanel();
    expect(
      await screen.findByText(/no sticky-session support/),
    ).toBeTruthy();
  });

  it("keeps the edit draft alive while the panel is open", async () => {
    const c = calls();
    setSdk({ inbounds: [STICKY], calls: c });
    renderPage();

    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Listen address"), {
      target: { value: "127.0.0.1:19999" },
    });
    await openPanel();
    await screen.findByText("alice");

    // The panel is a view, not an editor: the dirty form keeps its draft.
    expect(
      (screen.getByLabelText("Listen address") as HTMLInputElement).value,
    ).toBe("127.0.0.1:19999");
  });
});