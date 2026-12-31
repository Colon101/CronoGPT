#!/usr/bin/env node
import assert from "node:assert/strict";
import {
  chooseFoodLogResult,
  chooseRecipeIngredientCandidate,
  customFoodCreatePreview,
  customFoodNutrientEntries,
  customFoodUpdatePreview,
  customFoodWritePreview,
  diaryDateLabelToIso,
  foodSearchTabAttempts,
  foodLogUnitTextLooksSelectable,
  foodLogUnitTextMatches,
  parseFoodSearchResults,
  parseCustomRecipeIngredientTables,
  parseCustomFoodServingTables,
  parseServingSize,
  rankFoodResults,
  recipeIngredientAmountMatches,
  servingSizeRowMatches,
  verifyCustomFoodWrite,
} from "../dist/providers/browser.js";

import {
  customFoodServingPreview,
  customFoodTransactionPreview,
  expectedExistingMatchCountPreview,
  foodTransactionDigest,
} from "../dist/domain.js";
import { customFoodNutrientLabelForKey } from "../dist/nutrients.js";
import { gtinCheckDigit, validateBarcode } from "../dist/barcode.js";
import { comparePrivateRecipe } from "../dist/recipe-semantics.js";
import {
  FOOD_LOG_MEALS,
  foodLogBatchIdempotencyKey,
  foodLogCountDelta,
  foodLogIdempotencyKey,
  isValidFoodLogDate,
  normalizeFoodLogInput,
  normalizeFoodLogQuery,
  normalizeFoodLogUnit,
  parseFoodLogTimestamp,
  retryGuidanceForFoodLog,
  verifyFoodLogInDiaryEntries,
  verifyFoodLogInDiaryText,
} from "../dist/food-log-transaction.js";

assert.equal(diaryDateLabelToIso("Today", "2026-07-17"), "2026-07-17");
assert.equal(diaryDateLabelToIso("Jul 16", "2026-07-17"), "2026-07-16");
assert.equal(diaryDateLabelToIso("December 31", "2026-01-02"), "2025-12-31");
assert.equal(diaryDateLabelToIso("Jan 1, 2027", "2026-12-31"), "2027-01-01");
assert.equal(diaryDateLabelToIso("not a date", "2026-07-17"), undefined);

assert.equal(foodLogUnitTextLooksSelectable("bar — 46g"), true);
assert.equal(foodLogUnitTextLooksSelectable("Ninja Creami pint — 341g"), true);
assert.equal(foodLogUnitTextLooksSelectable("Breakfast"), false);
assert.equal(foodLogUnitTextMatches("bar — 46g", "bar"), true);
assert.equal(foodLogUnitTextMatches("1 Ninja Creami pint — 341g", "Ninja Creami pint"), true);
assert.equal(foodLogUnitTextMatches("× 250 g", "250 g"), true);
assert.equal(foodLogUnitTextMatches("clove — 3g", "clove"), true);
assert.equal(foodLogUnitTextMatches("tbsp — 15g", "tsp"), false);

assert.equal(recipeIngredientAmountMatches(600, "g", 600, "g", "600.0 g"), true);
assert.equal(recipeIngredientAmountMatches(2, "2 tbsp", 26, "g", "26.0 g"), true);
assert.equal(recipeIngredientAmountMatches(2, "2 tbsp", 26, "g", "25.0 g"), false);
assert.equal(recipeIngredientAmountMatches(0.8615, "2 scoops — 65 g", 56, "g"), true);
assert.equal(recipeIngredientAmountMatches(0.861, "2 scoops — 65 g", 56, "g"), false);
assert.equal(recipeIngredientAmountMatches(1.387, "31 g", 43, "g"), true);
assert.equal(recipeIngredientAmountMatches(1.39, "31 g", 43, "g"), false);
assert.equal(recipeIngredientAmountMatches(1, "kg", 1000, "g"), true);
assert.equal(recipeIngredientAmountMatches(1000, "grams", 1, "kilogram"), true);
assert.equal(recipeIngredientAmountMatches(2, "ounces", 56.69904625, "g"), true);
assert.equal(recipeIngredientAmountMatches(1, "lb", 453.59237, "grams"), true);
assert.equal(recipeIngredientAmountMatches(1.00005, "kg", 1, "kg"), true);
assert.equal(recipeIngredientAmountMatches(1.0002, "kg", 1, "kg"), false);
assert.equal(recipeIngredientAmountMatches(43, "g", 1.387, "31 g"), true);
assert.equal(recipeIngredientAmountMatches(1, "cup", 1, "g"), false);
assert.equal(recipeIngredientAmountMatches(undefined, "g", 43, "g", "43 g"), false);

