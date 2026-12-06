// e2e/run-e2e.mjs — real end-to-end test for goose-web.
//
// Boots nothing itself: expects a running goose engine admin API (behind the
// app's /api proxy) and the built app served at E2E_BASE_URL. Drives the real
// UI in headless Chromium via Playwright and asserts against the live engine.
//
// Run: node e2e/run-e2e.mjs  (E2E_BASE_URL defaults to http://127.0.0.1:4173)

import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";

const BASE = process.env.E2E_BASE_URL ?? "http://127.0.0.1:4173";
// The engine's HTTP inbound, as declared in .github/workflows/ci.yml.
const ENGINE_INBOUND = process.env.E2E_PROXY_URL ?? "http://127.0.0.1:18080";
const CHROME_PATH = process.env.CHROME_PATH;

let failures = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ok  ${name}`);
  } catch (err) {
    failures++;
    console.error(`FAIL  ${name}`);
    console.error(err);
  }
}

const browser = await chromium.launch(
  CHROME_PATH ? { executablePath: CHROME_PATH } : {},
);
const page = await browser.newPage();
page.setDefaultTimeout(10_000);

// Helper: read the engine state straight through the app's own proxy, so the
// test asserts the UI against what the engine actually served.
async function api(path) {
  const res = await page.request.get(`${BASE}/api/${path.replace(/^\//, "")}`);
  assert.equal(res.status(), 200, `GET /api/${path} -> ${res.status()}`);
  return res.json();
}

// Helper: write engine state the same way, for the fixtures a test needs the
// UI to have something to look at. Returns the body on success and asserts the
// status, so a fixture that failed to seed fails the test that asked for it
// rather than the assertion that depended on it.
async function apiPost(path, body) {
  const res = await page.request.post(`${BASE}/api/${path.replace(/^\//, "")}`, {
    data: body,
  });
  assert.ok(
    res.status() === 200 || res.status() === 201,
    `POST /api/${path} -> ${res.status()}`,
  );
  return res.status() === 204 ? null : res.json();
}

async function apiDelete(path) {
  const res = await page.request.delete(`${BASE}/api/${path.replace(/^\//, "")}`);
  assert.ok(
    res.status() === 200 || res.status() === 204,
    `DELETE /api/${path} -> ${res.status()}`,
  );
}

// Cleanup variant: a 404 means the fixture was never created (the save or
// seed failed), which is expected absence — but any OTHER failure is real
// and must surface, not leak fixtures into the next test's premises.
async function apiDeleteIfPresent(path) {
  const res = await page.request.delete(`${BASE}/api/${path.replace(/^\//, "")}`);
  assert.ok(
    res.status() === 200 || res.status() === 204 || res.status() === 404,
    `DELETE /api/${path} -> ${res.status()}`,
  );
}

// The engine applies config writes ASYNCHRONOUSLY: POST 201 means STORED,
// then the watch goroutine runs router.Rebuild() (sticky bindings, pacing
// gates) and reconcile() (listener bind). On a loaded CI runner that lag can
// exceed the gap between the POST and the next assert: a GET /sticky in the
// window 404s, and traffic to the new listener gets ECONNREFUSED.
//
// waitListener closes the DOMINANT race (POST -> first watch pass) by proving
// the listener is bound. It does NOT strictly prove the router saw the POST:
// rebuild() snapshots inbounds EARLY (router.go, before the slow outbound
// build), while reconcile() re-reads the store FRESH — so a POST landing
// mid-pass can be bound by that pass while the router only learns it on the
// NEXT pass. The follow-up pass is guaranteed (the write's notification is
// queued), but the first read/traffic can beat it. So router-derived reads
// poll the dependent state itself (apiSticky / untilApplied below), never
// infer it from the bind alone. Poll-connect, never a fixed sleep.
function waitListener(port, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const sock = net.connect({ host: "127.0.0.1", port });
      sock.once("connect", () => {
        sock.destroy();
        resolve();
      });
      sock.once("error", () => {
        sock.destroy();
        if (Date.now() > deadline) {
          reject(new Error(`listener 127.0.0.1:${port} never came up within ${timeoutMs}ms`));
        } else {
          setTimeout(attempt, 25);
        }
      });
    };
    attempt();
  });
}

// GET /sticky is served from ROUTER state (policy.inbounds), which only exists
// once a Rebuild pass has seen the inbound. Poll past the residual bind-before-
// rebuild window (see waitListener) until 200; a non-404 error or the deadline
// surfaces through the same assert api() would have made.
async function apiSticky(id, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  let status = 0;
  for (;;) {
    const res = await page.request.get(`${BASE}/api/inbounds/${id}/sticky`);
    status = res.status();
    if (status === 200) return res.json();
    if (status !== 404 || Date.now() > deadline) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(status, 200, `GET /api/inbounds/${id}/sticky -> ${status}`);
}

// Retry a measurement ONLY while it shows the precise "router has not applied
// the inbound yet" signature (gate absent -> traffic flows unpaced/unshaped).
// A genuinely broken engine never satisfies `applied`, so this still fails
// loud — it just waits out the residual async window instead of racing it.
// Returns the last attempt so the caller's own assertions name the failure.
async function untilApplied(measure, applied, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const out = await measure();
    if (applied(out) || Date.now() > deadline) return out;
    await new Promise((r) => setTimeout(r, 50));
  }
}

