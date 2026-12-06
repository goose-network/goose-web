// src/pages/InboundsPage.tsx — CRUD over inbound listeners.

import { useMemo, useRef, useState } from "react";
import { useSdk } from "../sdk";
import { useResource } from "../useResource";
import { errMessage, useAsync } from "../useAsync";
import { collect, hostPort, required } from "../validate";
import { formatTime } from "../format";
import { PageHeader } from "../components/PageHeader";
import { DataTable, EmptyState, type Column } from "../components/DataTable";
import { FormCard } from "../components/FormCard";
import { ConfirmButton } from "../components/ConfirmButton";
import { Notice, useToast } from "../components/Notice";
import { SearchInput, matches } from "../components/SearchInput";
import { CheckField, NumberField, SelectField, TextField, FieldGroup } from "../components/fields";
import { KvEditor } from "../components/KvEditor";
import { Goose, GooseApiError } from "@goose-network/goose-sdk";
import type { Inbound, SessionAssignment, SessionSpec, StickyView } from "@goose-network/goose-sdk";
import type { components } from "@goose-network/goose-sdk";
import type { FilterSpec } from "./poolTypes";
import { FILTERS, filterExample } from "./poolExamples";

type User = components["schemas"]["config.User"];
type Policy = components["schemas"]["config.InboundPolicy"];
type PacingSpec = components["schemas"]["config.PacingSpec"];

