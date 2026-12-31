#!/usr/bin/env node
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { BrowserCronometerProvider, isFoodRemovalDialog } from "../dist/providers/browser.js";

const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", headless: true });
try {
  // Cronometer replaced "Delete Food" with "Retire Food..." and a Yes/No
  // dialog. Drive the real delete transaction against that UI. Each scenario
  // owns a page, so they run side by side.
  const openFoods = async (fixture) => {
    const removed = [];
    const page = await browser.newPage();
    await page.exposeFunction("removed", (id) => { removed.push(id); });
    await page.route("https://cronometer.com/**", (route) => route.fulfill({ contentType: "text/html; charset=utf-8", body: `<body></body><script>
      const state = ${JSON.stringify(fixture)};
      const el = (html) => { const node = document.createElement('div'); node.innerHTML = html; return node.firstElementChild; };
      const list = () => {
        document.body.innerHTML = '<div>Custom Foods</div><div><button>CREATE FOOD</button></div><div><button>Sorted by</button></div>';
        state.foods.forEach((food) => { const row = el('<div role="button"><div class="gwt-Label"></div></div>'); row.firstChild.textContent = food.name; row.onclick = () => edit(food); document.body.append(row); });
      };
      const askMeasure = (measure) => {
        const dialog = el('<div class="pretty-dialog" role="dialog"><div class="popupContent"><div>Delete Measure?</div><span></span><button>NO</button><button>YES</button></div></div>');
        dialog.querySelector('span').textContent = "Are you sure you want to delete the measure '" + measure + "'?";
        const [no, yes] = dialog.querySelectorAll('button');
        no.onclick = () => { dialog.remove(); window.removed('answered no'); }; yes.onclick = () => { dialog.remove(); window.removed('measure ' + measure); };
        document.body.append(dialog);
      };
      const edit = (food) => {
        document.body.innerHTML = '<div>BACK TO FOODS LIST</div><h1></h1><div>ADD TO DIARY</div><button id="menu">more_horiz</button><div>Food #' + food.id + ', Data Source: Custom</div><div id="main-food-editor-info-area">Food Name<input class="text-box"></div>';
        document.querySelector('h1').textContent = food.name; document.querySelector('input').value = food.name;
        // Each measure row has its own delete control when a food has several.
        (food.measures || []).forEach((measure) => { const row = el('<div><span></span><button title="Delete">Delete</button></div>'); row.firstChild.textContent = measure; row.lastChild.onclick = () => askMeasure(measure); document.body.append(row); });
        document.querySelector('#menu').onclick = () => {
          const item = el('<div class="gwt-Label popup-menu-item">' + state.action + ' Food...</div>'); document.body.append(item);
          item.onclick = () => { item.remove();
            if (state.measureDialog) return askMeasure(food.measures[0]);
            const dialog = el('<div class="pretty-dialog" role="dialog"><div class="popupContent"><div>' + state.action + ' Food?</div><span></span><button>No</button><button>Yes</button></div></div>');
            const shown = state.dialogName || food.name;
            dialog.querySelector('span').textContent = state.action === 'Retire' ? 'Retire “' + shown + '”? This hides it from your food list. Existing diary entries, recipes and repeat schedules will stay intact.' : "Are you sure you want to delete the food '" + shown + "'?";
            const [no, yes] = dialog.querySelectorAll('button'); no.onclick = () => dialog.remove();
            yes.onclick = () => { dialog.remove(); window.removed(food.id); if (!state.sticky) state.foods = state.foods.filter((other) => other !== food); list(); };
            document.body.append(dialog); };
        };
      };
      addEventListener('hashchange', list); list();
    </script>` }));
    await page.goto("https://cronometer.com/#custom-foods");
    const provider = new BrowserCronometerProvider({
      localChromium: true, writeEnabled: true, requireFoodConfirmation: false,
      navigationTimeoutMs: 5000, loginBackoffMs: 1000, operationTimeoutMs: 60000,
      browserRetryCount: 0, timeZone: "Asia/Jerusalem",
    });
    provider.withPage = async (_feature, handler) => handler(page);
    provider.openApp = async () => {};
    return { page, provider, removed };
  };
  const removeFood = async (fixture, input = {}) => {
    const { page, provider, removed } = await openFoods(fixture);
    const result = await provider.runDeleteCustomFood({ name: "Spread (Test)", confirmName: "Spread (Test)", confirmed: true, ...input });
    await page.close();
    return { ...result, removed };
  };
  const [first, twin, light] = [{ id: "11", name: "Spread (Test)" }, { id: "22", name: "Spread (Test)" }, { id: "33", name: "Spread (Test) Light" }];
  // A food with several measures: the measure rows' own delete controls must
  // never be used, and their dialog must be answered No if it still appears.
  const measured = { ...first, measures: ["100g", "bar"] };
  // A measure can even carry the food's own name.
  const sameNamed = { ...first, measures: [first.name, "bar"] };
  const measuredRuns = Promise.all([
    removeFood({ action: "Retire", foods: [measured, light] }),
    removeFood({ action: "Retire", foods: [measured, light] }, { ifUsed: "stop" }),
    removeFood({ action: "Delete", foods: [measured, light] }),
    removeFood({ action: "Copy", foods: [measured, light] }),
    ...["Delete", "Retire"].flatMap((action) => [measured, sameNamed].map((food) =>
      removeFood({ action, foods: [food, light], measureDialog: true }, { ifUsed: action === "Delete" ? "force" : "retire" }))),
  ]);
  const [retired, ambiguous, wrongId, partialName, stopped, mismatched, stillListed, deleted] = await Promise.all([
    removeFood({ action: "Retire", foods: [first, twin, light] }, { foodId: "22" }),
    removeFood({ action: "Retire", foods: [first, twin, light] }),
    removeFood({ action: "Retire", foods: [twin, light] }, { foodId: "11" }),
    removeFood({ action: "Retire", foods: [light] }),
    removeFood({ action: "Retire", foods: [first, light] }, { ifUsed: "stop" }),
    removeFood({ action: "Retire", foods: [first, light], dialogName: light.name }),
    removeFood({ action: "Retire", foods: [first, light], sticky: true }),
    removeFood({ action: "Delete", foods: [first, light] }),
  ]);

  assert.equal(retired.status, "ok", JSON.stringify(retired));
  assert.equal(retired.data.deleted, false, "a retired food must never be reported as deleted");
  assert.equal(retired.data.retired, true);
  assert.match(retired.warning, /^Retired, not deleted/);
  assert.deepEqual(retired.removed, ["22"], "only the requested food ID may be retired");

  assert.equal(ambiguous.status, "needs_manual_step");
  assert.equal(ambiguous.data.candidateCount, 2, "duplicate names without a food ID must stop");
  assert.equal(wrongId.data.candidateCount, 0, "a same-named food with another ID must not stand in for the requested ID");
  assert.equal(partialName.data.candidateCount, 0, "a partial name match must not be removed");
  assert.equal(stopped.status, "needs_manual_step");
  assert.equal(stopped.data.writeAttempted, false);
  assert.equal(mismatched.status, "needs_manual_step", "a confirmation naming another food must be cancelled");
  for (const untouched of [ambiguous, wrongId, partialName, stopped, mismatched]) assert.deepEqual(untouched.removed, []);

  assert.equal(stillListed.status, "possibly_written_verify_failed", "a food that is still listed must not be reported as retired");
  assert.equal(stillListed.data.retired, false);
  assert.equal(deleted.status, "ok", JSON.stringify(deleted));
  assert.equal(deleted.data.deleted, true, "a real Delete action must still be used when Cronometer offers it");
  assert.deepEqual(deleted.removed, ["11"]);

  const [measuredRetired, measuredStopped, measuredDeleted, measuredNoAction, ...measureDialogs] = await measuredRuns;
  assert.equal(measuredRetired.status, "ok", JSON.stringify(measuredRetired));
  assert.equal(measuredRetired.data.retired, true);
  assert.deepEqual(measuredRetired.removed, ["11"]);
  assert.deepEqual(measuredDeleted.removed, ["11"]);
  for (const untouched of [measuredStopped, measuredNoAction]) {
    assert.equal(untouched.status, "needs_manual_step");
    assert.deepEqual(untouched.removed, [], "no measure control may be touched");
  }
  for (const refused of measureDialogs) {
    assert.equal(refused.status, "needs_manual_step", JSON.stringify(refused));
    assert.equal(refused.data.writeAttempted, false);
    assert.deepEqual(refused.removed, ["answered no"], "a Delete Measure dialog must be answered No");
  }
  assert.equal(isFoodRemovalDialog("Delete Food? Are you sure you want to delete the food 'Spread (Test) Light'? NO YES", "Spread (Test)"), false);
  assert.equal(isFoodRemovalDialog("Delete Food? Are you sure you want to delete the food 'Measure Bar'? NO YES", "Measure Bar"), true);

  // Reading details stops before the operation limit and says where to go on.
  const { page: listPage, provider: listProvider } = await openFoods({ action: "Retire", foods: [first, twin, light] });
  const listed = async (input) => (await listProvider.listCustomFoods({ includeDetails: true, ...input })).data;
  const realNow = Date.now;
  let partial;
  try {
    // The first food read uses up the whole time budget.
    await listPage.exposeFunction("foodOpened", () => { Date.now = () => realNow() + 60_000; });
    await listPage.evaluate(() => { addEventListener("click", (event) => { if (event.target.closest('[role="button"]')) window.foodOpened(); }, true); });
    partial = await listed({ maxDetails: 25 });
  } finally {
    Date.now = realNow;
  }
  assert.deepEqual(partial.foods.map((food) => food.foodId), ["11"], "foods already read must be returned");
  assert.equal(partial.nextDetailsOffset, 1);
  const rest = await listed({ maxDetails: 25, detailsOffset: partial.nextDetailsOffset });
  assert.deepEqual(rest.foods.map((food) => food.foodId), ["22", "33"], "continuing must not repeat or confuse same-named foods");
  assert.equal(rest.nextDetailsOffset, undefined);
  assert.equal((await listed({ maxDetails: 2 })).nextDetailsOffset, 2);
  console.log("custom food removal tests passed");
} finally {
  await browser.close();
}