// Reopening a recipe exposes its serving counts and units, which can be
// equivalent to the requested gram amounts despite their different text.
const compareRecipeQuantity = (actual, amount = 43, unit = "g") => comparePrivateRecipe({
  name: "Precise whey recipe",
  ingredients: [{ query: "Whey", selectedName: "Impact Whey Protein", selectedSource: "Custom Food", amount, unit }],
}, {
  name: "Precise whey recipe",
  ingredientsStatus: "parsed",
  ingredients: [{ name: "Impact Whey Protein", database: "Custom Food", ...actual }],
});
assert.equal(compareRecipeQuantity({ amount: 1.387, unit: "31 g" }).matches, true);
assert.equal(compareRecipeQuantity({ amount: "1.3870", unit: "31 g" }).matches, true);
assert.equal(compareRecipeQuantity({ amount: 1.39, unit: "31 g" }).matches, false);
assert.equal(compareRecipeQuantity({ amount: 0.8615, unit: "2 scoops — 65 g" }, 56).matches, true);
assert.equal(compareRecipeQuantity({ amount: 0.861, unit: "2 scoops — 65 g" }, 56).matches, false);
assert.equal(compareRecipeQuantity({ amount: 1, unit: "kg" }, 1000).matches, true);
assert.equal(compareRecipeQuantity({ amount: 1000, unit: "grams" }, 1, "kg").matches, true);
assert.equal(compareRecipeQuantity({ amount: 43, unit: "g" }, 1.387, "31 g").matches, true);
assert.equal(compareRecipeQuantity({ amount: 2, unit: "2 tbsp", weight: "26.0 g" }, 26).matches, true);
assert.equal(compareRecipeQuantity({ amount: 2, unit: "2 tbsp", weight: "25.0 g" }, 26).matches, false);
assert.equal(compareRecipeQuantity({ amount: 1.387, unit: "31 g", database: "CRDB" }).matches, false);
assert.equal(compareRecipeQuantity({ amount: 1.387, unit: "31 g", name: "Other Whey" }).matches, false);
const unitOnlyRecipe = { name: "Unit only", ingredients: [{ query: "Whey", unit: "g" }] };
assert.equal(comparePrivateRecipe(unitOnlyRecipe, {
  name: unitOnlyRecipe.name,
  ingredientsStatus: "parsed",
  ingredients: [{ name: "Whey", amount: 43, unit: "grams" }],
}).matches, true);
assert.equal(comparePrivateRecipe(unitOnlyRecipe, {
  name: unitOnlyRecipe.name,
  ingredientsStatus: "parsed",
  ingredients: [{ name: "Whey", amount: 1.387, unit: "31 g" }],
}).matches, false);
const roundedDiaryServingLog = normalizeFoodLogInput({
  query: "Protein Powder",
  selectedName: "Protein Powder",
  meal: "Breakfast",
  amount: 56,
  unit: "g",
}, "Asia/Jerusalem", new Date("2026-06-06T08:00:00.000Z"));
assert.equal(verifyFoodLogInDiaryEntries([{
  meal: "Breakfast",
  name: "Protein Powder",
  amount: 0.8615,
  unit: "scoop — 65 g",
}], roundedDiaryServingLog).status, "verified");
const subGramDiaryServingLog = normalizeFoodLogInput({
  query: "Trace Ingredient",
  selectedName: "Trace Ingredient",
  meal: "Breakfast",
  amount: 0.005,
  unit: "g",
}, "Asia/Jerusalem", new Date("2026-06-06T08:00:00.000Z"));
assert.equal(verifyFoodLogInDiaryEntries([{
  meal: "Breakfast",
  name: "Trace Ingredient",
  amount: 0.0002,
  unit: "serving — 70 g",
}], subGramDiaryServingLog).status, "not_verified");

const parsedRecipeTable = parseCustomRecipeIngredientTables([
  [
    ["Description", "Source"],
    ["Milk, 1 % Fat, Lowfat", "NCCDB"],
  ],
  [
    ["Description", "Database", "Amount", "Unit", "Energy", "Weight", ""],
    ["Milk, 1 % Fat, Lowfat", "NCCDB", "600", "g", "258.0", "600.0 g", "Delete"],
    ["PB2, Powdered Peanut Butter, Original", "CRDB", "26", "g", "120.0", "26.0 g", "Delete"],
    ["Elite, Low Fat Cocoa Powder", "Custom", "0.17", "100 g", "64.4", "Unknown", "Delete"],
    ["Isopure, Low Carb Protein Powder, Dutch Chocolate", "CRDB", "0.8615", "2 scoops — 65 g", "189.5", "56.0 g", "Delete"],
    ["Xanthan Gum", "CRDB", "1", "g", "3.4", "1.0 g", "Delete"],
  ],
]);
assert.equal(parsedRecipeTable.ingredientsTableFound, true);
assert.deepEqual(parsedRecipeTable.ingredients, [
  { name: "Milk, 1 % Fat, Lowfat", database: "NCCDB", amount: 600, unit: "g", energyKcal: 258, weight: "600.0 g" },
  { name: "PB2, Powdered Peanut Butter, Original", database: "CRDB", amount: 26, unit: "g", energyKcal: 120, weight: "26.0 g" },
  { name: "Elite, Low Fat Cocoa Powder", database: "Custom Food", amount: 0.17, unit: "100 g", energyKcal: 64.4, weight: "Unknown" },
  { name: "Isopure, Low Carb Protein Powder, Dutch Chocolate", database: "CRDB", amount: 0.8615, unit: "2 scoops — 65 g", energyKcal: 189.5, weight: "56.0 g" },
  { name: "Xanthan Gum", database: "CRDB", amount: 1, unit: "g", energyKcal: 3.4, weight: "1.0 g" },
]);
assert.deepEqual(parseCustomRecipeIngredientTables([[['Description', 'Database', 'Amount', 'Unit']]]), {
  ingredientsTableFound: true,
  ingredients: [],
});
assert.deepEqual(parseCustomRecipeIngredientTables([[['General', 'Amount', '% DV']]]), {
  ingredientsTableFound: false,
  ingredients: [],
});

const bananaResults = [
  { name: "Banana cream", source: "Custom Recipe", raw: "Banana cream Custom Recipe" },
  { name: "Banana", source: "NCCDB", raw: "Banana NCCDB" },
  { name: "Banana", source: "CRDB", raw: "Banana CRDB" },
  { name: "Banana, dried", source: "USDA", raw: "Banana, dried USDA" },
];

const emptyCustomSearch = `Add Food to Diary
SEARCH
All
Favorites
Common Foods
Beverages
Supplements
Brands
Restaurants
Custom
All
Foods
Recipes
Meals
Can't find what you're looking for? Check your spelling, try alternatives, or create a Custom Food`;
assert.deepEqual(parseFoodSearchResults(emptyCustomSearch, 10), []);

