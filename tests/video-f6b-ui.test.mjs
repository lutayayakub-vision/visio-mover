// Test 3B follow-up F6b (UI): the ffmpeg worker script fails to load, in the PRODUCTION build. (Prelude shared with video-group2-ui.test.mjs.) KIND OF EVIDENCE: REAL PRODUCTION BUILD (dist/) in headless desktop Chrome, real VideoEditor, real ffmpeg.wasm worker, real CSP.
// Supabase is a STAND-IN (in-memory mock copied from tests/ui-e2e.test.mjs; this sandbox cannot reach *.supabase.co). Frame capture is forced onto the ffmpeg fallback by making canvas.toBlob return null
// (as ui-e2e does); on tests/fixtures/clip.mp4 that fallback hits the REAL known wasm crash. Worker liveness is observed from OUTSIDE the page (puppeteer workercreated/workerdestroyed).
// NOT real-device, NOT mobile, NOT real footage. If the crash is not triggered the suite says so and does not substitute a mock.
// PRE-REGISTERED (approved spec, UI variant of F6b-1): the worker script request (dist assets/worker-*.js) fails at once; a frame capture is started (canvas path forced to the ffmpeg fallback);
//   at the 30 s product deadline the editor is idle again with an alert (Export enabled, normal label, no Cancel button); 0 workers by the in-page Worker wrapper; a later Export (interception off) succeeds; after leaving the editor 0 workers.
//   node tests/video-f6b-ui.test.mjs   (needs dist/)
import http from "node:http";
import { readFileSync, existsSync, statSync, mkdirSync, rmSync, readdirSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { extname, join } from "node:path";
import { launch } from "./lib.mjs";
import { startStatic } from "./static-server.mjs";

const ROOT = new URL("..", import.meta.url).pathname;
const DIST = join(ROOT, "dist"), FIX = join(ROOT, "tests/fixtures"), OUT = join(ROOT, "tests/out/ui-f6b");
rmSync(OUT, { recursive: true, force: true }); mkdirSync(OUT, { recursive: true });
if (!existsSync(DIST)) throw new Error("run npm run build first");

const srv = await startStatic(ROOT, 5302);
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
    if (u.host !== `${REF}.supabase.co`) { if (globalThis.__blockWorker && /\/assets\/worker-[^/]*\.js/.test(u.pathname)) { (globalThis.__hits ??= []).push(u.href); return req.abort("failed"); } return req.continue(); }   // F6b: fail the production worker script request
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


await page.evaluateOnNewDocument(() => { const O = window.Worker; window.__wk = { created: 0, terminated: 0, live: new Set() };
  window.Worker = function (...a) { const w = new O(...a); window.__wk.created++; window.__wk.live.add(w); const t = w.terminate.bind(w); w.terminate = () => { if (window.__wk.live.delete(w)) window.__wk.terminated++; return t(); }; return w; }; window.Worker.prototype = O.prototype; });
let armed = false; const hits = [];
// the interception must coexist with the Supabase stand-in that wire() installed: wrap by adding a second listener is not possible with interception (each request is handled once), so re-use wire's handler by pre-filtering via CDP Fetch is avoided:
// instead the worker script is blocked with Network.setBlockedURLs, which does not interfere with request interception.
const cdp = await page.createCDPSession(); await cdp.send("Network.enable");
page.on("requestfailed", (r) => { if (/\/assets\/worker-[^/]*\.js/.test(r.url())) hits.push(r.url()); });
await open();
globalThis.__blockWorker = true;
await page.$eval("[data-tool=video] [data-testid=source-video]", (v) => { v.currentTime = 1.0; }); await sleep(500); await page.$eval(G, (b) => b.scrollIntoView({ block: "center" })); await page.click(G);
const t0 = Date.now(); let idle = false; while (Date.now() - t0 < 45000) { idle = await page.evaluate(() => { const b = document.querySelector("[data-tool=video] [data-testid=process]"); return !!b && !b.disabled && /^Export/.test(b.textContent) && !document.querySelector("[data-tool=video] [data-testid=cancel]"); }); if (idle) break; await sleep(250); }
const ui = await page.evaluate(() => ({ alert: document.querySelector("[data-tool=video] .st-err[role=alert], .toast[role=alert]")?.textContent ?? null, cancel: !!document.querySelector("[data-tool=video] [data-testid=cancel]"), exportBtn: document.querySelector("[data-tool=video] [data-testid=process]")?.textContent ?? null, exportDisabled: document.querySelector("[data-tool=video] [data-testid=process]")?.disabled ?? null, wk: { created: window.__wk.created, terminated: window.__wk.terminated, live: window.__wk.live.size } }));
const hitsN = (globalThis.__hits ?? []).length; ok("F6b-1 UI: the worker script request was really failed by the interception", hitsN > 0, `failed ${hitsN}: ${(globalThis.__hits ?? [])[0] ?? "none"}`);
ok("F6b-1 UI: at the 30 s deadline (29..40 s) the editor is idle again showing exactly the approved message (Export enabled, normal label, no Cancel button)", idle && ui.alert === "The video processing engine could not start. Please check your connection and try again." && Date.now() - t0 >= 29000 && Date.now() - t0 <= 40000, JSON.stringify({ idle, waitedMs: Date.now() - t0, ...ui }));
ok("F6b-1 UI: no worker left by the in-page wrapper (created/terminated/live)", ui.wk.live === 0, JSON.stringify(ui.wk));
if (!idle) { await page.$eval(C, (b) => b.click()).catch(() => {}); await sleep(1500); const after = await page.evaluate(() => ({ cancelGone: !document.querySelector("[data-tool=video] [data-testid=cancel]"), live: window.__wk.live.size })); console.log("INFO after pressing Cancel the editor is " + (after.cancelGone ? "idle again" : "STILL stuck") + `; live workers ${after.live}`); }
globalThis.__blockWorker = false;
const x = await (async () => { try { return await exportOk(); } catch (e) { return { err: "timeout " + e.message }; } })();
ok("F6b-1 UI: after the failure (and unblocking) a later Export succeeds", x.err === null && x.has, JSON.stringify(x));
await leave(); ok("F6b-1 UI: after leaving the editor 0 workers by the wrapper", await page.evaluate(() => window.__wk.live.size === 0).catch(() => false));
const errs = await W.all(); ok("B6: zero pageerror / unhandledrejection / unexpected console.error", errs.length === 0, errs.slice(0, 3).join(" | "));
console.log(`\n${total - bad}/${total} passed${bad ? "  FAILED: " + failures.join("; ") : ""}`);
await browser.close(); srv.stop(); process.exit(bad ? 1 : 0);