// Helper: one real request through the engine's HTTP inbound.
//
// The request-target has to be ABSOLUTE-form (`GET http://host/path`). With an
// origin-form target the inbound has nothing but the Host header to go on, so
// it derives the target from that — which names the inbound itself, and the
// request loops back into the engine instead of reaching a target. Playwright's
// request.get() always sends origin-form, so this goes through node's client,
// which puts a full URL on the request line when `path` is one.
//
// opts.auth ({user, pass}) rides Proxy-Authorization: Basic, for an inbound
// that enables per-user auth; opts.proxyUrl overrides which listener to dial
// (default ENGINE_INBOUND), so a test can drive a fixture inbound it seeded.
function proxyGet(targetUrl, timeoutMs = 10_000, opts = {}) {
  const proxy = new URL(opts.proxyUrl ?? ENGINE_INBOUND);
  const target = new URL(targetUrl);
  const headers = { Host: target.host };
  if (opts.auth !== undefined) {
    const { user, pass } = opts.auth;
    headers["Proxy-Authorization"] =
      `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
  }
  return new Promise((resolve) => {
    const req = http.request(
      {
        host: proxy.hostname,
        port: proxy.port || 80,
        method: "GET",
        path: targetUrl,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode ?? 0, error: "" }));
        res.on("error", (e) => resolve({ status: 0, error: String(e.message ?? e) }));
      },
    );
    req.on("timeout", () => req.destroy(new Error(`timed out after ${timeoutMs}ms`)));
    req.on("error", (e) => resolve({ status: 0, error: String(e.message ?? e) }));
    req.end();
  });
}

// Helper: metric rows name the target as "host:port". Normalize whatever the
// engine recorded there so it can be compared against an origin.
function targetHost(t) {
  return String(t ?? "")
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
    .replace(/\/.*$/, "");
}

// Helper: deletes are two-step (click arms, click again confirms), so a
// single click must never remove anything.
async function confirmDelete(rowSelector) {
  const btn = page.locator(`${rowSelector} button.danger`).first();
  await btn.click();
  // Still there: the first click only arms the button.
  await page.waitForSelector(`${rowSelector} button.danger.armed`, { timeout: 5_000 });
  assert.ok(
    (await page.locator(rowSelector).count()) > 0,
    "first click deleted without confirming",
  );
  await page.locator(`${rowSelector} button.danger.armed`).first().click();
  await page.waitForSelector(rowSelector, { state: "detached", timeout: 5_000 });
}

await test("app loads and connects to the engine", async () => {
  await page.goto(BASE, { waitUntil: "networkidle" });
  // The connection banner must report a working same-origin connection.
  await page.waitForSelector(".conn-banner .conn-dot.ok", { timeout: 5_000 });
  const msg = await page.locator(".conn-msg").innerText();
  assert.match(msg, /connected/, `connection banner says: ${msg}`);
});

await test("every route renders its page", async () => {
  const routes = [
    ["/", "Overview"],
    ["/inbounds", "Inbounds"],
    ["/outbounds", "Outbounds"],
    ["/pools", "Pools"],
    ["/chains", "Chains"],
    ["/providers", "Providers"],
    ["/exit-checks", "Exit IP"],
    ["/probes", "Reachability probe"],
    ["/metrics", "Metrics"],
  ];
  for (const [path, title] of routes) {
    await page.goto(`${BASE}${path}`, { waitUntil: "networkidle" });
    const h1 = await page.locator("main h1").innerText();
    assert.equal(h1.trim(), title, `${path} heading`);
  }
});

await test("unknown route shows a not-found page", async () => {
  await page.goto(`${BASE}/nope`, { waitUntil: "networkidle" });
  const bodyText = await page.locator("main").innerText();
  assert.match(bodyText, /not found|No page/i, `404 body: ${bodyText}`);
});

await test("theme toggle switches to dark and back", async () => {
  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.locator('button[aria-label="Dark theme"]').click();
  await page.waitForSelector('html[data-theme="dark"]');
  assert.equal(
    await page.locator('button[aria-label="Dark theme"]').getAttribute("aria-pressed"),
    "true",
  );
  await page.locator('button[aria-label="Light theme"]').click();
  await page.waitForSelector('html[data-theme="light"]');
});

await test("inbound from config is listed", async () => {
  await page.goto(`${BASE}/inbounds`, { waitUntil: "networkidle" });
  const inbounds = await api("inbounds");
  const bodyText = await page.locator("body").innerText();
  for (const inbound of inbounds) {
    assert.ok(
      bodyText.includes(inbound.id),
      `inbound ${inbound.id} not visible on /inbounds`,
    );
  }
});

await test("the form rejects a bad listen address before saving", async () => {
  await page.goto(`${BASE}/inbounds`, { waitUntil: "networkidle" });
  const id = `e2e-bad-${Date.now()}`;
  await page.click("button:has-text('New inbound')");
  await page.locator("#inb-id").fill(id);
  await page.locator("#inb-listen").fill("not-a-host");
  await page.click("button:has-text('Save')");
  await page.waitForSelector("#inb-listen-error", { timeout: 5_000 });
  assert.equal(
    await page.locator("#inb-id").getAttribute("aria-invalid"),
    null,
    "unrelated field marked invalid",
  );
  const after = await api("inbounds");
  assert.ok(
    !after.some((i) => i.id === id),
    "invalid inbound reached the engine",
  );
  // Cancel out of the form (twice: the dirty guard asks first).
  await page.click("form button:has-text('Cancel')");
  await page.click("form button:has-text('Discard changes?')");
  await page.waitForSelector("#inb-id", { state: "detached", timeout: 5_000 });
});

await test("create + delete an inbound through the UI", async () => {
  await page.goto(`${BASE}/inbounds`, { waitUntil: "networkidle" });
  const id = `e2e-in-${Date.now()}`;
  await page.click("button:has-text('New inbound')");
  await page.locator("#inb-id").fill(id);
  await page.locator("#inb-listen").fill("127.0.0.1:18081");
  await page.click("button:has-text('Save')");
  await page.waitForSelector(`tr:has-text('${id}')`, { timeout: 5_000 });
  const after = await api("inbounds");
  assert.ok(
    after.some((i) => i.id === id),
    "created inbound missing from engine",
  );

  // Delete it again through the row's two-step delete control.
  await confirmDelete(`tr:has-text('${id}')`);
  const final = await api("inbounds");
  assert.ok(
    !final.some((i) => i.id === id),
    "deleted inbound still present on engine",
  );
});

await test("table filter narrows the list client-side", async () => {
  await page.goto(`${BASE}/inbounds`, { waitUntil: "networkidle" });
  const inbounds = await api("inbounds");
  if (inbounds.length === 0) return; // nothing to filter on a fresh engine
  const id = inbounds[0].id;
  await page.locator("#inbound-filter").fill(id);
  const rows = page.locator("table.data tbody tr");
  const shown = await rows.count();
  assert.equal(shown, 1, `filter left ${shown} rows`);
  await page.locator("#inbound-filter").fill("zzz-no-such-inbound");
  await page.waitForSelector(".empty", { timeout: 5_000 });
  await page.locator("#inbound-filter").fill("");
});

await test("engine config form is live on the overview", async () => {
  await page.goto(`${BASE}/`, { waitUntil: "networkidle" });
  const bodyText = await page.locator("body").innerText();
  assert.match(bodyText, /Network stack/, "engine config fields missing");
  assert.match(bodyText, /Admin API listen/, "admin api field missing");
  const listen = await page.locator("#engine-api-listen").inputValue();
  assert.ok(listen.length > 0, "admin api listen input empty");
});

await test("create + delete a subscription provider through the UI", async () => {
  await page.goto(`${BASE}/providers`, { waitUntil: "networkidle" });
  const id = `e2e-sub-${Date.now()}`;
  await page.click("button:has-text('New provider')");
  await page.locator("#prov-id").fill(id);
  // Pool IDs is a list editor: add one entry and fill it.
  await page.click("button:has-text('Add pool')");
  await page.locator("#prov-pools").fill(`pool-${id}`);
  // The subscription URL must NOT point at the engine's own HTTP inbound
  // (ENGINE_INBOUND). The provider fetches this URL directly; aimed at the
  // inbound it loops back into the engine, which derives the target from the
  // origin-form request's Host header — the inbound itself — and self-loops.
  // Each attempt times out (10s) and the provider retries on a schedule, so a
  // single create floods /api/metrics with inbound-targeted rows (reproduced:
  // 10k+ rows, 168 MB db) that then bury the row the metrics test drives.
  // The app origin (BASE) is always up, never loops, and is what this CRUD
  // test actually needs: a well-formed URL the form accepts. The fetch lands
  // on the static server, finds no subscription nodes, and logs once.
  await page.locator("#prov-url").fill(`${BASE}/e2e-subscription-probe`);
  await page.click("button:has-text('Save')");
  await page.waitForSelector(`tr:has-text('${id}')`, { timeout: 5_000 });
  const after = await api("providers");
  assert.ok(
    after.some(
      (p) => p.id === id && (p.pool_ids ?? []).includes(`pool-${id}`),
      "created provider missing from engine",
    ),
    `created provider missing from engine: ${JSON.stringify(after)}`,
  );

  // Delete it again through the row's two-step delete control.
  await confirmDelete(`tr:has-text('${id}')`);
  const final = await api("providers");
  assert.ok(
    !final.some((p) => p.id === id),
    "deleted provider still present on engine",
  );
});

await test("provider upstream: typed custom route commits on Save click; socks5:// is rejected", async () => {
  // The reported no-op: typing an upstream route and clicking Save is a
  // click-away + blur, which used to DISCARD the query — the form POSTed the
  // old value and the engine never restarted the provider. This drives the
  // real ProvidersPage → engine save path (the isolated FilterSelect wiring
  // test cannot see the page's validation/save flow) and asserts the engine
  // actually stored the typed route. It also pins the validator tightening: a
  // raw socks5:// URL is not an engine route and must be blocked at the field.
  await page.goto(`${BASE}/providers`, { waitUntil: "networkidle" });
  const id = `e2e-up-${Date.now()}`;
  await page.click("button:has-text('New provider')");
  await page.locator("#prov-id").fill(id);
  // Same well-formed, never-self-looping URL the CRUD test uses (see above).
  await page.locator("#prov-url").fill(`${BASE}/e2e-subscription-probe`);
  await page.click("button:has-text('Save')");
  await page.waitForSelector(`tr:has-text('${id}')`, { timeout: 5_000 });

  const storedUp = async () =>
    (await api("providers")).find((p) => p.id === id)?.upstream_proxy ?? "";
  const waitUp = async (want) => {
    for (let i = 0; i < 100; i++) {
      if ((await storedUp()) === want) return;
      await page.waitForTimeout(50);
    }
    throw new Error(`upstream never became ${want} (got ${await storedUp()})`);
  };

  // Edit, type a custom route, click Save directly — no Enter, no option click.
  await page.locator(`tr:has-text('${id}') button:has-text('Edit')`).click();
  const up = page.locator("#prov-upstream[role=combobox]");
  await up.waitFor({ timeout: 5_000 });
  await up.click();
  await page.locator("#prov-upstream-listbox").waitFor({ timeout: 5_000 });
  // chain: refs are valid but not enumerated by the picker → a custom route.
  await up.fill("chain:chain-default");
  await page.locator("form button:has-text('Save')").click();
  await waitUp("chain:chain-default");

  // A raw socks5:// URL is validator-rejected: a field error, no stored change.
  await page.locator(`tr:has-text('${id}') button:has-text('Edit')`).click();
  await up.waitFor({ timeout: 5_000 });
  await up.click();
  await page.locator("#prov-upstream-listbox").waitFor({ timeout: 5_000 });
  await up.fill("socks5://127.0.0.1:7890");
  await page.locator("form button:has-text('Save')").click();
  await page.locator("#prov-upstream-error").waitFor({ timeout: 5_000 });
  assert.equal(await storedUp(), "chain:chain-default", "socks5:// save was not blocked");
  await page.click("button:has-text('Cancel')");

  await confirmDelete(`tr:has-text('${id}')`);
});

await test("provider form shows per-plugin examples while configuring", async () => {
  await page.goto(`${BASE}/providers`, { waitUntil: "networkidle" });
  await page.click("button:has-text('New provider')");
  // Switching the plugin select must swap the inline guidance + example.
  for (const [plugin, marker] of [
    ["subscription", "generic subscription link"],
    ["psiphon", "zero configuration"],
    ["mihomo", "bundled mihomo core"],
    ["singbox", "three subscription dialects"],
  ]) {
    await page.locator("#prov-plugin").selectOption(plugin);
    const bodyText = await page.locator("main").innerText();
    assert.match(
      bodyText,
      new RegExp(marker),
      `plugin ${plugin} guidance missing (looked for ${marker})`,
    );
    assert.match(bodyText, /pool_ids/, `plugin ${plugin} example JSON missing pool_ids`);
  }
  // The form starts not-dirty, so the first Cancel click discards directly.
  await page.click("button:has-text('Cancel')");
});

await test("outbound form shows per-protocol examples while configuring", async () => {
  await page.goto(`${BASE}/outbounds`, { waitUntil: "networkidle" });
  await page.click("button:has-text('New outbound')");
  // The example under Config (JSON) is whatever the selected protocol's
  // plugin parses: switching the protocol select must swap it. Markers are
  // exact substrings of the rendered note/JSON per src/pages/outboundExamples.ts.
  const hint = page.locator(".kv-editor:has(#out-config) .field-hint");
  for (const [protocol, marker] of [
    ["direct", "No config"],
    ["http", '"address": "proxy.example.com:8080"'],
    ["psiphon", '"tunnel": "psiphon"'],
    ["mihomo-vmess", '"type": "vmess"'],
    ["singbox-shadowsocks", '"cipher": "aes-256-gcm"'],
  ]) {
    await page.locator("#out-proto").selectOption(protocol);
    const hintText = await hint.innerText();
    assert.ok(
      hintText.includes(marker),
      `protocol ${protocol} example missing (looked for ${marker})`,
    );
  }
  // An empty editor offers to insert the example, filling the field with it.
  await page.locator("#out-proto").selectOption("http");
  await page
    .locator(".kv-editor:has(#out-config) button:has-text('Insert example')")
    .click();
  const inserted = JSON.parse(await page.locator("#out-config").inputValue());
  assert.equal(
    inserted.address,
    "proxy.example.com:8080",
    "inserted example lost its address",
  );
  // The inserted config made the draft dirty, so cancel is two-step.
  await page.click("form button:has-text('Cancel')");
  await page.click("form button:has-text('Discard changes?')");
  await page.waitForSelector("#out-config", { state: "detached", timeout: 5_000 });
});

await test("pool form shows selector and filter examples while configuring", async () => {
  await page.goto(`${BASE}/pools`, { waitUntil: "networkidle" });
  await page.click("button:has-text('New pool')");
  // The Selector params example is whatever the chosen strategy parses
  // (src/pages/poolExamples.ts).
  const selectorHint = page.locator(
    ".kv-editor:has(#pool-selector-params) .field-hint",
  );
  for (const [strategy, marker] of [
    ["random", "Takes no params"],
    ["sticky", '"key": "src+domain"'],
    ["leastlatency", '"tolerance_ms": 100'],
  ]) {
    await page.locator("#pool-selector").selectOption(strategy);
    const hintText = await selectorHint.innerText();
    assert.ok(
      hintText.includes(marker),
      `selector ${strategy} example missing (looked for ${marker})`,
    );
  }
  // Each JSON filter row's Params example follows that row's filter type.
  // The protocol filter is not a JSON row: it edits allow/deny as chips over
  // the fleet's protocols (and auto-includes their outbounds), so it gets
  // its own assertions below instead of an example marker.
  await page.click("button:has-text('Add filter')");
  const filterHint = page.locator(".kv-editor:has(#filter-params-0) .field-hint");
  for (const [type, marker] of [
    ["location", '"exclude"'],
    ["latency", '"max_ms": 300'],
  ]) {
    await page.locator("#filter-type-0").selectOption(type);
    const hintText = await filterHint.innerText();
    assert.ok(
      hintText.includes(marker),
      `filter ${type} example missing (looked for ${marker})`,
    );
  }
  await page.locator("#filter-type-0").selectOption("protocol");
  await page.waitForSelector("#filter-params-0-allow-label", { timeout: 5_000 });
  const allowHint = await page
    .locator("#filter-params-0-allow-hint")
    .innerText();
  assert.ok(
    allowHint.includes("automatically includes"),
    "protocol allow chips do not say they auto-include outbounds",
  );

  // Both editors offer to insert what they show, and insert the strategy's own
  // shape — an example you can put in the field, not one you have to retype.
  await page.locator("#pool-selector").selectOption("sticky");
  await page
    .locator(".kv-editor:has(#pool-selector-params) button:has-text('Insert example')")
    .click();
  const selectorParams = JSON.parse(
    await page.locator("#pool-selector-params").inputValue(),
  );
  assert.equal(
    selectorParams.key,
    "src+domain",
    "inserted selector example lost its key",
  );
  await page.locator("#filter-type-0").selectOption("latency");
  await page
    .locator(".kv-editor:has(#filter-params-0) button:has-text('Insert example')")
    .click();
  const filterParams = JSON.parse(
    await page.locator("#filter-params-0").inputValue(),
  );
  assert.equal(
    filterParams.max_ms,
    300,
    "inserted filter example lost its max_ms",
  );

  await page.click("form button:has-text('Cancel')");
  await page.click("form button:has-text('Discard changes?')");
  await page.waitForSelector("#pool-id", { state: "detached", timeout: 5_000 });
});

await test("pool form picks outbounds by keyword and auto-includes a protocol filter", async () => {
  // The keyword picker and the protocol filter's auto-inclusion need a fleet
  // to pick from. Seed thirteen http outbounds (so the keyword box appears —
  // it earns its place above twelve choices, the probe page's rule) plus one
  // socks5, and take them all away whatever happens below.
  const httpIds = Array.from({ length: 13 }, (_, i) => `e2e-kw-${String(i).padStart(2, "0")}`);
  const socksId = "e2e-pool-socks";
  const poolId = "e2e-pool-picker";
  try {
    // The seeds ride inside the try: a mid-loop failure must still reach the
    // finally, or the half-seeded fleet leaks into the metrics test's
    // direct-only premise.
    for (const id of httpIds) {
      await apiPost("outbounds", { id, protocol: "http", config: { address: "127.0.0.1:9" } });
    }
    await apiPost("outbounds", { id: socksId, protocol: "socks5", config: { address: "127.0.0.1:9" } });
    await page.goto(`${BASE}/pools`, { waitUntil: "networkidle" });
    await page.click("button:has-text('New pool')");
    await page.locator("#pool-id").fill(poolId);

    // The fleet arrived as chips, and the keyword box is offered.
    await page.waitForSelector("#pool-outbound-filter", { timeout: 5_000 });
    // Typing a keyword narrows the fleet; "Select all filtered" commits exactly
    // the matches — the probe page's batch behavior, over ids and protocols.
    await page.locator("#pool-outbound-filter").fill("e2e-kw-0");
    await page.click("button:has-text('Select all filtered')");
    // e2e-kw-0 matches 00..09 (ten) and nothing else: exactly ten chips read
    // checked, and the socks5 chip — no keyword match, not selected — is not
    // in the filtered box at all (the probe page's visibleChoices rule).
    assert.equal(
      await page.locator(".chip-scroll .chip.on").count(),
      10,
      "Select all filtered did not check exactly the keyword matches",
    );
    assert.equal(
      await page.locator(`.chip-scroll .chip:has-text("${socksId}")`).count(),
      0,
      "a non-matching, unselected outbound showed through the keyword filter",
    );

    // A protocol filter auto-includes the outbounds it names: checking socks5
    // in the allowlist pulls the socks5 outbound into the member list.
    await page.click("button:has-text('Add filter')");
    await page.locator("#filter-type-0").selectOption("protocol");
    await page.waitForSelector("#filter-params-0-allow-label", { timeout: 5_000 });
    await page
      .locator(`[aria-labelledby="filter-params-0-allow-label"] .chip:has-text("socks5") input`)
      .check();
    await page.waitForFunction(
      (id) => {
        const chips = [...document.querySelectorAll(".chip-scroll .chip")];
        const chip = chips.find((c) => c.textContent.includes(id));
        return chip !== undefined && chip.classList.contains("on");
      },
      socksId,
      { timeout: 5_000 },
    );

    await page.click("form button:has-text('Save')");
    await page.waitForSelector("#pool-id", { state: "detached", timeout: 5_000 });

    // The engine stored exactly what the form committed: the ten keyword
    // matches plus the one the protocol filter auto-included.
    const pools = await api("pools");
    const saved = pools.find((p) => p.id === poolId);
    assert.ok(saved, "the pool did not reach the engine");
    const members = saved.outbound_ids ?? [];
    // Pin the EXACT eleven: length + a couple of includes would let a wrong
    // ten-subset (say 00..08 + 11) pass every assertion.
    const expected = [...httpIds.slice(0, 10), socksId].sort();
    assert.deepEqual(
      [...members].sort(),
      expected,
      "the pool did not store exactly the keyword matches plus the auto-included socks5",
    );
    assert.deepEqual(
      saved.filters?.[0]?.params?.allow,
      ["socks5"],
      "protocol allowlist did not persist",
    );

    // --- the engine AND-composes filters: a second protocol row must not
    // confiscate what the first still admits, nor add what the first rejects.
    await page.click(`table.data tbody tr:has-text("${poolId}") button:has-text('Edit')`);
    await page.waitForSelector("#pool-id", { timeout: 5_000 });
    await page.click("button:has-text('Add filter')");
    await page.locator("#filter-type-1").selectOption("protocol");
    await page.waitForSelector("#filter-params-1-allow-label", { timeout: 5_000 });
    const row2Sock = page.locator(
      '[aria-labelledby="filter-params-1-allow-label"] .chip:has-text("socks5") input',
    );
    await row2Sock.check();
    await row2Sock.uncheck();
    // Emptying row 2 leaves row 1 naming socks5: the auto-included member
    // stays (the old per-row sync silently deleted it, emptying the pool).
    await page.waitForFunction(
      () =>
        document.querySelectorAll(
          '[aria-labelledby="pool-outbounds-list-label"] .item-row',
        ).length === 11,
      { timeout: 5_000 },
    );
    // A name the fleet does not run is addable by text, and auto-includes
    // nothing (no outbound runs it).
    await page.locator("#filter-params-0-allow-add").fill("geph");
    await page
      .locator('.chip-batch:has(#filter-params-0-allow-add) button:has-text("Add")')
      .click();
    await page.waitForSelector(
      '[aria-labelledby="filter-params-0-allow-label"] .chip.on:has-text("geph")',
      { timeout: 5_000 },
    );
    await page.click("form button:has-text('Save')");
    await page.waitForSelector("#pool-id", { state: "detached", timeout: 5_000 });
    const edited = (await api("pools")).find((p) => p.id === poolId);
    assert.deepEqual(
      [...(edited.outbound_ids ?? [])].sort(),
      expected,
      "the cross-filter edit changed the stored members",
    );
    assert.deepEqual(
      edited.filters?.[0]?.params?.allow,
      ["socks5", "geph"],
      "the typed protocol name did not persist",
    );
  } finally {
    await apiDeleteIfPresent(`pools/${poolId}`);
    for (const id of [...httpIds, socksId]) {
      await apiDeleteIfPresent(`outbounds/${id}`);
    }
  }
});

await test("outbound editor opens inline under its row, not at the top", async () => {
  // "Under its row" needs a row after it to mean anything: with the single
  // outbound the CI fixture declares, an editor appended to the end of the
  // tbody would also sit "under" that row. So the test seeds a second one and
  // takes it away again whatever happens below.
  const fixture = "e2e-inline-editor-row";
  await apiPost("outbounds", { id: fixture, protocol: "direct", config: {} });
  try {
    await page.goto(`${BASE}/outbounds`, { waitUntil: "networkidle" });
    const outbounds = await api("outbounds");
    assert.ok(outbounds.length >= 2, "the fixture outbound did not reach the engine");
    const id = outbounds[0].id;
    const row = `table.data tbody tr:not(.editor-row):has-text('${id}')`;

    await page.locator(`${row} button:has-text('Edit')`).click();
    // The editor belongs to the row: it renders in a full-width cell directly
    // under it, and the row itself is marked as the one being edited. The
    // sibling combinator is what pins "directly under" — the fixture row is
    // there to be between them if it is not.
    const editor = page.locator(`table.data tbody tr.editor-row .form-inline`);
    await editor.waitFor({ timeout: 5_000 });
    assert.equal(await editor.count(), 1, "more than one inline editor opened");
    assert.equal(
      await page.locator(`${row}.editing`).count(),
      1,
      `row ${id} is not marked as editing`,
    );
    assert.equal(
      await page.locator("table.data tbody tr.editing + tr.editor-row").count(),
      1,
      "the editor row does not sit directly under the row it edits",
    );
    // Nothing at the top of the page: a create has no row to sit under, so the
    // card variant is for creates — an edit that renders there too would be the
    // behaviour this test exists to rule out. `role="region"` is FormCard's own
    // marker; the table's wrapper is a plain .card, and while an editor is open
    // inline that wrapper does contain #out-id.
    const topCard = page.locator(`main .card[role="region"]:has(#out-id)`);
    assert.equal(
      await topCard.count(),
      0,
      "editing opened the top-of-page card instead of the row",
    );
    // The editor is under the row it edits, not above it.
    const rowBox = await page.locator(row).first().boundingBox();
    const editorBox = await editor.boundingBox();
    assert.ok(rowBox && editorBox, "row or editor has no box");
    assert.ok(
      editorBox.y > rowBox.y,
      `inline editor at y=${editorBox.y} is not under its row at y=${rowBox.y}`,
    );
    assert.equal(
      await page.locator(`${row} button[aria-expanded="true"]`).count(),
      1,
      "the edited row's Edit button does not report itself expanded",
    );

    // The draft still holds what the engine has, so saving writes it straight
    // back. Saving is also the only way this test can prove the inline form
    // submits at all: the <form> lives inside a full-width <td>, and nothing
    // else here would notice if the wiring were lost there.
    assert.equal(await page.locator("#out-id").inputValue(), id);
    const saved = outbounds.find((o) => o.id === id);
    await editor.locator("form button:has-text('Save')").click();
    await page.waitForSelector("table.data tbody tr.editor-row", {
      state: "detached",
      timeout: 5_000,
    });
    assert.equal(
      await page.locator("table.data tbody tr.editor-row").count(),
      0,
      "saving left the editor row behind",
    );
    const after = await api("outbounds");
    const kept = after.find((o) => o.id === id);
    assert.ok(kept, `saving lost ${id}`);
    assert.equal(kept.protocol, saved.protocol, "saving changed the protocol");

    // Reopen to walk the close path: OutboundsPage hands FormCard `dirty`
    // unconditionally, so cancelling is two-step — Cancel arms, the armed
    // button confirms.
    await page.locator(`${row} button:has-text('Edit')`).click();
    await editor.waitFor({ timeout: 5_000 });
    await editor.locator("form button:has-text('Cancel')").click();
    await editor.locator("form button:has-text('Discard changes?')").click();
    await page.waitForSelector(`#out-id`, { state: "detached", timeout: 5_000 });
    assert.equal(
      await page.locator("table.data tbody tr.editor-row").count(),
      0,
      "cancelling left the editor row behind",
    );

    // A create has no row, so it stays the card at the top — and it must not
    // take a row with it.
    await page.click("button:has-text('New outbound')");
    const card = topCard;
    await card.waitFor({ timeout: 5_000 });
    assert.equal(
      await page.locator("table.data tbody tr.editor-row").count(),
      0,
      "a create rendered an inline editor",
    );
    await card.locator("form button:has-text('Cancel')").click();
    await card.locator("form button:has-text('Discard changes?')").click();
    await page.waitForSelector(`#out-id`, { state: "detached", timeout: 5_000 });
  } finally {
    await apiDelete(`outbounds/${fixture}`);
  }
});