const orangeSearch = `Add Food to Diary
SEARCH
Description
Source
Orange Juice, Fresh
NCCDB
Fresh Squeezed Orange Juice
FDC UPC
Orange Juice, Fresh Squeezed
CFCD`;
assert.deepEqual(parseFoodSearchResults(orangeSearch, 10), [
  { name: "Orange Juice, Fresh", source: "NCCDB", raw: "Orange Juice, Fresh NCCDB" },
  { name: "Fresh Squeezed Orange Juice", source: "FDC UPC", raw: "Fresh Squeezed Orange Juice FDC UPC" },
  { name: "Orange Juice, Fresh Squeezed", source: "CFCD", raw: "Orange Juice, Fresh Squeezed CFCD" },
]);

assert.deepEqual(parseFoodSearchResults(
  "Add Food to Diary\nDescription Source\nThe Cheesecake Factory, Fresh Orange Juice CRDB\nFoods\nMeals",
  10,
), [
  {
    name: "The Cheesecake Factory, Fresh Orange Juice",
    source: "CRDB",
    raw: "The Cheesecake Factory, Fresh Orange Juice CRDB",
  },
]);

const orangeSelection = chooseFoodLogResult({ query: "fresh orange juice" }, [
  { name: "Albert Heijn, Fresh Orange Juice", source: "CRDB", raw: "Albert Heijn, Fresh Orange Juice CRDB" },
  { name: "Orange Juice, Fresh", source: "NCCDB", raw: "Orange Juice, Fresh NCCDB" },
  { name: "Fresh Squeezed Orange Juice", source: "FDC UPC", raw: "Fresh Squeezed Orange Juice FDC UPC" },
]);
assert.equal(orangeSelection.status, "ok");
assert.equal(orangeSelection.result?.name, "Orange Juice, Fresh");
assert.equal(orangeSelection.result?.source, "NCCDB");
assert.equal(orangeSelection.confidence?.sameWords, true);

assert.equal(customFoodNutrientLabelForKey("omega-3 dha"), "DHA");
assert.equal(customFoodNutrientLabelForKey("20:5n3"), "EPA");
assert.equal(customFoodNutrientLabelForKey("omega 3 ala"), "ALA");
assert.equal(customFoodNutrientLabelForKey("omega-6 aa"), "AA");
assert.equal(customFoodNutrientLabelForKey("protein_g"), "Protein");
assert.equal(customFoodNutrientLabelForKey("carbs_g"), "Total Carbs");
assert.equal(customFoodNutrientLabelForKey("net_carbs"), "Total Carbs");
assert.equal(customFoodNutrientLabelForKey("available carbohydrates"), "Total Carbs");
assert.equal(customFoodNutrientLabelForKey("fat_g"), "Fat");
assert.equal(customFoodNutrientLabelForKey("fiber_g"), "Fiber");
assert.equal(customFoodNutrientLabelForKey("caffeine"), "Caffeine");
assert.equal(customFoodNutrientLabelForKey("retinol activity equivalent"), "Vitamin A");
assert.equal(customFoodNutrientLabelForKey("alpha tocopherol"), "Vitamin E");
assert.equal(customFoodNutrientLabelForKey("molybdenum"), "Molybdenum");
assert.equal(customFoodNutrientLabelForKey("imaginary nutrient"), undefined);

assert.equal(validateBarcode("4006 3813-3393 1").normalized, "4006381333931");
assert.equal(validateBarcode("4006 3813-3393 1").valid, true);
assert.equal(validateBarcode("036000291452").valid, true);
// UPC-E encodes the UPC-A payload 042000001007.
assert.equal(validateBarcode("04210007").valid, true);
assert.equal(validateBarcode("96385074").valid, true);
assert.equal(validateBarcode("4006381333932").valid, false);
assert.equal(gtinCheckDigit("400638133393"), 1);

assert.deepEqual(parseServingSize("1 serving"), { amount: 1, amountText: "1", unit: "serving" });
assert.deepEqual(parseServingSize("250 ml"), { amount: 250, amountText: "250", unit: "ml" });
assert.deepEqual(parseServingSize("12 micrograms"), { amount: 12, amountText: "12", unit: "mcg" });
assert.equal(parseServingSize("serving"), undefined);
assert.equal(servingSizeRowMatches("1 serving", "1", "serving"), true);
assert.equal(servingSizeRowMatches("250 milliliters", "250", "ml"), true);

const servingTableFixture = parseCustomFoodServingTables([[
  ["#", "Measure", "Grams", ""],
  ["1", "g", "n/a", ""],
  ["1", "crisp", "42.5", ""],
  ["1", "bag", "130", "remove"],
]]);
assert.equal(servingTableFixture.tableFound, true);
assert.deepEqual(servingTableFixture.rows, [
  { amount: 1, amountText: "1", measure: "g", grams: undefined, gramsText: "n/a" },
  { amount: 1, amountText: "1", measure: "crisp", grams: 42.5, gramsText: "42.5" },
  { amount: 1, amountText: "1", measure: "bag", grams: 130, gramsText: "130" },
]);
assert.equal(parseCustomFoodServingTables([[['#', 'Measure', 'Grams', '']], [['#', 'Measure', 'Grams', '']]]).ambiguous, true);
assert.deepEqual(parseCustomFoodServingTables([[['#', 'Measure', 'Grams', ''], ['1', 'crisp', 'n/a', '']]]).rows[0], {
  amount: 1, amountText: '1', measure: 'crisp', grams: undefined, gramsText: 'n/a',
});

