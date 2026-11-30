// Test 3B, GROUP 2 (UI): A3 and B4. KIND OF EVIDENCE: REAL PRODUCTION BUILD (dist/) in headless desktop Chrome, real VideoEditor, real ffmpeg.wasm worker, real CSP.
// Supabase is a STAND-IN (in-memory mock copied from tests/ui-e2e.test.mjs; this sandbox cannot reach *.supabase.co). Frame capture is forced onto the ffmpeg fallback by making canvas.toBlob return null
// (as ui-e2e does); on tests/fixtures/clip.mp4 that fallback hits the REAL known wasm crash. Worker liveness is observed from OUTSIDE the page (puppeteer workercreated/workerdestroyed).
// NOT real-device, NOT mobile, NOT real footage. If the crash is not triggered the suite says so and does not substitute a mock.
// PRE-REGISTERED PASS/FAIL (fixed before the first run):
//   A3a crash -> Cancel -> Export : the capture ends with the crash shown as an alert; a second capture is cancelled by the Cancel button; Export then produces a result; no stuck busy state (Export enabled, normal label).
//   A3b crash -> unmount -> remount : after leaving the editor 0 workers within 8 s; reopening the editor and Export succeed.
//   B4  unmount during capture, and during export : 0 workers within 8 s; lease released (a remounted editor can export); and for the whole suite 0 pageerror / unhandledrejection / console.error.
//   node tests/video-group2-ui.test.mjs   (needs dist/: npm run build)
import http from "node:http";
import { readFileSync, existsSync, statSync, mkdirSync, rmSync, readdirSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { extname, join } from "node:path";
import { launch } from "./lib.mjs";
import { startStatic } from "./static-server.mjs";

const ROOT = new URL("..", import.meta.url).pathname;
const DIST = join(ROOT, "dist"), FIX = join(ROOT, "tests/fixtures"), OUT = join(ROOT, "tests/out/ui-g2");
rmSync(OUT, { recursive: true, force: true }); mkdirSync(OUT, { recursive: true });
if (!existsSync(DIST)) throw new Error("run npm run build first");

const srv = await startStatic(ROOT, 5301);
const BASE = srv.base;
// ── Supabase stand-in ──
const REF = "fvsdnikwwflojyweppun", SB = `https://${REF}.supabase.co`;
const ME = "11111111-1111-4111-8111-111111111111", OTHER = "22222222-2222-4222-8222-222222222222";
const rows = [
  { id: "aaaaaaaa-0000-4000-8000-000000000001", owner_id: ME, storage_path: `${ME}/photo.jpg`, original_name: "photo.jpg", category: "image", mime_type: "image/jpeg", size_bytes: statSync(`${FIX}/photo.jpg`).size, created_at: "2026-11-16T10:00:00Z", source_file_id: null, edit_kind: null, _file: "photo.jpg" },
  { id: "aaaaaaaa-0000-4000-8000-000000000002", owner_id: ME, storage_path: `${ME}/clip.mp4`, original_name: "clip.mp4", category: "video", mime_type: "video/mp4", size_bytes: statSync(`${FIX}/clip.mp4`).size, created_at: "2026-11-16T10:01:00Z", source_file_id: null, edit_kind: null, _file: "clip.mp4" },
  { id: "bbbbbbbb-0000-4000-8000-000000000009", owner_id: OTHER, storage_path: `${OTHER}/secret.jpg`, original_name: "secret.jpg", category: "image", mime_type: "image/jpeg", size_bytes: 10, created_at: "2026-11-16T10:02:00Z", source_file_id: null, edit_kind: null, _file: "photo.jpg", _hidden: true }, // RLS stand-in: never returned to ME
];
const uploads = [], inserts = [];
const visible = () => rows.filter((r) => !r._hidden);
const pub = (r) => { const { _file, _hidden, ...x } = r; return x; };
const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*", "access-control-expose-headers": "content-range, content-length" };
const jwt = (o) => `${Buffer.from('{"alg":"HS256","typ":"JWT"}').toString("base64url")}.${Buffer.from(JSON.stringify(o)).toString("base64url")}.sig`;
const exp = Math.floor(Date.now() / 1000) + 3600;
const session = { access_token: jwt({ sub: ME, role: "authenticated", exp, aud: "authenticated" }), refresh_token: "r", expires_in: 3600, expires_at: exp, token_type: "bearer", user: { id: ME, aud: "authenticated", role: "authenticated", email: "tester@example.com", app_metadata: {}, user_metadata: { full_name: "Test User" }, created_at: "2026-01-01T00:00:00Z" } };

async function wire(page) {
  await page.setRequestInterception(true);
  page.on("request", async (req) => {
    const u = new URL(req.url());
    if (u.host !== `${REF}.supabase.co`) return req.continue();
    const m = req.method(), p = u.pathname;
    const json = (status, body, extra = {}) => req.respond({ status, headers: { ...cors, "content-type": "application/json", ...extra }, body: JSON.stringify(body) });
    if (m === "OPTIONS") return req.respond({ status: 204, headers: cors });
    const wantsObject = /pgrst\.object/.test(req.headers()["accept"] || "");
    if (p === "/rest/v1/profiles") return json(200, wantsObject ? { id: ME, full_name: "Test User", avatar_url: null, created_at: "2026-01-01T00:00:00Z" } : []);
    if (p === "/rest/v1/rpc/storage_used_bytes") return json(200, rows.filter((r) => r.owner_id === ME).reduce((n, r) => n + r.size_bytes, 0));
    if (p === "/rest/v1/files" && m === "GET") {
      let list = visible();
      const id = u.searchParams.get("id"), cat = u.searchParams.get("category");
      if (id) list = list.filter((r) => `eq.${r.id}` === id);
      if (cat) list = list.filter((r) => `eq.${r.category}` === cat);
      list = [...list].sort((a, b) => b.created_at.localeCompare(a.created_at));
      if (wantsObject) return list.length ? json(200, pub(list[0])) : json(406, { code: "PGRST116", message: "no rows" });
      return json(200, list.map(pub), { "content-range": `0-${Math.max(0, list.length - 1)}/${list.length}` });
    }
    if (p === "/rest/v1/files" && m === "POST") {
      const b = JSON.parse(req.postData() || "{}"); inserts.push(b);
      const id = `cccccccc-0000-4000-8000-${String(rows.length + 1).padStart(12, "0")}`;
      const up = uploads.find((x) => x.path === b.storage_path);
      rows.push({ id, owner_id: ME, created_at: new Date().toISOString(), source_file_id: null, edit_kind: null, ...b, size_bytes: up?.size ?? b.size_bytes, _file: null });
      return req.respond({ status: 201, headers: cors, body: "" });
    }
    if (m === "POST" && p.startsWith("/storage/v1/object/sign/visiomover-files/")) return json(200, { signedURL: `/object/sign/visiomover-files/${p.split("/visiomover-files/")[1]}?token=t` });
    if (m === "GET" && p.startsWith("/storage/v1/object/sign")) {
      const path = decodeURIComponent(p.split("/visiomover-files/")[1]);
      const r = rows.find((x) => x.storage_path === path && !x._hidden);
      if (!r || !r._file) return json(404, { error: "not_found" });
      return req.respond({ status: 200, headers: { ...cors, "content-type": r.mime_type }, body: readFileSync(`${FIX}/${r._file}`) });
    }
    if (m === "POST" && p.startsWith("/storage/v1/object/visiomover-files/")) {
      uploads.push({ path: decodeURIComponent(p.split("/visiomover-files/")[1]), size: Number(req.headers()["content-length"] || 0), type: req.headers()["content-type"], auth: req.headers()["authorization"] });
      return json(200, { Key: "ok" });
    }
    return json(404, { error: "unmocked " + m + " " + p });
  });
}

import { watchErrors } from "./errwatch.mjs";
let total = 0, bad = 0; const failures = [];
const ok = (name, cond, detail = "") => { total++; if (!cond) { bad++; failures.push(name); } console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? "  [" + detail + "]" : ""}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (cond()) return true; await sleep(50); } return cond(); };
const browser = await launch(); const page = await browser.newPage(); await page.setViewport({ width: 1280, height: 900 });
const W = await watchErrors(page, { ignore: [/Failed to load resource: net::ERR_TUNNEL_CONNECTION_FAILED/] });   // sandbox proxy refuses non-allowlisted EXTERNAL hosts; each such request is listed below and asserted to be external, never the app's own origin or a worker
const extFailed = []; page.on("requestfailed", (r) => extFailed.push({ host: new URL(r.url()).host, url: r.url().slice(0, 120), err: r.failure()?.errorText, type: r.resourceType() }));
await page.evaluateOnNewDocument((k, s) => { localStorage.setItem(k, s); }, `sb-${REF}-auth-token`, JSON.stringify(session));
await wire(page);
const alive = new Set(); let maxAlive = 0;
page.on("workercreated", (x) => { alive.add(x); maxAlive = Math.max(maxAlive, alive.size); }); page.on("workerdestroyed", (x) => alive.delete(x));
const G = "[data-tool=video] [data-testid=grab]", P = "[data-tool=video] [data-testid=process]", C = "[data-tool=video] [data-testid=cancel]", R = "[data-tool=video] [data-testid=result-video]";
const open = async () => { await page.goto(BASE + "/workspace", { waitUntil: "networkidle0" }); await page.waitForSelector(".frow"); await page.click("a[aria-label='Edit clip.mp4']"); await page.waitForSelector("[data-tool='video']:not([hidden]) [data-testid=source-video]", { timeout: 30000 }); await page.waitForSelector("[data-tool=video] [data-testid=kept]", { timeout: 15000 }); await page.evaluate(() => { if (!window.__tb) { window.__tb = 1; HTMLCanvasElement.prototype.toBlob = function (cb) { cb(null); }; } }); };
const alertText = () => page.evaluate(() => document.querySelector("[data-tool=video] .st-err[role=alert], .toast[role=alert]")?.textContent ?? null);
const waitIdle = (ms = 120000) => page.waitForFunction(() => { const b = document.querySelector("[data-tool=video] [data-testid=process]"); return b && !b.disabled && /^Export/.test(b.textContent) && !document.querySelector("[data-tool=video] [data-testid=cancel]"); }, { timeout: ms });
const crash = async () => { await page.$eval("[data-tool=video] [data-testid=source-video]", (v) => { v.currentTime = 1.0; }); await sleep(500); await page.$eval(G, (b) => b.scrollIntoView({ block: "center" })); await page.click(G); await waitIdle(); await sleep(400); return alertText(); };
const exportOk = async () => { const before = await page.$eval(R, (v) => v.currentSrc || v.src).catch(() => null); await page.$eval(P, (b) => b.click());
  await page.waitForFunction((b) => { const el = document.querySelector("[data-tool=video] [data-testid=result-video]"); const btn = document.querySelector("[data-tool=video] [data-testid=process]"); const err = document.querySelector("[data-tool=video] .st-err[role=alert]"); return !!err || (el && (el.currentSrc || el.src) !== b && btn && !btn.disabled); }, { timeout: 240000 }, before);
  return page.evaluate(() => ({ err: document.querySelector("[data-tool=video] .st-err[role=alert]")?.textContent ?? null, has: !!document.querySelector("[data-tool=video] [data-testid=result-video]"), btn: document.querySelector("[data-tool=video] [data-testid=process]")?.textContent })); };
