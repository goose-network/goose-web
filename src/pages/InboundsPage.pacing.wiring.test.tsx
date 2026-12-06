// @vitest-environment happy-dom
//
// src/pages/InboundsPage.pacing.wiring.test.tsx — the component-level wiring
// of anti-scraping pacing. The pure suite (InboundsPage.test.ts) proves the
// RULES (badge mirrors Active(), the engine-mirroring negative check,
// normalize's round-trip); this proves the PAGE applies them: the toggle
// actually writes/removes the pacing spec on the save payload, the six knobs
// edit it (including a fractional rate), a negative knob renders the field
// error and blocks the API call, and the stash never rides into another draft.

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ToastProvider } from "../components/Notice";
import { InboundsPage } from "./InboundsPage";
import type { Inbound } from "@goose-network/goose-sdk";

// useSdk is the page's only seam onto the engine; swap the whole module for a
// holder the test drives.
const h = vi.hoisted(() => ({ sdk: null as unknown }));
vi.mock("../sdk", () => ({ useSdk: () => h.sdk }));

afterEach(cleanup);

const PACED: Inbound = {
  id: "in-1",
  protocol: "http",
  listen: "127.0.0.1:18080",
  pacing: { concurrency: 2, rate_per_second: 0.5, delay_mean_ms: 1200, delay_stddev_ms: 400 },
  policy: { pool_id: "p" },
};

interface Calls {
  saved: Inbound[];
}