const gramPortionPreview = customFoodServingPreview({
  portions: [{ name: " bag ", weightGrams: 130 }, { name: "piece", weightGrams: 10 }],
});
assert.equal(gramPortionPreview.valid, true);
assert.equal(gramPortionPreview.servingSize, "1 g");
assert.equal(gramPortionPreview.servingSizeSource, "preferred_gram_default");
assert.deepEqual(gramPortionPreview.portions, [{ name: "bag", weightGrams: 130 }, { name: "piece", weightGrams: 10 }]);
assert.equal(customFoodServingPreview({ servingSize: "1 serving" }).servingSize, "1 serving");
assert.equal(customFoodServingPreview({ servingSize: "1 serving", portions: [{ name: "bag", weightGrams: 130 }] }).valid, false);
assert.match(customFoodServingPreview({ servingSize: "1 serving", portions: [{ name: "bag", weightGrams: 130 }] }).issues.join(" "), /require a 1 g base/);
assert.equal(customFoodServingPreview({ portions: [{ name: "g", weightGrams: 1 }] }).valid, false);
assert.equal(customFoodServingPreview({ portions: [{ name: "bag", weightGrams: 130 }, { name: "Bag", weightGrams: 130 }] }).valid, false);
const customTransaction = customFoodTransactionPreview({ name: "Package food", portions: [{ name: "bag", weightGrams: 130 }], expectedExistingMatchCount: 0 });
assert.equal(customTransaction.valid, true);
assert.match(customTransaction.transactionDigest, /^txn-[0-9a-f]{32}$/);
assert.equal(
  customFoodTransactionPreview({ name: "Package food", nutrients: { protein: 3, calories: 10 } }).transactionDigest,
  customFoodTransactionPreview({ name: "Package food", nutrients: { calories: 10, protein: 3 } }).transactionDigest,
);
assert.equal(
  customFoodTransactionPreview({ name: "Package food", nutrients: { " protein ": 4, protein: 3, "\u{10000}": 2, "\uE000": 1 } }).transactionDigest,
  customFoodTransactionPreview({ name: "Package food", nutrients: { "\uE000": 1, "\u{10000}": 2, protein: 3, " protein ": 4 } }).transactionDigest,
);
assert.notEqual(
  customFoodTransactionPreview({ name: "Package food", nutrients: { " protein ": 4, protein: 3 } }).transactionDigest,
  customFoodTransactionPreview({ name: "Package food", nutrients: { protein: 4 } }).transactionDigest,
);
assert.notEqual(
  customFoodTransactionPreview({ name: "Package food", nutrients: { calories: 10 } }).transactionDigest,
  customFoodTransactionPreview({ name: "Package food", nutrients: { calories: 11 } }).transactionDigest,
);
assert.equal(expectedExistingMatchCountPreview(-1).valid, false);
assert.equal(foodTransactionDigest({ query: "Food", meal: "Lunch", expectedExistingMatchCount: 0 }), foodTransactionDigest({ query: " food ", meal: "lunch", expectedExistingMatchCount: 0 }));
assert.notEqual(foodTransactionDigest({ query: "Food", meal: "Lunch", expectedExistingMatchCount: 0 }), foodTransactionDigest({ query: "Food", meal: "Lunch", expectedExistingMatchCount: 1 }));

const nutrientEntries = customFoodNutrientEntries({
  calories: 10,
  net_carbs: 4,
  protein_g: 7,
  caffeine: 80,
  "omega-3 dha": 0.2,
  "20:5n3": 0.1,
  vitamin_c: 12,
  invalid_number: Number.NaN,
});
assert.deepEqual(nutrientEntries.map((entry) => [entry.sourceKey, entry.label, entry.value]), [
  ["calories", "Energy", 10],
  ["caffeine", "Caffeine", 80],
  ["net_carbs", "Total Carbs", 4],
  ["omega-3 dha", "DHA", 0.2],
  ["20:5n3", "EPA", 0.1],
  ["protein_g", "Protein", 7],
  ["vitamin_c", "Vitamin C", 12],
]);

const preview = customFoodWritePreview({
  servingSize: "1 serving",
  nutrients: { calories: 10, "omega-3 dha": 0.2, invalid_number: Number.NaN },
});
assert.equal(preview.servingSize.parsed.unit, "serving");
assert.equal(preview.nutrientCount, 2);
assert.deepEqual(preview.ignoredNutrients, [{
  sourceKey: "invalid_number",
  value: "NaN",
  warning: "Nutrient value must be a finite number.",
}]);

const unknownNutrientPreview = customFoodWritePreview({
  servingSize: "1 serving",
  nutrients: { imaginary_nutrient: 4 },
});
assert.equal(unknownNutrientPreview.valid, false);
assert.match(unknownNutrientPreview.issues.join(" "), /Unknown nutrient key/);

const duplicateNutrientPreview = customFoodWritePreview({
  servingSize: "1 serving",
  nutrients: { total_carbs: 10, net_carbs: 9 },
});
assert.equal(duplicateNutrientPreview.valid, false);
assert.match(duplicateNutrientPreview.issues.join(" "), /supplied more than once/);

const incompleteCreatePreview = customFoodCreatePreview({ name: "Incomplete" });
assert.equal(incompleteCreatePreview.valid, false);
assert.match(incompleteCreatePreview.issues.join(" "), /servingSize is required/);
assert.match(incompleteCreatePreview.issues.join(" "), /At least one package-label nutrient/);

const barcodePreview = customFoodWritePreview({
  name: "Barcode food",
  servingSize: "250 ml",
  barcode: "4006 3813-3393 1",
  nutrients: { calories: 10, vitamin_a: 25, chromium: 3 },
});
assert.equal(barcodePreview.valid, true);
assert.equal(barcodePreview.barcode.normalized, "4006381333931");
assert.deepEqual(barcodePreview.nutrients.map((entry) => entry.label), ["Energy", "Vitamin A", "Chromium"]);