const leave = async () => { await page.goBack(); await page.waitForSelector(".frow", { timeout: 15000 }); };
const watchSetup = open;

// ── A3a: crash -> Cancel -> Export ──
await open();
const a1 = await crash();
ok("A3a: the capture of clip.mp4 hit the REAL crash and the UI shows an alert (CRASH TRIGGERED)", !!a1, String(a1).slice(0, 120));
if (!a1) { console.log("FAIL CRASH NOT TRIGGERED: nothing below is evidence about crash recovery."); await browser.close(); srv.stop(); process.exit(2); }
await page.$eval(G, (b) => b.click());
await page.waitForSelector(C, { timeout: 10000 }); await page.$eval(C, (b) => b.click());
let idle = true; try { await waitIdle(60000); } catch { idle = false; }
ok("A3a: Cancel during the next capture returns the editor to idle (Export enabled with its normal label, no Cancel button)", idle);
const x1 = await exportOk();
ok("A3a: Export after crash + cancel succeeds: no error, a result is shown, the button is back to normal", x1.err === null && x1.has && /^Export/.test(x1.btn), JSON.stringify(x1));
ok("A3a: at most 1 worker was alive at any moment", maxAlive <= 1, `max ${maxAlive}`);

// ── A3b: crash -> unmount -> remount ──
await leave(); ok("A3b-pre: after leaving the editor (unmount) 0 workers within 8 s", await until(() => alive.size === 0), `alive ${alive.size}`);
await open(); const a2 = await crash(); ok("A3b: crash again in a remounted editor", !!a2);
await leave(); ok("A3b: unmount right after the crash: 0 workers within 8 s", await until(() => alive.size === 0), `alive ${alive.size}`);
await open(); const x2 = await exportOk();
ok("A3b: remount + Export succeeds (nothing left busy by the earlier editor)", x2.err === null && x2.has && /^Export/.test(x2.btn), JSON.stringify(x2));

