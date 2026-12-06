/**
 * Admin → Doctors: activate / deactivate controls.
 *
 * Run: pnpm --filter @healthcare/web test:doctor-status
 * (the web package has no test runner; this reuses the API package's tsx, like the other UI tests)
 *
 * Synthetic data and a fake API client only. DoctorStatusControl is hook-free, so
 * its element tree is inspected directly to invoke the real click handlers.
 */
import React, { isValidElement, type ReactElement, type ReactNode } from "react";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import DoctorStatusControl from "../src/components/DoctorStatusControl";
import {
  changeDoctorStatus,
  confirmText,
  setDoctorActive,
  statusAction,
  successText,
  type StatusApi,
  type StatusApiResult,
} from "../src/components/doctorStatus.logic";

let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(condition: boolean, message: string) {
  if (condition) { console.log(`  ✅ ${message}`); passed++; } else { console.error(`  ❌ ${message}`); failed++; failures.push(message); }
}

function find(node: ReactNode, pred: (el: ReactElement<any>) => boolean, out: ReactElement<any>[] = []): ReactElement<any>[] {
  if (Array.isArray(node)) { node.forEach((n) => find(n, pred, out)); return out; }
  if (!isValidElement(node)) return out;
  const el = node as ReactElement<any>;
  if (pred(el)) out.push(el);
  find(el.props?.children, pred, out);
  return out;
}

const ACTIVE = { id: "doc-a", user: { firstName: "Ann", lastName: "Active", isActive: true } };
const INACTIVE = { id: "doc-i", user: { firstName: "Ian", lastName: "Inactive", isActive: false } };

function fakeApi(reply: (url: string, body: any) => Promise<StatusApiResult>) {
  const calls: { url: string; body: any; token?: string | null }[] = [];
  const api: StatusApi = { patch: (url, body, token) => { calls.push({ url, body, token }); return reply(url, body); } };
  return { api, calls };
}
const noop = () => {};
const control = (p: Partial<React.ComponentProps<typeof DoctorStatusControl>> & { doctor: any }) =>
  ({ confirming: false, pending: false, locked: false, onAction: noop, onConfirm: noop, onCancel: noop, ...p });