export function InboundsPage() {
  const { goose } = useSdk();
  const [filter, setFilter] = useState("");
  // The inbound whose sticky bindings are on show below the table (null =
  // no panel). Separate from the form draft: viewing sessions never touches
  // the dirty-form guard.
  const [sessionsFor, setSessionsFor] = useState<string | null>(null);

  const r = useResource<Inbound>({
    api: {
      list: () => goose.listInbounds(),
      save: (d) => goose.createInbound(d),
      remove: (id) => goose.deleteInbound(id),
    },
    deps: [goose],
    idOf: (i) => i.id ?? "",
    blank: () => ({
      id: "",
      protocol: "http",
      listen: "127.0.0.1:8080",
      users: [],
      policy: {},
    }),
    normalize,
    noun: "inbound",
    validate: (d) =>
      collect({
        id: required(d.id, "An ID is required"),
        listen: hostPort(d.listen, "Use host:port, e.g. 127.0.0.1:8080"),
        session: sessionRouteError(d),
        pacing: pacingError(d),
      }),
  });

  // Bumped on every open so the form re-mounts even when the draft identity
  // repeats (New → New, or re-opening the same row): local form state — the
  // stashed session spec — belongs to ONE edit, never the next draft opened
  // without closing this form first.
  const [formEpoch, setFormEpoch] = useState(0);
  const openCreate = () => {
    setFormEpoch((e) => e + 1);
    r.startCreate();
  };
  const openEdit = (i: Inbound) => {
    setFormEpoch((e) => e + 1);
    r.startEdit(i);
  };

  const items = useMemo(
    () =>
      r.items.filter((i) =>
        matches(`${i.id ?? ""} ${i.protocol ?? ""} ${i.listen ?? ""}`, filter),
      ),
    [r.items, filter],
  );

  const columns: Array<Column<Inbound>> = [
    { key: "id", header: "ID", className: "mono", render: (i) => i.id },
    {
      key: "protocol",
      header: "Protocol",
      render: (i) => <span className="pill">{i.protocol ?? ""}</span>,
    },
    { key: "listen", header: "Listen", className: "mono", render: (i) => i.listen },
    {
      key: "users",
      header: "Users",
      render: (i) =>
        (i.users ?? []).length === 0 ? (
          <span className="hint" style={{ margin: 0 }}>
            no auth
          </span>
        ) : (
          (i.users ?? []).length
        ),
    },
    {
      key: "chain",
      header: "Routing",
      className: "mono",
      render: (i) => {
        const sticky = sessionLabel(i.session);
        const paced = pacingLabel(i.pacing);
        return (
          <>
            {routingLabel(i.policy)}
            {sticky !== null && (
              <>
                {" "}
                <span className="pill ok">{sticky}</span>
              </>
            )}
            {paced !== null && (
              <>
                {" "}
                <span className="pill">{paced}</span>
              </>
            )}
          </>
        );
      },
    },
    {
      key: "actions",
      header: <span className="sr-only">Actions</span>,
      className: "actions",
      render: (i) => (
        <>
          {i.session !== undefined && (
            <>
              <button
                type="button"
                className="ghost"
                aria-label={`Sessions for ${i.id ?? ""}`}
                aria-expanded={sessionsFor === (i.id ?? "")}
                onClick={() =>
                  setSessionsFor((cur) => (cur === (i.id ?? "") ? null : (i.id ?? "")))
                }
              >
                Sessions
              </button>{" "}
            </>
          )}
          <button type="button" className="ghost" onClick={() => openEdit(i)}>
            Edit
          </button>{" "}
          <ConfirmButton onConfirm={() => void r.remove(i)} title={`Delete ${i.id ?? ""}`} />
        </>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title="Inbounds"
        sub="HTTP/SOCKS5 listeners clients connect to. Changes apply live."
        actions={
          <button type="button" className="primary" onClick={openCreate}>
            New inbound
          </button>
        }
      />

      {r.draft !== null && (
        <FormCard
          title={r.isNew ? "New inbound" : `Edit ${r.idOf(r.draft)}`}
          onSave={() => void r.save()}
          onCancel={r.cancel}
          saving={r.saving}
          dirty
          error={r.saveError}
          onDismissError={r.dismissSaveError}
        >
          <InboundForm
            // Re-mount on every open (formEpoch): the form's local state — the
            // stashed session spec — belongs to ONE inbound's edit. Edit B
            // while A's form is still open swaps the draft without unmounting
            // anything, so without a fresh key A's stash would ride into B.
            key={formEpoch}
            draft={r.draft}
            setDraft={r.setDraft}
            fieldErrors={r.fieldErrors}
            idLocked={!r.isNew}
          />
        </FormCard>
      )}

      <div className="filter-bar">
        <SearchInput id="inbound-filter" value={filter} onChange={setFilter} placeholder="Filter by id, protocol, listen…" />
        <span className="hint" style={{ margin: 0, alignSelf: "center" }}>
          {items.length} of {r.items.length}
        </span>
      </div>

      <div className="card">
        <DataTable
          caption="Inbound listeners"
          columns={columns}
          rows={items}
          rowKey={(i) => i.id ?? ""}
          loading={r.loading}
          error={r.error}
          onRetry={r.reload}
          empty={
            r.items.length === 0 ? (
              <EmptyState
                title="No inbounds configured"
                hint="Clients need at least one listener to connect through."
                action={
                  <button type="button" className="primary" onClick={openCreate}>
                    New inbound
                  </button>
                }
              />
            ) : (
              <EmptyState title="No inbounds match" hint={`Nothing matches “${filter}”.`} />
            )
          }
        />
      </div>

      {sessionsFor !== null && (
        <SessionsPanel
          // Re-mount per inbound so the fetch state (and any 404/503 notice)
          // belongs to the inbound on show, never the previously viewed one.
          key={sessionsFor}
          inboundID={sessionsFor}
          onClose={() => setSessionsFor(null)}
        />
      )}
    </>
  );
}

// The routing label mirrors the engine's resolution order (chain, then
// outbound, then pool) so the table's Routing column stays honest.
export function routingLabel(policy: Policy | undefined): string {
  if (policy?.chain_id) return `chain ${policy.chain_id}`;
  if (policy?.outbound_id) return `outbound ${policy.outbound_id}`;
  if (policy?.pool_id) return `pool ${policy.pool_id}`;
  return "any";
}

// sessionLabel badges a sticky inbound in the Routing column. Presence of
// the session object opts in (the engine's Sticky() is s != nil), so an
// empty {} is still sticky. null = not sticky, no badge.
export function sessionLabel(session: SessionSpec | undefined): string | null {
  if (session === undefined) return null;
  return session.exclusive === true ? "sticky·exclusive" : "sticky";
}

// sessionRouteError mirrors the engine's validateInboundSession exactly: a
// session needs a pool or chain route — the inbound's policy.pool_id or
// policy.chain_id, or any user's pool_id/chain_id override. Chains are
// accepted because their last layer distributes when it is a pool (the
// router pins it per scope); outbound-only routes are still rejected, and
// empty-string ids are not routes. The form must not be stricter than the
// API it saves to.
export function sessionRouteError(draft: Inbound): string | null {
  if (draft.session === undefined) return null;
  if (draft.policy?.pool_id || draft.policy?.chain_id) return null;
  if ((draft.users ?? []).some((u) => u.policy?.pool_id || u.policy?.chain_id))
    return null;
  return "Sticky sessions need a pool or chain route: set the pool or chain, or a per-user override.";
}

// pacingActive mirrors the engine's PacingSpec.Active(): any one of the six
// shaping knobs being positive turns the gate on (the four per-exit knobs plus
// total_concurrency / total_rate_per_second). A present-but-all-zero spec is
// inert (burst or total_burst alone sizes a bucket that does not exist), so it
// gets no badge — the table must not claim pacing the engine will not apply.
function pacingActive(p: PacingSpec): boolean {
  return (
    (p.concurrency ?? 0) > 0 ||
    (p.rate_per_second ?? 0) > 0 ||
    (p.delay_mean_ms ?? 0) > 0 ||
    (p.delay_stddev_ms ?? 0) > 0 ||
    (p.total_concurrency ?? 0) > 0 ||
    (p.total_rate_per_second ?? 0) > 0
  );
}

// pacingLabel badges an actively-paced inbound in the Routing column. Unlike
// sticky (presence is the opt-in), pacing needs a positive knob: an empty or
// all-zero spec saves fine but shapes nothing, so it stays unbadged.
export function pacingLabel(pacing: PacingSpec | undefined): string | null {
  if (pacing === undefined || !pacingActive(pacing)) return null;
  return "paced";
}

// pacingError mirrors the engine's validateInboundPacing exactly: negative
// knobs are 400s at write time (Normalize would silently turn them into
// "off"), so the form catches them at the field. Over-cap values are NOT
// rejected — the engine clamps them, and the form must not be stricter than
// the API it saves to. Order matches the engine's switch so the first
// offending knob is the one named.
export function pacingError(draft: Inbound): string | null {
  const p = draft.pacing;
  if (p === undefined) return null;
  if ((p.concurrency ?? 0) < 0) return "pacing.concurrency must not be negative";
  if ((p.rate_per_second ?? 0) < 0) return "pacing.rate_per_second must not be negative";
  if ((p.burst ?? 0) < 0) return "pacing.burst must not be negative";
  if ((p.total_concurrency ?? 0) < 0) return "pacing.total_concurrency must not be negative";
  if ((p.total_rate_per_second ?? 0) < 0) return "pacing.total_rate_per_second must not be negative";
  if ((p.total_burst ?? 0) < 0) return "pacing.total_burst must not be negative";
  if ((p.delay_mean_ms ?? 0) < 0 || (p.delay_stddev_ms ?? 0) < 0 || (p.delay_max_ms ?? 0) < 0)
    return "pacing delay parameters must not be negative";
  return null;
}

// The empty username names the no-auth scope of a userless inbound; the
// panel spells it out instead of showing a blank cell.
function userLabel(user: string | undefined): string {
  return user === undefined || user === "" ? "(no auth)" : user;
}

// The panel's fetch outcome. useAsync flattens errors to strings, which
// loses the HTTP status the 404/503 branches need, so the fetch itself
// captures the status and always resolves — useAsync still provides the
// run sequencing and reload.
type SessionsFetch =
  | { kind: "ok"; view: StickyView }
  | { kind: "gone" }
  | { kind: "unavailable" }
  | { kind: "error"; message: string };

async function fetchSessions(goose: Goose, inboundID: string): Promise<SessionsFetch> {
  try {
    return { kind: "ok", view: await goose.getStickySessions(inboundID) };
  } catch (err) {
    if (err instanceof GooseApiError && err.status === 404) return { kind: "gone" };
    if (err instanceof GooseApiError && err.status === 503) return { kind: "unavailable" };
    return { kind: "error", message: errMessage(err) };
  }
}

// SessionsPanel shows one saved sticky inbound's durable bindings below the
// table (the ProvidersStatusCard placement — a view, not an editor, so it
// stays out of the form/dirty-guard flow). Release drops one binding and the
// engine re-runs distribution immediately; the panel re-fetches to show
// where the scope landed.
function SessionsPanel({
  inboundID,
  onClose,
}: {
  inboundID: string;
  onClose: () => void;
}) {
  const { goose } = useSdk();
  const { toast } = useToast();
  const { data, loading, reload } = useAsync(
    () => fetchSessions(goose, inboundID),
    [goose, inboundID],
  );

  const release = async (user: string | undefined) => {
    try {
      const ok = await goose.releaseStickySession(inboundID, user || undefined);
      toast(
        ok
          ? `Released ${userLabel(user)} on “${inboundID}”`
          : `No binding for ${userLabel(user)} on “${inboundID}”`,
        ok ? "good" : "bad",
      );
    } catch (err) {
      toast(`Could not release ${userLabel(user)}: ${errMessage(err)}`, "bad");
    }
    reload();
  };

  const view = data?.kind === "ok" ? data.view : undefined;
  const assignments = view?.assignments ?? [];
  const unassigned = view?.unassigned ?? [];

  const columns: Array<Column<SessionAssignment>> = [
    {
      key: "user",
      header: "User",
      render: (a) =>
        a.user === undefined || a.user === "" ? (
          <span className="hint" style={{ margin: 0 }}>
            (no auth)
          </span>
        ) : (
          <span className="mono">{a.user}</span>
        ),
    },
    {
      key: "outbound",
      header: "Outbound",
      className: "mono",
      render: (a) => a.outboundID ?? "—",
    },
    {
      key: "assigned",
      header: "Assigned at",
      className: "nowrap",
      render: (a) => formatTime(a.assignedAt),
    },
    {
      key: "actions",
      header: <span className="sr-only">Actions</span>,
      className: "actions",
      render: (a) => (
        <ConfirmButton
          label="Release"
          className="danger"
          onConfirm={() => void release(a.user)}
          title={`Release ${userLabel(a.user)}`}
        />
      ),
    },
  ];

  return (
    <div className="card" data-testid="sticky-sessions">
      <div className="card-head">
        <h3>
          Sticky sessions — <span className="mono">{inboundID}</span>{" "}
          {view !== undefined && (
            <span className={view.exclusive === true ? "pill warn" : "pill ok"}>
              {view.exclusive === true ? "exclusive" : "shared"}
            </span>
          )}
        </h3>
        <span className="spacer" />
        <button type="button" onClick={reload} disabled={loading}>
          Refresh
        </button>
        <button type="button" className="ghost" onClick={onClose}>
          Close
        </button>
      </div>

      {data?.kind === "gone" && (
        <Notice kind="info">
          “{inboundID}” has no sticky sessions — it was deleted, or its session
          spec was removed.{" "}
          <button type="button" className="ghost" onClick={onClose}>
            Close
          </button>
        </Notice>
      )}
      {data?.kind === "unavailable" && (
        <Notice kind="info">
          This engine has no sticky-session support (older engine version).
        </Notice>
      )}
      {data?.kind === "error" && (
        <Notice>
          {data.message}{" "}
          <button type="button" className="ghost" onClick={reload}>
            Retry
          </button>
        </Notice>
      )}

      {(data === undefined || data.kind === "ok") && (
        <>
          {unassigned.length > 0 && (
            <Notice>
              Fail closed — no exit assigned:{" "}
              {unassigned.map((u) => userLabel(u)).join(", ")}
            </Notice>
          )}
          <DataTable
            caption={`Sticky session assignments for ${inboundID}`}
            columns={columns}
            rows={assignments}
            rowKey={(a) => a.scope ?? a.user ?? ""}
            loading={loading}
            empty={
              <EmptyState
                title="No bindings yet"
                hint="Bindings are allocated when the config is saved (and after a release), not by traffic. If this stays empty, the exit pool does not resolve — check the pool id (or the chain's last-layer pool) and its members, then save again."
              />
            }
          />
        </>
      )}
    </div>
  );
}

function InboundForm({
  draft,
  setDraft,
  fieldErrors,
  idLocked,
}: {
  draft: Inbound;
  setDraft: (d: Inbound) => void;
  fieldErrors: Record<string, string>;
  /** editing: the id is the resource's identity, so it can't change here */
  idLocked: boolean;
}) {
  const users = draft.users ?? [];
  const set = (patch: Partial<Inbound>) => setDraft({ ...draft, ...patch });
  const policy = draft.policy ?? {};
  const filters = policy.filters ?? [];
  const setPolicy = (patch: Partial<Policy>) =>
    set({ policy: { ...policy, ...patch } });

  const setUser = (i: number, patch: Partial<User>) => {
    const next = [...users];
    next[i] = { ...next[i]!, ...patch };
    set({ users: next });
  };
  const setUserPolicy = (i: number, patch: Partial<Policy>) =>
    setUser(i, { policy: { ...(users[i]!.policy ?? {}), ...patch } });

  // The session spec the draft had before the toggle last switched off, so
  // unchecking and re-checking restores the exclusive flag instead of
  // silently resetting it (the stashedParams rule from the pool form).
  const stashedSession = useRef<SessionSpec | undefined>(undefined);
  const setSession = (on: boolean) => {
    const next = { ...draft };
    if (on) {
      next.session = { ...(stashedSession.current ?? {}) };
    } else {
      stashedSession.current = draft.session;
      // Presence is the opt-in: an absent session must stay absent from the
      // saved JSON, not ride along as null/undefined.
      delete next.session;
    }
    setDraft(next);
  };
  const setExclusive = (exclusive: boolean) =>
    set({ session: { ...(draft.session ?? {}), exclusive } });

  // The pacing spec the draft had before the toggle last switched off, so
  // unchecking and re-checking restores the knobs instead of resetting them
  // (the stashedSession rule). Presence is the opt-in: an absent pacing must
  // stay absent from the saved JSON, not ride along as null/undefined.
  const stashedPacing = useRef<PacingSpec | undefined>(undefined);
  const setPacing = (on: boolean) => {
    const next = { ...draft };
    if (on) {
      next.pacing = { ...(stashedPacing.current ?? {}) };
    } else {
      stashedPacing.current = draft.pacing;
      delete next.pacing;
    }
    setDraft(next);
  };
  const setPacingKnob = (patch: Partial<PacingSpec>) =>
    set({ pacing: { ...(draft.pacing ?? {}), ...patch } });
  const pacing: PacingSpec = draft.pacing ?? {};

  return (
    <>
      <div className="row">
        <TextField
          id="inb-id"
          label="ID"
          mono
          value={draft.id ?? ""}
          error={fieldErrors.id}
          disabled={idLocked}
          hint={idLocked ? "The ID is this inbound's identity." : undefined}
          onChange={(id) => set({ id })}
          placeholder="in-http"
          autoFocus={!idLocked}
        />
        <SelectField
          id="inb-proto"
          label="Protocol"
          value={draft.protocol ?? "http"}
          options={["http", "socks5"]}
          onChange={(protocol) => set({ protocol })}
        />
        <TextField
          id="inb-listen"
          label="Listen address"
          mono
          value={draft.listen ?? ""}
          error={fieldErrors.listen}
          placeholder="127.0.0.1:8080"
          onChange={(listen) => set({ listen })}
        />
      </div>
      <div className="row">
        <TextField
          id="inb-chain"
          label="Default chain"
          mono
          value={policy.chain_id ?? ""}
          placeholder="chain id (optional)"
          onChange={(chain_id) => setPolicy({ chain_id })}
        />
        <TextField
          id="inb-outbound"
          label="Outbound"
          mono
          value={policy.outbound_id ?? ""}
          placeholder="outbound id (optional)"
          hint="Pin this inbound to one server — used when no chain is set."
          onChange={(outbound_id) => setPolicy({ outbound_id })}
        />
        <TextField
          id="inb-pool"
          label="Pool"
          mono
          value={policy.pool_id ?? ""}
          placeholder="pool id (optional)"
          onChange={(pool_id) => setPolicy({ pool_id })}
        />
      </div>

      <CheckField
        id="inb-session"
        label="Sticky sessions"
        hint="Pin one exit proxy per user (or per no-auth listener): the assignment survives restarts and only changes when the member leaves the pool or an operator releases it. Needs a pool route, or a chain whose last layer is a pool."
        error={fieldErrors.session}
        checked={draft.session !== undefined}
        onChange={setSession}
      />
      {draft.session !== undefined && (
        <div style={{ marginLeft: 24 }}>
          <CheckField
            id="inb-session-exclusive"
            label="Exclusive isolation"
            hint="One-to-one: a proxy assigned to one user is never shared with another. When users outnumber pool members, the extra users fail closed instead of sharing."
            checked={draft.session.exclusive === true}
            onChange={setExclusive}
          />
        </div>
      )}

      <CheckField
        id="inb-pacing"
        label="Anti-scraping pacing"
        hint="Shape this inbound's traffic at the LAST hop — the exit proxy's dial to the target — so the site sees a slow, jittery, human-like pattern instead of a scraper's burst. Each exit proxy gets its own budget; with sticky sessions each user's bound exit carries its own budget — accounts sharing an exit share it unless exclusive isolation is on. The total knobs cap the aggregate across all exits. The engine's own probes ride unpaced."
        error={fieldErrors.pacing}
        checked={draft.pacing !== undefined}
        onChange={setPacing}
      />
      {draft.pacing !== undefined && (
        <div style={{ marginLeft: 24 }}>
          <div className="row">
            <NumberField
              id="inb-pacing-concurrency"
              label="Concurrency"
              min={0}
              placeholder="unlimited"
              hint="Simultaneous in-flight requests through one exit proxy. 0 = unlimited."
              value={draft.pacing.concurrency ?? 0}
              onChange={(concurrency) => setPacingKnob({ concurrency })}
            />
            <NumberField
              id="inb-pacing-rate"
              label="Rate / second"
              min={0}
              step="any"
              placeholder="unlimited"
              hint="Requests per second through one exit proxy. Fractions allowed (0.5 = one every 2s). 0 = unlimited."
              value={draft.pacing.rate_per_second ?? 0}
              onChange={(rate_per_second) => setPacingKnob({ rate_per_second })}
            />
            <NumberField
              id="inb-pacing-burst"
              label="Burst"
              min={0}
              placeholder="1"
              hint="Token-bucket burst size. 0 defaults to 1 (smooth spacing) when a rate is set."
              value={draft.pacing.burst ?? 0}
              onChange={(burst) => setPacingKnob({ burst })}
            />
          </div>
          <div className="row">
            <NumberField
              id="inb-pacing-total-concurrency"
              label="Total concurrency"
              min={0}
              placeholder="unlimited"
              hint="Simultaneous in-flight requests across ALL exits of this inbound combined — the ceiling the target sees no matter how many exits the route rides. 0 = unlimited."
              value={pacing.total_concurrency ?? 0}
              onChange={(total_concurrency) => setPacingKnob({ total_concurrency })}
            />
            <NumberField
              id="inb-pacing-total-rate"
              label="Total rate / second"
              min={0}
              step="any"
              placeholder="unlimited"
              hint="Requests per second across ALL exits combined. Fractions allowed (0.5 = one every 2s). 0 = unlimited."
              value={pacing.total_rate_per_second ?? 0}
              onChange={(total_rate_per_second) => setPacingKnob({ total_rate_per_second })}
            />
            <NumberField
              id="inb-pacing-total-burst"
              label="Total burst"
              min={0}
              placeholder="1"
              hint="Token-bucket burst size for the total rate. 0 defaults to 1 (smooth spacing) when a total rate is set."
              value={pacing.total_burst ?? 0}
              onChange={(total_burst) => setPacingKnob({ total_burst })}
            />
          </div>
          <div className="row">
            <NumberField
              id="inb-pacing-delay-mean"
              label="Delay mean (ms)"
              min={0}
              placeholder="0"
              hint="Mean of the Gaussian delay added before each last-hop dial."
              value={draft.pacing.delay_mean_ms ?? 0}
              onChange={(delay_mean_ms) => setPacingKnob({ delay_mean_ms })}
            />
            <NumberField
              id="inb-pacing-delay-stddev"
              label="Delay stddev (ms)"
              min={0}
              placeholder="0"
              hint="Standard deviation of the delay. 0 makes it a constant mean."
              value={draft.pacing.delay_stddev_ms ?? 0}
              onChange={(delay_stddev_ms) => setPacingKnob({ delay_stddev_ms })}
            />
            <NumberField
              id="inb-pacing-delay-max"
              label="Delay max (ms)"
              min={0}
              placeholder="mean + 4×stddev"
              hint="Caps a sampled delay. 0 defaults to mean + 4×stddev."
              value={draft.pacing.delay_max_ms ?? 0}
              onChange={(delay_max_ms) => setPacingKnob({ delay_max_ms })}
            />
          </div>
        </div>
      )}

      <FieldGroup
        id="inb-filters"
        label="Policy filters"
        hint="Narrow the route for this inbound (on top of a pool's own filters, and on every layer of a chain)."
      >
        <FilterList
          id="inb-filter"
          filters={filters}
          onChange={(next) => setPolicy({ filters: next })}
        />
      </FieldGroup>

      <FieldGroup
        id="inb-users"
        label="Users"
        hint="Leave empty for no authentication. A user's route fields (chain / outbound / pool) replace the inbound's as a group; their filters are their own."
      >
        {users.map((u, i) => (
          <div className="user-row" key={i}>
            <input
              type="text"
              className="mono"
              aria-label={`Username ${i + 1}`}
              placeholder="username"
              value={u.username ?? ""}
              onChange={(e) => setUser(i, { username: e.target.value })}
            />
            <input
              type="text"
              aria-label={`Password for ${u.username || `user ${i + 1}`}`}
              placeholder="password"
              value={u.password ?? ""}
              onChange={(e) => setUser(i, { password: e.target.value })}
            />
            <input
              type="text"
              className="mono"
              aria-label={`Per-user chain for ${u.username || `user ${i + 1}`}`}
              placeholder="per-user chain"
              value={u.policy?.chain_id ?? ""}
              onChange={(e) => setUserPolicy(i, { chain_id: e.target.value })}
            />
            <input
              type="text"
              className="mono"
              aria-label={`Per-user outbound for ${u.username || `user ${i + 1}`}`}
              placeholder="per-user outbound"
              value={u.policy?.outbound_id ?? ""}
              onChange={(e) => setUserPolicy(i, { outbound_id: e.target.value })}
            />
            <input
              type="text"
              className="mono"
              aria-label={`Per-user pool for ${u.username || `user ${i + 1}`}`}
              placeholder="per-user pool"
              value={u.policy?.pool_id ?? ""}
              onChange={(e) => setUserPolicy(i, { pool_id: e.target.value })}
            />
            <button
              type="button"
              className="ghost icon"
              aria-label={`Remove user ${u.username || i + 1}`}
              onClick={() => set({ users: users.filter((_, j) => j !== i) })}
            >
              ×
            </button>
            <div className="user-filters">
              <FilterList
                id={`inb-user-filter-${i}`}
                filters={u.policy?.filters ?? []}
                onChange={(next) => setUserPolicy(i, { filters: next })}
              />
            </div>
          </div>
        ))}
        <button
          type="button"
          onClick={() => set({ users: [...users, { username: "", password: "" }] })}
        >
          Add user
        </button>
      </FieldGroup>
    </>
  );
}

// normalize materializes the containers the form edits. The session and
// pacing specs ride the spread untouched: absent stays absent (presence is
// the opt-in) and their knobs round-trip. Exported for the page tests
// (normalizePool rule).
export function normalize(inb: Inbound): Inbound {
  return {
    ...inb,
    users: (inb.users ?? []).map((u) => ({
      username: u.username ?? "",
      password: u.password ?? "",
      policy: {
        ...(u.policy ?? {}),
        filters: (u.policy?.filters ?? []).map((f) => ({
          ...f,
          params: f.params ?? {},
        })),
      },
    })),
    policy: {
      ...(inb.policy ?? {}),
      filters: (inb.policy?.filters ?? []).map((f) => ({
        ...f,
        params: f.params ?? {},
      })),
    },
  };
}

// FilterList edits a policy's filter array: the same shape serves the
// inbound-level policy and each user's (filters are per-user now).
function FilterList({
  id,
  filters,
  onChange,
}: {
  id: string;
  filters: FilterSpec[];
  onChange: (next: FilterSpec[]) => void;
}) {
  return (
    <div className="arr-editor">
      {filters.map((f, i) => (
        <div className="item-row" key={i} style={{ alignItems: "start" }}>
          <SelectField
            id={`${id}-type-${i}`}
            label="Type"
            className="filter-type"
            value={f.type ?? "location"}
            options={[...FILTERS]}
            onChange={(type) => {
              const next = [...filters];
              next[i] = { ...next[i]!, type };
              onChange(next);
            }}
          />
          <KvEditor
            id={`${id}-params-${i}`}
            label="Params (JSON)"
            value={f.params}
            onChange={(params) => {
              const next = [...filters];
              next[i] = { ...next[i]!, params };
              onChange(next);
            }}
            example={filterExample(f.type ?? "location")}
          />
          <button
            type="button"
            className="danger"
            onClick={() => onChange(filters.filter((_, j) => j !== i))}
          >
            Remove
          </button>
        </div>
      ))}
      <button
        type="button"
        onClick={() => onChange([...filters, { type: "location", params: {} }])}
      >
        Add filter
      </button>
    </div>
  );
}