await test("chain layers are picked from the engine's pools and outbounds", async () => {
  await page.goto(`${BASE}/chains`, { waitUntil: "networkidle" });
  const [pools, outbounds] = [await api("pools"), await api("outbounds")];
  const poolIds = pools.map((p) => p.id).filter(Boolean);
  const outboundIds = outbounds.map((o) => o.id).filter(Boolean);
  if (poolIds.length === 0 && outboundIds.length === 0) return; // nothing to pick

  const id = `e2e-chain-${Date.now()}`;
  await page.click("button:has-text('New chain')");
  await page.locator("#chain-id").fill(id);

  // A layer is a picker, not a free-text field: the point is that the reader
  // cannot commit an id the engine has nothing behind. The row is a
  // FilterSelect combobox — typing filters the engine's own choices, and a
  // query that names nothing offers nothing to commit.
  await page.click("button:has-text('Add layer')");
  const layer = page.locator("#chain-layers");
  // The catalog may still be in flight when the row first renders (text-input
  // mode); wait for the picker it becomes once the choices arrive.
  await page.locator("#chain-layers[role=combobox]").waitFor({ timeout: 5_000 });
  assert.equal(
    await page.locator(".arr-editor:has(#chain-layers) .filter-select").count(),
    1,
    "the layer row is not a filterable picker",
  );

  // The choices are the engine's own, grouped, so the reader can tell a pool
  // from an outbound — the value is a bare id either way (the option labels
  // are the ids themselves).
  await layer.click();
  await page.locator("#chain-layers-listbox").waitFor({ timeout: 5_000 });
  const optionLabels = await page
    .locator("#chain-layers-listbox .fs-option-label")
    .evaluateAll((els) => els.map((e) => e.textContent));
  const groupLabels = await page
    .locator(".fs-panel .fs-group")
    .evaluateAll((gs) => gs.map((g) => g.textContent));
  for (const pid of poolIds) {
    assert.ok(optionLabels.includes(pid), `pool ${pid} is not a layer choice`);
  }
  // An outbound whose id is also a pool's is shadowed by that pool — the engine
  // resolves it to the pool, so offering both would offer a choice that does
  // not exist.
  const poolSet = new Set(poolIds);
  for (const oid of outboundIds.filter((o) => !poolSet.has(o))) {
    assert.ok(optionLabels.includes(oid), `outbound ${oid} is not a layer choice`);
  }
  assert.ok(groupLabels.includes("Pools") || poolIds.length === 0, "no Pools group");
  assert.ok(
    groupLabels.includes("Outbounds") ||
      outboundIds.filter((o) => !poolSet.has(o)).length === 0,
    "no Outbounds group",
  );

  // The free-text guard the select enforced by construction: typing an id the
  // engine has nothing behind narrows to "No matches.", and Enter commits
  // nothing (allowCustom is off for layers). Esc then restores the unchosen
  // trigger — proof the draft never took the typed text.
  await layer.fill("e2e-no-such-route-xyz");
  await page.waitForSelector(".fs-panel .fs-none", { timeout: 5_000 });
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");

  // The negative path, taken while the row "Add layer" just pushed is still
  // unchosen (its value is ""): the save has to be blocked HERE, not accepted
  // and shortened. Nothing downstream would catch it. The engine stores the
  // layer list verbatim — SetChain cleans nothing, and POST /api/chains echoes
  // the "" straight back at 201 (internal/config/store.go) — and only skips the
  // ref it cannot resolve later, when it BUILDS the chain ("unknown references
  // are skipped; the chain keeps its order", internal/router/router.go). So the
  // stored chain keeps the hop the reader left blank while the chain traffic
  // rides does not, and no error anywhere says so.
  // ChainsPage.chainLayerProblem returns the token that refuses it, and
  // useResource.save returns before it ever calls the API.
  assert.equal(
    await layer.inputValue(),
    "",
    "premise: the row 'Add layer' pushed should still be unchosen",
  );
  // The unchosen hint rides in the native placeholder attribute, NOT the value:
  // decoration text in the value would be editable and could commit as a route.
  assert.equal(
    await layer.getAttribute("placeholder"),
    "(choose a pool or outbound)",
    "the unchosen row shows its hint via the placeholder attribute",
  );
  // Scoped by the ID field, not the layers editor: the editor's only row (and
  // with it #chain-layers) is what the empty-list branch below removes, while
  // #chain-id lives as long as the draft does.
  const form = "form:has(#chain-id)";
  const blankNotice = `${form} .notice[role="alert"]:has-text("left unchosen")`;
  const emptyNotice = `${form} .notice[role="alert"]:has-text("Add at least one layer")`;
  await page.click("form button:has-text('Save')");
  await page.waitForSelector(blankNotice, { timeout: 5_000 });
  assert.match(
    await page.locator(blankNotice).innerText(),
    /remove the row/,
    "the blocked save did not say what to do about the unchosen row",
  );
  // Still open: a blocked save leaves the draft where the reader put it, so the
  // Notice can be acted on instead of having to start over.
  assert.ok(
    (await page.locator("#chain-layers").count()) > 0,
    "the blocked save closed the form",
  );
  // The load-bearing half: nothing reached the engine. A Notice alone would
  // also be consistent with a POST the server rejected, and this is the case
  // where the server would NOT have rejected it.
  assert.ok(
    !(await api("chains")).some((c) => c.id === id),
    `the blocked save created ${id} on the engine anyway`,
  );
  // … and nothing claimed success. Scoped to this id, so a toast still fading
  // from an earlier test cannot trip it.
  assert.equal(
    await page.locator(`.toast-stack .toast:has-text("${id}")`).count(),
    0,
    "the blocked save reported itself as saved",
  );

  // The same guard's other arm. chainLayerProblem answers "layers" for an empty
  // list BEFORE it looks for a blank one, because a reader who removed every
  // row has to be told to add one — the unchosen-row Notice would explain a row
  // they can no longer see. Exactly one of the two may show.
  await page
    .locator(`${form} button[aria-label="Remove Layers (in order) entry 1"]`)
    .click();
  await page.waitForSelector("#chain-layers", { state: "detached", timeout: 5_000 });
  await page.click("form button:has-text('Save')");
  await page.waitForSelector(emptyNotice, { timeout: 5_000 });
  await page.waitForSelector(blankNotice, { state: "detached", timeout: 5_000 });
  assert.ok(
    (await page.locator("#chain-id").count()) > 0,
    "the blocked empty-chain save closed the form",
  );
  assert.ok(
    !(await api("chains")).some((c) => c.id === id),
    `the blocked empty-chain save created ${id} on the engine anyway`,
  );

  // Put the row back, so the happy path below still has one to pick into.
  await page.click("button:has-text('Add layer')");
  await page.waitForSelector("#chain-layers", { timeout: 5_000 });

  // Pick the pool when there is one, else the first outbound, and save it.
  // The option's label is the bare id; click its row in the open box.
  const picked = poolIds[0] ?? outboundIds[0];
  await layer.click();
  await page
    .locator(`#chain-layers-listbox .fs-option:has(.fs-option-label:text-is("${picked}"))`)
    .click();
  await page.click("form button:has-text('Save')");
  await page.waitForSelector(`tr:has-text('${id}')`, { timeout: 5_000 });
  const after = await api("chains");
  const saved = after.find((c) => c.id === id);
  assert.ok(saved, "created chain missing from engine");
  assert.deepEqual(saved.layers, [picked], `chain saved layers ${saved.layers}`);

  // Editing it back keeps the stored layer chosen — the closed trigger shows
  // the stored id (its option's label); a picker that lost it would render the
  // placeholder, and saving that would silently shorten the chain.
  await page
    .locator(`table.data tbody tr:not(.editor-row):has-text('${id}') button:has-text('Edit')`)
    .click();
  await page.locator("#chain-layers").waitFor({ timeout: 5_000 });
  assert.equal(
    await page.locator("#chain-layers").inputValue(),
    picked,
    "editing lost the stored layer",
  );
  // ChainsPage passes FormCard `dirty` unconditionally, so Cancel is two-step.
  await page.click("form button:has-text('Cancel')");
  await page.click("form button:has-text('Discard changes?')");
  await page.waitForSelector("#chain-layers", { state: "detached", timeout: 5_000 });

  await confirmDelete(`tr:has-text('${id}')`);
  const final = await api("chains");
  assert.ok(!final.some((c) => c.id === id), "deleted chain still on engine");
});

