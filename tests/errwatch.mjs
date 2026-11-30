// B6 (Test 3B, group 2): TEST HELPER. Records every uncaught page error, every unhandled promise rejection and every console.error of a puppeteer page,
// so a real-browser suite can assert there were none. It only OBSERVES; it changes nothing in the page under test.
// Call watchErrors(page) BEFORE page.goto (it installs an init script). Later reload/navigations are covered too.
export async function watchErrors(page, { ignore = [] } = {}) {
  const seen = [];
  const keep = (s) => !ignore.some((re) => re.test(s));
  page.on("pageerror", (e) => { const s = "pageerror: " + (e?.message ?? e); if (keep(s)) seen.push(s); });
  page.on("console", (m) => { if (m.type() === "error") { const s = "console.error: " + m.text(); if (keep(s)) seen.push(s); } });
  await page.evaluateOnNewDocument(() => {
    window.__unhandled = [];
    window.addEventListener("unhandledrejection", (e) => { window.__unhandled.push(String(e.reason?.message ?? e.reason)); });
  });
  return {
    /** all errors so far, including unhandled rejections read from the page */
    async all() { let u = []; try { u = await page.evaluate(() => window.__unhandled ?? []); } catch { /* page closed */ } return [...seen, ...u.map((s) => "unhandledrejection: " + s).filter(keep)]; },
  };
}