const invalidPreview = customFoodWritePreview({
  name: "Invalid barcode food",
  servingSize: "not a serving",
  barcode: "4006381333932",
  nutrients: { sodium: -1 },
});
assert.equal(invalidPreview.valid, false);
assert.equal(invalidPreview.issues.length, 3);
assert.equal(customFoodWritePreview({ name: "Food", servingSize: "" }).valid, false);

const invalidUpdate = customFoodUpdatePreview({ name: "Barcode food" });
assert.equal(invalidUpdate.valid, false);
assert.match(invalidUpdate.issues.join(" "), /at least one changed field/i);
assert.equal(customFoodUpdatePreview({ name: "Barcode food", barcode: "4006381333931" }).valid, true);
assert.equal(customFoodUpdatePreview({ newName: "Renamed food" }).valid, false);
assert.match(customFoodUpdatePreview({ newName: "Renamed food" }).issues.join(" "), /exact current custom food name/i);

const verifiedCustomFood = verifyCustomFoodWrite({
  name: "Barcode food",
  servingSize: "250 ml",
  barcodes: ["4006381333931"],
  nutrients: {
    Energy: { value: 10, unit: "kcal" },
    "Vitamin A": { value: 25, unit: "µg" },
    Chromium: { value: 3, unit: "µg" },
  },
}, {
  name: "Barcode food",
  servingSize: "250 ml",
  barcode: "4006381333931",
  nutrients: { calories: 10, vitamin_a: 25, chromium: 3 },
});
assert.equal(verifiedCustomFood.verified, true);
assert.equal(verifiedCustomFood.barcodeVerified, true);
assert.equal(verifiedCustomFood.nutrientsVerified, true);

const mismatchedCustomFood = verifyCustomFoodWrite({
  name: "Barcode food",
  servingSize: "250 ml",
  barcodes: [],
  nutrients: { Energy: { value: 9, unit: "kcal" } },
}, {
  name: "Barcode food",
  servingSize: "250 ml",
  barcode: "4006381333931",
  nutrients: { calories: 10 },
});
assert.equal(mismatchedCustomFood.verified, false);
assert.match(mismatchedCustomFood.issues.join(" "), /barcode/i);
assert.match(mismatchedCustomFood.issues.join(" "), /Energy/);

assert.deepEqual(foodSearchTabAttempts(undefined, undefined).slice(0, 3), ["All", "Custom", "Favorites"]);
assert.deepEqual(foodSearchTabAttempts("custom", undefined), ["Custom"]);
assert.deepEqual(foodSearchTabAttempts(undefined, "Custom Food").slice(0, 2), ["Custom", "All"]);

const ranked = rankFoodResults("Banana", bananaResults);
assert.equal(ranked[0].name, "Banana");
assert.equal(ranked[0].source, "CRDB");

const exactSelection = chooseFoodLogResult({ query: "Banana" }, bananaResults);
assert.equal(exactSelection.status, "ok");
assert.equal(exactSelection.result?.name, "Banana");
assert.equal(exactSelection.result?.source, "CRDB");

const selectedSource = chooseFoodLogResult({
  query: "Banana",
  selectedName: "Banana",
  selectedSource: "NCCDB",
}, bananaResults);
assert.equal(selectedSource.status, "ok");
assert.equal(selectedSource.result?.source, "NCCDB");

const ambiguousSelected = chooseFoodLogResult({
  query: "Banana",
  selectedName: "Banana",
}, bananaResults);
assert.equal(ambiguousSelected.status, "needs_manual_step");
assert.match(ambiguousSelected.warning ?? "", /selectedSource/);

const staleLookingOnly = chooseFoodLogResult({ query: "Banana" }, [
  { name: "Banana cream", source: "Custom Recipe", raw: "Banana cream Custom Recipe" },
  { name: "Today protein, crispy banana chocolate chips", source: "Custom Food", raw: "Today protein, crispy banana chocolate chips Custom Food" },
]);
assert.equal(staleLookingOnly.status, "needs_manual_step");
const unrelatedOnly = chooseFoodLogResult({ query: "protein bar" }, [
  { name: "Banana", source: "CRDB", raw: "Banana CRDB" },
]);
assert.equal(unrelatedOnly.status, "needs_manual_step");
const duplicatePinnedResult = chooseFoodLogResult({
  query: "Banana",
  selectedName: "Banana",
  selectedSource: "NCCDB",
  matchPolicy: "selected_only",
}, [
  { name: "Banana", source: "NCCDB", raw: "Banana NCCDB row 1" },
  { name: "Banana", source: "NCCDB", raw: "Banana NCCDB row 2" },
]);
assert.equal(duplicatePinnedResult.status, "needs_manual_step");