await test("metrics page renders the dashboard", async () => {
  // Premise guard, checked rather than assumed: every "no proxy node"
  // assertion below only holds if the engine has no proxy outbound to ride.
  // A config that declares no providers gets the plugin-declared default
  // seeded (psiphon), and a seeded provider registers one outbound per server
  // it finds — all of which join the router's all-outbounds fallback, so a
  // dispatched request can legitimately ride one and record a proxy node.
  // ci.yml starts the engine with GOOSE_NO_DEFAULT_PROVIDER=1 to keep the
  // engine exactly as configured; this guard names the cause if that regresses
  // instead of leaving a baffling assertion about proxy nodes.
  const outbounds = await api("outbounds");
  assert.ok(Array.isArray(outbounds) && outbounds.length > 0, "engine reports no outbounds");
  const configuredIDs = new Set(outbounds.map((o) => o.id));
  const nonDirect = outbounds.filter((o) => o.protocol !== "direct");
  assert.deepEqual(
    nonDirect.map((o) => `${o.id}:${o.protocol}`),
    [],
    "engine has a non-direct outbound, so a request may legitimately ride it",
  );

  // Drive one proxied request through the engine first so metrics exist.
  // Target the app's own origin: it is always up in CI, needs no external
  // network, and gives the direct outbound something that answers.
  const appHost = new URL(BASE).host;
  const proxied = await proxyGet(`${BASE}/`);
  console.log(
    `  (proxied request status: ${proxied.status || "n/a"}${proxied.error ? ` ${proxied.error}` : ""})`,
  );

  // --- the observed path: wire first, then the pixels ---
  //
  // The wire assertion comes first on purpose: if the engine is not sending
  // `path` at all, the UI assertions below would only report a missing strip,
  // and the reason would be invisible. `path` is omitempty on the row, so a
  // build that predates the path recorder simply omits the key.
  //
  // The row is written as the request finishes, which can land a beat after
  // the response reaches us — poll for it instead of racing the store.
  //
  // Ask for a wide window: /api/metrics returns the newest n rows (default
  // 100), so anything else writing rows concurrently can push the one row
  // driven above out of view and report a missing path when the engine sent
  // one. Widening the window makes "not there yet" and "not there at all" the
  // only remaining explanations.
  let observed = [];
  let driven = [];
  for (let i = 0; i < 40 && driven.length === 0; i++) {
    const metricRows = await api("metrics?n=1000");
    assert.ok(Array.isArray(metricRows), "GET /api/metrics did not return a list");
    observed = metricRows.filter((m) => m.path && Array.isArray(m.path.nodes));
    driven = observed.filter(
      (m) =>
        targetHost(m.target) === appHost &&
        // On a reused engine, an earlier run's chain-route sticky test left
        // rows for THIS same app origin that legitimately rode its http
        // front (the fixture is deleted, the metric rows are durable). The
        // premise is "a direct-only engine's direct route records no proxy":
        // rows naming a now-deleted front are history, not this engine's
        // current fleet. Keep only rows whose proxies are all still
        // configured — on a fresh engine that is every row, unchanged.
        // A proxy node's id is "proxy:<outboundID>[#attempt]" (the bare id
        // rides n.outboundID); a server node ("server:<addr>", no outbound)
        // is never "still configured", so history rows drop out either way.
        (m.path.nodes ?? [])
          .filter((n) => n.kind === "proxy")
          .every((n) => n.outboundID !== undefined && configuredIDs.has(n.outboundID)),
    );
    if (driven.length === 0) await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(observed.length > 0, "no metric row carried an observed path (`path.nodes`)");

  // Name the flood if it ever comes back, instead of leaving a bare "no row
  // for the driven request": rows targeting the engine's own inbound mean
  // something is fetching ENGINE_INBOUND, and each pass self-loops and records
  // again. The provider test above is the one that used to do this.
  const inboundHost = new URL(ENGINE_INBOUND).host;
  const looped = observed.filter((m) => targetHost(m.target) === inboundHost);
  assert.equal(
    looped.length,
    0,
    `${looped.length} metric rows target the engine's own inbound (${inboundHost}): ` +
      `something is fetching it, and each pass loops back in and records again`,
  );

  // The row for the request just driven: local, then the target, and nothing
  // in between. A direct route is the ABSENCE of a proxy, not a proxy called
  // "direct" — so a proxy node here is either an engine regression or the
  // request never reached this engine.
  assert.ok(
    driven.length > 0,
    `no metric row for the request driven to ${appHost} (saw targets: ${[
      ...new Set(observed.map((m) => m.target)),
    ].join(", ")})`,
  );
  for (const row of driven) {
    const ids = row.path.nodes.map((n) => n.id);
    const kinds = row.path.nodes.map((n) => n.kind);
    for (const kind of ["local", "target"]) {
      assert.ok(kinds.includes(kind), `path for ${row.target} has no ${kind} node (saw: ${ids.join(", ")})`);
    }
    assert.deepEqual(
      row.path.nodes.filter((n) => n.kind === "proxy").map((n) => n.id),
      [],
      `a direct-only engine recorded a proxy node for ${row.target}`,
    );
  }

  await page.goto(`${BASE}/metrics`, { waitUntil: "networkidle" });
  const bodyText = await page.locator("body").innerText();
  assert.match(bodyText, /Metrics/, "metrics heading missing");
  assert.match(
    bodyText,
    /Requests in range|Success rate|Avg latency/i,
    "KPI tiles missing",
  );
  // At least one metric row or an explicit empty state must be present.
  assert.ok(
    /ok|failed|No metrics|No requests/.test(bodyText),
    "no metric rows and no empty state",
  );

  // The strip is what a reader sees first: every path starts at the engine
  // host, so the driven row's strip must name it.
  await page.waitForSelector(".path-strip", { timeout: 5_000 });
  // Scope the pixel assertions to the row the request above produced. Other
  // rows on the page are not the dispatch path this invariant is about — a
  // reachability or HTTP probe row names the server it dialed as a proxy node
  // even when that server is a direct outbound, because a probe's graph is
  // the route under test rather than a request's route.
  const row = page.locator(`tr:has(span[title="${appHost}"])`).first();
  await row.waitFor({ timeout: 5_000 });
  assert.match(
    await row.locator(".path-strip").innerText(),
    /local/,
    "the driven row's path strip does not mention the engine host",
  );

  // Same invariant, now on the pixels: the strip draws a chip per graph node,
  // so a proxy chip on this row means the UI invented a hop the wire never
  // carried (the guard above already ruled out the engine sending one).
  assert.equal(
    await row.locator(".path-strip .path-node.kind-proxy").count(),
    0,
    "a direct-only engine produced a proxy node on the driven row's strip",
  );

  // The folded pane holds what the strip has no room for: one row per leg.
  await row.locator(".path-detail summary").click();
  await row.locator(".path-legs .path-leg").first().waitFor({ timeout: 5_000 });

  // WHY this row has no attempt to number: it is a DISPATCH, and the dispatch
  // path picks one member per chain layer and dials that one. Attempt numbering
  // comes from dialPoolSnapshot, which only a pool ROUTE dial walks
  // (internal/router/upstream.go) — so it is a route-dial fact, not something
  // every row can carry.
  //
  // It is not unreachable from a live run, and the run that reaches it is
  // asserted below rather than excused here: "a pool round that fails over
  // numbers every dial it made" drives a round through the fixture's
  // repeated-member pool and checks both attempts on the wire and on the pixels.
  // shape (b) in e2e/fixtures.mjs covers the half a round where nothing won
  // cannot: a failover with a WINNER, where the strip takes the attempt that got
  // through and the pane keeps the one that did not.
});

await test("a pool round that fails over numbers every dial it made", async () => {
  // The premise, computed rather than assumed: attempts only get numbered when a
  // pool BUILDS more than one member, and the router builds one member per id it
  // can resolve without deduping (internal/router/router.go appends every `ok`
  // hit), so pool-default's repeated direct-1 builds two candidates out of a
  // single server. ProbesPage.poolChipGroups dedupes the very same list for the
  // chip badge the probe test below reads — the picker counts distinct routes to
  // probe, the router counts dials to try, and only the second can fail over.
  const [pools, outbounds] = [await api("pools"), await api("outbounds")];
  const configured = new Set(outbounds.map((o) => o.id).filter(Boolean));
  const failover = pools
    .filter((p) => typeof p?.id === "string" && p.id !== "")
    .map((p) => ({
      ref: `pool:${p.id}`,
      // What the router builds: every declared id that resolves, repeats kept.
      built: (Array.isArray(p.outbound_ids) ? p.outbound_ids : []).filter((id) =>
        configured.has(id),
      ),
    }))
    .find((p) => p.built.length > 1);
  assert.ok(
    failover !== undefined,
    "no pool builds to more than one member, so no live round can fail over — " +
      '.github/workflows/ci.yml declares pool-default as ["direct-1","direct-1",' +
      '"e2e-not-configured"] for exactly this',
  );

  // Port 9 (discard) is closed here and on the CI runner, so every dial is
  // refused in microseconds: no external network, no dial timeout to wait out,
  // and a failure the pool has to walk PAST rather than stop at.
  const target = "http://127.0.0.1:9/";
  const ran = await apiPost("probes/run", {
    routes: [failover.ref],
    targets: [target],
    method: "GET",
    timeout_seconds: 5,
  });
  const row = Array.isArray(ran) ? ran.find((r) => r?.route === failover.ref) : undefined;
  assert.ok(row !== undefined, `POST /api/probes/run returned no row for ${failover.ref}`);
  assert.equal(
    row.success,
    false,
    `${target} answered, so the round proved nothing about failover — the target has to refuse`,
  );

  // --- the wire first: one proxy node per dial, numbered from 1 ---
  const nodes = row.path?.nodes ?? [];
  const attempts = nodes.filter((n) => n.kind === "proxy").map((n) => n.attempt);
  assert.deepEqual(
    attempts,
    failover.built.map((_, i) => i + 1),
    `${failover.ref} built ${failover.built.length} member(s) but recorded attempts [${attempts}]`,
  );

  // --- then the pixels, on the card that keeps every recorded round ---
  await page.goto(`${BASE}/probes`, { waitUntil: "networkidle" });
  const history = page.locator("main .card:has(h2:has-text('History'))");
  await history.waitFor({ timeout: 10_000 });
  // Narrow to this route, then take the newest: the History table is newest
  // first, and the route filter is what keeps an earlier round's row from being
  // read as this one's. The dropdown is built from the rows the fetch brought
  // back, so wait for the option rather than racing the request — "attached",
  // because an <option> inside a closed <select> is never "visible".
  await page.waitForSelector(
    `#probe-history-route option[value="${failover.ref}"]`,
    { state: "attached", timeout: 10_000 },
  );
  await history.locator("#probe-history-route").selectOption(failover.ref);
  const hrow = history.locator("tbody tr", { hasText: target }).first();
  // The path CELL, not the row: History shares probeResultColumns with the
  // results views, so the Response column's folded <details class="probe-detail">
  // carries a second copy of the same strip. Closed details hide it from
  // innerText but NOT from locator resolution — every path assertion below
  // (chip count, leg pane, node table) must scope to td.path or it counts both
  // copies and fails strict mode.
  const hcell = hrow.locator("td.path");
  await hcell.locator(".path-strip").waitFor({ timeout: 10_000 });

  // The strip draws ONE attempt, not both: buildPathView takes the leg that
  // actually carried the request onward and, when none did, the LAST one — the
  // furthest attempt the row got to (pathGraph.ts, pinned by pathGraph.test.ts's
  // "takes the last attempt when none of them succeeded"). So attempt 2 is the
  // chip and attempt 1 is pane material.
  const chips = hcell.locator(".path-strip .path-node.kind-proxy");
  assert.equal(
    await chips.count(),
    1,
    "the strip drew a chip per attempt instead of the one the row gave up on",
  );
  assert.equal(
    await chips.first().locator("sup.path-attempt").innerText(),
    String(failover.built.length),
    "the strip's proxy chip is not the last attempt",
  );
  // Nothing arrived, so the chip is muted: `reached` means a SUCCESSFUL leg
  // pointed at this node, and no leg did.
  assert.match(
    (await chips.first().getAttribute("class")) ?? "",
    /\bunreached\b/,
    "a dial that was refused drew as an arrival",
  );

  // The pane's headline counts the dials before it lists them, which is the only
  // place a reader learns the pool tried twice without opening anything.
  assert.match(
    await hcell.locator(".path-detail summary").innerText(),
    new RegExp(
      `${failover.built.length} legs · ${failover.built.length} failed`,
    ),
    "the pane's headline did not count every dial",
  );
  await hcell.locator(".path-detail summary").click();
  await hcell.locator(".path-legs .path-leg").first().waitFor({ timeout: 5_000 });

  const legs = hcell.locator(".path-legs .path-leg");
  assert.equal(
    await legs.count(),
    failover.built.length,
    "the pane did not keep one leg per dial",
  );
  // Every attempt but the strip's stays in the pane, marked off-strip in the
  // class as well as in words — colour is not the only signal, and neither is
  // the strip.
  const offStrip = hcell.locator(".path-legs .path-leg.off-strip");
  assert.equal(
    await offStrip.count(),
    failover.built.length - 1,
    "every attempt but the strip's belongs in the pane as off-strip",
  );
  assert.match(
    await offStrip.first().innerText(),
    /not shown on the path above/,
    "the off-strip leg does not say it is off the strip",
  );
  // And the loser keeps its own explanation rather than inheriting the row's:
  // the classified words plus the engine's raw error, which is what tells two
  // dials of the SAME server apart when their labels are identical.
  assert.ok(
    (await offStrip.first().locator(".path-leg-why").innerText()).trim() !== "",
    "the losing leg lost its classified failure",
  );
  assert.equal(
    await offStrip.first().locator(".path-leg-err").count(),
    1,
    "the losing leg lost the engine's raw error",
  );

  // The node table is the one view where both attempts are visible together, so
  // it has to list every node the engine recorded — including the target no leg
  // ever reached — and number the ones that were one of several.
  assert.equal(
    await hcell.locator(".path-nodes tbody tr").count(),
    nodes.length,
    "the node table drew a row for something the engine did not record, or dropped one it did",
  );
  assert.deepEqual(
    (await hcell.locator(".path-nodes tbody tr td.num").allInnerTexts())
      .filter((n) => n !== "—")
      .sort(),
    failover.built.map((_, i) => String(i + 1)),
    "the node table did not number every attempt",
  );
});

await test("exit IP page renders checks or its empty state", async () => {
  await page.goto(`${BASE}/exit-checks`, { waitUntil: "networkidle" });
  const bodyText = await page.locator("main").innerText();
  assert.match(bodyText, /Exit IP/, "exit IP heading missing");
  assert.ok(
    /Current exit IP per outbound|No exit-IP checks recorded yet/.test(bodyText),
    `neither table nor empty state: ${bodyText.slice(0, 200)}`,
  );
});

await test("a single exit-IP run works with the schedule untouched", async () => {
  await page.goto(`${BASE}/exit-checks`, { waitUntil: "networkidle" });
  const runCard = page.locator("main .card").first();
  const checkNow = runCard.locator("button.primary:has-text('Check now')");
  await checkNow.waitFor({ timeout: 5_000 });

  // A preset is one click from being in the list, and marks itself as being in
  // it — whether this click put it there or the engine config already had it.
  await runCard.locator("button.chip:has-text('ifconfig.me')").first().click();
  await runCard
    .locator("button.chip.on:has-text('ifconfig.me')")
    .first()
    .waitFor({ timeout: 5_000 });

  await checkNow.click();
  // Either this run's records, or a note saying the round is still going / the
  // engine has no run endpoint. Doing nothing at all is the failure.
  await runCard.locator("h3.card-sub, .notice").first().waitFor({ timeout: 40_000 });
  assert.match(
    await runCard.innerText(),
    // /i: the results heading is styled uppercase, and innerText reports the
    // rendered text.
    /This run|still running|round started|newer engine build|not wired a runner/i,
    "run card said nothing after Check now",
  );
});

await test("an exit-IP run with nothing selected is refused, not sent as every outbound", async () => {
  await page.goto(`${BASE}/exit-checks`, { waitUntil: "networkidle" });
  const runCard = page.locator("main .card").first();
  const group = '[aria-labelledby="run-outbounds-label"]';
  const chipSel = (ref) => `${group} label.chip:has(span:text-is("${ref}"))`;
  const allSel = `${group} label.chip:has-text("every outbound")`;
  // This card-head carries two pills — the site count, then the selection word
  // (ExitChecksPage.tsx:474-483) — so the one under test is the second.
  const pill = runCard.locator(".card-head .pill").nth(1);
  // The refusal renders INSIDE the field: FieldGroup puts its children in the
  // role=group box and the page renders this Notice as one of them, so it is
  // scoped by the group rather than hunted for in the card.
  const notice = runCard.locator(`${group} .notice[role="alert"]`);
  const checkNow = runCard.locator("button.primary:has-text('Check now')");
  await checkNow.waitFor({ timeout: 5_000 });

  // The ids exactly as the picker builds them (ExitChecksPage.tsx:335-342):
  // blank and absent ids dropped, then sorted, so "the first chip" is a
  // deterministic one on any engine.
  const ids = (await api("outbounds"))
    .map((o) => o.id)
    .filter((id) => typeof id === "string" && id !== "")
    .sort();
  assert.ok(ids.length > 0, "engine reports no outbound for the run card to offer");
  const first = ids[0];
  // Wait for the picker's own chips instead of trusting an empty box: while the
  // outbound list is in flight "no chip is checked" passes for the wrong reason
  // and the recovery click at the end has nothing to click.
  await page.waitForSelector(chipSel(first), { timeout: 10_000 });

  // Past FILTER_AT the picker hides unmatched chips behind its filter box, so a
  // chip is only clickable once it is on screen (ChipPicker.tsx:210). CI has one
  // outbound and therefore no box; this keeps the click honest on a fleet.
  const filterBox = runCard.locator("#run-outbounds-filter");
  const pick = async (ref) => {
    if ((await filterBox.count()) > 0) await filterBox.fill(ref);
    await runCard.locator(chipSel(ref)).click();
  };
  const checked = async (sel) =>
    (await runCard.locator(sel).count()) > 0 &&
    (await runCard.locator(`${sel} input`).first().isChecked());
  // The engine's own answer, read the way the page reads it
  // (goose.listExitChecks({ n }) → GET /api/exit-checks?n=…). "Nothing was
  // recorded" has to come from the engine, not from a history table that simply
  // has not refreshed yet — and the shape is checked, because `undefined ===
  // undefined` would pass a comparison of two answers that were not lists.
  const history = async () => {
    const rows = await api("exit-checks?n=1000");
    assert.ok(
      Array.isArray(rows) || rows === null,
      `GET /api/exit-checks answered neither a list nor null: ${JSON.stringify(rows).slice(0, 120)}`,
    );
    // The window AND its newest row, because a count alone goes blind once the
    // history is deeper than n=1000: a row written then pushes one off the end
    // and the count never moves. Rows come back newest first — that is why the
    // page can pass items[0]?.id as its own baseline — so an id that moved is a
    // round that recorded.
    return [rows?.length ?? 0, rows?.[0]?.id ?? null];
  };
  // Read until the history stops moving, one second apart. The test
  // above ends with a round that may still be running — the engine hands a slow
  // one back at 202 and its rows land on the engine's schedule, not this test's
  // (ExitChecksPage.rowsSince exists because of exactly that). A baseline taken
  // mid-write moves by itself, and would blame this test's click for somebody
  // else's round; a fixed sleep instead would have to guess how slow "slow" is.
  // Whether it settled is RETURNED rather than assumed, for the same reason: a
  // reading that never stopped moving cannot support "nothing was recorded",
  // and saying so beats pointing the failure at the click below. The cap is
  // generous because a settled history returns on the first poll — only one
  // still writing spends the time, and that is the case where waiting is the
  // point. Returns [rows, newestId, settled].
  const settledHistory = async () => {
    let n = await history();
    for (let i = 0; i < 15; i++) {
      await page.waitForTimeout(1_000);
      const again = await history();
      if (JSON.stringify(again) === JSON.stringify(n)) return [...n, true];
      n = again;
    }
    return [...n, false];
  };
  // Counted in the box, not read off the pill: the all-chip renders in its own
  // grid, so this selector sees individual chips only.
  const checkedCount = async () =>
    await runCard.locator(`${group} .chip-scroll label.chip.on`).count();

  // A fresh form is in all-mode, which is the state that CAN go on the wire:
  // `exitip.RunSpec.Outbounds` is omitempty, so an absent list is what the engine
  // reads as "every address-bearing built outbound".
  assert.ok(await checked(allSel), "all-chip not checked on a fresh form");
  assert.match(await pill.innerText(), /every outbound/, "pill does not say every outbound");
  assert.equal(await checkedCount(), 0, "a fresh all-mode form had an outbound chip checked");
  assert.ok(await checkNow.isEnabled(), "'Check now' disabled on a fresh form");

  // Unchecking "every outbound" leaves nothing selected — the one state the wire
  // has no form for, because an empty list reads as all-mode at the other end
  // (checkSites.exitRunOutbounds returns null rather than []).
  await runCard.locator(`${allSel} input`).click();
  await page.waitForSelector(`${allSel}.on`, { state: "detached", timeout: 5_000 });
  assert.match(await pill.innerText(), /no outbounds/, "pill does not say no outbounds");
  assert.equal(await checkedCount(), 0, "unchecking all-mode left an outbound chip checked");
  await page.waitForSelector(`${group} .notice[role="alert"]`, { timeout: 5_000 });
  // Whitespace-blind on both sides: innerText reports the RENDERED text, so it
  // carries a break wherever the notice wrapped (and `overflow-wrap: anywhere`
  // can put one inside a word), while the title attribute is the raw string.
  const said = (await notice.innerText()).replace(/\s+/g, "");
  assert.match(said, /Nooutboundselected/, `the field did not explain itself: ${said}`);
  assert.match(
    said,
    /emptylistwouldmeaneveryoneofthem/,
    `the Notice did not say why the state is refused: ${said}`,
  );
  assert.ok(await checkNow.isDisabled(), "'Check now' still enabled with nothing selected");
  // The button says why it is dead, not just that it is: title is the same string
  // the field carries (ExitChecksPage.tsx:489, `title={runProblem?.message}`),
  // so a reader who never looks down at the box still learns what unchecking it
  // cost them. Equality rather than a substring: a title that drifts from the
  // Notice is a second, contradictory explanation of one refusal.
  assert.equal(
    (await checkNow.getAttribute("title"))?.replace(/\s+/g, ""),
    said,
    "the disabled button's title does not carry the field's explanation",
  );

  // THE POINT — nothing was sent. Both attempts are made for real, and a
  // disabled button is expected to swallow both: Chromium drops click events
  // targeted at disabled form controls, and React's own listener lookup returns
  // null for onClick on a disabled button/input/select/textarea
  // (react-dom-client getListener), so a dispatched event never reaches run()
  // either. run() keeps its own second gate (ExitChecksPage.tsx:418,
  // `runOutbounds === null`), but no click this test can make observes THAT
  // half alone: a null list implies a non-null problem, which is what disabled
  // the button, and the button's onClick is run()'s only call site — so the
  // check is belt to the button's braces. What the two assertions below
  // measure is therefore narrower and still the one with teeth: the gates only
  // fail TOGETHER, and one POST here means all three let a round through.
  const [before, beforeNewest, beforeSettled] = await settledHistory();
  assert.ok(
    beforeSettled,
    `the exit-check history was still moving after 15 one-second polls (last read: ${before} rows, newest ${beforeNewest}), so there is no stable baseline to compare a refused run against — this is the test above's round still landing rows, not anything the click below did`,
  );
  const posted = [];
  const onRequest = (req) => {
    if (req.url().includes("/api/exit-checks/run")) posted.push(`${req.method()} ${req.url()}`);
  };
  page.on("request", onRequest);
  // Each attempt is recorded rather than allowed to throw the test out: a
  // control that swallows the click is the behaviour under test, and Playwright
  // refusing to click a disabled button is the same refusal proven from the
  // other side. What must never happen is a POST reaching the engine, which is
  // what the two assertions below measure. Each one gets its own try, so an
  // attempt that throws still leaves the OTHER attempt made — the two gates
  // (the browser's, React's) are exercised independently.
  const attempt = async (what, fn) => {
    try {
      await fn();
      return "swallowed";
    } catch (err) {
      return `${what} refused: ${String(err?.message ?? err).split("\n")[0]}`;
    }
  };
  const realClick = await attempt("Playwright", () => checkNow.click({ force: true }));
  const synthetic = await attempt("the dispatched click", () =>
    checkNow.dispatchEvent("click"),
  );
  // Both halves of "nothing was sent" need the page to have stopped talking to
  // the engine before they are read: the log, so a POST the click DID make is in
  // it, and the history, so a round it DID start has had its turn to record.
  // networkidle is what the rest of this file waits on and it settles by itself.
  await page.waitForLoadState("networkidle");
  page.off("request", onRequest);
  // The assertion with teeth. Every gate the page has — the disabled button, the
  // React listener it filters out, run()'s own null check — has to fail together
  // before this endpoint is reached, and one POST here is a round the reader
  // asked the picker not to run.
  assert.deepEqual(
    posted,
    [],
    `the refused run reached the engine's run endpoint (real click ${realClick}, synthetic ${synthetic})`,
  );
  // The engine-side half, and on the CI fixture the weaker of the two: the only
  // outbound configured there is "direct-1", which has no server address, so the
  // engine skips it and a round that DID start would record nothing either way
  // (internal/exitip/manager.go, `if o.Address() == ""`). On an engine with a
  // real proxy behind it this is the assertion that names the damage — rows a
  // round nobody asked for wrote into the history.
  const [after, afterNewest, afterSettled] = await settledHistory();
  // Not settling HERE is itself the failure: the baseline was quiet, so rows
  // still landing means a round started — the refused click's, since the only
  // thing between the two readings is the two clicks on a disabled button.
  assert.ok(
    afterSettled,
    `the exit-check history started moving after the refused click and was still moving 15 polls later (was ${before} rows / newest ${beforeNewest}, now ${after} rows / newest ${afterNewest}; real click ${realClick}, synthetic ${synthetic}) — a round nobody asked for is recording rows`,
  );
  assert.deepEqual(
    [after, afterNewest],
    [before, beforeNewest],
    `the refused run recorded exit-check rows on the engine — ${before} rows, newest ${beforeNewest}, became ${after} rows, newest ${afterNewest} (real click ${realClick}, synthetic ${synthetic})`,
  );

  // One click gets the run back: the guard is about the state, not the field.
  await pick(first);
  await page.waitForSelector(`${chipSel(first)}.on`, { timeout: 5_000 });
  assert.match(await pill.innerText(), /^1 outbound$/, "pill does not count one outbound");
  assert.equal(await notice.count(), 0, "the nothing-selected Notice outlived the selection");
  assert.ok(await checkNow.isEnabled(), "'Check now' still disabled with one outbound picked");
  // Stopped here on purpose: pressing it would run a real round against a live
  // check site, and the test above already covers the run itself.
});

await test("probe page renders the run form and a history or an explanation", async () => {
  await page.goto(`${BASE}/probes`, { waitUntil: "networkidle" });
  const bodyText = await page.locator("main").innerText();
  assert.match(bodyText, /Reachability probe/, "probe heading missing");
  // The form is static, so it renders whatever the engine supports.
  assert.ok((await page.locator("#probe-method").count()) > 0, "method select missing");
  assert.ok((await page.locator("#probe-expect-status").count()) > 0, "assertion field missing");
  assert.ok(
    /No probes recorded yet|Showing \d+ of \d+|newer engine build|not wired a runner/.test(
      bodyText,
    ),
    `history has neither rows, an empty state, nor an explanation: ${bodyText.slice(-300)}`,
  );
});

await test("probe routes: 'every outbound' unchecks everything, and a pool selects its members", async () => {
  await page.goto(`${BASE}/probes`, { waitUntil: "networkidle" });
  const group = '[aria-labelledby="probe-routes-label"]';
  const chipSel = (ref) => `${group} label.chip:has(span:text-is("${ref}"))`;
  const allSel = `${group} label.chip:has-text("every outbound")`;
  const pill = page.locator(".card-head .pill").first();
  const notice = page.locator(`${group} + .notice, .field:has(${group}) .notice`).first();
  const runBtn = page.locator("main button.primary:has-text('Probe now')");

  const outbounds = await api("outbounds");
  assert.ok(outbounds.length > 0, "engine reports no outbounds to probe");
  const firstOut = `outbound:${outbounds[0].id}`;
  // The route the all-mode never covers: "direct" is always offered
  // (ProbesPage appends it to the route list) and no outbound chip can collide
  // with it — those render as "outbound:<id>".
  const extra = "direct";

  // Past FILTER_AT the picker hides unmatched chips behind its filter box, so
  // a chip is only clickable once it is on screen: type its reference in first
  // when the box exists, then clear it again.
  const filterBox = page.locator(`#probe-routes-filter`);
  const reveal = async (ref) => {
    if ((await filterBox.count()) === 0) return;
    await filterBox.fill(ref);
    await page.waitForSelector(chipSel(ref), { timeout: 5_000 });
  };
  const click = async (ref) => {
    await reveal(ref);
    await page.locator(chipSel(ref)).click();
  };
  const checked = async (sel) =>
    (await page.locator(sel).count()) > 0 &&
    (await page.locator(`${sel} input`).first().isChecked());
  // Count the checked chips in the box. With nothing selected no chip can
  // render as `.on` whether or not a filter is applied — chipChecked answers
  // from an empty ref list — so this count holds past FILTER_AT too, where the
  // DOM shows filter-matched chips only. A large SELECTION is what the DOM
  // cannot show, and there the pill (an exact count) carries the invariant.
  const checkedCount = async () =>
    await page.locator(`${group} .chip-scroll label.chip.on`).count();

  await page.waitForSelector(chipSel(firstOut), { timeout: 10_000 });

  // The hint states the caps the picker can run into, so the reader learns
  // them before the round hits them. (It sits beside the group, not inside it —
  // FieldGroup renders hint as a sibling of the role=group.) The route cap is
  // 65535: naming a fleet is legal, and it is the 512-request fan-out that
  // decides whether the round can run.
  const hint = await page
    .locator(`.field:has(${group}) > .field-hint`)
    .first()
    .innerText();
  assert.match(hint, /512 requests/, "route hint lost the fan-out cap");
  assert.match(hint, /65535 routes/, "route hint lost the engine's route cap");

  // A fresh form is in all-mode: the all-chip is on, and NO individual chip
  // reads as checked. The round's own set is the engine's to enumerate — the
  // BUILT outbounds, which no endpoint reports — so checking them would
  // promise a list the round may not match.
  assert.ok(await checked(allSel), "all-chip not checked on a fresh form");
  assert.match(await pill.innerText(), /every outbound/, "pill does not say every outbound");
  for (const ref of [firstOut, extra]) {
    await reveal(ref);
    assert.equal(
      await checked(chipSel(ref)),
      false,
      `${ref} checked under "every outbound"`,
    );
  }

  // Unchecking "every outbound" unselects everything. This is the state the
  // wire cannot carry — an empty `routes` list means all-mode to the engine —
  // so the page refuses the round instead of sending it.
  await page.locator(`${allSel} input`).click();
  await page.waitForSelector(`${allSel}.on`, { state: "detached", timeout: 5_000 });
  assert.match(await pill.innerText(), /no routes/, "pill does not say no routes");
  const nothing = await notice.innerText();
  assert.match(nothing, /No route selected/, `notice does not explain: ${nothing}`);
  assert.ok(await runBtn.isDisabled(), "'Probe now' still enabled with nothing selected");
  // Not one chip anywhere in the box. The all-chip renders in its own grid,
  // so this selector counts individual chips only — and with nothing selected
  // every one of them reads unchecked even past FILTER_AT, where the DOM holds
  // the filter's matches rather than the whole fleet.
  assert.equal(await checkedCount(), 0, "unchecking all-mode left a chip checked");

  // One click selects exactly that chip — not the fleet around it.
  await click(extra);
  await page.waitForSelector(`${chipSel(extra)}.on`, { timeout: 5_000 });
  assert.equal(await checked(chipSel(extra)), true, "clicking a chip did not check it");
  assert.match(await pill.innerText(), /1 route$/, "pill does not count one route");
  assert.ok(await runBtn.isEnabled(), "'Probe now' disabled with one route selected");
  for (const o of outbounds.slice(0, 5)) {
    await reveal(`outbound:${o.id}`);
    assert.equal(
      await checked(chipSel(`outbound:${o.id}`)),
      false,
      `one click selected ${o.id} too`,
    );
  }

  // A pool chip selects ALL of that pool's outbounds, because probing through
  // "pool:…" itself rides whichever member the selector picks — one click has
  // to name the members for the round to say anything about the pool.
  //
  // Every pool is covered, in whatever order /api/pools returns them, and the
  // expectations are computed here the way ProbesPage.poolChipGroups computes
  // them: refs to blank ids dropped, repeats counted once (matching cleanList,
  // and the engine, whose probeRoutes drops repeats too), ids the engine has no
  // outbound for dropped (internal/router/router.go, `if o, ok := r.outbounds[id];
  // ok` skips them when it builds the pool), and a pool left with no member
  // getting no group at all — which is NOT the same as no chip.
  const pools = await api("pools");
  const configured = new Set(outbounds.map((o) => `outbound:${o.id}`));
  const poolRefs = pools
    .filter((p) => typeof p?.id === "string" && p.id !== "")
    .map((p) => {
      const raw = Array.isArray(p.outbound_ids) ? p.outbound_ids : [];
      // `declared` is the count /api/pools serves verbatim (internal/config/
      // store.go does no cleaning), `live` what a click on the chip selects.
      const live = [
        ...new Set(
          raw
            .filter((id) => typeof id === "string" && id !== "")
            .map((id) => `outbound:${id}`),
        ),
      ].filter((m) => configured.has(m));
      return { ref: `pool:${p.id}`, declared: raw.length, live };
    });
  assert.ok(poolRefs.length > 0, "engine reports no pool for the route picker to offer");
  // Premise guard, stated before the badges are read: a pool whose declared
  // members all survive the two cuts cannot tell a correct badge from a
  // hardcoded "1", so the fixture has to stay dirty. .github/workflows/ci.yml
  // declares pool-default as ["direct-1","direct-1","e2e-not-configured"] and
  // pool-ghost as ["nope-1","nope-2"] for exactly this — a future fixture that
  // tidies them up stops here, named, instead of leaving a pool-chip failure to
  // be diagnosed out of the DOM.
  const dirty = poolRefs.filter((g) => g.declared > g.live.length);
  assert.ok(
    dirty.length > 0,
    `every pool's declared members survive ProbesPage's dedupe and its filter to configured outbounds (${poolRefs
      .map((g) => `${g.ref}: ${g.declared} declared / ${g.live.length} live`)
      .join(", ")}), so the badge proves nothing — .github/workflows/ci.yml has to keep a pool naming a repeat and an id no outbound has`,
  );
  assert.ok(
    poolRefs.some((g) => g.live.length === 0),
    `every pool in /api/pools has a configured member, so the "a pool with no member gets no group, and its chip selects itself" branch has no subject — .github/workflows/ci.yml declares pool-ghost (["nope-1","nope-2"]) for it`,
  );

  // Clear the explicit list first, so every pool's click below is its own: each
  // pass starts from nothing selected and ends that way again.
  await click(extra);
  await page.waitForSelector(`${chipSel(extra)}.on`, { state: "detached", timeout: 5_000 });
  assert.ok(await runBtn.isDisabled(), "'Probe now' enabled with nothing selected");

  for (const g of poolRefs.filter((x) => x.live.length > 0)) {
    assert.equal(
      await checkedCount(),
      0,
      `${g.ref}: the pass before it left a chip checked, so its click is not its own`,
    );
    await click(g.ref);
    await page.waitForSelector(`${chipSel(g.ref)}.on`, { timeout: 5_000 });
    for (const m of g.live) {
      await reveal(m);
      assert.equal(await checked(chipSel(m)), true, `${g.ref} did not select ${m}`);
    }
    // The chip says what one click on it commits to, so a pool of 40 does not
    // read as one route among hundreds. `live.length` rather than `declared`:
    // the badge is the page's own dedupe-and-filter result, which is the whole
    // reason the CI fixture names direct-1 twice plus an id no outbound has.
    //
    // Re-reveal the pool chip first: the member checks above left the filter on
    // a member ref, and past FILTER_AT a selection is pinned into the filtered
    // view only by its own refs — which are the MEMBERS, never the pool chip.
    // Without this, on a fleet the pool chip is not in the DOM at all and the
    // badge read times out instead of reporting a wrong count.
    await reveal(g.ref);
    const badge = page.locator(`${chipSel(g.ref)} .chip-count`);
    assert.equal(
      await badge.innerText(),
      String(g.live.length),
      `${g.ref} does not show its member count (it declares ${g.declared} ids, ${g.live.length} of them configured)`,
    );
    assert.match(
      await pill.innerText(),
      new RegExp(`${g.live.length} route${g.live.length === 1 ? "" : "s"}$`),
      `${g.ref}: pill does not count the pool's members`,
    );
    // … and one more click takes them all back out, leaving nothing selected.
    // (`click` reveals the chip first, so the filter the member loop left on a
    // member ref cannot hide it.)
    await click(g.ref);
    await page.waitForSelector(`${chipSel(g.ref)}.on`, { state: "detached", timeout: 5_000 });
    assert.ok(await runBtn.isDisabled(), `'Probe now' enabled after unselecting ${g.ref}`);
  }

  // The dropped branch, asserted as what the CODE does rather than as a chip
  // that is missing: `pool:<id>` is a legal route reference in its own right, so
  // ProbesPage still lists it in `choices` and ChipPicker still renders it —
  // what poolChipGroups withheld is the GROUP, and ChipPicker's `covers` falls
  // back to [ref] for a chip no group claims. So the chip is there, carries no
  // member badge (it commits to nothing but itself), and one click selects it
  // alone. A round through it rides a pool the engine built from members it
  // could not resolve, which is the engine's to explain, not the picker's to
  // hide.
  for (const g of poolRefs.filter((x) => x.live.length === 0)) {
    assert.equal(
      await checkedCount(),
      0,
      `${g.ref}: the pass before it left a chip checked, so its click is not its own`,
    );
    await click(g.ref);
    await page.waitForSelector(`${chipSel(g.ref)}.on`, { timeout: 5_000 });
    assert.equal(
      await page.locator(`${chipSel(g.ref)} .chip-count`).count(),
      0,
      `${g.ref} advertises a member count for a pool with no configured member`,
    );
    assert.equal(await checkedCount(), 1, `${g.ref} selected more than itself`);
    assert.match(
      await pill.innerText(),
      /1 route$/,
      `${g.ref}: pill does not count the one route its chip selects`,
    );
    assert.ok(await runBtn.isEnabled(), `'Probe now' disabled with ${g.ref} selected`);
    await click(g.ref);
    await page.waitForSelector(`${chipSel(g.ref)}.on`, { state: "detached", timeout: 5_000 });
    assert.ok(await runBtn.isDisabled(), `'Probe now' enabled after unselecting ${g.ref}`);
  }

  // Checking the all-chip returns to all-mode and drops the explicit list:
  // a materialized copy would miss outbounds added later.
  await click(extra);
  await page.locator(`${allSel} input`).click();
  await page.waitForSelector(`${allSel}.on`, { timeout: 5_000 });
  assert.match(await pill.innerText(), /every outbound/, "pill did not return to all-mode");
  await reveal(extra);
  assert.equal(await checked(chipSel(extra)), false, "all-mode left a chip checked");
  assert.ok(await runBtn.isEnabled(), "'Probe now' disabled in all-mode");
});

await test("a probe run answers, or explains why it cannot", async () => {
  await page.goto(`${BASE}/probes`, { waitUntil: "networkidle" });
  await page.click("button:has-text('Add target')");
  await page.locator("#probe-targets").fill("https://www.gstatic.com/generate_204");
  await page.click("main button.primary:has-text('Probe now')");
  await page
    .locator("main h2:has-text('Results'), main .notice")
    .first()
    .waitFor({ timeout: 40_000 });
  assert.match(
    await page.locator("main").innerText(),
    /Results|newer engine build|not wired a runner/,
    "no results and no explanation after Probe now",
  );

  // A completed run draws each result's observed path in the results table.
  // The same escape hatches the assertion above tolerates apply here: an engine
  // build that has not wired a probe runner explains itself instead of running
  // the round, and a round that produced no rows renders its empty state rather
  // than a table — neither has a cell to hold a strip, so neither may turn CI
  // red.
  const mainText = await page.locator("main").innerText();
  const resultsCard = page.locator("main .card:has(h2:has-text('Results'))");
  if (
    !/newer engine build|not wired a runner/.test(mainText) &&
    (await resultsCard.count()) > 0 &&
    (await resultsCard.locator("tbody tr").count()) > 0
  ) {
    await resultsCard.locator(".path-strip").first().waitFor({ timeout: 5_000 });
  }
});

await test("sticky sessions: form create, badge, and an empty panel", async () => {
  // UI-only: no engine fixtures beyond what the form itself saves. The pool
  // names an id no outbound has, so no scope can bind — the panel's empty
  // state is the honest one, on a fresh engine AND a previously-used one.
  const id = `e2e-sticky-form-${Date.now()}`;
  const poolID = `${id}-pool`;
  await page.goto(`${BASE}/inbounds`, { waitUntil: "networkidle" });
  try {
    await page.click("button:has-text('New inbound')");
    await page.locator("#inb-id").fill(id);
    await page.locator("#inb-listen").fill("127.0.0.1:18083");
    await page.locator("#inb-pool").fill(poolID);
    await page.locator("#inb-session").check();
    await page.locator("#inb-session-exclusive").check();
    await page.click("form button:has-text('Save')");
    await page.waitForSelector(`tr:has-text('${id}')`, { timeout: 5_000 });
    // The Sessions panel reads ROUTER state (GET /sticky), which only exists
    // after the async rebuild — wait for the listener, then poll the sticky
    // endpoint itself so the panel cannot open into the residual
    // bind-before-rebuild window (see waitListener).
    await waitListener(18083);
    await apiSticky(id);

    // The wire: the session spec rode the save, exclusive included.
    const after = await api("inbounds");
    const saved = after.find((i) => i.id === id);
    assert.ok(saved !== undefined, "created sticky inbound missing from engine");
    assert.deepEqual(saved.session, { exclusive: true }, "session spec did not round-trip");

    // The pixels: the badge, then the panel with nothing bound yet.
    const row = page.locator(`tr:has-text('${id}')`).first();
    await row.locator(".pill:has-text('sticky·exclusive')").waitFor({ timeout: 5_000 });
    await page.click(`button[aria-label='Sessions for ${id}']`);
    const panel = page.locator("[data-testid='sticky-sessions']");
    await panel.waitFor({ timeout: 5_000 });
    await panel.locator(".empty-title:has-text('No bindings yet')").waitFor({ timeout: 10_000 });
    assert.match(await panel.innerText(), new RegExp(id), "panel does not name its inbound");
    await panel.locator("button:has-text('Close')").click();
    await panel.waitFor({ state: "detached", timeout: 5_000 });
  } finally {
    // The form may still be open if an assertion failed mid-edit; cancel out
    // (twice: the dirty guard asks first) so the delete below sees the table.
    if ((await page.locator("#inb-id").count()) > 0) {
      await page.click("form button:has-text('Cancel')");
      await page.click("form button:has-text('Discard changes?')");
    }
    if ((await page.locator(`tr:has-text('${id}')`).count()) > 0) {
      await confirmDelete(`tr:has-text('${id}')`);
    }
    const final = await api("inbounds");
    assert.ok(!final.some((i) => i.id === id), "sticky form fixture leaked onto the engine");
  }
});

await test("sticky sessions: seeded bindings view, real traffic, release", async () => {
  // Fixtures, all uniquely named so a previously-used engine is safe: three
  // direct outbounds, a pool over them, and an exclusive sticky inbound with
  // two users. THREE members, not two: the release-avoid rule only moves a
  // released scope when more than one member is free, and under exclusive the
  // other user's pin is reserved — with two members the release would keep
  // the old exit and prove nothing. The engine allocates bindings at
  // CONFIG-WRITE time (rebuild's reconcile pass), so the view has assignments
  // before any traffic — the requests below prove the pins actually carry
  // traffic, not that they exist.
  const stamp = Date.now();
  const id = `e2e-sticky-${stamp}`;
  const poolID = `${id}-pool`;
  const obA = `${id}-a`;
  const obB = `${id}-b`;
  const obC = `${id}-c`;
  const proxyUrl = "http://127.0.0.1:18082";
  const users = [
    { username: `${id}-alice`, password: "pw-a" },
    { username: `${id}-bob`, password: "pw-b" },
  ];
  try {
    await apiPost("outbounds", { id: obA, protocol: "direct", config: {} });
    await apiPost("outbounds", { id: obB, protocol: "direct", config: {} });
    await apiPost("outbounds", { id: obC, protocol: "direct", config: {} });
    await apiPost("pools", { id: poolID, outbound_ids: [obA, obB, obC] });
    await apiPost("inbounds", {
      id,
      protocol: "http",
      listen: "127.0.0.1:18082",
      session: { exclusive: true },
      policy: { pool_id: poolID },
      users,
    });
    // The POST only STORES the inbound; the watch goroutine rebuilds the
    // router (allocating the bindings) and binds the listener afterwards.
    // Wait for the listener, then poll the sticky view itself — the bind alone
    // does not prove the rebuild saw this POST (residual window, see
    // waitListener).
    await waitListener(18082);

    // The wire: two one-to-one bindings, distinct members, nothing denied.
    const view = await apiSticky(id);
    assert.equal(view.exclusive, true, "engine did not store exclusive");
    const assignments = view.assignments ?? [];
    assert.equal(assignments.length, 2, `expected 2 bindings, got ${JSON.stringify(view)}`);
    const members = assignments.map((a) => a.outboundID);
    assert.ok(
      members.every((m) => m === obA || m === obB || m === obC) && members[0] !== members[1],
      `exclusive bindings not one-to-one over the fixture pool: ${members}`,
    );
    assert.deepEqual(view.unassigned ?? [], [], "a three-member pool denied a scope");

    // Real authenticated traffic through each user's pinned exit: the app's
    // own origin answers (no external network). A 200 alone cannot tell the
    // three identical direct members apart, so the metric row for each request
    // must name the member the view assigned to that user — proving the PIN
    // carried the traffic, not the pool's selector. Rows are written as the
    // connection closes, a beat after the response reaches us: poll for them.
    for (const u of users) {
      const got = await proxyGet(`${BASE}/`, 10_000, {
        proxyUrl,
        auth: { user: u.username, pass: u.password },
      });
      assert.equal(got.status, 200, `proxied request as ${u.username}: ${got.status} ${got.error}`);
    }
    const pinnedBy = new Map(assignments.map((a) => [a.user, a.outboundID]));
    const rode = new Map();
    for (let i = 0; i < 40 && rode.size < users.length; i++) {
      const rows = await api("metrics?n=1000");
      for (const u of users) {
        if (rode.has(u.username)) continue;
        const m = rows.find(
          (r) => r.inboundID === id && r.user === u.username && Array.isArray(r.chain) && r.chain.length > 0,
        );
        if (m !== undefined) rode.set(u.username, m);
      }
      if (rode.size < users.length) await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(rode.size, users.length, "no metric row for each user's proxied request");
    for (const u of users) {
      assert.deepEqual(
        rode.get(u.username).chain,
        [pinnedBy.get(u.username)],
        `${u.username} rode ${JSON.stringify(rode.get(u.username).chain)}, not its pin ${pinnedBy.get(u.username)}`,
      );
    }
    // Wrong credentials fail closed at the listener, before any routing.
    const denied = await proxyGet(`${BASE}/`, 10_000, {
      proxyUrl,
      auth: { user: users[0].username, pass: "wrong" },
    });
    assert.equal(denied.status, 407, `bad credentials answered ${denied.status}, not 407`);

    // The pixels: badge, panel, both assignments with their usernames.
    await page.goto(`${BASE}/inbounds`, { waitUntil: "networkidle" });
    const row = page.locator(`tr:has-text('${id}')`).first();
    await row.locator(".pill:has-text('sticky·exclusive')").waitFor({ timeout: 5_000 });
    await page.click(`button[aria-label='Sessions for ${id}']`);
    const panel = page.locator("[data-testid='sticky-sessions']");
    await panel.waitFor({ timeout: 5_000 });
    await panel.locator(`td:has-text('${users[0].username}')`).waitFor({ timeout: 10_000 });
    const panelText = await panel.innerText();
    for (const a of assignments) {
      assert.ok(panelText.includes(a.user), `panel missing user ${a.user}`);
      assert.ok(panelText.includes(a.outboundID), `panel missing member ${a.outboundID}`);
    }
    assert.match(panelText, /exclusive/, "panel does not show the exclusive state");

    // Release alice's binding through the two-step control; the engine
    // re-runs distribution immediately, so the panel's re-fetch must show
    // her on the OTHER member (the release-avoid rule, two free members).
    const aliceRow = panel.locator(`tbody tr:has-text('${users[0].username}')`);
    const aliceBefore = assignments.find((a) => a.user === users[0].username).outboundID;
    const releaseBtn = aliceRow.locator("button.danger");
    await releaseBtn.click();
    await aliceRow.locator("button.danger.armed").waitFor({ timeout: 5_000 });
    await aliceRow.locator("button.danger.armed").click();
    await page.waitForSelector(".toast:has-text('Released')", { timeout: 5_000 });
    // Read the OUTBOUND cell only: the row's User cell holds the username,
    // which contains the `-a` member id as a substring (`…-alice`), so a
    // whole-row text check could never observe the move off member `-a`.
    const aliceOutbound = () =>
      aliceRow.locator("td").nth(1).innerText();
    await page.waitForFunction(
      (sel) => {
        const panel = document.querySelector("[data-testid='sticky-sessions']");
        if (panel === null) return false;
        const rows = [...panel.querySelectorAll("tbody tr")];
        const row = rows.find((tr) => tr.textContent.includes(sel.user));
        if (row === undefined) return false;
        const cell = row.querySelectorAll("td")[1];
        return cell !== undefined && cell.textContent.trim() !== sel.old;
      },
      { user: users[0].username, old: aliceBefore },
      { timeout: 10_000 },
    );
    const after = await api(`inbounds/${id}/sticky`);
    const aliceAfter = (after.assignments ?? []).find((a) => a.user === users[0].username);
    assert.ok(aliceAfter !== undefined, "released scope did not rebind");
    assert.notEqual(aliceAfter.outboundID, aliceBefore, "release kept the old member despite a free alternative");
    assert.equal((await aliceOutbound()).trim(), aliceAfter.outboundID, "panel outbound cell disagrees with the wire");

    // Traffic still rides the NEW pin after the release — again proven by the
    // metric row's chain, not just the 200.
    const got = await proxyGet(`${BASE}/`, 10_000, {
      proxyUrl,
      auth: { user: users[0].username, pass: users[0].password },
    });
    assert.equal(got.status, 200, `post-release request: ${got.status} ${got.error}`);
    let reborn;
    for (let i = 0; i < 40 && reborn === undefined; i++) {
      const rows = await api("metrics?n=1000");
      reborn = rows.find(
        (r) =>
          r.inboundID === id &&
          r.user === users[0].username &&
          Array.isArray(r.chain) &&
          r.chain[0] === aliceAfter.outboundID,
      );
      if (reborn === undefined) await new Promise((r) => setTimeout(r, 250));
    }
    assert.ok(reborn !== undefined, "post-release traffic did not ride the new pin");
  } finally {
    await page.goto(`${BASE}/inbounds`, { waitUntil: "networkidle" });
    if ((await page.locator(`tr:has-text('${id}')`).count()) > 0) {
      await confirmDelete(`tr:has-text('${id}')`);
    }
    await apiDeleteIfPresent(`inbounds/${id}`);
    await apiDeleteIfPresent(`pools/${poolID}`);
    await apiDeleteIfPresent(`outbounds/${obA}`);
    await apiDeleteIfPresent(`outbounds/${obB}`);
    await apiDeleteIfPresent(`outbounds/${obC}`);
  }
});

await test("sticky sessions: chain route pins the last hop", async () => {
  // A chain route participates in sticky distribution when its LAST layer is
  // a pool: each user's binding pins that exit pool to one member, while the
  // prefix layers keep per-request selection. Fixture: a clean forwarding
  // front (its own no-auth inbound pinned to direct-1 — NOT the 18080
  // listener, whose chain-default/pool-default route carries the ghost
  // member, and chain layers do not fail over), two http outbounds pointing
  // at it behind a roundrobin pool, and THREE addressless direct exits:
  // direct's DialThrough passes the front's tunnel through unchanged, so
  // traffic physically leaves via the front while the metric row's chain
  // names the SELECTED exit — the only honest way to tell identical direct
  // members apart. Three exits, not two, for the release-avoid rule: under
  // exclusive the other user's pin is reserved, and a release only moves
  // when more than one member is free.
  const stamp = Date.now();
  const id = `e2e-sticky-chain-${stamp}`;
  const front = `${id}-front`;
  const frontsPool = `${id}-fronts`;
  const exitsPool = `${id}-exits`;
  const chainID = `${id}-chain`;
  const f1 = `${id}-f1`;
  const f2 = `${id}-f2`;
  const xa = `${id}-xa`;
  const xb = `${id}-xb`;
  const xc = `${id}-xc`;
  const exits = [xa, xb, xc];
  const fronts = [f1, f2];
  const proxyUrl = "http://127.0.0.1:18087";
  const users = [
    { username: `${id}-alice`, password: "pw-a" },
    { username: `${id}-bob`, password: "pw-b" },
  ];
  // The sticky id is a strict PREFIX of every other fixture id (and of the
  // usernames), so a substring row selector would match the front row too.
  // `td:text-is` matches the ID cell EXACTLY — only the sticky inbound's row.
  const rowSel = `tr:has(td:text-is('${id}'))`;
  try {
    await apiPost("inbounds", {
      id: front,
      protocol: "http",
      listen: "127.0.0.1:18088",
      policy: { outbound_id: "direct-1" },
    });
    await apiPost("outbounds", { id: f1, protocol: "http", config: { address: "127.0.0.1:18088" } });
    await apiPost("outbounds", { id: f2, protocol: "http", config: { address: "127.0.0.1:18088" } });
    await apiPost("outbounds", { id: xa, protocol: "direct", config: {} });
    await apiPost("outbounds", { id: xb, protocol: "direct", config: {} });
    await apiPost("outbounds", { id: xc, protocol: "direct", config: {} });
    await apiPost("pools", {
      id: frontsPool,
      outbound_ids: fronts,
      selector: { type: "roundrobin", params: {} },
    });
    await apiPost("pools", { id: exitsPool, outbound_ids: exits });
    await apiPost("chains", { id: chainID, layers: [frontsPool, exitsPool] });
    await apiPost("inbounds", {
      id,
      protocol: "http",
      listen: "127.0.0.1:18087",
      session: { exclusive: true },
      policy: { chain_id: chainID },
      users,
    });
    // Same async-rebuild window as the pool test: wait for THIS inbound's
    // listener, then poll the sticky view itself. The rebuild that installs
    // this inbound reads the whole store, so the front inbound (18088, written
    // earlier) is live by then too.
    await waitListener(18087);

    // The wire: two one-to-one bindings over the chain's EXIT pool, distinct
    // members, nothing denied — allocated at config-write time, before any
    // traffic.
    const view = await apiSticky(id);
    assert.equal(view.exclusive, true, "engine did not store exclusive");
    const assignments = view.assignments ?? [];
    assert.equal(assignments.length, 2, `expected 2 bindings, got ${JSON.stringify(view)}`);
    const members = assignments.map((a) => a.outboundID);
    assert.ok(
      members.every((m) => exits.includes(m)) && members[0] !== members[1],
      `exclusive chain bindings not one-to-one over the exit pool: ${members}`,
    );
    assert.deepEqual(view.unassigned ?? [], [], "a three-member exit pool denied a scope");
    const pinnedBy = new Map(assignments.map((a) => [a.user, a.outboundID]));

    // Real authenticated traffic: ≥4 requests per user. Every metric row must
    // be a TWO-hop chain whose LAST hop is the user's pin, while the FIRST hop
    // (the prefix) rotates over BOTH fronts — proving the pin rides the last
    // layer only and the prefix keeps per-request selection. Rows land as the
    // connection closes, a beat after the response: poll for them.
    const rowsBy = new Map(users.map((u) => [u.username, []]));
    for (const u of users) {
      for (let i = 0; i < 5; i++) {
        const got = await proxyGet(`${BASE}/`, 10_000, {
          proxyUrl,
          auth: { user: u.username, pass: u.password },
        });
        assert.equal(got.status, 200, `proxied request as ${u.username}: ${got.status} ${got.error}`);
      }
    }
    for (let i = 0; i < 40; i++) {
      const rows = await api("metrics?n=1000");
      for (const u of users) {
        rowsBy.set(
          u.username,
          rows.filter(
            (r) => r.inboundID === id && r.user === u.username && Array.isArray(r.chain) && r.chain.length > 0,
          ),
        );
      }
      if (users.every((u) => rowsBy.get(u.username).length >= 4)) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    for (const u of users) {
      const rows = rowsBy.get(u.username);
      assert.ok(rows.length >= 4, `${u.username}: only ${rows.length} metric rows, wanted ≥4`);
      const seenFronts = new Set();
      for (const m of rows) {
        assert.equal(m.chain.length, 2, `${u.username} rode ${JSON.stringify(m.chain)}, not a two-hop chain`);
        assert.equal(
          m.chain[m.chain.length - 1],
          pinnedBy.get(u.username),
          `${u.username} rode exit ${m.chain[m.chain.length - 1]}, not its pin ${pinnedBy.get(u.username)}`,
        );
        assert.ok(fronts.includes(m.chain[0]), `${u.username} prefix hop ${m.chain[0]} is not a front`);
        seenFronts.add(m.chain[0]);
      }
      assert.ok(
        fronts.every((f) => seenFronts.has(f)),
        `${u.username}: prefix never rotated over both fronts (saw ${[...seenFronts]}) — the pin leaked into the prefix`,
      );
    }

    // Wrong credentials fail closed at the listener, before any routing.
    const denied = await proxyGet(`${BASE}/`, 10_000, {
      proxyUrl,
      auth: { user: users[0].username, pass: "wrong" },
    });
    assert.equal(denied.status, 407, `bad credentials answered ${denied.status}, not 407`);

    // The pixels: badge, panel, both users with their pinned exits.
    await page.goto(`${BASE}/inbounds`, { waitUntil: "networkidle" });
    const row = page.locator(rowSel).first();
    await row.locator(".pill:has-text('sticky·exclusive')").waitFor({ timeout: 5_000 });
    await page.click(`button[aria-label='Sessions for ${id}']`);
    const panel = page.locator("[data-testid='sticky-sessions']");
    await panel.waitFor({ timeout: 5_000 });
    await panel.locator(`td:has-text('${users[0].username}')`).waitFor({ timeout: 10_000 });
    const panelText = await panel.innerText();
    for (const a of assignments) {
      assert.ok(panelText.includes(a.user), `panel missing user ${a.user}`);
      assert.ok(panelText.includes(a.outboundID), `panel missing exit ${a.outboundID}`);
    }
    assert.match(panelText, /exclusive/, "panel does not show the exclusive state");

    // Release alice through the two-step danger control; the engine re-runs
    // distribution immediately. Wire, panel cell and post-release traffic
    // must all agree on the NEW pin — read from chain[LAST], never chain[0]:
    // the first hop is the rotating front, not the exit.
    const aliceRow = panel.locator(`tbody tr:has-text('${users[0].username}')`);
    const aliceBefore = pinnedBy.get(users[0].username);
    const releaseBtn = aliceRow.locator("button.danger");
    await releaseBtn.click();
    await aliceRow.locator("button.danger.armed").waitFor({ timeout: 5_000 });
    await aliceRow.locator("button.danger.armed").click();
    await page.waitForSelector(".toast:has-text('Released')", { timeout: 5_000 });
    await page.waitForFunction(
      (sel) => {
        const panel = document.querySelector("[data-testid='sticky-sessions']");
        if (panel === null) return false;
        const rows = [...panel.querySelectorAll("tbody tr")];
        const row = rows.find((tr) => tr.textContent.includes(sel.user));
        if (row === undefined) return false;
        const cell = row.querySelectorAll("td")[1];
        return cell !== undefined && cell.textContent.trim() !== sel.old;
      },
      { user: users[0].username, old: aliceBefore },
      { timeout: 10_000 },
    );
    const after = await api(`inbounds/${id}/sticky`);
    const aliceAfter = (after.assignments ?? []).find((a) => a.user === users[0].username);
    assert.ok(aliceAfter !== undefined, "released scope did not rebind");
    assert.ok(exits.includes(aliceAfter.outboundID), `rebound exit ${aliceAfter.outboundID} left the exit pool`);
    assert.notEqual(aliceAfter.outboundID, aliceBefore, "release kept the old member despite a free alternative");
    assert.equal(
      (await aliceRow.locator("td").nth(1).innerText()).trim(),
      aliceAfter.outboundID,
      "panel outbound cell disagrees with the wire",
    );

    const got = await proxyGet(`${BASE}/`, 10_000, {
      proxyUrl,
      auth: { user: users[0].username, pass: users[0].password },
    });
    assert.equal(got.status, 200, `post-release request: ${got.status} ${got.error}`);
    let reborn;
    for (let i = 0; i < 40 && reborn === undefined; i++) {
      const rows = await api("metrics?n=1000");
      reborn = rows.find(
        (r) =>
          r.inboundID === id &&
          r.user === users[0].username &&
          Array.isArray(r.chain) &&
          r.chain.length === 2 &&
          r.chain[r.chain.length - 1] === aliceAfter.outboundID,
      );
      if (reborn === undefined) await new Promise((r) => setTimeout(r, 250));
    }
    assert.ok(reborn !== undefined, "post-release traffic did not ride the new pin as its last hop");
    assert.ok(fronts.includes(reborn.chain[0]), `post-release prefix ${reborn.chain[0]} is not a front`);
  } finally {
    await page.goto(`${BASE}/inbounds`, { waitUntil: "networkidle" });
    if ((await page.locator(rowSel).count()) > 0) {
      await confirmDelete(rowSel);
    }
    await apiDeleteIfPresent(`inbounds/${id}`);
    await apiDeleteIfPresent(`chains/${chainID}`);
    await apiDeleteIfPresent(`pools/${frontsPool}`);
    await apiDeleteIfPresent(`pools/${exitsPool}`);
    for (const ob of [...fronts, ...exits]) {
      await apiDeleteIfPresent(`outbounds/${ob}`);
    }
    await apiDeleteIfPresent(`inbounds/${front}`);
    const leaked = await api("inbounds");
    assert.ok(
      !leaked.some((i) => i.id === id || i.id === front),
      "chain-sticky fixtures leaked onto the engine",
    );
  }
});

await test("anti-scraping pacing: form create, badge, and wire round-trip", async () => {
  // UI-only: pacing is independent of routing, so the inbound needs no pool.
  // The nine knobs ride the save verbatim and the Routing column badges the
  // active spec. Mirrors the sticky-form test's create → wire → pixels → cleanup.
  const id = `e2e-pacing-form-${Date.now()}`;
  await page.goto(`${BASE}/inbounds`, { waitUntil: "networkidle" });
  try {
    await page.click("button:has-text('New inbound')");
    await page.locator("#inb-id").fill(id);
    await page.locator("#inb-listen").fill("127.0.0.1:18084");
    await page.locator("#inb-pacing").check();
    await page.locator("#inb-pacing-concurrency").fill("2");
    await page.locator("#inb-pacing-rate").fill("0.5");
    await page.locator("#inb-pacing-burst").fill("1");
    await page.locator("#inb-pacing-total-concurrency").fill("2");
    await page.locator("#inb-pacing-total-rate").fill("0.5");
    await page.locator("#inb-pacing-delay-mean").fill("1200");
    await page.locator("#inb-pacing-delay-stddev").fill("400");
    await page.click("form button:has-text('Save')");
    await page.waitForSelector(`tr:has-text('${id}')`, { timeout: 5_000 });

    // The wire: every knob round-tripped, the fractional rates included.
    // delay_max_ms and total_burst ride as explicit 0s — the Go struct has no
    // omitempty on them, and 0 is the "default" sentinel the engine keeps
    // (mean + 4×stddev for the delay cap, 1 for the total burst).
    const saved = (await api("inbounds")).find((i) => i.id === id);
    assert.ok(saved !== undefined, "created paced inbound missing from engine");
    assert.deepEqual(
      saved.pacing,
      {
        concurrency: 2, rate_per_second: 0.5, burst: 1,
        total_concurrency: 2, total_rate_per_second: 0.5, total_burst: 0,
        delay_mean_ms: 1200, delay_stddev_ms: 400, delay_max_ms: 0,
      },
      "pacing spec did not round-trip",
    );

    // The pixels: the active spec badges the Routing column.
    const row = page.locator(`tr:has-text('${id}')`).first();
    await row.locator(".pill:has-text('paced')").waitFor({ timeout: 5_000 });
  } finally {
    if ((await page.locator("#inb-id").count()) > 0) {
      await page.click("form button:has-text('Cancel')");
      await page.click("form button:has-text('Discard changes?')");
    }
    if ((await page.locator(`tr:has-text('${id}')`).count()) > 0) {
      await confirmDelete(`tr:has-text('${id}')`);
    }
    assert.ok(!(await api("inbounds")).some((i) => i.id === id), "pacing form fixture leaked");
  }
});

await test("anti-scraping pacing: the last-hop delay shapes real traffic; negatives are 400", async () => {
  // Two inbounds pinned to the SAME direct outbound, one with a constant
  // Gaussian delay (stddev 0 → exactly mean ms before the last-hop dial), one
  // unpaced. The app origin answers fast, so the only thing that can make the
  // paced request slow is the gate's delay — proving pacing rides dispatch, not
  // just the config. A negative knob is the engine's write-time 400.
  const stamp = Date.now();
  const ob = `e2e-pacing-${stamp}-direct`;
  const paced = `e2e-pacing-${stamp}-paced`;
  const fast = `e2e-pacing-${stamp}-fast`;
  const bad = `e2e-pacing-${stamp}-bad`;
  const pacedUrl = "http://127.0.0.1:18084";
  const fastUrl = "http://127.0.0.1:18085";
  const DELAY = 400;
  try {
    await apiPost("outbounds", { id: ob, protocol: "direct", config: {} });
    await apiPost("inbounds", {
      id: paced, protocol: "http", listen: "127.0.0.1:18084",
      policy: { outbound_id: ob },
      pacing: { delay_mean_ms: DELAY, delay_stddev_ms: 0 },
    });
    await apiPost("inbounds", {
      id: fast, protocol: "http", listen: "127.0.0.1:18085",
      policy: { outbound_id: ob },
    });
    // Listeners bind on the async rebuild; a bare TCP connect consumes no
    // pacing budget (no request is dispatched). The bind alone does not prove
    // the gate is installed (residual window, see waitListener), so the paced
    // measurement retries ONLY while it shows the gate-absent signature (a
    // 200 faster than the constant delay). A delay-ignoring mutant stays fast
    // on every attempt and still fails the floor assert below.
    await waitListener(18084);
    await waitListener(18085);

    const timed = async (proxyUrl) => {
      const t0 = Date.now();
      const got = await proxyGet(`${BASE}/`, 10_000, { proxyUrl });
      return { ms: Date.now() - t0, status: got.status, error: got.error };
    };
    const pacedRun = await untilApplied(
      () => timed(pacedUrl),
      (r) => r.status === 200 && r.ms >= DELAY - 50,
    );
    const fastRun = await timed(fastUrl);
    assert.equal(pacedRun.status, 200, `paced request: ${pacedRun.status} ${pacedRun.error}`);
    assert.equal(fastRun.status, 200, `unpaced request: ${fastRun.status} ${fastRun.error}`);
    // The constant delay is added before the dial: the paced request cannot
    // finish faster than it, while the unpaced one over the same local target
    // is quick. Margins keep scheduler jitter from flaking the comparison.
    assert.ok(
      pacedRun.ms >= DELAY - 50,
      `paced request took ${pacedRun.ms}ms, under the ${DELAY}ms last-hop delay — pacing did not ride dispatch`,
    );
    assert.ok(
      fastRun.ms < DELAY - 50,
      `unpaced request took ${fastRun.ms}ms, as slow as the paced one — the delay is not the cause`,
    );

    // The engine's write-time validation: a negative knob is a 400, not a
    // silent normalize-to-off. apiPost asserts success, so this rides raw.
    const res = await page.request.post(`${BASE}/api/inbounds`, {
      data: { id: bad, protocol: "http", listen: "127.0.0.1:18086", pacing: { concurrency: -1 } },
    });
    assert.equal(res.status(), 400, `negative concurrency answered ${res.status()}, not 400`);
    assert.match(await res.text(), /pacing\.concurrency/, "400 body does not name the knob");
    assert.ok(!(await api("inbounds")).some((i) => i.id === bad), "the rejected inbound was created anyway");
  } finally {
    await apiDeleteIfPresent(`inbounds/${paced}`);
    await apiDeleteIfPresent(`inbounds/${fast}`);
    await apiDeleteIfPresent(`inbounds/${bad}`);
    await apiDeleteIfPresent(`outbounds/${ob}`);
  }
});

await test("anti-scraping pacing: total budgets cap the aggregate across exits", async () => {
  // The TOTAL knobs are ONE budget per inbound, shared by every exit — not a
  // per-exit budget copied onto each member. Fixture: two addressless direct
  // exits behind a roundrobin pool, so consecutive requests ride DIFFERENT
  // exits. A per-exit-only implementation of the total knob would hand each
  // exit its own fresh bucket/slot and the aggregate ceiling would silently
  // double — both parts below discriminate exactly that mutant.
  const stamp = Date.now();
  const id = `e2e-total-pacing-${stamp}`;
  const xa = `${id}-xa`;
  const xb = `${id}-xb`;
  const pool = `${id}-pool`;
  const rateIn = `${id}-rate`;
  const concIn = `${id}-conc`;
  const bad = `${id}-bad`;
  // 18196-18198, not 18096-18098: a long-running fixture from another session
  // (/tmp/proxy.py) holds 18098 on this host, and the 1808x block is this
  // suite's own. The listen callback's `once("error")` guard surfaces a
  // collision as a test failure instead of a hang.
  const rateUrl = "http://127.0.0.1:18196";
  const concUrl = "http://127.0.0.1:18197";

  // Part B's slow target: answers after 1500ms and watermarks how many
  // requests it serves CONCURRENTLY. Connection: close makes the engine tear
  // the bridge down promptly at response end, so completion timestamps (and
  // the slot release) track the target, not lingering keep-alives.
  let inFlight = 0;
  let maxConcurrent = 0;
  const completions = [];
  const slowTarget = http.createServer((req, res) => {
    inFlight++;
    maxConcurrent = Math.max(maxConcurrent, inFlight);
    req.resume();
    setTimeout(() => {
      inFlight--;
      completions.push(Date.now());
      res.writeHead(200, { "Content-Type": "text/plain", Connection: "close" });
      res.end("ok");
    }, 1500);
  });

  const timed = async (targetUrl, proxyUrl) => {
    const t0 = Date.now();
    const got = await proxyGet(targetUrl, 10_000, { proxyUrl });
    return { ms: Date.now() - t0, status: got.status, error: got.error };
  };

  try {
    await apiPost("outbounds", { id: xa, protocol: "direct", config: {} });
    await apiPost("outbounds", { id: xb, protocol: "direct", config: {} });
    await apiPost("pools", {
      id: pool,
      outbound_ids: [xa, xb],
      selector: { type: "roundrobin", params: {} },
    });

    // Part A — total rate. 5/s aggregate (burst defaults to 1) means ~200ms
    // between admissions NO MATTER which exit serves the request. Four
    // sequential requests: the 2nd and 4th each wait a full spacing, and the
    // run spans three gaps (~600ms). Per-exit-only mutant: roundrobin
    // alternates exits, each with a fresh 1-token bucket, so request 2 admits
    // instantly on the OTHER exit — r2.ms collapses and the test fails.
    await apiPost("inbounds", {
      id: rateIn, protocol: "http", listen: "127.0.0.1:18196",
      policy: { pool_id: pool },
      pacing: { total_rate_per_second: 5 },
    });
    // Listener up; the bare connect dispatches no request, so the total
    // bucket still starts full. The bind alone does not prove the gate is
    // installed (residual window, see waitListener), so retry the 4-run
    // sequence ONLY while it shows the gate-absent signature (request 2
    // admits instantly). A per-exit-only mutant stays fast on every attempt
    // and still fails the floors below.
    await waitListener(18196);
    const runs = await untilApplied(
      async () => {
        const rs = [];
        for (let i = 0; i < 4; i++) rs.push(await timed(`${BASE}/`, rateUrl));
        return rs;
      },
      (rs) => rs.every((r) => r.status === 200) && rs[1].ms >= 150,
    );
    for (const [i, r] of runs.entries()) {
      assert.equal(r.status, 200, `total-rate request ${i + 1}: ${r.status} ${r.error}`);
    }
    const totalMs = runs.reduce((s, r) => s + r.ms, 0);
    assert.ok(
      runs[1].ms >= 150,
      `request 2 took ${runs[1].ms}ms — the total rate did not span exits (per-exit buckets?)`,
    );
    assert.ok(
      runs[3].ms >= 150,
      `request 4 took ${runs[3].ms}ms — the total rate did not span exits (per-exit buckets?)`,
    );
    assert.ok(
      totalMs >= 550,
      `4 requests at 5/s aggregate spanned only ${totalMs}ms (< 550) — the budget is not inbound-wide`,
    );
    // Two-sided: a slower-than-configured total bucket (e.g. a hardcoded 1/s
    // mutant) must fail too — three 200ms gaps plus request overhead stay far
    // below 1500ms, while 1/s spacing alone would span ~3000ms.
    assert.ok(
      totalMs < 1500,
      `4 requests at 5/s aggregate spanned ${totalMs}ms (>= 1500) — the total rate is slower than configured`,
    );
    assert.ok(
      runs[1].ms < 600 && runs[3].ms < 600,
      `spaced requests took ${runs[1].ms}/${runs[3].ms}ms — each 5/s gap must be ~200ms, not a slower hardcoded rate`,
    );

    // Part B — total concurrency. One slot for the WHOLE inbound: two
    // parallel requests to a 1500ms target must serialize even though
    // roundrobin aims them at different exits. Per-exit-only mutant: each
    // exit admits its own request, the target sees 2 concurrent — fails.
    await new Promise((resolve, reject) => {
      slowTarget.once("error", reject);
      slowTarget.listen(18198, "127.0.0.1", resolve);
    });
    await apiPost("inbounds", {
      id: concIn, protocol: "http", listen: "127.0.0.1:18197",
      policy: { pool_id: pool },
      pacing: { total_concurrency: 1 },
    });
    await waitListener(18197);
    // Reset the watermark per attempt: an ungated attempt in the residual
    // bind-before-rebuild window must not poison the gated measurement. Both
    // requests have fully completed (Connection: close) before the reset, so
    // inFlight is back to 0. Retry ONLY while the pair shows the gate-absent
    // signature (2 concurrent at the target); a per-exit-only mutant shows it
    // on every attempt and still fails the watermark assert below.
    const [b1, b2] = await untilApplied(
      async () => {
        maxConcurrent = 0;
        completions.length = 0;
        return Promise.all([
          timed("http://127.0.0.1:18198/", concUrl),
          timed("http://127.0.0.1:18198/", concUrl),
        ]);
      },
      ([r1, r2]) =>
        r1.status === 200 && r2.status === 200 &&
        maxConcurrent === 1 && completions.length === 2 &&
        Math.max(...completions) - Math.min(...completions) >= 1200,
      10_000,
    );
    assert.equal(b1.status, 200, `total-concurrency request 1: ${b1.status} ${b1.error}`);
    assert.equal(b2.status, 200, `total-concurrency request 2: ${b2.status} ${b2.error}`);
    assert.equal(
      maxConcurrent, 1,
      `slow target saw ${maxConcurrent} concurrent requests — the total slot is not inbound-wide`,
    );
    assert.equal(completions.length, 2, "slow target did not serve both requests");
    const gap = Math.max(...completions) - Math.min(...completions);
    assert.ok(
      gap >= 1200,
      `completions only ${gap}ms apart (< 1200) — the second request did not wait for the first's slot`,
    );

    // Part C — the engine's write-time validation names the total knob.
    // apiPost asserts success, so the negative spec rides raw. The listen
    // port is never bound: the 400 lands before any listener starts.
    const res = await page.request.post(`${BASE}/api/inbounds`, {
      data: {
        id: bad, protocol: "http", listen: "127.0.0.1:18196",
        pacing: { total_concurrency: -1 },
      },
    });
    assert.equal(res.status(), 400, `negative total_concurrency answered ${res.status()}, not 400`);
    assert.match(await res.text(), /pacing\.total_concurrency/, "400 body does not name the knob");
    assert.ok(!(await api("inbounds")).some((i) => i.id === bad), "the rejected inbound was created anyway");
  } finally {
    slowTarget.closeAllConnections();
    await new Promise((resolve) => slowTarget.close(resolve));
    await apiDeleteIfPresent(`inbounds/${rateIn}`);
    await apiDeleteIfPresent(`inbounds/${concIn}`);
    await apiDeleteIfPresent(`inbounds/${bad}`);
    await apiDeleteIfPresent(`pools/${pool}`);
    await apiDeleteIfPresent(`outbounds/${xa}`);
    await apiDeleteIfPresent(`outbounds/${xb}`);
    const leaked = await api("inbounds");
    assert.ok(
      !leaked.some((i) => i.id === rateIn || i.id === concIn || i.id === bad),
      "total-pacing fixtures leaked onto the engine",
    );
  }
});

await browser.close();
if (failures > 0) {
  console.error(`\n${failures} e2e test(s) failed`);
  process.exit(1);
}
console.log("\nall e2e tests passed");
