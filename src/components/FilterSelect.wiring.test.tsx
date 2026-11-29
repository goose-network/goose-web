// @vitest-environment happy-dom
//
// src/components/FilterSelect.wiring.test.tsx — the event-shell wiring around
// the pure dismissCommit/displayLabel logic. The pure suite proves WHAT a
// dismissal should commit; this proves the component actually CALLS onChange on
// the blur/click-away path (and only once), keeps Esc a discard, and never
// commits when the reader merely clicks the panel's chrome or clicks away with
// an empty query. These are the regressions a pure-function suite cannot see:
// removing the dismiss→onChange call, or the once-only guard, leaves every pure
// test green while the live "type a route, click Save" no-op returns.

import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { FilterSelect, type RouteMetric } from "./FilterSelect";
import type { OptionGroup } from "./StringList";

afterEach(cleanup);

const GROUPS: OptionGroup[] = [
  { label: "Pools", options: [{ value: "fast", label: "fast" }] },
  {
    label: "Outbounds",
    options: [
      { value: "relay-a", label: "relay-a" },
      { value: "relay-b", label: "relay-b" },
    ],
  },
];

const DEAD_GROUPS: OptionGroup[] = [
  {
    label: "Current",
    options: [
      { value: "outbound:gone", label: "outbound:gone — missing from engine, route dead" },
    ],
  },
];

/** Render the picker as a controlled field (onChange feeds value back, like the
 *  real form) plus an outside "Save" button to click away to. `calls` records
 *  every committed value in order, so a double-commit is visible. */
function setup(opts: {
  value?: string;
  allowCustom?: boolean;
  groups?: OptionGroup[];
  metrics?: ReadonlyMap<string, RouteMetric>;
} = {}) {
  const calls: string[] = [];
  const initial = opts.value ?? "";
  const groups = opts.groups ?? GROUPS;
  const allowCustom = opts.allowCustom ?? true;
  const metrics = opts.metrics;
  function Harness() {
    const [v, setV] = useState(initial);
    return (
      <>
        <FilterSelect
          id="up"
          value={v}
          onChange={(next) => {
            calls.push(next);
            setV(next);
          }}
          groups={groups}
          placeholder="(direct)"
          allowCustom={allowCustom}
          metrics={metrics}
        />
        <button type="button">Save</button>
      </>
    );
  }
  render(<Harness />);
  const input = screen.getByRole("combobox") as HTMLInputElement;
  const save = screen.getByRole("button", { name: "Save" });
  return { calls, input, save };
}