// Real October diary request: duplicate branded database rows must not hide
// the unique equivalent cereal, and plain milk must not select a variant.
const cerealResults = [
  { name: "Post, Cocoa Pebbles", source: "CRDB", raw: "first duplicate" },
  { name: "Post, Cocoa Pebbles", source: "CRDB", raw: "second duplicate" },
  { name: "Post, Cocoa Pebbles Cereal, With Real Cocoa", source: "CRDB", raw: "variant" },
  { name: "Post, Cocoa Pebbles with Marshmallow", source: "CRDB", raw: "marshmallow" },
  { name: "Post, Fruity Pebbles, Cocoa Pebbles", source: "CRDB", raw: "mixed" },
  { name: "Post, Cocoa Pebbles", source: "NCCDB", raw: "unique equivalent" },
];
const cerealSelection = chooseFoodLogResult({ query: "Cocoa Pebbles" }, cerealResults);
assert.equal(cerealSelection.result?.name, "Post, Cocoa Pebbles");
assert.equal(cerealSelection.result?.source, "NCCDB");
assert.equal(chooseFoodLogResult({ query: "Cocoa Pebbles" }, cerealResults.slice(0, 5)).status, "needs_manual_step");
assert.equal(chooseFoodLogResult({ query: "Cocoa Pebbles" }, [
  ...cerealResults,
  { name: "Other Brand, Cocoa Pebbles", source: "NCCDB", raw: "different brand" },
]).status, "needs_manual_step");
const milkResults = [
  { name: "Milk, 1% fat (lowfat), ultra-filtered", source: "NCCDB", raw: "ultrafiltered" },
  { name: "Milk, 1% Fat, with DHA", source: "NCCDB", raw: "DHA" },
  { name: "Milk, 1 % Fat, Lowfat", source: "NCCDB", raw: "plain" },
  { name: "Milk, 1 1/2% Fat", source: "NCCDB", raw: "different fat" },
  { name: "Milk, 1/2% Fat", source: "NCCDB", raw: "different fat again" },
];
for (const query of ["Milk 1%", "1% fat milk", "Milk, 1% Fat"]) {
  assert.equal(chooseFoodLogResult({ query }, milkResults).result?.name, "Milk, 1 % Fat, Lowfat");
  assert.equal(chooseFoodLogResult({ query }, [...milkResults].reverse()).result?.name, "Milk, 1 % Fat, Lowfat");
}
assert.equal(chooseFoodLogResult({ query: "Milk 1%", selectedSource: "USDA" }, milkResults).status, "needs_manual_step");
assert.equal(chooseFoodLogResult({ query: "Milk 1%" }, milkResults.filter((row) => row.raw !== "plain")).status, "needs_manual_step");
assert.equal(chooseRecipeIngredientCandidate({ query: "Cocoa Pebbles" }, cerealResults)?.source, "NCCDB");
assert.equal(chooseRecipeIngredientCandidate({ query: "Milk 1%" }, milkResults)?.name, "Milk, 1 % Fat, Lowfat");
assert.equal(chooseRecipeIngredientCandidate({ query: "Milk 1%" }, milkResults.filter((row) => row.raw !== "plain")), undefined);

const bestEffort = chooseFoodLogResult({ query: "Banana", matchPolicy: "best_effort" }, [
  { name: "Banana cream", source: "Custom Recipe", raw: "Banana cream Custom Recipe" },
]);
assert.equal(bestEffort.status, "needs_manual_step");
assert.match(bestEffort.warning ?? "", /disabled/i);

assert.equal(normalizeFoodLogQuery("1% fat milk"), "milk 1%");
assert.equal(normalizeFoodLogQuery("Add one percent low fat milk"), "milk 1%");
assert.equal(normalizeFoodLogQuery("low fat milk"), "low fat milk");
assert.equal(normalizeFoodLogUnit("grams"), "g");
assert.equal(normalizeFoodLogUnit("micrograms"), "mcg");
assert.equal(normalizeFoodLogUnit("tablespoons"), "tbsp");
assert.equal(normalizeFoodLogUnit("servings"), "serving");
assert.deepEqual(FOOD_LOG_MEALS, ["Breakfast", "Lunch", "Dinner", "Snacks", "Supplements"]);
assert.equal(normalizeFoodLogInput({ query: "Banana" }, "Asia/Jerusalem").validationIssues.some((issue) => issue.includes("Unsupported meal")), true);
const wholeBag = normalizeFoodLogInput({
  query: "Energy rice cakes",
  meal: "Lunch",
  portion: { kind: "whole_package", portion: { name: "bag", weightGrams: 130 } },
}, "Asia/Jerusalem", new Date("2026-06-06T08:00:00.000Z"));
assert.equal(wholeBag.amount, 130);
assert.equal(wholeBag.unit, "g");
assert.deepEqual(wholeBag.portion, {
  kind: "whole_package",
  name: "bag",
  weightGrams: 130,
  count: 1,
  resolvedAmount: 130,
  resolvedUnit: "g",
});
assert.deepEqual(wholeBag.validationIssues, []);
const twoCans = normalizeFoodLogInput({
  query: "Energy drink",
  meal: "Lunch",
  portion: { kind: "whole_package", portion: { name: "can", weightGrams: 250 }, count: 2 },
}, "Asia/Jerusalem", new Date("2026-06-06T08:00:00.000Z"));
assert.equal(twoCans.amount, 500);
assert.equal(twoCans.unit, "g");
assert.notEqual(twoCans.idempotencyKey, wholeBag.idempotencyKey);
const conflictingPortion = normalizeFoodLogInput({
  query: "Energy rice cakes",
  meal: "Lunch",
  amount: 1,
  unit: "serving",
  portion: { kind: "whole_package", portion: { name: "bag", weightGrams: 130 } },
}, "Asia/Jerusalem", new Date("2026-06-06T08:00:00.000Z"));
assert.match(conflictingPortion.validationIssues.join(" "), /either portion or amount\/unit/);
assert.deepEqual(foodLogCountDelta(0, 1), { beforeCount: 0, afterCount: 1, intendedDelta: 1, actualDelta: 1, verified: true, status: "verified", reason: undefined });
assert.equal(foodLogCountDelta(1, 1).verified, false);
assert.equal(foodLogCountDelta(1, 3).verified, false);
assert.equal(foodLogCountDelta(3, 2, -1).verified, true);
assert.equal(isValidFoodLogDate("2026-02-28"), true);
assert.equal(isValidFoodLogDate("2026-02-29"), false);
assert.deepEqual(parseFoodLogTimestamp("13:05"), { normalized: "13:05", hour12: 1, minute: 5, period: "PM" });
assert.deepEqual(parseFoodLogTimestamp("1:05 pm"), { normalized: "1:05 PM", hour12: 1, minute: 5, period: "PM" });
assert.equal(parseFoodLogTimestamp("13 PM"), undefined);
assert.equal(parseFoodLogTimestamp("1"), undefined);