async function run() {
  try {
    console.log("\nA. Action per status");
    assert(statusAction(INACTIVE) === "activate" && statusAction(ACTIVE) === "deactivate", "inactive → Activate, active → Deactivate");
    const hActive = renderToStaticMarkup(<DoctorStatusControl {...control({ doctor: ACTIVE })} />);
    const hInactive = renderToStaticMarkup(<DoctorStatusControl {...control({ doctor: INACTIVE })} />);
    assert(hActive.includes(">Deactivate<") && hActive.includes('aria-label="Deactivate Dr. Ann Active"') && !hActive.includes(">Activate<"), "active doctor shows a labelled Deactivate button");
    assert(hInactive.includes(">Activate<") && hInactive.includes('aria-label="Activate Dr. Ian Inactive"') && !hInactive.includes(">Deactivate<"), "inactive doctor shows a labelled Activate button");
    assert(hActive.includes('type="button"') && !hActive.includes("disabled"), "real, enabled button (keyboard operable)");

    console.log("\nB. Confirmation");
    let confirmed = 0, cancelled = 0;
    const confirmTree = DoctorStatusControl(control({ doctor: ACTIVE, confirming: true, onConfirm: () => confirmed++, onCancel: () => cancelled++ }));
    const hConfirm = renderToStaticMarkup(<DoctorStatusControl {...control({ doctor: ACTIVE, confirming: true })} />);
    assert(hConfirm.includes('role="group"') && hConfirm.includes("Confirm deactivation") && hConfirm.includes("Cancel"), "confirmation shows Confirm and Cancel in a labelled group");
    assert(confirmText(ACTIVE).includes("Dr. Ann Active") && hConfirm.includes("Existing appointments are not cancelled") && hConfirm.includes("no longer see this doctor"), "confirmation names the doctor and explains the effect");
    assert(hConfirm.includes("aria-describedby=\"status-confirm-text-doc-a\""), "confirm button described by the explanation");
    const buttons = find(confirmTree, (el) => el.type === "button");
    buttons.find((b) => String(b.props.children).includes("Confirm"))?.props.onClick();
    assert(confirmed === 1 && cancelled === 0, "Confirm runs the deactivation");
    buttons.find((b) => b.props.children === "Cancel")?.props.onClick();
    assert(cancelled === 1 && confirmed === 1, "Cancel only closes the confirmation");
    let acted = 0;
    DoctorStatusControl(control({ doctor: ACTIVE, onAction: () => acted++ })).props.onClick();
    assert(acted === 1, "Deactivate button calls onAction (which opens the confirmation)");

    console.log("\nC. Pending and locked");
    const hPending = renderToStaticMarkup(<DoctorStatusControl {...control({ doctor: INACTIVE, pending: true })} />);
    assert(hPending.includes("Activating…") && hPending.includes("disabled") && hPending.includes('aria-busy="true"') && hPending.includes("spinner"), "pending: disabled, busy, spinner, 'Activating…'");
    const hPendingDeact = renderToStaticMarkup(<DoctorStatusControl {...control({ doctor: ACTIVE, pending: true, confirming: true })} />);
    assert(hPendingDeact.includes("Deactivating…") && !hPendingDeact.includes("Confirm deactivation"), "pending deactivation hides the confirmation");
    const hLocked = renderToStaticMarkup(<DoctorStatusControl {...control({ doctor: ACTIVE, locked: true })} />);
    assert(hLocked.includes("disabled") && hLocked.includes(">Deactivate<"), "other rows are disabled while a request runs");

    console.log("\nD. Request");
    const ok = fakeApi(async (_u, body) => ({ data: { id: "doc-i", user: { isActive: body.isActive } }, error: null }));
    const r1 = await setDoctorActive(ok.api, "tok", "doc-i", true);
    assert(r1.ok && r1.ok === true && r1.isActive === true, "activate succeeds");
    assert(ok.calls[0].url === "/api/doctors/doc-i" && ok.calls[0].token === "tok", "uses PATCH /api/doctors/:id with the admin token");
    assert(JSON.stringify(ok.calls[0].body) === '{"isActive":true}', "body is exactly { isActive } (no other field sent)");
    await setDoctorActive(ok.api, "tok", "doc-a", false);
    assert(JSON.stringify(ok.calls[1].body) === '{"isActive":false}', "deactivate sends { isActive: false }");
    await setDoctorActive(ok.api, "tok", "a/b?c", true);
    assert(ok.calls[2].url === "/api/doctors/a%2Fb%3Fc", "doctor id is URL-encoded");
    const nf = await setDoctorActive(fakeApi(async () => ({ data: null, error: { code: "NOT_FOUND", message: "Doctor not found" } })).api, "t", "x", true);
    assert(!nf.ok && /no longer exists/.test((nf as any).message), "404: clear not-found message");
    const fb = await setDoctorActive(fakeApi(async () => ({ data: null, error: { code: "FORBIDDEN", message: "Insufficient permissions" } })).api, "t", "x", true);
    assert(!fb.ok && /Only administrators/.test((fb as any).message), "403: clear permission message");
    const ve = await setDoctorActive(fakeApi(async () => ({ data: null, error: { code: "VALIDATION_ERROR", message: "Invalid request data" } })).api, "t", "x", true);
    assert(!ve.ok && (ve as any).message === "Invalid request data", "400: server message shown");
    const net = await setDoctorActive(fakeApi(async () => { throw new TypeError("Failed to fetch"); }).api, "t", "x", true);
    assert(!net.ok && /reach the server/.test((net as any).message), "network failure: message, no throw");

    console.log("\nE. Flow: success, error, refresh, duplicates");
    let busy = false, reloads = 0;
    const busyLog: boolean[] = [];
    const flow = (api: StatusApi, doctor: any, reload: () => any = () => { reloads++; }) =>
      changeDoctorStatus({ api, token: "tok", doctor, isBusy: () => busy, setBusy: (b) => { busy = b; busyLog.push(b); }, reload });
    const s1 = await flow(ok.api, INACTIVE);
    assert(s1?.type === "success" && s1.text === successText(INACTIVE, "activate"), "activation: success message");
    assert(reloads === 1, "successful activation reloads the doctor list");
    assert(JSON.stringify(busyLog) === "[true,false]" && !busy, "pending set during the request, cleared after");
    const s2 = await flow(ok.api, ACTIVE);
    assert(s2?.type === "success" && /deactivated/.test(s2.text) && /not changed/.test(s2.text) && reloads === 2, "deactivation: success message and reload");
    const bad = fakeApi(async () => ({ data: null, error: { code: "INTERNAL_ERROR", message: "Failed to update doctor" } }));
    const e1 = await flow(bad.api, INACTIVE);
    assert(e1?.type === "error" && e1.text === "Failed to update doctor" && reloads === 2 && !busy, "error: message shown, no reload, pending cleared");
    const gone = fakeApi(async () => ({ data: null, error: { code: "NOT_FOUND" } }));
    await flow(gone.api, INACTIVE);
    assert(reloads === 3, "not found: list reloaded so the stale row disappears");
    const s3 = await flow(ok.api, INACTIVE, () => { throw new Error("reload failed"); });
    assert(s3?.type === "success" && !busy, "a failed reload keeps the success message");

    let release!: () => void;
    const slow = fakeApi(() => new Promise((res) => { release = () => res({ data: { user: { isActive: true } }, error: null }); }));
    const firstRun = flow(slow.api, INACTIVE);
    const second = await flow(slow.api, INACTIVE);
    assert(second === null && slow.calls.length === 1, "second click while pending sends no request");
    release();
    await firstRun;
    assert(!busy, "guard released after the request completes");

    console.log("\nF. Admin dashboard wiring");
    const web = join(dirname(fileURLToPath(import.meta.url)), "..");
    const admin = readFileSync(join(web, "src", "pages", "admin", "Dashboard.tsx"), "utf8");
    assert(admin.includes("<DoctorStatusControl doctor={d} confirming={statusConfirmId===d.id} pending={statusPendingId===d.id}"), "each doctor row has a status control");
    assert(admin.includes('{d.user.isActive?"Active":"Inactive"}</span></td><td><DoctorStatusControl'), "status badge kept beside the control");
    assert(/if\(statusAction\(d\)==="deactivate"\)\{setMsg\(""\);setStatusConfirmId\(d\.id\);\} else void runStatusChange\(d\);/.test(admin), "deactivate asks first; activate runs directly");
    assert(admin.includes("reload:loadDoctors") && admin.includes("isBusy:()=>statusBusy.current"), "flow reloads the list and uses the busy guard");
    assert(admin.includes('<span className="sr-only">Account actions</span>'), "actions column has an accessible header");
    assert(admin.includes('role={msgType==="error"?"alert":"status"}'), "result banner announced to screen readers");
    const logic = readFileSync(join(web, "src", "components", "doctorStatus.logic.ts"), "utf8");
    const apiCalls = logic.match(/api\.\w+\(/g) ?? [];
    assert(apiCalls.length === 1 && apiCalls[0] === "api.patch(" && logic.includes("api.patch(`/api/doctors/${encodeURIComponent(doctorId)}`, { isActive }"), "only call is PATCH /api/doctors/:id with { isActive } (no appointment or working-hours calls)");
  } catch (error) {
    console.error("\n💥 Unexpected error:", error);
    failed++;
  }
  console.log("\n═══════════════════════════════════════════════════════════");
  console.log(`  Results: ${passed} passed, ${failed} failed`);
  if (failures.length > 0) {
    console.log("  Failures:");
    failures.forEach((f) => console.log(`    - ${f}`));
  }
  console.log("═══════════════════════════════════════════════════════════\n");
  if (failed > 0) process.exit(1);
}
run();
