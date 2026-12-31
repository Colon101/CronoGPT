import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { BrowserCronometerProvider } from "../dist/providers/browser.js";
import { addServingMismatch, dayGainedExactly, parseAddServingRequest, parseDayInfoResponse } from "../dist/diary-rpc.js";
import { dayInfoResponse, mountMockCronometer } from "./mock-cronometer.mjs";

const TIME_ZONE = "Asia/Jerusalem";
const today = new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE }).format(new Date());
const shift = (value, days) => new Date(Date.parse(`${value}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
const yesterday = shift(today, -1);
const existing = { id: "old1", meal: "Snacks", grams: 53, foodId: 501, measureId: 601 };

// The exact field layout Cronometer sends, with every identifier replaced.
const M = "com.cronometer.shared.entries";
const save = `7|0|12|https://cronometer.com/cronometer/|HASH|com.cronometer.shared.rpc.CronometerService|updateDiary|java.lang.String/2004016611|I|java.util.List|NONCE|java.util.Collections$SingletonList/1586180994|${M}.changes.AddEntryChange/3949104564|${M}.models.Serving/2895043750|${M}.models.Day/782579793|1|2|3|4|3|5|6|7|8|4242|9|10|1|1|11|12|31|12|2026|1|1|0|327681|0|0|53|501|A|601|0|`;
const added = parseAddServingRequest(save);
assert.deepEqual(added, { date: "2026-12-31", meal: "Supplements", userId: "4242", grams: 53, foodId: 501, measureId: 601 });
const expected = { date: "2026-12-31", meal: "Supplements", userId: "4242", grams: 53 };
assert.equal(addServingMismatch(added, expected), undefined);
for (const change of [{ date: "2026-12-30" }, { meal: "Snacks" }, { userId: "1" }, { grams: 100 }]) {
  assert.ok(addServingMismatch(added, { ...expected, ...change }), `must stop ${JSON.stringify(change)}`);
}
assert.equal(parseAddServingRequest(save.replace("AddEntryChange", "OtherChange")), undefined);

const ask = { date: "2026-12-31", userId: "4242" };
const day = (servings) => parseDayInfoResponse(dayInfoResponse(ask.date, servings), ask);
const fresh = { id: "new1", meal: "Supplements", grams: 53, foodId: 501, measureId: 601 };
assert.deepEqual(day([existing, fresh]).servings, [existing, fresh]);
assert.deepEqual(day([]).servings, []);
assert.equal(parseDayInfoResponse(dayInfoResponse("2026-12-30", [existing]), ask), undefined, "another date is never evidence");
assert.equal(parseDayInfoResponse('//EX[2,1,["NotLoggedInException"],0,7]', ask), undefined);
assert.equal(dayGainedExactly(day([existing]), day([existing, fresh]), added), true);
assert.equal(dayGainedExactly(day([existing]), day([existing]), added), false, "nothing saved");
assert.equal(dayGainedExactly(day([existing]), day([fresh]), added), false, "an existing row disappeared");
assert.equal(dayGainedExactly(day([]), day([fresh, { ...fresh, id: "new2" }]), added), false, "saved twice");
assert.equal(dayGainedExactly(day([]), day([{ ...fresh, meal: "Snacks" }]), added), false, "saved to another meal");

const stateDir = mkdtempSync(join(tmpdir(), "cronogpt-fast-path-"));
const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", headless: true });
async function scenario(options, input = {}) {
  const context = await browser.newContext({ timezoneId: TIME_ZONE });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const site = await mountMockCronometer(page, { today, entries: { [today]: [existing] }, ...options });
  const provider = new BrowserCronometerProvider({
    localChromium: true, reuseLocalBrowser: false, writeEnabled: true, requireFoodConfirmation: false,
    email: options.email, strictAccountVerification: true,
    navigationTimeoutMs: 5000, loginBackoffMs: 1000, operationTimeoutMs: 40000, browserRetryCount: 0, timeZone: TIME_ZONE,
    operationJournalFile: join(stateDir, `${options.name.replace(/\W+/g, "-")}.json`),
  });
  // Each fixture owns its page, so skip the shared single-browser queue.
  provider.withPage = async (_feature, handler) => handler(page);
  let sequence = 0;
  const log = (extra = {}) => provider.logFood({
    query: "Test Spread, Classic", amount: 53, unit: "g", meal: "Snacks", date: "today", confirmed: true,
    idempotencyKey: `${options.name}-${sequence++}`, ...input, ...extra,
  });
  return { site, page, log, close: () => context.close() };
}

async function check(name, options, run) {
  const fixture = await scenario({ name, ...options });
  try {
    await run(fixture);
    console.log(`ok - ${name}`);
  } catch (error) {
    error.message = `${name}: ${error.message}`;
    throw error;
  } finally {
    await fixture.close();
  }
}

try {
  await Promise.all([
    check("warm repeat log is verified without a reload", {}, async ({ site, log }) => {
      for (const count of [1, 2]) {
        const result = await log();
        assert.equal(result.status, "written", JSON.stringify(result.warning));
        assert.equal(result.data.verificationMethod, "server_day_read");
        assert.equal(result.data.countDelta.beforeCount, count, "existing identical rows are counted, not mistaken for the write");
        assert.equal(site.writes.length, count);
      }
      assert.equal(site.documents, 1, "only the first cold visit loads the app");
      assert.deepEqual(site.writes.map(({ date, meal, grams }) => [date, meal, grams]), [[today, "Snacks", 53], [today, "Snacks", 53]]);
    }),
    check("late food names do not disturb the date proof", { delays: { names: 250 } }, async ({ site, log }) => {
      const result = await log();
      assert.equal(result.status, "written", JSON.stringify(result.warning));
      assert.equal(result.data.verificationMethod, "server_day_read");
      assert.deepEqual(site.searches, ["ALL:", "ALL:Test Spread, Classic"], "the active All tab is not searched twice");
    }),
    check("a page left open overnight logs to the real today", { faults: { staleFirstPage: yesterday } }, async ({ site, log }) => {
      const result = await log();
      assert.equal(result.status, "written", JSON.stringify(result.warning));
      assert.equal(result.data.verificationMethod, "server_day_read");
      assert.equal(site.documents, 2, "one reload replaces the stale page");
      assert.equal(site.writes[0].date, today);
    }),
    check("another date is reached and verified", {}, async ({ site, log }) => {
      const result = await log({ date: yesterday });
      assert.equal(result.status, "written", JSON.stringify(result.warning));
      assert.equal(site.writes[0].date, yesterday);
      const back = await log({ date: today });
      assert.equal(back.status, "written");
      assert.equal(site.writes[1].date, today);
    }),
    check("an acknowledged but unsaved food is never reported as written", { faults: { dropWrite: true } }, async ({ site, log }) => {
      const result = await log();
      assert.equal(result.status, "possibly_written_verify_failed");
      assert.equal(site.writes.length, 1, "the write is not repeated");
      assert.equal(site.documents, 2, "falls back to the full reload check");
    }),
    check("a double save is not reported as one success", { faults: { doubleWrite: true } }, async ({ log }) => {
      assert.equal((await log()).status, "possibly_written_verify_failed");
    }),
    ...["wrongDate", "wrongMeal", "wrongGrams"].map((fault) =>
      check(`${fault} is stopped before it is sent`, { faults: { [fault]: true } }, async ({ site, log }) => {
        const result = await log();
        assert.equal(result.status, "needs_manual_step");
        assert.equal(result.data.writeAttempted, false);
        assert.ok(result.data.blockedReason);
        assert.equal(site.writesSent, 0, "nothing reaches the server");
      })),
    check("an unrecognized day format uses the reload path", { faults: { unreadableDay: true } }, async ({ site, log }) => {
      const result = await log();
      assert.equal(result.status, "written", JSON.stringify(result.warning));
      assert.equal(result.data.verificationMethod, "document_reload");
      assert.equal(site.writes.length, 1);
    }),
  ]);
  // Uses the process-wide account cache, so it runs alone.
  await check("a different account id cannot use the fast path", { email: "owner@example.test" }, async ({ site, page, log }) => {
    assert.equal((await log()).data.verificationMethod, "server_day_read");
    site.userId = "9999";
    await page.reload();
    const result = await log();
    assert.equal(result.data.verificationMethod, "document_reload");
  });
} finally {
  await browser.close();
  rmSync(stateDir, { recursive: true, force: true });
}
console.log("food log fast path tests passed");