describe("FilterSelect dismissal wiring", () => {
  it("click-away (Save pointerdown) commits the typed custom route — the no-op fix", () => {
    const { calls, input, save } = setup();
    fireEvent.click(input); // open
    fireEvent.change(input, { target: { value: "chain:hop" } });
    fireEvent.pointerDown(save); // document click-away → dismiss(true)
    expect(calls).toEqual(["chain:hop"]);
  });

  it("blur (focus leaving the widget) commits the typed route", () => {
    const { calls, input, save } = setup();
    fireEvent.click(input);
    fireEvent.change(input, { target: { value: "outbound:my-exit" } });
    fireEvent.focusOut(input, { relatedTarget: save });
    expect(calls).toEqual(["outbound:my-exit"]);
  });

  it("commits an exact option id on click-away even when allowCustom is false", () => {
    const { calls, input, save } = setup({ allowCustom: false });
    fireEvent.click(input);
    fireEvent.change(input, { target: { value: "relay-a" } });
    fireEvent.pointerDown(save);
    expect(calls).toEqual(["relay-a"]);
  });

  it("does NOT commit a partial filter when allowCustom is false", () => {
    const { calls, input, save } = setup({ allowCustom: false, value: "fast" });
    fireEvent.click(input);
    fireEvent.change(input, { target: { value: "rel" } }); // names no exact option
    fireEvent.pointerDown(save);
    expect(calls).toEqual([]);
    expect(input.value).toBe("fast"); // stored value preserved
  });

  it("one Save click (pointerdown THEN blur, no render between) commits exactly once", () => {
    const { calls, input, save } = setup();
    fireEvent.click(input);
    fireEvent.change(input, { target: { value: "chain:hop" } });
    // Dispatch both halves of a single click inside ONE act so React does not
    // re-render between them — the once-only guard / query reset must carry the
    // exactly-once property themselves, not rely on the render-time ref sync.
    act(() => {
      save.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
      input.dispatchEvent(
        new FocusEvent("focusout", { bubbles: true, relatedTarget: save }),
      );
    });
    expect(calls).toEqual(["chain:hop"]); // not ["chain:hop", "chain:hop"]
  });

  it("a blur AFTER a committed click-away (post-render) still commits nothing", () => {
    // A late blur arriving once the box has closed must be a no-op. The openRef
    // guard and the query reset are redundant by design (defense in depth): in
    // every natural flow a closed box also has an empty query, so either alone
    // suffices — this pins the user-visible property, not one mechanism.
    const { calls, input, save } = setup();
    fireEvent.click(input);
    fireEvent.change(input, { target: { value: "chain:hop" } });
    fireEvent.pointerDown(save); // commits, closes; React re-renders
    expect(calls).toEqual(["chain:hop"]);
    fireEvent.focusOut(input, { relatedTarget: save }); // late blur, box closed
    expect(calls).toEqual(["chain:hop"]); // no second commit
  });

  it("click-away commits against groups that loaded WHILE the box was open", () => {
    // The stale-dismissRef regression: the document pointerdown handler is
    // subscribed once per open and must call the LATEST dismiss closure. A
    // chain-layer picker (allowCustom=false) opened before its groups load
    // would otherwise commit against the first-render empty groups: the exact
    // id typed after the load matches nothing stale → silently discarded.
    const calls: string[] = [];
    const LOADED: OptionGroup[] = [
      { label: "Outbounds", options: [{ value: "relay-a", label: "relay-a" }] },
    ];
    function Harness({ groups }: { groups: OptionGroup[] }) {
      const [v, setV] = useState("");
      return (
        <>
          <FilterSelect
            id="up"
            value={v}
            onChange={(next) => {
              calls.push(next);
              setV(next);
            }}
            groups={groups}
            placeholder="(choose)"
            allowCustom={false}
          />
          <button type="button">Save</button>
        </>
      );
    }
    const utils = render(<Harness groups={[]} />);
    const input = screen.getByRole("combobox") as HTMLInputElement;
    const save = screen.getByRole("button", { name: "Save" });
    fireEvent.click(input); // open while groups are still empty
    fireEvent.change(input, { target: { value: "relay-a" } }); // exact id, not yet offerable
    utils.rerender(<Harness groups={LOADED} />); // catalog lands; box stays open
    fireEvent.pointerDown(save); // click-away must see the LOADED groups
    expect(calls).toEqual(["relay-a"]);
  });

  it("Esc discards the typed query without committing and closes the box", () => {
    const { calls, input } = setup({ value: "fast" });
    fireEvent.click(input);
    fireEvent.change(input, { target: { value: "chain:hop" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(calls).toEqual([]);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(input.value).toBe("fast"); // reverted to the raw stored value
  });

  it("an empty click-away does not clear the stored value", () => {
    const { calls, input, save } = setup({ value: "fast" });
    fireEvent.click(input); // open, type nothing
    fireEvent.pointerDown(save);
    expect(calls).toEqual([]);
    expect(input.value).toBe("fast");
  });

  it("clicking panel chrome (a group header) prevents default and commits nothing", () => {
    const { calls, input } = setup();
    fireEvent.click(input);
    fireEvent.change(input, { target: { value: "rel" } }); // partial filter
    const header = screen.getByText("Outbounds"); // a non-focusable group header
    // The panel must cancel pointerdown so the click never blurs the input (a
    // blur would dismiss AND commit the partial query). fireEvent returns false
    // when the event's default was prevented.
    const notCanceled = fireEvent.pointerDown(header);
    expect(notCanceled).toBe(false);
    expect(calls).toEqual([]);
    expect(screen.getByRole("listbox")).toBeTruthy(); // box stays open
  });
});

describe("FilterSelect closed trigger (raw value + badge pill)", () => {
  it("shows the RAW value, not the badged label — the warning rides in a pill", () => {
    const { input } = setup({ value: "outbound:gone", groups: DEAD_GROUPS });
    expect(input.value).toBe("outbound:gone");
    expect(input.value).not.toContain("missing from engine");
    const pill = screen.getByText("dead");
    expect(pill.className).toContain("fail");
    expect(pill.getAttribute("title")).toContain("missing from engine");
  });

  it("shows a rotates warn pill for a provider-fed outbound, raw value in the input", () => {
    const groups: OptionGroup[] = [
      {
        label: "Outbounds",
        options: [
          {
            value: "outbound:openrung-relay_x",
            label: "outbound:openrung-relay_x — provider-fed, id rotates",
          },
        ],
      },
    ];
    const { input } = setup({ value: "outbound:openrung-relay_x", groups });
    expect(input.value).toBe("outbound:openrung-relay_x");
    const pill = screen.getByText("rotates");
    expect(pill.className).toContain("warn");
  });

  it("caret-editing the closed trigger filters on the raw route, never the badge words", () => {
    const { calls, input, save } = setup({ value: "outbound:gone", groups: DEAD_GROUPS });
    fireEvent.focus(input); // closed → select all
    // Move the caret to the end (deselect) and type one char: the old suffixed
    // label would drag "— missing from engine, route dead" into the query.
    input.setSelectionRange(input.value.length, input.value.length);
    fireEvent.change(input, { target: { value: `${input.value}x` } });
    fireEvent.pointerDown(save);
    expect(calls).toEqual(["outbound:gonex"]);
  });

  it("opening the box starts an empty filter; the dead option keeps its full label", () => {
    const { input } = setup({ value: "outbound:gone", groups: DEAD_GROUPS });
    fireEvent.click(input);
    expect(input.value).toBe(""); // query reset, not the stored label
    expect(screen.getByRole("option", { name: /missing from engine/ })).toBeTruthy();
  });

  it("shows no badge pill for a plain route or for direct's descriptive suffix", () => {
    const groups: OptionGroup[] = [
      { label: "Special", options: [{ value: "direct", label: "direct — the engine host's network" }] },
      { label: "Outbounds", options: [{ value: "outbound:static-a", label: "outbound:static-a" }] },
    ];
    const { input } = setup({ value: "outbound:static-a", groups });
    expect(input.value).toBe("outbound:static-a");
    expect(screen.queryByText("dead")).toBeNull();
    expect(screen.queryByText("rotates")).toBeNull();
    expect(screen.queryByText("not a route")).toBeNull();
  });

  it("an unchosen field (value '') keeps the hint in the placeholder attribute, not the value", () => {
    // The chain-layer negative path relies on this: an unchosen row's VALUE is
    // "" (so a commit can never carry decoration text) while its hint rides in
    // the native placeholder attribute — identical appearance, no edit leak.
    const { input } = setup({ value: "" });
    expect(input.value).toBe("");
    expect(input.getAttribute("placeholder")).toBe("(direct)");
    expect(screen.queryByText("dead")).toBeNull();
  });

  it("caret-editing a closed EMPTY trigger never commits placeholder fragments", () => {
    // The regression the placeholder-as-value shape enabled: focus selects
    // "(direct — blank)", the reader moves the caret and deletes part of it,
    // clicks Save — the fragment ("(direct") passes upstreamRoute as a bare id
    // and saves as a route the engine cannot resolve. With the hint in the
    // attribute, the value starts "" so there is nothing to fragment.
    const { calls, input, save } = setup({ value: "" });
    fireEvent.focus(input); // closed → select all (of "")
    input.setSelectionRange(0, 0);
    fireEvent.change(input, { target: { value: "x" } }); // reader types a real route char
    fireEvent.pointerDown(save);
    expect(calls).toEqual(["x"]); // only what the reader typed, never "(direct…"
  });
});