function setSdk(opts: { inbounds?: Inbound[]; calls: Calls }) {
  const goose = {
    listInbounds: () => Promise.resolve(opts.inbounds ?? []),
    createInbound: (d: Inbound) => {
      opts.calls.saved.push(d);
      return Promise.resolve(d);
    },
    deleteInbound: () => Promise.resolve(true),
    getStickySessions: () => Promise.resolve({ assignments: [], unassigned: [] }),
    releaseStickySession: () => Promise.resolve(true),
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
  return { saved: [] };
}

function renderPage() {
  return render(
    <ToastProvider>
      <InboundsPage />
    </ToastProvider>,
  );
}

function pacingToggle(): HTMLInputElement {
  return screen.getByLabelText("Anti-scraping pacing") as HTMLInputElement;
}

async function openNewForm() {
  fireEvent.click(await screen.findByRole("button", { name: "New inbound" }));
  fireEvent.change(screen.getByLabelText("ID"), { target: { value: "in-new" } });
}

describe("InboundsPage pacing form wiring", () => {
  it("toggle on reveals the knobs; off removes pacing from the save payload", async () => {
    const c = calls();
    setSdk({ calls: c });
    renderPage();
    await openNewForm();

    expect(pacingToggle().checked).toBe(false);
    expect(screen.queryByLabelText("Concurrency")).toBeNull();

    fireEvent.click(pacingToggle());
    expect(screen.getByLabelText("Concurrency")).toBeTruthy();
    expect(screen.getByLabelText("Rate / second")).toBeTruthy();
    expect(screen.getByLabelText("Burst")).toBeTruthy();
    expect(screen.getByLabelText("Delay mean (ms)")).toBeTruthy();
    expect(screen.getByLabelText("Delay stddev (ms)")).toBeTruthy();
    expect(screen.getByLabelText("Delay max (ms)")).toBeTruthy();

    // Off again: the saved JSON must OMIT pacing entirely (presence is the
    // opt-in), not carry null/undefined.
    fireEvent.click(pacingToggle());
    expect(screen.queryByLabelText("Concurrency")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(c.saved.length).toBe(1));
    expect("pacing" in c.saved[0]!).toBe(false);
  });

  it("edits the knobs (including a fractional rate) onto the save payload", async () => {
    const c = calls();
    setSdk({ calls: c });
    renderPage();
    await openNewForm();
    fireEvent.click(pacingToggle());

    fireEvent.change(screen.getByLabelText("Concurrency"), { target: { value: "3" } });
    fireEvent.change(screen.getByLabelText("Rate / second"), { target: { value: "0.5" } });
    fireEvent.change(screen.getByLabelText("Burst"), { target: { value: "2" } });
    fireEvent.change(screen.getByLabelText("Delay mean (ms)"), { target: { value: "1200" } });
    fireEvent.change(screen.getByLabelText("Delay stddev (ms)"), { target: { value: "400" } });
    fireEvent.change(screen.getByLabelText("Delay max (ms)"), { target: { value: "3000" } });

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(c.saved.length).toBe(1));
    expect(c.saved[0]!.pacing).toEqual({
      concurrency: 3,
      rate_per_second: 0.5,
      burst: 2,
      delay_mean_ms: 1200,
      delay_stddev_ms: 400,
      delay_max_ms: 3000,
    });
  });

  it("uncheck + re-check restores the stashed knobs", async () => {
    const c = calls();
    setSdk({ calls: c });
    renderPage();
    await openNewForm();
    fireEvent.click(pacingToggle());
    fireEvent.change(screen.getByLabelText("Concurrency"), { target: { value: "4" } });
    fireEvent.change(screen.getByLabelText("Delay mean (ms)"), { target: { value: "900" } });

    fireEvent.click(pacingToggle()); // stashes {concurrency:4, delay_mean_ms:900}
    fireEvent.click(pacingToggle()); // restores
    expect((screen.getByLabelText("Concurrency") as HTMLInputElement).value).toBe("4");
    expect((screen.getByLabelText("Delay mean (ms)") as HTMLInputElement).value).toBe("900");

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(c.saved.length).toBe(1));
    expect(c.saved[0]!.pacing).toEqual({ concurrency: 4, delay_mean_ms: 900 });
  });

  it("never carries one inbound's stashed pacing into another draft", async () => {
    const c = calls();
    const other: Inbound = {
      id: "in-2",
      protocol: "http",
      listen: "127.0.0.1:18081",
      policy: { pool_id: "p" },
    };
    setSdk({ inbounds: [PACED, other], calls: c });
    renderPage();

    // Edit the paced inbound, uncheck pacing (stashes its knobs), then open
    // the OTHER inbound without closing this form first.
    fireEvent.click((await screen.findAllByRole("button", { name: "Edit" }))[0]!);
    expect(pacingToggle().checked).toBe(true);
    fireEvent.click(pacingToggle());
    fireEvent.click(screen.getAllByRole("button", { name: "Edit" })[1]!);

    // Opting the other inbound in must start from a clean slate.
    fireEvent.click(pacingToggle());
    expect((screen.getByLabelText("Concurrency") as HTMLInputElement).value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(c.saved.length).toBe(1));
    expect(c.saved[0]!.id).toBe("in-2");
    expect(c.saved[0]!.pacing).toEqual({});
  });

  it("resets the stash between two fresh drafts (New → New)", async () => {
    const c = calls();
    setSdk({ calls: c });
    renderPage();
    await openNewForm();
    fireEvent.click(pacingToggle());
    fireEvent.change(screen.getByLabelText("Concurrency"), { target: { value: "7" } });
    fireEvent.click(pacingToggle()); // stashes {concurrency:7}

    fireEvent.click(screen.getAllByRole("button", { name: "New inbound" })[0]!);
    fireEvent.change(screen.getByLabelText("ID"), { target: { value: "in-new2" } });
    fireEvent.click(pacingToggle());
    expect((screen.getByLabelText("Concurrency") as HTMLInputElement).value).toBe("");
  });

  it("blocks the save with a field error on a negative knob", async () => {
    const c = calls();
    setSdk({ calls: c });
    renderPage();
    await openNewForm();
    fireEvent.click(pacingToggle());
    fireEvent.change(screen.getByLabelText("Concurrency"), { target: { value: "-1" } });

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(document.getElementById("inb-pacing-error")).toBeTruthy(),
    );
    expect(c.saved.length).toBe(0);
    expect(pacingToggle().getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById("inb-pacing-error")!.textContent).toBe(
      "pacing.concurrency must not be negative",
    );

    // Correcting the knob clears the error and lets the save through.
    fireEvent.change(screen.getByLabelText("Concurrency"), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(c.saved.length).toBe(1));
    expect(document.getElementById("inb-pacing-error")).toBeNull();
  });

  it("badges an actively-paced row, but not an inert one", async () => {
    const c = calls();
    const inert: Inbound = {
      id: "in-2",
      protocol: "http",
      listen: "127.0.0.1:18081",
      pacing: {},
      policy: { pool_id: "p" },
    };
    setSdk({ inbounds: [PACED, inert], calls: c });
    renderPage();

    expect(await screen.findByText("paced")).toBeTruthy();
    // Only the active row badges; the inert {} spec saves fine but shapes nothing.
    expect(screen.getAllByText("paced").length).toBe(1);
  });
});