const unsafePolicyLog = normalizeFoodLogInput(
  { query: "Banana", meal: "Lunch", matchPolicy: "best_effort" },
  "Asia/Jerusalem",
  new Date("2026-06-06T08:00:00.000Z"),
);
assert.match(unsafePolicyLog.validationIssues.join(" "), /Unsupported food match policy/);

const milkLog = normalizeFoodLogInput(
  { query: "1% fat milk", meal: "dinner", amount: 301, unit: "grams" },
  "Asia/Jerusalem",
  new Date("2026-06-06T08:00:00.000Z"),
);
assert.equal(milkLog.query, "milk 1%");
assert.equal(milkLog.meal, "Dinner");
assert.equal(milkLog.date, "2026-06-06");
assert.equal(milkLog.amount, 301);
assert.equal(milkLog.unit, "g");
assert.deepEqual(milkLog.validationIssues, []);
assert.deepEqual(milkLog.searchQueries.slice(0, 2), ["Milk, 1% Fat", "Milk, Lowfat, 1%"]);

const sameMilkKey = foodLogIdempotencyKey({
  date: "2026-06-06",
  meal: "dinner",
  query: "MILK 1%",
  amount: 301,
  unit: "G",
});
assert.equal(milkLog.idempotencyKey, sameMilkKey);

const batchKey = foodLogBatchIdempotencyKey([
  milkLog,
  normalizeFoodLogInput(
    { query: "Bananas, Raw", meal: "Dinner", amount: 1, unit: "g", selectedName: "Bananas, Raw" },
    "Asia/Jerusalem",
    new Date("2026-06-06T08:00:00.000Z"),
  ),
]);
const sameBatchKey = foodLogBatchIdempotencyKey([
  milkLog,
  normalizeFoodLogInput(
    { query: "bananas, raw", meal: "dinner", amount: 1, unit: "grams", selectedName: "BANANAS, RAW" },
    "Asia/Jerusalem",
    new Date("2026-06-06T08:00:00.000Z"),
  ),
]);
assert.equal(batchKey, sameBatchKey);

const invalidDestination = normalizeFoodLogInput(
  { query: "Banana", meal: "Brunch", date: "2026-02-29", timestamp: "13 PM" },
  "Asia/Jerusalem",
  new Date("2026-06-06T08:00:00.000Z"),
);
assert.equal(invalidDestination.validationIssues.length, 3);
assert.match(invalidDestination.validationIssues.join(" "), /Unsupported meal/);
assert.match(invalidDestination.validationIssues.join(" "), /Invalid diary date/);
assert.match(invalidDestination.validationIssues.join(" "), /Invalid food time/);

const timedMilk = normalizeFoodLogInput(
  { query: "1% fat milk", meal: "Dinner", amount: 301, unit: "g", timestamp: "13:05" },
  "Asia/Jerusalem",
  new Date("2026-06-06T08:00:00.000Z"),
);
assert.notEqual(timedMilk.idempotencyKey, milkLog.idempotencyKey);

const verifiedMilk = verifyFoodLogInDiaryText("Dinner\nMilk, 1% Fat\n301 g", milkLog);
assert.equal(verifiedMilk.status, "verified");
assert.equal(verifyFoodLogInDiaryText("Dinner\nMilk, 1% Fat\n250 g", milkLog).status, "not_verified");

const bananaGramLog = normalizeFoodLogInput(
  { query: "Bananas, Raw", meal: "Dinner", amount: 1, unit: "g", selectedName: "Bananas, Raw" },
  "Asia/Jerusalem",
  new Date("2026-06-09T08:00:00.000Z"),
);
const wrongBananaUnit = verifyFoodLogInDiaryText("Dinner\nBananas, Raw\n1\ncup, mashed\n197.99\nkcal", bananaGramLog);
assert.equal(wrongBananaUnit.status, "not_verified");
assert.equal(wrongBananaUnit.matchedAmount, true);
assert.equal(wrongBananaUnit.matchedUnit, false);
const rightBananaUnit = verifyFoodLogInDiaryText("Dinner\nBananas, Raw\n1\ng\n0.89\nkcal", bananaGramLog);
assert.equal(rightBananaUnit.status, "verified");
assert.equal(rightBananaUnit.matchedUnit, true);