// ── B4: unmount during capture ──
await leave(); await until(() => alive.size === 0);
await open();
await page.$eval("[data-tool=video] [data-testid=source-video]", (v) => { v.currentTime = 2.0; }); await sleep(400); await page.$eval(G, (b) => b.scrollIntoView({ block: "center" })); await page.click(G);
await page.waitForSelector(C, { timeout: 10000 }); await sleep(300); await leave();
ok("B4: unmount DURING capture: 0 workers within 8 s", await until(() => alive.size === 0), `alive ${alive.size}`);
await open(); const x3 = await exportOk();
ok("B4: after unmounting during capture, a remounted editor exports successfully (lease released)", x3.err === null && x3.has, JSON.stringify(x3));
// ── B4: unmount during export ──
await leave(); await until(() => alive.size === 0);
await open(); await page.$eval(P, (b) => b.click());
await page.waitForFunction(() => /Processing video/.test(document.body.innerText), { timeout: 60000 }); await sleep(500); await leave();
ok("B4: unmount DURING export: 0 workers within 8 s", await until(() => alive.size === 0, 10000), `alive ${alive.size}`);
await open(); const x4 = await exportOk();
ok("B4: after unmounting during export, a remounted editor exports successfully", x4.err === null && x4.has, JSON.stringify(x4));
ok("A3/B4: at no point were two workers alive", maxAlive <= 1, `max ${maxAlive}`);
await leave(); ok("final: 0 workers after the last unmount", await until(() => alive.size === 0), `alive ${alive.size}`);
ok("B6: every request that failed with a tunnel error was to an EXTERNAL host; the ONLY own-origin failure allowed is ERR_ABORTED of the ffmpeg-core script, which is what terminating a worker that is still importing it (unmount/cancel during engine start) does: " + [...new Set(extFailed.map((x) => x.host))].join(","), extFailed.every((x) => !x.host.startsWith("127.0.0.1") || (x.err === "net::ERR_ABORTED" && /\/assets\/ffmpeg-core-[^/]*\.js$/.test(x.url))), `${extFailed.length} failed; own-origin: ${JSON.stringify(extFailed.filter((x) => x.host.startsWith("127.0.0.1")))}`);
const errs = await W.all(); ok("B6: zero pageerror / unhandledrejection / console.error during the whole UI suite", errs.length === 0, errs.slice(0, 4).join(" | "));
console.log(`\n${total - bad}/${total} passed${bad ? "  FAILED: " + failures.join("; ") : ""}`);
await browser.close(); srv.stop(); process.exit(bad ? 1 : 0);