const structuredBanana = verifyFoodLogInDiaryEntries([
  { meal: "Breakfast", name: "Bananas, Raw", amount: 1, unit: "g", energyKcal: 0.89 },
  { meal: "Dinner", name: "Other food", amount: 1, unit: "g" },
], bananaGramLog);
assert.equal(structuredBanana.status, "not_verified");
assert.equal(structuredBanana.matchedMeal, true);
assert.equal(structuredBanana.matchedFood, false);
assert.equal(verifyFoodLogInDiaryEntries([
  { meal: "Dinner", name: "Bananas, Raw", amount: 1, unit: "gram" },
], bananaGramLog).status, "verified");
const bananaByHundredGrams = normalizeFoodLogInput(
  { query: "Bananas, Raw", meal: "Dinner", amount: 273, unit: "g", selectedName: "Bananas, Raw" },
  "Asia/Jerusalem",
  new Date("2026-06-09T08:00:00.000Z"),
);
assert.equal(verifyFoodLogInDiaryEntries([
  { meal: "Dinner", name: "Bananas, Raw", amount: 2.73, unit: "× 100 g" },
], bananaByHundredGrams).status, "verified");
assert.equal(verifyFoodLogInDiaryEntries([
  { meal: "Dinner", name: "Bananas, Raw", amount: 1, unit: "bar — 46g" },
], normalizeFoodLogInput(
  { query: "Bananas, Raw", meal: "Dinner", amount: 46, unit: "g", selectedName: "Bananas, Raw" },
  "Asia/Jerusalem",
  new Date("2026-06-09T08:00:00.000Z"),
)).status, "verified");
assert.equal(verifyFoodLogInDiaryEntries([
  { meal: "Breakfast", name: "Chef Robert Irvine's, Fit Crunch, High Protein Baked Bar, Chocolate Peanut Butter", amount: 1, unit: "bar — 46g" },
], normalizeFoodLogInput(
  {
    query: "Chef Robert Irvine's, Fit Crunch, High Protein Baked Bar, Chocolate Peanut Butter",
    meal: "Breakfast",
    amount: 1,
    unit: "bar",
    selectedName: "Chef Robert Irvine's, Fit Crunch, High Protein Baked Bar, Chocolate Peanut Butter",
  },
  "Asia/Jerusalem",
  new Date("2026-07-17T08:00:00.000Z"),
)).status, "verified");
assert.equal(verifyFoodLogInDiaryEntries([
  { meal: "Breakfast", name: "Chocolate Peanut Butter Protein Ice Cream Base", amount: 2, unit: "Ninja Creami pint — 341g" },
], normalizeFoodLogInput(
  {
    query: "Chocolate Peanut Butter Protein Ice Cream Base",
    meal: "Breakfast",
    amount: 2,
    unit: "Ninja Creami pint",
    selectedName: "Chocolate Peanut Butter Protein Ice Cream Base",
  },
  "Asia/Jerusalem",
  new Date("2026-07-17T08:00:00.000Z"),
)).status, "verified");

const breakfastOnlyMilk = verifyFoodLogInDiaryText(
  "Breakfast\nMilk, 1% Fat\n301\ng\n107.5\nkcal\nLunch\nDinner\nSnacks",
  milkLog,
);
assert.equal(breakfastOnlyMilk.status, "not_verified");
assert.equal(breakfastOnlyMilk.matchedFood, false);

const rankedMilk = rankFoodResults("Milk, 1% Fat", [
  { name: "Milk, 1% Fat", source: "CRDB", raw: "Milk, 1% Fat CRDB" },
  { name: "Milk, Chocolate, 1%", source: "Brand", raw: "Milk, Chocolate, 1% Brand" },
  { name: "Milk, Lowfat, 1%", source: "NCCDB", raw: "Milk, Lowfat, 1% NCCDB" },
]);
assert.equal(rankedMilk[0].name, "Milk, 1% Fat");
assert.equal(rankedMilk[0].source, "CRDB");

assert.match(retryGuidanceForFoodLog("possibly_written_verify_failed"), /read-only diary check/i);

// These are unrelated matches returned in the live full-history attempt.
for (const [query,names] of [
  ["Elite Pesek Zman Classic 45 g",["Elite Kif Kaf Classic 45 g","Elite, Low Fat Cocoa Powder"]],
  ["Lagani Moroccan whole wheat cookies no added sugar",["Allin Cookie crunch","Angel whole wheat bread","Chocolate chip cookies"]],
  ["Semenzato Carezze di Pane Senza Crosta",["Artebianca, Pan Piuma, Il Pane Senza Crosta","Coop, Pane Integrale, Senza Crosta"]],
]) {
  const missing=chooseFoodLogResult({query},names.map(name=>({name,source:"CRDB",raw:name+" CRDB"})));
  assert.equal(missing.result,undefined);
  assert.equal(missing.missingRequestedFood,true,query+" must trigger the exact-product custom-food path");
}
const actualAmbiguity=chooseFoodLogResult({query:"protein bar"},[
  {name:"Quest, Protein Bar, Chocolate",source:"CRDB",raw:"Quest, Protein Bar, Chocolate CRDB"},
  {name:"Barebells, Protein Bar, Vanilla",source:"CRDB",raw:"Barebells, Protein Bar, Vanilla CRDB"},
]);
assert.equal(actualAmbiguity.result,undefined);
assert.notEqual(actualAmbiguity.missingRequestedFood,true,"multiple actual protein bars remain a choice, not a missing food");

// A barcode never resembles a food name, so one result is the match itself.
const barcodeFood={name:"Today protein, peanut butter",source:"Custom",raw:"Today protein, peanut butter Custom"};
const otherBarcodeFood={name:"Other protein bar",source:"CRDB",raw:"Other protein bar CRDB"};
for (const query of ["7290117384572","7290107951104","7290117384589"]) {
  const match=chooseFoodLogResult({query},[barcodeFood]);
  assert.equal(match.result?.name,barcodeFood.name);
  assert.equal(match.confidence.highConfidence,true);
  assert.notEqual(match.missingRequestedFood,true);
  for (const results of [[barcodeFood,otherBarcodeFood],[barcodeFood,barcodeFood]]) {
    const several=chooseFoodLogResult({query},results);
    assert.equal(several.result,undefined,"several foods for one barcode stay ambiguous");
    assert.equal(several.confidence.highConfidence,false);
    assert.notEqual(several.missingRequestedFood,true);
  }
}
for (const query of ["7290117384573","12345","protein 7290117384572"]) {
  assert.equal(chooseFoodLogResult({query},[otherBarcodeFood]).result,undefined,query+" is not a valid barcode");
}
assert.equal(chooseFoodLogResult({query:"7290117384572"},[]).missingRequestedFood,true);

console.log("food logic checks passed");
