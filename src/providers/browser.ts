import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { chromium, type Browser, type BrowserContext, type Page, type Request } from "playwright-core";
import {
  dayGainedExactly,
  observeServerDay,
  rpcMethod,
  watchCommit,
  type AddServingRequest,
  type CommitWatch,
  type ServerDay,
} from "../diary-rpc.js";
import type {
  BiometricLogInput,
  Capability,
  CustomFoodDeleteInput,
  CustomFoodAndLogInput,
  CustomFoodDuplicateInput,
  CustomFoodInput,
  CustomFoodListInput,
  CustomFoodRetireInput,
  CustomFoodSelectorInput,
  CustomFoodUpdateInput,
  CustomRecipeSelectorInput,
  FoodPortionDefinition,
  DateRangeInput,
  DiaryFoodDeleteInput,
  ExerciseLogInput,
  ExportDataInput,
  FastInput,
  FoodLogBatchInput,
  FoodLogInput,
  FoodLogPlanInput,
  NoteLogInput,
  ProviderResult,
  RecipeDeleteInput,
  RecipeInput,
  RecipeRetireInput,
  RecipeUpdateInput,
  ResolveRecipeIngredientsInput,
  RepeatItemInput,
  SearchFoodsInput,
  StabilityCheckInput,
  TargetsInput,
  UiFlowInput,
  UiFlowStep,
} from "../domain.js";
import { customFoodServingPreview } from "../domain.js";
import { BaseCronometerProvider } from "./base.js";
import { deterministicPlanKey, runFoodLogPlan } from "../food-plan.js";
import { capabilitiesForMode } from "../features.js";
import { compareStringsOrdinal, isoDateInTimeZone, stableJson } from "../determinism.js";
import { customFoodNutrientMetadataForKey } from "../nutrients.js";
import { validateBarcode } from "../barcode.js";
import { normalizeDateRange } from "../date-range.js";
import { recipeIngredientAmountMatches } from "../recipe-quantity.js";
export { recipeIngredientAmountMatches } from "../recipe-quantity.js";
import {
  FOOD_LOG_MEALS,
  foodLogBatchIdempotencyKey,
  foodLogBrowserPreflightData,
  foodLogIdempotencyKey,
  foodLogCountDelta,
  isKnownFoodLogMeal,
  isValidFoodLogDate,
  normalizeFoodLogDate,
  normalizeFoodLogInput,
  normalizeFoodLogMeal,
  normalizeFoodLogUnit,
  matchFoodLogInDiaryEntries,
  parseFoodLogTimestamp,
  retryGuidanceForFoodLog,
  verifyFoodLogInDiaryEntries,
  verifyFoodLogInDiaryText,
  type DiaryFoodEntry,
  type NormalizedFoodLog,
} from "../food-log-transaction.js";

export interface BrowserConfig {
  email?: string;
  password?: string;
  remoteWsEndpoint?: string;
  storageState?: string;
  localChromium: boolean;
  chromiumExecutablePath?: string;
  writeEnabled: boolean;
  requireFoodConfirmation: boolean;
  navigationTimeoutMs: number;
  loginBackoffMs: number;
  loginBackoffFile?: string;
  operationJournalFile?: string;
  operationTimeoutMs: number;
  browserRetryCount: number;
  timeZone: string;
  browserProfileDir?: string;
  reuseRemoteContext?: boolean;
  reuseLocalBrowser?: boolean;
  strictAccountVerification?: boolean;
}

export interface SearchResult {
  name: string;
  source?: string;
  raw: string;
}

interface DiaryDateStatus {
  requestedDate?: string;
  normalizedDate?: string;
  currentDate: string;
  appliedDate: string;
  selected: boolean;
  strategy: "current" | "today" | "arrow" | "invalid" | "out_of_range" | "failed" | "not_verified";
  steps?: number;
  displayedDateLabel?: string;
  previousDiaryFingerprint?: string;
  contentTransitionRequired?: boolean;
  contentTransitionVerified?: boolean;
  freshDocumentReloadVerified?: boolean;
  roundTripVerified?: boolean;
  /** Exact date and account confirmed by Cronometer's own day request. */
  serverDayVerified?: boolean;
  warning?: string;
}

interface NormalizedDiaryFoodDelete {
  original: DiaryFoodDeleteInput;
  date: string;
  meal: string;
  name: string;
  amount?: number;
  unit?: string;
  deleteCount: number;
  validationIssues: string[];
}

interface DiaryFoodEntryMatch {
  entryText: string;
}

interface DiaryMealNutrition {
  meal: string;
  energyKcal: number;
  proteinG: number;
  carbsG: number;
  fatG: number;
  rounded: true;
  source: "persisted_diary_meal_header";
}

interface FoodSearchOutcome {
  results: SearchResult[];
  dateStatus: DiaryDateStatus;
}

interface CustomFoodDetail {
  foodId?: string;
  name: string;
  listIndex?: number;
  occurrence?: number;
  servingSize?: string;
  portions?: FoodPortionDefinition[];
  barcodes?: string[];
  energy?: { value: number; unit: string };
  macros?: Record<string, { value: number; unit: string }>;
  nutrients?: Record<string, { value: number; unit: string; percentDailyValue?: number }>;
  rawText?: string;
}

interface CustomRecipeDetail {
  recipeId?: string;
  name: string;
  listIndex?: number;
  occurrence?: number;
  servingName?: string;
  servings?: number;
  cookedWeight?: number;
  cookedWeightUnit?: string;
  ingredientsStatus?: "parsed" | "empty_confirmed" | "extraction_failed";
  ingredients?: Array<{
    name: string;
    database?: string;
    amount?: number;
    unit?: string;
    energyKcal?: number;
    weight?: string;
    amountReadback?: { source: "row_editor"; displayedAmount?: number; actualValue: string };
  }>;
  rawText?: string;
}

type CustomRecipeIngredientDetail = NonNullable<CustomRecipeDetail["ingredients"]>[number];

interface BrowserSession {
  browser?: Browser;
  context: BrowserContext;
  page: Page;
  closeContext?: boolean;
  closeBrowser?: boolean;
}

interface PersistedBackgroundBrowserJob {
  id: string;
  key: string;
  feature: string;
  status: "running" | "completed" | "failed" | "indeterminate";
  startedAt: number;
  updatedAt: number;
  input: unknown;
  canonicalPayload?: string;
  callerIdempotencyKey?: string;
  progress?: Record<string, unknown>;
  semanticKey?: string;
  effectVerifierVersion?: number;
  legacyVerifierQuarantined?: boolean;
  result?: ProviderResult;
  error?: string;
}

interface OperationJournalHealth {
  configured: boolean;
  readable: boolean;
  writable: boolean;
  durableAdmission: boolean;
  reason?: string;
}

interface BackgroundBrowserJob extends Omit<PersistedBackgroundBrowserJob, "status"> {
  status: "running" | "completed" | "failed";
}

interface ParsedStorageState {
  cookies: Array<{
    name: string;
    value: string;
    domain: string;
    path: string;
    expires: number;
    httpOnly: boolean;
    secure: boolean;
    sameSite: "Strict" | "Lax" | "None";
  }>;
  origins: Array<{
    origin: string;
    localStorage: Array<{ name: string; value: string }>;
  }>;
}

const CRONOMETER_ORIGIN = "https://cronometer.com";
const BROWSER_VIEWPORT = { width: 1024, height: 768 };
const DIARY_MEAL_SECTION_RE = /\b(Breakfast|Lunch|Dinner|Snacks|Supplements)\b/i;
const MAX_DIARY_ARROW_DAYS = 45;
const ACCOUNT_VERIFICATION_TTL_MS = 10 * 60 * 1000;
const DEFAULT_FOOD_WRITE_WAIT_SECONDS = 75;
const DEFAULT_BATCH_WRITE_WAIT_SECONDS = 120;
// list_custom_foods has a 60 s operation limit; stop early enough to answer.
const CUSTOM_FOOD_LIST_DETAIL_BUDGET_MS = 35000;
const DEFAULT_CUSTOM_WRITE_WAIT_SECONDS = 180;
const DEFAULT_RECIPE_WRITE_WAIT_SECONDS = 20;
// Version the evidence rules independently from the journal's serialization
// format. Completed food writes from before this verifier trusted Cronometer's
// optimistic editor DOM and must never be replayed as durable successes.
const FOOD_LOG_EFFECT_VERIFIER_VERSION = 2;
const CRONOMETER_PAGE_HASHES = {
  diary: "#diary",
  customFoods: "#custom-foods",
  customMeals: "#custom-meals",
  customRecipes: "#custom-recipes",
  targetsProfile: "#profile",
  charts: "#charts",
  nutritionReport: "#nutrition-report",
  printReport: "#print-report",
  snapshots: "#snapshots",
  fasting: "#fasting",
  repeatItems: "#repeat-items",
  macroScheduler: "#macro-scheduler",
  displaySettings: "#display-settings",
  devices: "#devices",
  sharing: "#sharing",
  account: "#account",
} as const;
let cachedStorageState: ParsedStorageState | undefined;
let loginBackoffUntil = 0;
let lastLoginFailure: string | undefined;
let browserQueue: Promise<void> = Promise.resolve();
let activeBrowserJobs = 0;
let queuedBrowserJobs = 0;
let browserJobSeq = 0;
let browserQueueEpoch = 0;
let activeBrowserJob: { id: number; feature: string; startedAt: number; staleJobMs?: number } | undefined;
const queuedBrowserJobEntries = new Map<number, { feature: string; enqueuedAt: number }>();
let backgroundBrowserJobSeq = 0;
const backgroundBrowserJobs = new Map<string, BackgroundBrowserJob>();
const backgroundBrowserJobKeys = new Map<string, string>();
let cachedLocalSession: BrowserSession | undefined;
// userId is learned from Cronometer's own requests while the email check is
// fresh. A later request by the same id proves the same account without
// navigating to the account page again.
let cachedAccountVerification: { normalizedEmail: string; verifiedAt: number; source: string; userId?: string } | undefined;
const pagesWithPossibleWrites = new WeakSet<Page>();
// A reused page keeps its own clock and rows: after midnight its "Today" can
// still show the previous day, and entries added elsewhere never appear. Diary
// reads therefore reload a page that an earlier operation already used.
const DIARY_READ_FEATURES = /^(get_daily_summary|list_food_entries|list_biometrics|list_exercises|list_notes|cronometer_stability_check)$/;
const pagesUsedByEarlierOperation = new WeakSet<Page>();
const pagesNeedingDiaryReload = new WeakSet<Page>();

interface StorageStateInfo {
  configured: boolean;
  usable: boolean;
  source: "warm-cache" | "env" | "none" | "invalid";
  cookieCount?: number;
  originCount?: number;
  state?: ParsedStorageState;
}

export class BrowserCronometerProvider extends BaseCronometerProvider {
  private readonly persistedOperations = new Map<string, PersistedBackgroundBrowserJob>();
  private journalHealth: OperationJournalHealth;

  constructor(private readonly config: BrowserConfig) {
    super("browser", "browser");
    const journal = readOperationJournal(config.operationJournalFile);
    this.journalHealth = journal.health;
    for (const operation of journal.operations) {
      const recovered = recoverPersistedBrowserOperation(operation);
      this.persistedOperations.set(recovered.id, recovered);
    }
    this.persistOperationJournal();
  }

  async capabilities(): Promise<ProviderResult<Capability[]>> {
    const storageStateInfo = this.storageStateInfo();
    const hasLoginPath = Boolean((this.config.email && this.config.password) || storageStateInfo.usable);
    const browserConfigured = Boolean(this.hasRunnableBrowser() && hasLoginPath);
    const capabilities = capabilitiesForMode("browser").map((capability) => {
      if (capability.preferredBackend === "manual") {
        return { ...capability, currentBackendStatus: "unsupported" as const };
      }
      if (!browserConfigured && capability.currentBackendStatus !== "unsupported") {
        return { ...capability, currentBackendStatus: "not_configured" as const };
      }
      return capability;
    });

    return this.result(
      "cronometer_capabilities",
      browserConfigured ? "ok" : "not_configured",
      capabilities,
      browserConfigured ? undefined : "Set CRONOMETER_STORAGE_STATE_BASE64 or Cronometer credentials, and enable local Chromium or provide REMOTE_CHROME_WS_ENDPOINT.",
    );
  }

  async shutdown(timeoutMs = this.config.operationTimeoutMs) {
    const startedAt = Date.now();
    const deadline = startedAt + Math.max(0, timeoutMs);
    while (Date.now() < deadline) {
      const runningBackgroundJobs = Array.from(backgroundBrowserJobs.values())
        .filter((job) => job.status === "running").length;
      if (activeBrowserJobs === 0 && queuedBrowserJobs === 0 && runningBackgroundJobs === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    const runningBackgroundJobs = Array.from(backgroundBrowserJobs.values())
      .filter((job) => job.status === "running").length;
    const drained = activeBrowserJobs === 0 && queuedBrowserJobs === 0 && runningBackgroundJobs === 0;
    await this.closeCachedLocalSession();
    return {
      drained,
      waitedMs: Date.now() - startedAt,
      activeBrowserJobs,
      queuedBrowserJobs,
      runningBackgroundJobs,
    };
  }

  async runtimeStatus(): Promise<ProviderResult> {
    const now = Date.now();
    const queue = releaseAndSnapshotBrowserQueue(this.config.operationTimeoutMs + this.featureQueueWaitTimeoutMs("log_food"));
    const loginBackoff = this.currentLoginBackoff();
    const loginPaused = now < loginBackoff.until;
    const storageStateInfo = this.storageStateInfo();
    const expectedAccountEmail = normalizeEmail(this.config.email);
    const accountVerificationCached = Boolean(
      expectedAccountEmail
        && cachedAccountVerification
        && cachedAccountVerification.normalizedEmail === expectedAccountEmail
        && now - cachedAccountVerification.verifiedAt < ACCOUNT_VERIFICATION_TTL_MS,
    );
    return this.result("cronometer_runtime_status", "ok", {
      provider: this.name,
      mode: this.mode,
      browserConfigured: this.hasRunnableBrowser(),
      hasCredentials: Boolean(this.config.email && this.config.password),
      hasRemoteBrowser: Boolean(this.config.remoteWsEndpoint),
      localChromium: this.config.localChromium,
      chromiumExecutablePathConfigured: Boolean(this.config.chromiumExecutablePath),
      storageStateConfigured: Boolean(this.config.storageState),
      storageStateUsable: storageStateInfo.usable,
      storageStateSource: storageStateInfo.source,
      storageStateCookieCount: storageStateInfo.cookieCount,
      storageStateOriginCount: storageStateInfo.originCount,
      warmStorageStateCached: Boolean(cachedStorageState),
      expectedAccountConfigured: Boolean(this.config.email),
      expectedAccount: redactEmail(this.config.email),
      accountVerificationCached,
      accountVerificationSource: cachedAccountVerification?.source,
      strictAccountVerification: Boolean(this.config.strictAccountVerification),
      writeEnabled: this.config.writeEnabled,
      requireFoodConfirmation: this.config.requireFoodConfirmation,
      activeBrowserJobs: queue.activeBrowserJobs,
      queuedBrowserJobs: queue.queuedBrowserJobs,
      activeBrowserJob: queue.activeBrowserJob,
      queuedBrowserJobSample: queue.queuedBrowserJobSample,
      staleActiveJob: queue.staleActiveJob,
      backgroundBrowserJobs: summarizeBackgroundBrowserJobs(now),
      operationTimeoutMs: this.config.operationTimeoutMs,
      browserRetryCount: this.config.browserRetryCount,
      browserProfileDirConfigured: Boolean(this.config.browserProfileDir),
      reuseLocalBrowser: this.config.reuseLocalBrowser,
      loginPaused,
      loginPauseSecondsRemaining: loginPaused ? Math.ceil((loginBackoff.until - now) / 1000) : 0,
      loginBackoffSource: loginBackoff.source,
      loginBackoffFileConfigured: Boolean(this.config.loginBackoffFile),
      operationJournalFileConfigured: Boolean(this.config.operationJournalFile),
      operationJournal: this.journalHealth,
      persistedOperationCount: this.persistedOperations.size,
      lastLoginFailure: loginBackoff.reason,
      guidance: [
        "Use dryRun=true for validation and previews; dry-run write tools do not open Cronometer.",
        "Use refresh_cronometer_session only as an optional read-only warmup; do not block a confirmed create_and_log_custom_food workflow on it.",
        "Confirmed log_food writes run as background jobs; poll get_cronometer_operation with the operationId before retrying.",
        "Use log_foods for multi-ingredient meals; it submits one idempotent batch and reports per-item write status.",
        "Confirmed create_and_log_custom_food writes run as background jobs; poll get_cronometer_operation with the operationId before retrying.",
        "A stale browser job is reported but never bypassed with a concurrent writer; its operation timeout closes the browser session before the serialized queue advances.",
        "Use resolve_recipe_ingredients with a low limitPerIngredient and a larger maxSeconds value for large recipes.",
        "If loginPaused is true and storageStateUsable is false, wait or provide durable storage state/remote browser before retrying browser actions. Usable storage state may still allow non-login browser actions during cooldown.",
        "For the most reliable hosted writes, configure a persistent remote browser or CRONOMETER_STORAGE_STATE_BASE64.",
      ],
    });
  }

  async getOperation(operationId: string, waitForCompletionSeconds = 0): Promise<ProviderResult> {
    pruneBackgroundBrowserJobs();
    const job = backgroundBrowserJobs.get(operationId);
    const persisted = this.persistedOperations.get(operationId);
    if (!job && persisted?.status === "indeterminate") {
      return this.result("get_cronometer_operation", "possibly_written_verify_failed", {
        operationId,
        state: "indeterminate",
        retryable: false,
        nextAction: "inspect_diary",
        operation: persisted,
      }, persisted.error ?? "The process restarted before this operation reached a terminal state. Inspect the diary before any retry.");
    }
    if (!job && persisted?.status === "completed" && persisted.result) {
      return this.result("get_cronometer_operation", persisted.result.status, {
        ...resultDataObject(persisted.result),
        operationId,
        state: persisted.result.status === "possibly_written_verify_failed"
          ? "indeterminate"
          : ["written", "already_exists", "ok"].includes(persisted.result.status) ? "succeeded" : "failed",
        retryable: false,
        nextAction: persisted.result.status === "possibly_written_verify_failed" ? "inspect_diary" : "none",
        returnedFromJournal: true,
      }, persisted.result.warning, persisted.result.source);
    }
    if (!job && persisted?.status === "failed") {
      const definitelyDidNotWrite = persistedOperationDefinitelyDidNotWrite(persisted);
      return this.result("get_cronometer_operation", definitelyDidNotWrite ? "error" : "possibly_written_verify_failed", {
        operationId,
        state: definitelyDidNotWrite ? "failed" : "indeterminate",
        retryable: false,
        nextAction: definitelyDidNotWrite ? "manual_resolution" : "inspect_diary",
        returnedFromJournal: true,
      }, persisted.error ?? (definitelyDidNotWrite
        ? "Background Cronometer operation failed before any write attempt."
        : "Background Cronometer operation failed without proving whether a write occurred. Inspect the diary before retrying."), "browser");
    }
    if (!job) {
      return this.result("get_cronometer_operation", "not_configured", {
        operationId,
        state: "indeterminate",
        retryable: false,
        nextAction: "inspect_diary",
      }, "That operation is not available in this process. Inspect the diary before considering any retry.");
    }
    if (job.status === "running") {
      if (waitForCompletionSeconds > 0) {
        await this.waitForAcceptedBackgroundJob(job.feature, this.backgroundBrowserJobAcceptedResult(job.feature, job, true), Math.min(30, waitForCompletionSeconds));
        return this.getOperation(operationId);
      }
      return this.backgroundBrowserJobAcceptedResult(job.feature, job, true);
    }
    if (job.status === "completed" && job.result) {
      return this.result("get_cronometer_operation", job.result.status, {
        ...resultDataObject(job.result),
        operationId: job.id,
        state: job.result.status === "possibly_written_verify_failed"
          ? "indeterminate"
          : ["written", "already_exists", "ok"].includes(job.result.status) ? "succeeded" : "failed",
        retryable: false,
        nextAction: job.result.status === "possibly_written_verify_failed" ? "inspect_diary" : "none",
        backgroundJob: summarizeBackgroundBrowserJob(job, Date.now()),
      }, job.result.warning, job.result.source);
    }
    const definitelyDidNotWrite = providerResultDefinitelyDidNotWrite(job.result);
    return this.result("get_cronometer_operation", definitelyDidNotWrite ? "error" : "possibly_written_verify_failed", {
      operationId: job.id,
      state: definitelyDidNotWrite ? "failed" : "indeterminate",
      retryable: false,
      nextAction: definitelyDidNotWrite ? "manual_resolution" : "inspect_diary",
      backgroundJob: summarizeBackgroundBrowserJob(job, Date.now()),
    }, job.error ?? (definitelyDidNotWrite
      ? "Background Cronometer operation failed before any write attempt."
      : "Background Cronometer operation failed without proving whether a write occurred. Inspect the diary before retrying."), "browser");
  }

  async refreshSession(): Promise<ProviderResult> {
    return this.withPage("refresh_cronometer_session", async (page) => {
      await this.openApp(page, "#diary");
      const state = await page.context().storageState();
      cachedStorageState = state;
      const visibleText = await this.visibleText(page).catch(() => "");
      return this.result("refresh_cronometer_session", "ok", {
        loggedIn: await this.isLoggedIn(page, visibleText),
        warmStorageStateCached: true,
        storageStateCookieCount: state.cookies.length,
        storageStateOriginCount: state.origins.length,
        visibleSignals: {
          hasDiary: /\bDiary\b/i.test(visibleText),
          hasFoods: /\bFoods\b/i.test(visibleText),
          hasDashboard: /\bDashboard\b/i.test(visibleText),
        },
      });
    });
  }

  async stabilityCheck(input: StabilityCheckInput): Promise<ProviderResult> {
    const foodQuery = input.foodQuery?.trim() || "Banana cream";
    const includeFoodSearch = input.includeFoodSearch !== false;

    return this.withPage("cronometer_stability_check", async (page) => {
      const startedAt = Date.now();
      const dateStatus = await this.openDiary(page);
      const diaryText = await this.waitForDiaryText(page);
      const checks = {
        loggedIn: await this.isLoggedIn(page, diaryText),
        diaryReadable: /\bDiary\b/i.test(diaryText),
        hasMealSections: hasDiaryMealSections(diaryText),
        hasNavigation: /\b(Dashboard|Diary|Trends|Foods)\b/i.test(diaryText),
        todaySelected: dateStatus.selected,
      };

      let foodSearch: { query: string; resultCount: number; firstResult?: SearchResult } | undefined;
      if (includeFoodSearch) {
        const { results } = await this.searchFoodUi(page, foodQuery, 3, undefined, { provenDateStatus: dateStatus });
        foodSearch = {
          query: foodQuery,
          resultCount: results.length,
          firstResult: results[0],
        };
      }

      const ready = checks.loggedIn && checks.diaryReadable && checks.hasMealSections && checks.hasNavigation && checks.todaySelected && (!includeFoodSearch || Boolean(foodSearch?.resultCount));
      return this.result("cronometer_stability_check", ready ? "ok" : "needs_manual_step", {
        ready,
        elapsedMs: Date.now() - startedAt,
        checks,
        dateStatus,
        foodSearch,
        diaryText: ready ? undefined : compactText(diaryText, 8000),
        runtime: {
          storageStateConfigured: Boolean(this.config.storageState),
          warmStorageStateCached: Boolean(cachedStorageState),
          activeBrowserJobs,
          queuedBrowserJobs,
          operationTimeoutMs: this.config.operationTimeoutMs,
          browserRetryCount: this.config.browserRetryCount,
        },
      }, ready ? undefined : dateStatus.warning ?? "Cronometer preflight did not pass every readiness check.");
    });
  }

  async readFeaturePage(feature: string, hash: string, input: unknown) {
    return this.readPage(feature, hash, input);
  }

  async runUiFlow(input: UiFlowInput): Promise<ProviderResult> {
    const steps = input.steps.slice(0, 20);
    const hash = CRONOMETER_PAGE_HASHES[input.section] ?? "#diary";

    if (input.dryRun !== false || !input.confirmed) {
      return this.withPage("run_cronometer_ui_flow", async (page) => {
        await this.openApp(page, hash);
        return this.result("run_cronometer_ui_flow", "dry_run", {
          input: safeInput({ ...input, steps }),
          hash,
          plannedStepCount: steps.length,
          nextStep: "Review the visible page and planned steps, then call again with dryRun=false and confirmed=true to execute non-dangerous UI actions.",
          visibleText: compactText(await this.visibleText(page), 12000),
        });
      });
    }

    const blocked = steps.find((step) =>
      (step.action === "clickText" && isDangerousClickText(step.text ?? ""))
      || (step.action === "press" && step.key === "Enter")
    );
    if (blocked) {
      return this.result("run_cronometer_ui_flow", "needs_manual_step", {
        input: safeInput({ ...input, steps }),
        blockedStep: blocked,
      }, "This generic UI flow refuses commit-like click text and Enter-key submission. Use a dedicated tool with exact read-back verification for writes.");
    }

    return this.withPage("run_cronometer_ui_flow", async (page) => {
      await this.openApp(page, hash);
      const executed = [];
      for (const [index, step] of steps.entries()) {
        const result = await runUiStep(page, step);
        executed.push({ index, step: safeInput(step), ...result });
        if (result.status !== "ok") break;
      }

      const allOk = executed.every((step) => step.status === "ok");
      return this.result("run_cronometer_ui_flow", allOk ? "ok" : "needs_manual_step", {
        input: safeInput({ ...input, steps }),
        hash,
        executed,
        visibleText: compactText(await this.visibleText(page), 12000),
      }, allOk ? undefined : "One or more UI-flow steps could not be completed with stable selectors.");
    });
  }

  async getDailySummary(input: DateRangeInput) {
    const range = normalizeDateRange(input, this.config.timeZone);
    if (range.issues.length > 0) {
      return this.result("get_daily_summary", "needs_manual_step", {
        input: safeInput(input),
        range,
        browserOpened: false,
      }, range.issues.join(" "));
    }
    return this.withPage("get_daily_summary", async (page) => {
      const summaries = [];
      for (const date of range.dates) {
        const dateStatus = await this.openDiary(page, date);
        const rawText = await this.waitForDiaryText(page);
        const summary = parseDailySummary(rawText);
        const summaryVerified = dailySummaryVerified(summary);
        summaries.push({
          date,
          dateStatus,
          summary,
          summaryVerified,
          rawText: dateStatus.selected && summaryVerified ? undefined : compactText(rawText, 8000),
        });
        if (!dateStatus.selected || !summaryVerified) break;
      }
      const complete = summaries.length === range.dates.length
        && summaries.every((item) => item.dateStatus.selected && item.summaryVerified);
      const single = summaries.length === 1 ? summaries[0] : undefined;
      return this.result("get_daily_summary", complete ? "ok" : "needs_manual_step", {
        startDate: range.startDate,
        endDate: range.endDate,
        count: summaries.length,
        summaries,
        date: single?.date,
        dateStatus: single?.dateStatus,
        summary: single?.summary,
      }, complete
        ? undefined
        : summaries.find((item) => !item.dateStatus.selected)?.dateStatus.warning
          ?? "Cronometer loaded the diary, but Energy, Protein, Net Carbs, and Fat could not all be parsed and verified for the full requested range.");
    });
  }

  async listFoodEntries(input: DateRangeInput) {
    const range = normalizeDateRange(input, this.config.timeZone);
    if (range.issues.length > 0) {
      return this.result("list_food_entries", "needs_manual_step", {
        input: safeInput(input),
        range,
        browserOpened: false,
      }, range.issues.join(" "));
    }
    return this.withPage("list_food_entries", async (page) => {
      const days = [];
      for (const date of range.dates) {
        const dateStatus = await this.openDiary(page, date);
        const snapshot = dateStatus.selected
          ? await waitForStableDiaryFoodEntries(page, date, todayIso(this.config.timeZone), 12000, 750)
          : undefined;
        const diary = snapshot?.stable ? snapshot.diary : { mealSections: [], entries: [] };
        const structureVerified = Boolean(
          dateStatus.selected
          && snapshot?.stable
          && FOOD_LOG_MEALS.every((meal) => diary.mealSections.includes(meal)),
        );
        days.push({
          date,
          dateStatus,
          mealSections: diary.mealSections,
          mealNutrition: "mealNutrition" in diary ? diary.mealNutrition : undefined,
          entries: diary.entries.map((entry) => ({ date, ...entry })),
          structureVerified,
          snapshot: structureVerified ? undefined : snapshot,
          rawText: structureVerified ? undefined : compactText(await this.waitForDiaryText(page), 8000),
        });
        if (!dateStatus.selected || !structureVerified) break;
      }
      const complete = days.length === range.dates.length && days.every((day) => day.dateStatus.selected && day.structureVerified);
      const entries = days.flatMap((day) => day.entries);
      const single = days.length === 1 ? days[0] : undefined;
      return this.result("list_food_entries", complete ? "ok" : "needs_manual_step", {
        startDate: range.startDate,
        endDate: range.endDate,
        date: single?.date,
        dateStatus: single?.dateStatus,
        count: entries.length,
        dayCount: days.length,
        mealSections: single?.mealSections,
        mealNutrition: single?.mealNutrition,
        entries,
        days,
        structureVerified: complete,
      }, complete ? undefined : days.find((day) => !day.dateStatus.selected)?.dateStatus.warning ?? "Cronometer diary rows could not be verified for the full requested range.");
    });
  }

  async listBiometrics(input: DateRangeInput) {
    return this.readDiarySection("list_biometrics", input, ["Health", "Biometrics"]);
  }

  async listExercises(input: DateRangeInput) {
    return this.readDiarySection("list_exercises", input, ["Exercise", "Exercises"]);
  }

  async listNotes(input: DateRangeInput) {
    return this.readDiarySection("list_notes", input, ["Notes", "Note"]);
  }

  async searchFoods(input: SearchFoodsInput) {
    const limit = input.limit ?? 10;
    return this.withPage("search_foods", async (page) => {
      // Always read a second row, so a limit of 1 cannot make an ambiguous
      // barcode look unique.
      const outcome = await this.searchFoodUi(page, input.query, Math.max(limit, 2), undefined, {
        searchScope: input.searchScope,
        selectedSource: input.selectedSource,
      });
      const results = rankFoodResults(input.query, outcome.results, undefined, input.selectedSource);
      const selection = chooseFoodLogResult({ query: input.query }, results);
      return this.result("search_foods", outcome.dateStatus.selected ? "ok" : "needs_manual_step", {
        query: input.query,
        searchScope: input.searchScope ?? "auto",
        selectedSource: input.selectedSource,
        dateStatus: outcome.dateStatus,
        results: results.slice(0, limit),
        selection,
        browserOpened: true,
        writeAttempted: false,
      }, outcome.dateStatus.selected ? undefined : outcome.dateStatus.warning ?? "Cronometer could not verify today's diary before food search, so no search was submitted.");
    });
  }

  async resolveRecipeIngredients(input: ResolveRecipeIngredientsInput) {
    const limit = Math.min(input.limitPerIngredient ?? 3, 5);
    const operationBudgetMs = Math.max(30000, this.config.operationTimeoutMs - 15000);
    const maxMs = Math.min((input.maxSeconds ?? 180) * 1000, operationBudgetMs, 900000);
    return this.withPage("resolve_recipe_ingredients", async (page) => {
      const startedAt = Date.now();
      const deadline = startedAt + maxMs;
      const dateStatus = await this.openFoodSearchDialog(page);
      if (!dateStatus.selected) {
        return this.result("resolve_recipe_ingredients", "needs_manual_step", {
          recipeName: input.recipeName,
          dateStatus,
          resolved: [],
          browserOpened: true,
          writeAttempted: false,
        }, dateStatus.warning ?? "Cronometer could not verify today's diary before ingredient search, so no search was submitted.");
      }
      await clickFoodDialogFilter(page, "All").catch(() => undefined);

      const resolved = [];
      let stoppedEarly = false;

      for (const ingredient of input.ingredients) {
        if (Date.now() > deadline - 4500) {
          stoppedEarly = true;
          resolved.push({
            ingredient,
            status: "skipped",
            warning: "Skipped before the hosted operation budget expired. Call resolve_recipe_ingredients again with the remaining ingredients.",
            matches: { query: ingredient.query, results: [] },
          });
          continue;
        }

        let results = rankFoodResults(
          ingredient.query,
          await searchCurrentFoodDialog(page, ingredient.query, limit),
          ingredient.selectedName,
          ingredient.selectedSource,
        );
        if (results.length === 0 && Date.now() < deadline - 6500) {
          const customClicked = await clickFoodDialogFilter(page, "Custom");
          if (customClicked) {
            results = rankFoodResults(
              ingredient.query,
              await searchCurrentFoodDialog(page, ingredient.query, limit),
              ingredient.selectedName,
              ingredient.selectedSource,
            );
            await clickFoodDialogFilter(page, "All").catch(() => undefined);
          }
        }

        resolved.push({
          ingredient,
          status: results.length > 0 ? "ok" : "needs_manual_step",
          warning: results.length > 0 ? undefined : "No Cronometer matches were found for this ingredient.",
          matches: { query: ingredient.query, recommended: results[0], results },
        });
      }

      const elapsedMs = Date.now() - startedAt;
      const allResolved = resolved.every((item) => item.status === "ok");
      return this.result("resolve_recipe_ingredients", allResolved && !stoppedEarly ? "ok" : "needs_manual_step", {
        recipeName: input.recipeName,
        limitPerIngredient: limit,
        elapsedMs,
        stoppedEarly,
        resolved,
        nextStep: stoppedEarly
          ? "Call resolve_recipe_ingredients again with only the skipped or unresolved ingredients."
          : "Pick the matching Cronometer food for each ingredient, then call create_recipe with confirmed=true when ready to write.",
      });
    });
  }

  async logFood(input: FoodLogInput & { confirmed?: boolean }) {
    const normalized = normalizeFoodLogInput(input, this.config.timeZone);
    const preflightData = foodLogBrowserPreflightData(normalized);

    if (normalized.validationIssues.length > 0) {
      return this.result("log_food", "needs_manual_step", {
        ...preflightData,
        input: safeInput(input),
        browserOpened: false,
        writeAttempted: false,
        retry: "Correct the validation issues before retrying. No browser action occurred.",
      }, normalized.validationIssues.join(" "));
    }

    if (input.dryRun === true) {
      return this.result("log_food", "dry_run", {
        ...preflightData,
        input: safeInput(input),
        browserOpened: false,
        writeAttempted: false,
        verification: {
          status: "not_attempted",
          reason: "Dry-run requested; no browser was opened.",
        },
        retry: retryGuidanceForFoodLog("dry_run"),
      });
    }

    const loginBackoff = this.currentLoginBackoff();
    if (Date.now() < loginBackoff.until && !this.storageStateInfo().usable) {
      const waitSeconds = Math.ceil((loginBackoff.until - Date.now()) / 1000);
      return this.loginPausedResult("log_food", waitSeconds, loginBackoff.reason, {
        ...preflightData,
        input: safeInput(input),
        browserOpened: false,
        writeAttempted: false,
      });
    }

    const willAttemptWrite =
      this.config.writeEnabled &&
      input.confirmed !== false &&
      (!this.config.requireFoodConfirmation || input.confirmed === true);
    if (willAttemptWrite) {
      const backgroundKey = backgroundBrowserJobKey("log_food", {
        idempotencyKey: normalized.idempotencyKey,
      });
      const accepted = this.startBackgroundBrowserJob(
        "log_food",
        backgroundKey,
        {
          ...preflightData,
          input: safeInput(input),
        },
        () => this.withPage("log_food", (page) => this.logFoodOnPage(page, input, normalized, preflightData)),
        {
          callerIdempotencyKey: normalized.idempotencyKey,
          semanticPayload: canonicalFoodLogPayload(normalized),
          expectedExistingMatchCount: expectedExistingMatchCount(input),
        },
      );
      return this.waitForAcceptedBackgroundJob(
        "log_food",
        accepted,
        input.waitForCompletionSeconds ?? DEFAULT_FOOD_WRITE_WAIT_SECONDS,
      );
    }

    return this.withPage("log_food", (page) => this.logFoodOnPage(page, input, normalized, preflightData));
  }

  async logFoodPlan(input: FoodLogPlanInput): Promise<ProviderResult> {
    // Normalize and validate the entire plan before admitting any writes.
    // Relative dates are fixed here so a long plan cannot cross midnight.
    const now = new Date();
    const normalizedItems = (input.items ?? []).map((item, index) => {
      const merged = { ...item, confirmed: input.confirmed, dryRun: input.dryRun };
      return { index, input: merged, normalized: normalizeFoodLogInput(merged, this.config.timeZone, now) };
    });
    const invalidItems = normalizedItems.filter((item) => item.normalized.validationIssues.length > 0)
      .map((item) => ({ index: item.index, issues: item.normalized.validationIssues }));
    const duplicateItems = duplicateNormalizedFoodLogItems(normalizedItems);
    const explicitKeys = normalizedItems.map((item) => item.input.idempotencyKey?.trim()).filter((key): key is string => Boolean(key));
    const duplicateKeys = explicitKeys.filter((key, index) => explicitKeys.indexOf(key) !== index);
    if (!normalizedItems.length || invalidItems.length || duplicateItems.length || duplicateKeys.length) {
      return this.result("log_food_plan", "needs_manual_step", {
        invalidItems, duplicateItems, duplicateKeys, browserOpened: false, writeAttempted: false,
      }, "The full plan failed validation. No meal was started.");
    }
    const items = normalizedItems.map(({ input: item, normalized }) => ({
      ...item, date: normalized.date, meal: normalized.meal,
    }));
    const planIdempotencyKey = input.idempotencyKey?.trim() || deterministicPlanKey("food", items);
    const normalizedInput = { ...input, items, idempotencyKey: planIdempotencyKey };
    const willAttemptWrite = this.config.writeEnabled && input.confirmed !== false
      && (!this.config.requireFoodConfirmation || input.confirmed === true);
    if (input.dryRun === true || !willAttemptWrite) {
      return runFoodLogPlan(this, { ...normalizedInput, dryRun: true });
    }
    const accepted = this.startBackgroundBrowserJob(
      "log_food_plan",
      backgroundBrowserJobKey("log_food_plan", { idempotencyKey: planIdempotencyKey }),
      { planIdempotencyKey, count: items.length, input: safeInput(normalizedInput) },
      (job) => runFoodLogPlan(this, normalizedInput, {
        settleAcceptedOperations: true,
        onProgress: (progress) => { job.progress = progress; job.updatedAt = Date.now(); },
      }),
      {
        callerIdempotencyKey: planIdempotencyKey,
        semanticPayload: normalizedItems.map((item) => canonicalFoodLogPayload(item.normalized)),
        expectedExistingMatchCount: items.every((item) => item.expectedExistingMatchCount !== undefined)
          ? items.reduce((sum, item) => sum + (item.expectedExistingMatchCount ?? 0), 0) : undefined,
      },
    );
    return this.waitForAcceptedBackgroundJob("log_food_plan", accepted, input.waitForCompletionSeconds ?? 20);
  }

  async logFoods(input: FoodLogBatchInput & { confirmed?: boolean }) {
    const normalizedItems = normalizeFoodLogBatchItems(input, this.config.timeZone);
    const batchIdempotencyKey = input.idempotencyKey?.trim() || foodLogBatchIdempotencyKey(
      normalizedItems.map((item) => item.normalized),
    );
    const batchPreflightData = {
      batchIdempotencyKey,
      count: normalizedItems.length,
      items: normalizedItems.map((item) => ({
        index: item.index,
        normalized: foodLogBrowserPreflightData(item.normalized).normalized,
      })),
    };

    if (normalizedItems.length === 0) {
      return this.result("log_foods", "needs_manual_step", {
        ...batchPreflightData,
        input: safeInput(input),
        browserOpened: false,
        writeAttempted: false,
      }, "log_foods requires at least one food item.");
    }

    const invalidItems = normalizedItems
      .filter((item) => item.normalized.validationIssues.length > 0)
      .map((item) => ({ index: item.index, query: item.normalized.query, issues: item.normalized.validationIssues }));
    if (invalidItems.length > 0) {
      return this.result("log_foods", "needs_manual_step", {
        ...batchPreflightData,
        input: safeInput(input),
        invalidItems,
        browserOpened: false,
        writeAttempted: false,
      }, `Batch validation failed for ${invalidItems.length} item(s). No browser action occurred.`);
    }

    const duplicateItems = duplicateNormalizedFoodLogItems(normalizedItems);
    if (duplicateItems.length > 0) {
      return this.result("log_foods", "needs_manual_step", {
        ...batchPreflightData,
        input: safeInput(input),
        duplicateItems,
        browserOpened: false,
        writeAttempted: false,
        nextStep: "Combine each duplicate pair into one item by summing its amount, or submit intentionally separate operations with distinct semantics. The batch was not opened or partially written.",
      }, "The batch contains semantically identical food entries. Refusing a batch that would silently collapse duplicates through idempotency.");
    }

    if (input.dryRun === true) {
      return this.result("log_foods", "dry_run", {
        ...batchPreflightData,
        input: safeInput(input),
        browserOpened: false,
        writeAttempted: false,
        verification: {
          status: "not_attempted",
          reason: "Dry-run requested; no browser was opened.",
        },
        nextStep: "Call log_foods again without dryRun=true to write the whole batch as one idempotent browser job.",
      });
    }

    const loginBackoff = this.currentLoginBackoff();
    if (Date.now() < loginBackoff.until && !this.storageStateInfo().usable) {
      const waitSeconds = Math.ceil((loginBackoff.until - Date.now()) / 1000);
      return this.loginPausedResult("log_foods", waitSeconds, loginBackoff.reason, {
        ...batchPreflightData,
        input: safeInput(input),
        browserOpened: false,
        writeAttempted: false,
      });
    }

    const willAttemptWrite =
      this.config.writeEnabled &&
      input.confirmed !== false &&
      (!this.config.requireFoodConfirmation || input.confirmed === true);
    if (!willAttemptWrite) {
      return this.result("log_foods", "dry_run", {
        ...batchPreflightData,
        input: safeInput(input),
        browserOpened: false,
        writeAttempted: false,
        reason: writeGateReasonForFoodLog(input, this.config.writeEnabled, this.config.requireFoodConfirmation),
        nextStep: this.config.requireFoodConfirmation
          ? "Call log_foods with confirmed=true after reviewing the normalized batch."
          : "Enable CRONOMETER_ENABLE_WRITES=true, then call log_foods again to write the batch.",
      });
    }

    const backgroundKey = backgroundBrowserJobKey("log_foods", {
      idempotencyKey: batchIdempotencyKey,
    });
    const accepted = this.startBackgroundBrowserJob(
      "log_foods",
      backgroundKey,
      {
        ...batchPreflightData,
        input: safeInput(input),
      },
      () => this.withPage("log_foods", (page) => this.logFoodsOnPage(page, input, normalizedItems, batchIdempotencyKey)),
      {
        callerIdempotencyKey: batchIdempotencyKey,
        semanticPayload: normalizedItems.map((item) => canonicalFoodLogPayload(item.normalized)),
        expectedExistingMatchCount: normalizedItems.every((item) => item.input.expectedExistingMatchCount !== undefined)
          ? normalizedItems.reduce((total, item) => total + (item.input.expectedExistingMatchCount ?? 0), 0)
          : undefined,
      },
    );

    return this.waitForAcceptedBackgroundJob(
      "log_foods",
      accepted,
      input.waitForCompletionSeconds ?? DEFAULT_BATCH_WRITE_WAIT_SECONDS,
    );
  }

  private async logFoodsOnPage(
    page: Page,
    input: FoodLogBatchInput & { confirmed?: boolean },
    normalizedItems: ReturnType<typeof normalizeFoodLogBatchItems>,
    batchIdempotencyKey: string,
  ): Promise<ProviderResult> {
    const startedAt = Date.now();
    const itemResults = [];
    let stoppedEarly = false;

    for (const item of normalizedItems) {
      const result = await this.logFoodOnPage(
        page,
        item.input,
        item.normalized,
        foodLogBrowserPreflightData(item.normalized),
      );
      const summary = summarizeBatchFoodLogResult(item.index, item.normalized, result);
      itemResults.push(summary);

      // Any unsuccessful item can leave Cronometer in an editor/search state
      // that is unsafe to reuse for a later item. Determinism takes priority
      // over best-effort partial progress: every non-success ends the batch.
      if (!foodLogBatchItemSucceeded(result.status)) {
        stoppedEarly = true;
        break;
      }
    }

    const counts = countBatchFoodLogStatuses(itemResults.map((item) => item.status));
    const status = batchFoodLogStatus(itemResults.map((item) => item.status), normalizedItems.length);
    const completed = itemResults.length === normalizedItems.length && itemResults.every((item) => foodLogBatchItemSucceeded(item.status));
    const warning = batchFoodLogWarning(status, itemResults.length, normalizedItems.length, counts);

    return this.result("log_foods", status, {
      batchIdempotencyKey,
      count: normalizedItems.length,
      attemptedCount: itemResults.length,
      completed,
      stoppedEarly,
      elapsedMs: Date.now() - startedAt,
      browserOpened: true,
      writeAttempted: itemResults.some((item) => item.writeAttempted === true),
      counts,
      items: itemResults,
      mealNutrition: completed ? itemResults.at(-1)?.mealNutrition : undefined,
      retry: status === "written"
        ? "No retry needed; every batch item was written or already existed."
        : "Do not blindly retry the full batch. Inspect items and retry only entries that are not written, not already_exists, and not possibly_written_verify_failed.",
    }, warning);
  }

  private async logFoodOnPage(
    page: Page,
    input: FoodLogInput & { confirmed?: boolean },
    normalized: NormalizedFoodLog,
    preflightData: ReturnType<typeof foodLogBrowserPreflightData>,
  ): Promise<ProviderResult> {
    const requested = normalizedToFoodInput(normalized, input);
    const timer = foodLogTimer();
    const opened = await this.openDiaryForLog(page, normalized.date);
    const initialDateStatus = opened.dateStatus;
    timer.mark(opened.day ? "baseline_server_read" : "baseline_reload");
    const beforeDiaryText = await this.visibleText(page).catch(() => "");
    const beforeSnapshot = opened.day
      ? opened.snapshot
      : initialDateStatus.selected
      ? await waitForStableDiaryFoodEntries(page, normalized.date, todayIso(this.config.timeZone), 12000, 1000)
      : undefined;
    const beforeDiary = beforeSnapshot?.stable ? beforeSnapshot.diary : undefined;
    const beforeMatch = beforeDiary?.mealSections.length
      ? matchFoodLogInDiaryEntries(beforeDiary.entries, normalized)
      : undefined;
    const beforeVerification = beforeMatch?.verification ?? verifyFoodLogInDiaryText(beforeDiaryText, normalized);
    if (!initialDateStatus.selected) {
      return this.result(
        "log_food",
        "error",
        {
          ...preflightData,
          input: safeInput(input),
          browserOpened: true,
          writeAttempted: false,
          dateStatus: initialDateStatus,
          verification: beforeVerification,
          retry: retryGuidanceForFoodLog("error"),
        },
        initialDateStatus.warning ?? "Could not apply the requested diary date. No write was attempted.",
      );
    }
    if (!beforeSnapshot?.stable || !beforeDiary || !FOOD_LOG_MEALS.every((meal) => beforeDiary.mealSections.includes(meal))) {
      return this.result(
        "log_food",
        "needs_manual_step",
        {
          ...preflightData,
          input: safeInput(input),
          browserOpened: true,
          writeAttempted: false,
          dateStatus: initialDateStatus,
          diarySnapshot: beforeSnapshot,
          verification: beforeVerification,
          retry: "Retry only after a read-only list_food_entries call can prove a stable diary on the exact requested date.",
        },
        "Cronometer's exact diary date and row structure did not remain stable long enough to establish a safe pre-write baseline. No write was attempted.",
      );
    }

    const foodSearch = await this.searchFoodForLog(page, normalized, requested, input, initialDateStatus);
    const { preview, dateStatus, queryUsed } = foodSearch;
    timer.mark("search");
    if (!dateStatus.selected) {
      return this.result(
        "log_food",
        "error",
        {
          ...preflightData,
          input: safeInput(input),
          browserOpened: true,
          writeAttempted: false,
          dateStatus,
          queryUsed,
          retry: retryGuidanceForFoodLog("error"),
        },
        dateStatus.warning ?? "Could not apply the requested diary date. No write was attempted.",
      );
    }

    if (preview.length === 0) {
      return this.result("log_food", "not_written_not_found", {
        ...preflightData,
        input: safeInput(input),
        dateStatus,
        preview,
        browserOpened: true,
        writeAttempted: false,
        queryUsed,
        retry: retryGuidanceForFoodLog("not_written_not_found"),
      }, "No matching Cronometer food result was found.");
    }

    const selection = chooseFoodLogResult({ ...requested, query: queryUsed }, preview);
    const shouldWrite =
      this.config.writeEnabled &&
      input.dryRun !== true &&
      input.confirmed !== false &&
      (!this.config.requireFoodConfirmation || input.confirmed === true);

    if (!shouldWrite) {
      const reason = writeGateReasonForFoodLog(input, this.config.writeEnabled, this.config.requireFoodConfirmation);
      return this.result("log_food", "dry_run", {
        ...preflightData,
        input: safeInput(input),
        dateStatus,
        preview,
        selection,
        browserOpened: true,
        writeAttempted: false,
        queryUsed,
        reason,
        nextStep: selection.result
          ? "Review the selectedName/selectedSource, then call again without dryRun=true to write the explicit food log."
          : selection.nextStep,
      }, selection.result ? undefined : selection.warning);
    }

    if (!selection.result) {
      const missingFood = selection.missingRequestedFood === true;
      return this.result(
        "log_food",
        missingFood ? "not_written_not_found" : "not_written_ambiguous",
        {
          ...preflightData,
          input: safeInput(input),
          dateStatus,
          preview,
          selection,
          browserOpened: true,
          writeAttempted: false,
          queryUsed,
          timingsMs: timer.finish("not_written"),
          retry: missingFood ? selection.nextStep : retryGuidanceForFoodLog("not_written_ambiguous"),
          nextStep: selection.nextStep,
        },
        selection.warning,
      );
    }

    const selectedName = selection.result.name;
    const selectedSource = selection.result.source;
    const verifiedLog = {
      ...normalized,
      selectedName,
      selectedSource,
    };
    const beforeSelectedMatch = beforeDiary?.mealSections.length
      ? matchFoodLogInDiaryEntries(beforeDiary.entries, verifiedLog)
      : undefined;
    const clicked = await clickFoodSearchResult(page, selectedName, selectedSource);
    if (!clicked) {
      return this.result(
        "log_food",
        "not_written_ambiguous",
        {
          ...preflightData,
          input: safeInput(input),
          selectedName,
          selectedSource,
          preview,
          selection,
          browserOpened: true,
          writeAttempted: false,
          queryUsed,
          retry: retryGuidanceForFoodLog("not_written_ambiguous"),
        },
        "Found food candidates but could not select one with stable UI selectors.",
      );
    }

    const editor = await waitForUniqueFoodEditor(page, 5000);
    timer.mark("select");
    if (!editor) {
      return this.result(
        "log_food",
        "needs_manual_step",
        {
          ...preflightData,
          input: safeInput(input),
          selectedName,
          selectedSource,
          selection,
          browserOpened: true,
          writeAttempted: false,
          queryUsed,
          foodEditorDiagnostics: await foodEditorDiagnostics(page),
          retry: retryGuidanceForFoodLog("needs_manual_step"),
        },
        "Could not identify exactly one semantic food editor after selecting the food. No food was written.",
      );
    }

    // Gram writes are compared with the actual outgoing request before it is
    // sent. Other units are only visible in the editor, so they keep the delayed
    // rereads that guard against the editor reverting a value.
    const gramsRequested = normalized.unit === "g" ? normalized.amount : undefined;
    const outgoingWriteChecked = Boolean(opened.day && gramsRequested !== undefined && !normalized.timestamp);
    const amountSettleMs = outgoingWriteChecked ? 50 : 350;
    const identityReadback = await waitForFoodEditorSettled(page, editor, selectedName, selectedSource, 1000)
      ?? await readFoodEditorIdentity(editor, selectedName, selectedSource);
    if (!identityReadback.matches) {
      return this.result(
        "log_food",
        "needs_manual_step",
        {
          ...preflightData,
          input: safeInput(input),
          selectedName,
          selectedSource,
          selection,
          identityReadback,
          browserOpened: true,
          writeAttempted: false,
          queryUsed,
          retry: retryGuidanceForFoodLog("needs_manual_step"),
        },
        identityReadback.warning ?? "The selected food identity could not be verified. No food was written.",
      );
    }
    const timeFill = await fillFoodTime(page, editor, normalized.timestamp);
    if (!timeFill.filled) {
      return this.result(
        "log_food",
        "needs_manual_step",
        {
          ...preflightData,
          input: safeInput(input),
          selectedName,
          selectedSource,
          selection,
          timeFill,
          browserOpened: true,
          writeAttempted: false,
          queryUsed,
          retry: retryGuidanceForFoodLog("needs_manual_step"),
        },
        timeFill.warning ?? `Could not verify requested food time ${normalized.timestamp}. No food was written.`,
      );
    }
    let convertedFoodAmount = await convertFoodLogGramAmountForCurrentServingUnit(
      page,
      editor,
      normalized.amount,
      normalized.unit,
      selectedName,
      amountSettleMs,
    );
    let unitFill = convertedFoodAmount?.converted === true
      ? convertedFoodLogUnitFill(normalized.unit, convertedFoodAmount.currentUnitText ?? "")
      : await fillFoodUnit(page, editor, normalized.unit);
    convertedFoodAmount = unitFill.filled === false
      ? await convertFoodLogGramAmountForCurrentServingUnit(page, editor, normalized.amount, normalized.unit, selectedName, amountSettleMs)
      : convertedFoodAmount;
    if (unitFill.filled === false && convertedFoodAmount?.converted === true) {
      unitFill = convertedFoodLogUnitFill(normalized.unit, convertedFoodAmount.currentUnitText ?? "");
    }
    if (!unitFill.filled) {
      return this.result(
        "log_food",
        "needs_manual_step",
        {
          ...preflightData,
          input: safeInput(input),
          selectedName,
          selectedSource,
          selection,
          unitFill,
          convertedFoodAmount,
          browserOpened: true,
          writeAttempted: false,
          queryUsed,
          retry: retryGuidanceForFoodLog("needs_manual_step"),
        },
        unitFill.warning ?? `Could not select requested unit ${normalized.unit}. No food was written.`,
      );
    }
    const amountFill = convertedFoodAmount?.converted === true && convertedFoodAmount.amount
      ? convertedFoodAmount.amount
      : await fillFoodAmount(page, editor, normalized.amount, selectedName, amountSettleMs);
    if (!amountFill.filled) {
      return this.result(
        "log_food",
        "needs_manual_step",
        {
          ...preflightData,
          input: safeInput(input),
          selectedName,
          selectedSource,
          selection,
          unitFill,
          amountFill,
          convertedFoodAmount,
          browserOpened: true,
          writeAttempted: false,
          queryUsed,
          retry: retryGuidanceForFoodLog("needs_manual_step"),
        },
        amountFill.warning ?? `Could not fill requested amount ${normalized.amount}. No food was written.`,
      );
    }
    const mealSelection = await chooseMeal(page, editor, normalized.meal);
    if (!mealSelection.selected) {
      return this.result(
        "log_food",
        "needs_manual_step",
        {
          ...preflightData,
          input: safeInput(input),
          selectedName,
          selectedSource,
          selection,
          timeFill,
          unitFill,
          amountFill,
          mealSelection,
          browserOpened: true,
          writeAttempted: false,
          queryUsed,
          retry: retryGuidanceForFoodLog("needs_manual_step"),
        },
        mealSelection.warning ?? `Could not verify the requested ${normalized.meal} meal before Save. No food was written.`,
      );
    }

    const mealReadback = await readFoodEditorMeal(editor, normalized.meal);
    if (!mealReadback.matches) {
      return this.result(
        "log_food",
        "needs_manual_step",
        {
          ...preflightData,
          input: safeInput(input),
          selectedName,
          selectedSource,
          selection,
          timeFill,
          unitFill,
          amountFill,
          mealSelection,
          mealReadback,
          browserOpened: true,
          writeAttempted: false,
          queryUsed,
          retry: retryGuidanceForFoodLog("needs_manual_step"),
        },
        `The editor meal readback immediately before commit was ${mealReadback.currentMeal || "unreadable"}, not ${normalized.meal}. No food was written.`,
      );
    }

    const expectedCount = expectedExistingMatchCount(input);
    const baselineMatchCount = beforeSelectedMatch?.count;
    if (expectedCount !== undefined && baselineMatchCount !== expectedCount) {
      return this.result("log_food", "needs_manual_step", {
        ...preflightData,
        input: safeInput(input),
        selectedName,
        selectedSource,
        browserOpened: true,
        writeAttempted: false,
        expectedExistingMatchCount: expectedCount,
        actualExistingMatchCount: baselineMatchCount,
        nextStep: "Refresh the diary and provide expectedExistingMatchCount only when it matches the current exact row count.",
      }, "The current diary baseline does not match expectedExistingMatchCount. No food was written.");
    }

    await page.waitForTimeout(outgoingWriteChecked ? 100 : 600);
    const commitEditor = await waitForUniqueFoodEditor(page, 2500);
    const commitMealReadback = commitEditor
      ? await readFoodEditorMeal(commitEditor, normalized.meal)
      : { matches: false, currentMeal: "", editorMealControlCount: 0 };
    const expectedEditorAmount = convertedFoodAmount?.converted === true
      ? convertedFoodAmount.convertedAmount
      : normalized.amount;
    const commitAmountReadback = commitEditor
      ? await readFoodEditorAmount(commitEditor, expectedEditorAmount)
      : { matches: false, actualValue: "", expectedAmount: expectedEditorAmount };
    const commitUnitReadback = commitEditor
      ? await readFoodEditorUnit(
          commitEditor,
          normalized.unit,
          convertedFoodAmount?.converted === true ? unitFill.currentUnitText : undefined,
        )
      : { matches: false, currentUnitText: "", expectedUnit: normalized.unit };
    const commitTimeReadback = commitEditor
      ? await readFoodEditorTime(commitEditor, normalized.timestamp)
      : { matches: false, timestamp: normalized.timestamp };
    const commitIdentityReadback = commitEditor
      ? await readFoodEditorIdentity(commitEditor, selectedName, selectedSource)
      : { matches: false, expectedName: selectedName, expectedSource: selectedSource };
    const commitDisplayedDateLabel = await readDiaryDateLabel(page);
    const commitDateMatches = diaryDateLabelMatches(
      commitDisplayedDateLabel,
      normalized.date,
      todayIso(this.config.timeZone),
    );
    if (
      !commitEditor
      || !commitDateMatches
      || !commitIdentityReadback.matches
      || !commitMealReadback.matches
      || !commitAmountReadback.matches
      || !commitUnitReadback.matches
      || !commitTimeReadback.matches
    ) {
      return this.result(
        "log_food",
        "needs_manual_step",
        {
          ...preflightData,
          input: safeInput(input),
          selectedName,
          selectedSource,
          browserOpened: true,
          writeAttempted: false,
          identityReadback,
          commitIdentityReadback,
          commitMealReadback,
          commitAmountReadback,
          commitUnitReadback,
          commitTimeReadback,
          commitDisplayedDateLabel,
          commitDateMatches,
          retry: retryGuidanceForFoodLog("needs_manual_step"),
        },
        "The food editor did not retain the exact selected food, date, meal, amount, unit, and optional timestamp through a delayed final read immediately before commit. No food was written.",
      );
    }

    timer.mark("editor");
    const day = opened.day;
    const commitWatch = day
      ? await watchCommit(page, {
          date: normalized.date,
          meal: normalized.meal,
          userId: day.userId,
          grams: gramsRequested,
        })
      : undefined;
    const persisted = await commitAndVerifyPersistedFoodLog({
      page,
      commitWatch,
      readServerDay: day && !normalized.timestamp
        ? async (added) => {
            const after = await this.readDiaryDayFromServer(page, normalized.date);
            return after && dayGainedExactly(day, after.day, added) ? after : undefined;
          }
        : undefined,
      mark: timer.mark,
      editor: commitEditor,
      normalized: verifiedLog,
      beforeMatchCount: beforeSelectedMatch?.count,
      timeZone: this.config.timeZone,
      navigationTimeoutMs: this.config.navigationTimeoutMs,
      // commitAndVerifyPersistedFoodLog already forced a full document reload.
      // Re-opening #diary here caused a second navigation and another fixed
      // settle delay. Wait for that fresh document, then select/verify its date
      // directly so persistence evidence stays server-backed without duplicate
      // network work.
      selectDiaryDate: async () => {
        await dismissCronometerMarketingOverlays(page);
        await this.waitForDiaryText(page);
        await this.ensureConfiguredAccount(page, "#diary");
        return this.selectDiaryDate(page, normalized.date);
      },
    }).finally(() => commitWatch?.stop());
    if (!persisted.saved && persisted.blockedReason) {
      // The page still holds the refused edit. Retire it so it cannot be resent.
      if (!this.config.remoteWsEndpoint && this.config.reuseLocalBrowser) await this.closeCachedLocalSession();
      return this.result("log_food", "needs_manual_step", {
        ...preflightData,
        input: safeInput(input),
        selectedName,
        selectedSource,
        browserOpened: true,
        writeAttempted: false,
        blockedReason: persisted.blockedReason,
        retry: retryGuidanceForFoodLog("needs_manual_step"),
      }, `Cronometer was about to save ${persisted.blockedReason}. The request was stopped before it was sent, so no food was written.`);
    }
    if (!persisted.saved) {
      return this.result(
        "log_food",
        "needs_manual_step",
        {
          ...preflightData,
          input: safeInput(input),
          selectedName,
          selectedSource,
          browserOpened: true,
          writeAttempted: false,
          queryUsed,
          timeFill,
          identityReadback,
          mealSelection,
          mealReadback,
          commitMealReadback,
          commitAmountReadback,
          commitUnitReadback,
          commitTimeReadback,
          commitIdentityReadback,
          commitDisplayedDateLabel,
          commitDateMatches,
          retry: retryGuidanceForFoodLog("needs_manual_step"),
        },
        "Selected the food but could not find a stable add/save button. Nothing was intentionally saved.",
      );
    }
    const {
      persistedDateStatus,
      persistedSnapshot,
      persistenceWarning,
      verification,
      countDelta,
      persistedStructureVerified,
      timestampPersistenceVerified,
      countVerified,
    } = persisted;
    const status = countVerified ? "written" : "possibly_written_verify_failed";
    return this.result("log_food", status, {
      ...preflightData,
      logged: { ...safeInput(input), selectedName, selectedSource },
      dateStatus: persistedDateStatus ?? dateStatus,
      preCommitDateStatus: dateStatus,
      persistedStructureVerified,
      verificationMethod: persisted.verificationMethod,
      timingsMs: timer.finish(status),
      persistedSnapshot,
      mealNutrition: countVerified ? persistedSnapshot?.diary.mealNutrition?.find((meal) => meal.meal === normalized.meal) : undefined,
      selection,
      unitFill,
      amountFill,
      timeFill,
      identityReadback,
      mealSelection,
      mealReadback,
      commitMealReadback,
      commitAmountReadback,
      commitUnitReadback,
      commitTimeReadback,
      commitIdentityReadback,
      commitDisplayedDateLabel,
      commitDateMatches,
      timestampPersistenceVerified,
      convertedFoodAmount,
      browserOpened: true,
      writeAttempted: true,
      queryUsed,
      verification,
      countDelta,
      retry: retryGuidanceForFoodLog(status),
      visibleText: countVerified ? undefined : compactText(await this.visibleText(page).catch(() => ""), 6000),
    }, countVerified
      ? undefined
      : persistenceWarning
        ?? (normalized.timestamp && !timestampPersistenceVerified
          ? "The food row persisted, but Cronometer's diary table does not expose the saved timestamp for server-backed verification. The operation is indeterminate rather than claiming success."
          : undefined)
        ?? countDelta?.reason
        ?? "Food may have been written, but a fresh, stable, exact-date diary reload could not prove exactly one persisted new entry. Do not blindly retry.");
  }

  async deleteDiaryFoodEntry(input: DiaryFoodDeleteInput & { confirmed?: boolean }) {
    const target = normalizeDiaryFoodDeleteInput(input, this.config.timeZone);
    const confirmedDelete = input.dryRun === false && input.confirmed === true;
    if (confirmedDelete) {
      const callerIdempotencyKey = input.idempotencyKey?.trim() || undefined;
      const semanticPayload = canonicalDiaryFoodDeletePayload(target);
      const backgroundKey = callerIdempotencyKey
        ? backgroundBrowserJobKey("delete_diary_food_entry", { idempotencyKey: callerIdempotencyKey })
        : backgroundBrowserJobKey("delete_diary_food_entry", semanticPayload);
      const accepted = this.startBackgroundBrowserJob(
        "delete_diary_food_entry",
        backgroundKey,
        safeInput(input),
        () => this.runDeleteDiaryFoodEntry(input),
        {
          callerIdempotencyKey,
          semanticPayload,
          expectedExistingMatchCount: expectedExistingMatchCount(input),
        },
      );
      return this.waitForAcceptedBackgroundJob(
        "delete_diary_food_entry",
        accepted,
        input.waitForCompletionSeconds ?? DEFAULT_CUSTOM_WRITE_WAIT_SECONDS,
      );
    }
    return this.runDeleteDiaryFoodEntry(input);
  }

  private async runDeleteDiaryFoodEntry(input: DiaryFoodDeleteInput & { confirmed?: boolean }) {
    const target = normalizeDiaryFoodDeleteInput(input, this.config.timeZone);
    if (!target.name) {
      return this.result("delete_diary_food_entry", "error", {
        input: safeInput(input),
        browserOpened: false,
        writeAttempted: false,
      }, "Missing diary food name.");
    }
    if (target.validationIssues.length > 0) {
      return this.result("delete_diary_food_entry", "needs_manual_step", {
        input: safeInput(input),
        target: safeInput(target),
        browserOpened: false,
        writeAttempted: false,
      }, `${target.validationIssues.join(" ")} No browser action occurred.`);
    }

    return this.withPage("delete_diary_food_entry", async (page) => {
      // Always discard the current SPA state before a destructive diary
      // operation. In particular, a row selected by an earlier failed delete
      // must not remain part of Cronometer's "selected entries" set.
      const dateStatus = await this.openDiaryForWrite(page, target.date);
      if (!dateStatus.selected) {
        return this.result(
          "delete_diary_food_entry",
          "error",
          {
            input: safeInput(input),
            dateStatus,
            preview: { target: safeInput(target), matchCount: 0, matches: [] },
            browserOpened: true,
            writeAttempted: false,
          },
          dateStatus.warning ?? "Could not apply the requested diary date. No delete was attempted.",
        );
      }

      let currentSelectionReset = await clearDiaryEntrySelections(page);
      if (!currentSelectionReset.cleared) {
        return this.result("delete_diary_food_entry", "needs_manual_step", {
          input: safeInput(input),
          dateStatus,
          selectionReset: currentSelectionReset,
          browserOpened: true,
          writeAttempted: false,
        }, "A fresh diary reload still contained selected diary rows that could not be safely cleared. No delete was attempted.");
      }

      const beforeSnapshot = await waitForStableDiaryFoodEntries(
        page,
        target.date,
        todayIso(this.config.timeZone),
        12000,
        1500,
      );
      if (!beforeSnapshot.stable) {
        return this.result("delete_diary_food_entry", "needs_manual_step", {
          input: safeInput(input),
          dateStatus,
          beforeSnapshot,
          browserOpened: true,
          writeAttempted: false,
        }, "The exact requested diary date and rows did not remain stable long enough to preview a safe deletion. No delete was attempted.");
      }
      const targetFoodLog = diaryDeleteTargetAsFoodLog(target);
      const structuredMatches = matchFoodLogInDiaryEntries(beforeSnapshot.diary.entries, targetFoodLog).matches;
      const matches = structuredMatches.map((entry) => ({ entryText: JSON.stringify(entry) }));
      const preview = {
        target: safeInput(target),
        matchCount: matches.length,
        matches: matches.map((match) => ({ entryText: compactText(match.entryText, 500) })),
      };

      const expectedMatchCount = expectedExistingMatchCount(input);
      if (expectedMatchCount !== undefined && matches.length !== expectedMatchCount) {
        return this.result("delete_diary_food_entry", "needs_manual_step", {
          input: safeInput(input),
          dateStatus,
          preview,
          expectedExistingMatchCount: expectedMatchCount,
          actualExistingMatchCount: matches.length,
          browserOpened: true,
          writeAttempted: false,
          nextAction: "inspect_diary",
        }, `The fresh diary baseline has ${matches.length} exact matches, not expectedExistingMatchCount ${expectedMatchCount}. No delete command was sent.`);
      }

      if (matches.length === 0) {
        return this.result("delete_diary_food_entry", "ok", {
          input: safeInput(input),
          dateStatus,
          preview,
          deleted: false,
          alreadyAbsent: true,
          browserOpened: true,
          writeAttempted: false,
        });
      }

      if (input.dryRun !== false || !input.confirmed) {
        return this.result("delete_diary_food_entry", "dry_run", {
          input: safeInput(input),
          dateStatus,
          preview,
          browserOpened: true,
          writeAttempted: false,
          nextStep: "Review the exact match, then call delete_diary_food_entry with dryRun=false, confirmed=true, and confirmName equal to the diary food name.",
        });
      }

      if (input.confirmName?.trim() !== target.name) {
        return this.result("delete_diary_food_entry", "needs_manual_step", {
          input: safeInput(input),
          dateStatus,
          preview,
          browserOpened: true,
          writeAttempted: false,
          nextStep: `Set confirmName exactly to ${target.name}.`,
        }, "Diary food delete requires confirmName to match the target food name exactly.");
      }

      if (matches.length > 1 && input.deleteCount === undefined) {
        return this.result("delete_diary_food_entry", "needs_manual_step", {
          input: safeInput(input),
          dateStatus,
          preview,
          browserOpened: true,
          writeAttempted: false,
          nextStep: "Preview the exact match count, then pass an explicit deleteCount to remove only that many indistinguishable rows.",
        }, "Multiple matching diary entries were found. No delete was attempted without an explicit deleteCount.");
      }
      if (target.deleteCount > matches.length) {
        return this.result("delete_diary_food_entry", "needs_manual_step", {
          input: safeInput(input),
          dateStatus,
          preview,
          browserOpened: true,
          writeAttempted: false,
        }, `deleteCount ${target.deleteCount} exceeds the ${matches.length} matching rows. No delete was attempted.`);
      }

      let currentMatches = matches;
      let currentSnapshot = beforeSnapshot;
      const deletions = [];
      for (let index = 0; index < target.deleteCount; index += 1) {
        const beforeCount = currentMatches.length;
        const beforeTotalCount = currentSnapshot.diary.entries.length;
        const clicked = await clickDiaryFoodEntryRow(page, target);
        if (!clicked.clicked) {
          return this.result("delete_diary_food_entry", "needs_manual_step", {
            input: safeInput(input), dateStatus, preview, deletions, click: clicked,
            browserOpened: true, writeAttempted: deletions.length > 0,
          }, clicked.warning ?? "Could not select a matching diary row with stable UI selectors.");
        }

        const selectionProof = await proveTargetedDiaryEntrySelection(page, dateStatus, clicked);
        const selectedAfterClick = selectionProof.selectedAfterClick;
        if (!selectionProof.verified || !selectionProof.deleteTrigger?.triggered) {
          return this.result("delete_diary_food_entry", "needs_manual_step", {
            input: safeInput(input), dateStatus, preview, deletions, click: clicked,
            selectionReset: currentSelectionReset, selectedAfterClick, selectionProof,
            browserOpened: true, writeAttempted: deletions.length > 0,
          }, selectionProof.warning ?? "Cronometer did not acknowledge the exact target-row selection with its delete confirmation. No delete was confirmed.");
        }

        const deleteTrigger = selectionProof.deleteTrigger;
        const confirmation = await confirmSelectedDiaryEntryDelete(page);
        if (!confirmation.confirmed) {
          return this.result("delete_diary_food_entry", deletions.length > 0 ? "possibly_written_verify_failed" : "needs_manual_step", {
            input: safeInput(input), dateStatus, preview, deletions, click: clicked,
            deleteTrigger, deleteConfirmation: confirmation,
            browserOpened: true, writeAttempted: deletions.length > 0,
          }, confirmation.warning ?? "Cronometer did not show the expected selected-entry delete confirmation.");
        }

        await page.waitForTimeout(3000);
        let refreshedDateStatus: DiaryDateStatus | undefined;
        let refreshedSelectionReset: Awaited<ReturnType<typeof clearDiaryEntrySelections>> | undefined;
        let afterSnapshot: Awaited<ReturnType<typeof waitForStableDiaryFoodEntries>> | undefined;
        try {
          refreshedDateStatus = await this.openDiaryForWrite(page, target.date);
          if (refreshedDateStatus.selected) {
            refreshedSelectionReset = await clearDiaryEntrySelections(page);
            if (refreshedSelectionReset.cleared) {
              afterSnapshot = await waitForStableDiaryFoodEntries(
                page,
                target.date,
                todayIso(this.config.timeZone),
                15000,
                2000,
              );
            }
          }
        } catch {
          // The indeterminate result below preserves the no-blind-retry rule.
        }
        if (!refreshedDateStatus?.selected || !refreshedSelectionReset?.cleared || !afterSnapshot?.stable) {
          return this.result("delete_diary_food_entry", "possibly_written_verify_failed", {
            input: safeInput(input), dateStatus, refreshedDateStatus, preview, deletions,
            click: clicked, deleteTrigger, deleteConfirmation: confirmation,
            selectionReset: refreshedSelectionReset, afterSnapshot,
            deletedCount: index,
            browserOpened: true, writeAttempted: true,
          }, "A delete was attempted, but a fresh, selection-free, stable reload of the exact requested date could not verify its persisted effect. Stopped before deleting anything else.");
        }
        const deletionEffect = verifyDiaryFoodDeletionEffect(
          currentSnapshot.diary.entries,
          afterSnapshot.diary.entries,
          targetFoodLog,
        );
        currentMatches = deletionEffect.afterMatches
          .map((entry) => ({ entryText: JSON.stringify(entry) }));
        deletions.push({
          index,
          beforeCount,
          beforeTotalCount,
          afterCount: currentMatches.length,
          afterTotalCount: afterSnapshot.diary.entries.length,
          clicked,
          deleteTrigger,
          deleteConfirmation: confirmation,
          refreshedDateStatus,
          selectionReset: currentSelectionReset,
          selectedAfterClick,
          selectionProof,
          refreshedSelectionReset,
          targetCountDelta: deletionEffect.targetCountDelta,
          totalCountDelta: deletionEffect.totalCountDelta,
        });
        if (!deletionEffect.verified) {
          return this.result("delete_diary_food_entry", "possibly_written_verify_failed", {
            input: safeInput(input), dateStatus, preview, deletions,
            deletedCount: index,
            remainingMatchCount: currentMatches.length,
            browserOpened: true, writeAttempted: true,
          }, "A delete was attempted, but read-back did not prove both that exactly one matching row disappeared and that the diary's total structured row count decreased by exactly one. Stopped before deleting anything else.");
        }
        currentSnapshot = afterSnapshot;
        currentSelectionReset = refreshedSelectionReset;
      }

      return this.result("delete_diary_food_entry", "ok", {
        input: safeInput(input),
        dateStatus,
        preview,
        deletions,
        deleted: true,
        deletedCount: target.deleteCount,
        remainingMatchCount: currentMatches.length,
        browserOpened: true,
        writeAttempted: true,
      });
    });
  }

  private async searchFoodForLog(
    page: Page,
    normalized: NormalizedFoodLog,
    requested: FoodLogInput,
    original: FoodLogInput,
    provenDateStatus: DiaryDateStatus,
  ) {
    let lastOutcome: FoodSearchOutcome | undefined;
    let lastQuery = normalized.searchQueries[0] ?? normalized.query;
    for (const query of normalized.searchQueries) {
      lastQuery = query;
      const outcome = await this.searchFoodUi(page, query, 15, normalized.date, {
        searchScope: original.searchScope,
        selectedName: original.selectedName,
        selectedSource: original.selectedSource,
        provenDateStatus,
      });
      lastOutcome = outcome;
      if (outcome.results.length > 0 || !outcome.dateStatus.selected) {
        return { preview: outcome.results, dateStatus: outcome.dateStatus, queryUsed: query };
      }
    }
    const fallbackDateStatus = lastOutcome?.dateStatus ?? provenDateStatus;
    return { preview: lastOutcome?.results ?? [], dateStatus: fallbackDateStatus, queryUsed: lastQuery };
  }

  async logExercise(input: ExerciseLogInput & { confirmed?: boolean }) {
    return this.writeViaQuickAdd("log_exercise", "EXERCISE", input);
  }

  async logBiometric(input: BiometricLogInput & { confirmed?: boolean }) {
    return this.writeViaQuickAdd("log_biometric", "BIOMETRIC", input);
  }

  async logNote(input: NoteLogInput & { confirmed?: boolean }) {
    return this.writeViaQuickAdd("log_note", "NOTE", input);
  }

  async listCustomFoods(input: CustomFoodListInput = {}) {
    return this.withPage("list_custom_foods", async (page) => {
      const detailDeadline = Date.now() + CUSTOM_FOOD_LIST_DETAIL_BUDGET_MS;
      await this.openApp(page, "#custom-foods");
      const rawText = await waitForCustomItemListText(page, "Custom Foods", this.config.navigationTimeoutMs);
      const names = parseCustomItemListNames(rawText, "Custom Foods");
      const filteredNames = filterCustomItemNames(names, input.query);
      const includeDetails = input.includeDetails !== false;
      const maxDetails = Math.max(0, Math.min(input.maxDetails ?? 10, 25));
      const offset = input.detailsOffset ?? 0;
      const { details, nextIndex } = includeDetails
        ? await readCustomFoodDetails(page, filteredNames, { offset, maxDetails, deadline: detailDeadline })
        : { details: [], nextIndex: filteredNames.length };
      return this.result("list_custom_foods", "ok", {
        query: input.query,
        count: filteredNames.length,
        names: filteredNames,
        foods: details,
        nextDetailsOffset: nextIndex < filteredNames.length ? nextIndex : undefined,
        duplicateGroups: duplicateGroups(details.length ? details.map((food) => food.name) : filteredNames),
      });
    });
  }

  async findDuplicateCustomFoods(input: CustomFoodDuplicateInput) {
    return this.withPage("find_duplicate_custom_foods", async (page) => {
      await this.openApp(page, "#custom-foods");
      const rawText = await waitForCustomItemListText(page, "Custom Foods", this.config.navigationTimeoutMs);
      const names = filterCustomItemNames(parseCustomItemListNames(rawText, "Custom Foods"), input.name);
      const maxDetails = Math.max(1, Math.min(input.maxDetails ?? 15, 30));
      const matches = await customFoodDetailsForNames(page, names, maxDetails);
      return this.result("find_duplicate_custom_foods", "ok", {
        query: input.name,
        matchCount: matches.length,
        matches,
        duplicateGroups: duplicateGroups(matches.map((food) => food.name)),
      });
    });
  }

  async createCustomFood(input: CustomFoodInput & { confirmed?: boolean }) {
    const confirmedWrite = shouldRunConfirmedWrite(input, this.config.writeEnabled);
    const preview = customFoodCreatePreview(input);
    if (confirmedWrite && !preview.valid) {
      return this.result("create_custom_food", "needs_manual_step", {
        input: safeInput(input),
        preview,
        browserOpened: false,
        writeAttempted: false,
        nextStep: "Correct the invalid serving size, barcode, or nutrient values, then retry with confirmed=true.",
      }, preview.issues.join(" "));
    }
    const normalizedInput = preview.barcode.normalized
      ? { ...input, barcode: preview.barcode.normalized }
      : input;
    if (confirmedWrite) {
      const backgroundKey = backgroundBrowserJobKey("create_custom_food", {
        name: normalizedInput.name,
        servingSize: normalizedInput.servingSize,
        portions: normalizedInput.portions,
        nutrients: normalizedInput.nutrients,
        barcode: normalizedInput.barcode,
        duplicatePolicy: normalizedInput.duplicatePolicy ?? "update_existing",
      });
      const accepted = this.startBackgroundBrowserJob(
        "create_custom_food",
        backgroundKey,
        safeInput(normalizedInput),
        () => this.runCreateCustomFood(normalizedInput),
      );
      return this.waitForAcceptedBackgroundJob(
        "create_custom_food",
        accepted,
        normalizedInput.waitForCompletionSeconds ?? DEFAULT_CUSTOM_WRITE_WAIT_SECONDS,
      );
    }
    return this.runCreateCustomFood(normalizedInput);
  }

  private async runCreateCustomFood(input: CustomFoodInput & { confirmed?: boolean }) {
    const startedAt = Date.now();
    const trace: CustomFoodTraceEntry[] = [];
    const traceStep = (step: string, details?: Record<string, unknown>) => logCustomFoodStep(input.name, startedAt, step, details, trace);
    const confirmedWrite = shouldRunConfirmedWrite(input, this.config.writeEnabled);
    const duplicatePolicy = input.duplicatePolicy ?? "update_existing";
    if (!confirmedWrite) {
      return this.result("create_custom_food", "dry_run", {
        input: safeInput(input),
        duplicatePolicy,
        preview: customFoodCreatePreview(input),
        reason: writeGateReason(input, this.config.writeEnabled),
        nextStep: this.config.writeEnabled
          ? "Call again with confirmed=true. duplicatePolicy defaults to update_existing for exactly one same-named food, fails on multiple matches, and creates only when no match exists."
          : "Set CRONOMETER_ENABLE_WRITES=true to allow Cronometer custom food writes.",
      });
    }

    return this.withPage("create_custom_food", (page) =>
      this.createCustomFoodOnPage(page, input, duplicatePolicy, trace, traceStep)
    );
  }

  private async createCustomFoodOnPage(
    page: Page,
    input: CustomFoodInput & { confirmed?: boolean },
    duplicatePolicy: NonNullable<CustomFoodInput["duplicatePolicy"]>,
    trace: CustomFoodTraceEntry[],
    traceStep: (step: string, details?: Record<string, unknown>) => void,
  ): Promise<ProviderResult> {
    traceStep("open_custom_foods:start");
    await this.openApp(page, "#custom-foods");
    traceStep("open_custom_foods:done", { url: page.url() });
    const existing = duplicatePolicy === "create_new"
      ? { names: [], targets: [] as CustomFoodDetail[] }
      : await resolveCustomFoodTargets(page, { name: input.name }, {
          maxDetails: 12,
          timeoutMs: this.config.navigationTimeoutMs,
          lightweightExactName: true,
        });
    traceStep(duplicatePolicy === "create_new" ? "duplicates_skipped" : "duplicates_resolved", {
      existingCount: existing.targets.length,
      visibleNameCount: existing.names.length,
      duplicatePolicy,
    });
    if (existing.targets.length > 0 && duplicatePolicy === "fail") {
      return this.result("create_custom_food", "needs_manual_step", {
        input: safeInput(input),
        duplicatePolicy,
        existingFoods: existing.targets,
        duplicateGroups: duplicateGroups(existing.targets.map((food) => food.name)),
        trace,
        nextStep: "Use update_custom_food with foodId/name to edit an existing food, or call create_custom_food with duplicatePolicy=create_new if a duplicate is intentional.",
      }, "A custom food with this name already exists. Refusing to create a duplicate by default.");
    }

    const shouldUpdateExisting = existing.targets.length === 1 && duplicatePolicy === "update_existing";
    if (existing.targets.length > 1 && duplicatePolicy === "update_existing") {
      return this.result("create_custom_food", "needs_manual_step", {
        input: safeInput(input),
        duplicatePolicy,
        existingFoods: existing.targets,
        trace,
        nextStep: "More than one matching custom food exists. Call update_custom_food with a specific foodId.",
      }, "Cannot update existing because multiple matching custom foods were found.");
    }

    const openedExisting = shouldUpdateExisting ? await openCustomFoodTarget(page, existing.targets[0]) : false;
    const openedCreateForm = openedExisting || await clickByText(page, /^CREATE FOOD$/i);
    traceStep("editor_opened", { openedExisting, openedCreateForm });
    if (!openedCreateForm) {
      const visibleText = compactText(await this.visibleText(page), 10000);
      return this.result("create_custom_food", "needs_manual_step", { input: safeInput(input), trace, visibleText }, "Could not find an existing custom food or CREATE FOOD.");
    }

    await page.waitForTimeout(1200);
    const nameFilled = await fillCustomFoodName(page, input.name);
    const servingPreview = customFoodServingPreview(input);
    const serving = await fillCustomFoodServing(page, servingPreview.servingSize, servingPreview.portions);
    const barcode = input.barcode ? await fillCustomFoodBarcode(page, input.barcode) : undefined;
    traceStep("basics_filled", { nameFilled, servingWarning: serving.warning, barcodeStatus: barcode?.status });
    const nutrients = await fillCustomFoodNutrients(page, input.nutrients ?? {});
    traceStep("nutrients_filled", summarizeFillResults(nutrients));

    const formIssues = [
      ...(!nameFilled ? ["Could not verify the custom food name field."] : []),
      ...(serving.warning ? [serving.warning] : []),
      ...(barcode && !["ok", "already_present"].includes(barcode.status) ? [barcode.warning ?? "Could not verify the barcode field."] : []),
      ...nutrients
        .filter((entry) => entry.status !== "ok")
        .map((entry) => entry.warning ?? `Could not find the ${entry.label} nutrient row.`),
    ];
    if (formIssues.length > 0) {
      await clickByText(page, /^REVERT CHANGES$/i).catch(() => false);
      return this.result("create_custom_food", "needs_manual_step", {
        input: safeInput(input),
        nameFilled,
        serving,
        barcode,
        nutrients,
        trace,
        writeAttempted: false,
        formIssues,
      }, `The detailed custom-food editor could not be filled completely, so cronogpt did not save a partial food. ${formIssues.join(" ")}`);
    }

    markPageWriteAttempted(page);
    const saved = await clickByText(page, /^SAVE CHANGES$/i);
    traceStep("save_clicked", { saved });
    if (!saved) {
      return this.result(
        "create_custom_food",
        "needs_manual_step",
        {
          input: safeInput(input),
          nameFilled,
          serving,
          barcode,
          nutrients,
          trace,
          visibleText: compactText(await this.visibleText(page), 12000),
        },
        "Filled the custom food form but could not find Save Changes.",
      );
    }

    await page.waitForTimeout(900);
    const confirmationClicked = await clickOptionalSaveConfirmation(page);
    if (confirmationClicked) await page.waitForTimeout(1300);
    const afterSaveText = compactText(await this.visibleText(page).catch(() => ""), 12000);
    const finalDetail = await extractCustomFoodDetail(page);
    const verification = verifyCustomFoodWrite(finalDetail, input, openedExisting ? existing.targets[0]?.foodId : undefined);
    await page.waitForTimeout(900);
    await this.openApp(page, "#custom-foods");
    const listText = await this.visibleText(page);
    const listed = parseCustomItemListNames(listText, "Custom Foods")
      .some((name) => normalizeCustomFoodName(name) === normalizeCustomFoodName(input.name));
    const verified = listed && verification.verified;
    traceStep("listed_checked", { listed, verified, confirmationClicked, verificationIssues: verification.issues.length });
    return this.result(
      "create_custom_food",
      verified ? "ok" : "possibly_written_verify_failed",
      {
        created: listed,
        updated: openedExisting,
        action: openedExisting ? "updated_existing" : "created_new",
        duplicatePolicy,
        foodName: input.name,
        nameFilled,
        serving,
        barcode,
        nutrients,
        confirmationClicked,
        afterSaveText,
        finalDetail,
        verification,
        trace,
        visibleText: compactText(listText, 12000),
      },
      verified
        ? undefined
        : listed
          ? `Cronometer saved the food, but read-back verification failed: ${verification.issues.join(" ")}`
          : "Clicked Save Changes, but the exact custom food was not found in the Custom Foods list afterward. Check list_custom_foods before retrying to avoid a duplicate.",
    );
  }

  async createAndLogCustomFood(input: CustomFoodAndLogInput & { confirmed?: boolean }) {
    const preview = customFoodCreatePreview(input);
    const confirmedWrite = shouldRunConfirmedWrite(input, this.config.writeEnabled);
    if (confirmedWrite && !preview.valid) {
      return this.result("create_and_log_custom_food", "needs_manual_step", {
        input: safeInput(input),
        preview,
        browserOpened: false,
        writeAttempted: false,
        createCustomFood: { skipped: true, reason: "Custom-food validation failed." },
        logFood: { skipped: true, reason: "No diary log was attempted because custom-food validation failed." },
        nextStep: "Correct the invalid serving size, barcode, or nutrient values, then retry with confirmed=true.",
      }, preview.issues.join(" "));
    }
    const normalizedInput = preview.barcode.normalized
      ? { ...input, barcode: preview.barcode.normalized }
      : input;
    const labelServing = parseServingSize(customFoodServingPreview(normalizedInput).servingSize);
    const requestedServingUnit = normalizeServingUnit(normalizedInput.unit ?? "serving");
    const useLabelServing = !normalizedInput.portion && requestedServingUnit === "serving"
      && labelServing && labelServing.unit !== "serving";
    let logInput: FoodLogInput = {
      idempotencyKey: normalizedInput.idempotencyKey,
      date: normalizedInput.date,
      meal: normalizedInput.meal,
      query: normalizedInput.name,
      selectedName: normalizedInput.name,
      selectedSource: "Custom Food",
      amount: normalizedInput.portion ? undefined : useLabelServing
        ? (normalizedInput.amount ?? 1) * labelServing.amount
        : normalizedInput.amount ?? 1,
      unit: normalizedInput.portion ? undefined : useLabelServing ? labelServing.unit : normalizedInput.unit,
      portion: normalizedInput.portion,
      timestamp: normalizedInput.timestamp,
      matchPolicy: "selected_only",
      searchScope: "custom",
      dryRun: normalizedInput.dryRun,
      confirmed: normalizedInput.confirmed,
    };
    const normalizedLog = normalizeFoodLogInput(logInput, this.config.timeZone);
    if (normalizedLog.validationIssues.length > 0) {
      return this.result("create_and_log_custom_food", "needs_manual_step", {
        input: safeInput(normalizedInput),
        preview,
        logFood: {
          skipped: true,
          normalized: foodLogBrowserPreflightData(normalizedLog).normalized,
          reason: "Diary-log validation failed before any browser action.",
        },
        createCustomFood: { skipped: true, reason: "The custom food was not created because its requested diary destination was invalid." },
        browserOpened: false,
        writeAttempted: false,
      }, normalizedLog.validationIssues.join(" "));
    }
    logInput = normalizedToFoodInput(normalizedLog, logInput);
    const customFoodInput: CustomFoodInput & { confirmed?: boolean } = {
      name: normalizedInput.name,
      servingSize: normalizedInput.servingSize,
      portions: normalizedInput.portions,
      nutrients: normalizedInput.nutrients,
      barcode: normalizedInput.barcode,
      duplicatePolicy: normalizedInput.duplicatePolicy ?? "update_existing",
      dryRun: normalizedInput.dryRun,
      confirmed: normalizedInput.confirmed,
    };

    if (normalizedInput.dryRun === true || !confirmedWrite) {
      const createPreview = await this.createCustomFood({ ...customFoodInput, dryRun: true, confirmed: false });
      const logPreview = await this.logFood({ ...logInput, dryRun: true, confirmed: false });
      return this.result("create_and_log_custom_food", "dry_run", {
        input: safeInput(normalizedInput),
        nutritionSource: normalizedInput.nutritionSource,
        createCustomFood: createPreview,
        logFood: logPreview,
        nextStep: this.config.writeEnabled
          ? "After verifying the researched nutrition facts and serving size, call again with confirmed=true and dryRun=false or omitted."
          : "Set CRONOMETER_ENABLE_WRITES=true to allow Cronometer writes.",
      });
    }

    const backgroundKey = backgroundBrowserJobKey("create_and_log_custom_food", {
      name: normalizedInput.name,
      servingSize: normalizedInput.servingSize,
      portions: normalizedInput.portions,
      nutrients: normalizedInput.nutrients,
      barcode: normalizedInput.barcode,
      duplicatePolicy: customFoodInput.duplicatePolicy,
      logIdempotencyKey: normalizedLog.idempotencyKey,
    });

    const accepted = this.startBackgroundBrowserJob(
      "create_and_log_custom_food",
      backgroundKey,
      safeInput(normalizedInput),
      () => this.runCreateAndLogCustomFood(normalizedInput, logInput, customFoodInput),
      {
        callerIdempotencyKey: normalizedInput.idempotencyKey,
        semanticPayload: {
          name: customFoodInput.name,
          servingSize: customFoodInput.servingSize,
          portions: customFoodInput.portions,
          nutrients: customFoodInput.nutrients,
          barcode: customFoodInput.barcode,
          duplicatePolicy: customFoodInput.duplicatePolicy,
          ...canonicalFoodLogPayload(normalizedLog),
        },
      },
    );
    return this.waitForAcceptedBackgroundJob(
      "create_and_log_custom_food",
      accepted,
      normalizedInput.waitForCompletionSeconds ?? DEFAULT_CUSTOM_WRITE_WAIT_SECONDS,
    );
  }

  private async runCreateAndLogCustomFood(
    input: CustomFoodAndLogInput & { confirmed?: boolean },
    logInput: FoodLogInput,
    customFoodInput: CustomFoodInput & { confirmed?: boolean },
  ): Promise<ProviderResult> {
    const normalizedLog = normalizeFoodLogInput(logInput, this.config.timeZone);
    const logPreflightData = foodLogBrowserPreflightData(normalizedLog);
    const startedAt = Date.now();
    const trace: CustomFoodTraceEntry[] = [];
    const traceStep = (step: string, details?: Record<string, unknown>) => logCustomFoodStep(input.name, startedAt, step, details, trace);
    return this.withPage("create_and_log_custom_food", async (page) => {
      const created = await this.createCustomFoodOnPage(page, customFoodInput, customFoodInput.duplicatePolicy ?? "update_existing", trace, traceStep);
      if (!["ok", "already_exists"].includes(created.status)) {
        return this.result("create_and_log_custom_food", created.status, {
          input: safeInput(input),
          nutritionSource: input.nutritionSource,
          createCustomFood: created,
          logFood: {
            skipped: true,
            reason: "Custom food creation/update did not complete cleanly, so no diary log was attempted.",
          },
          elapsedMs: Date.now() - startedAt,
        }, created.warning ?? "Custom food creation/update did not complete cleanly. No diary log was attempted.", created.source);
      }

      const logged = await this.logFoodOnPage(page, logInput, normalizedLog, logPreflightData);
      const status = logged.status === "written" || logged.status === "already_exists" ? logged.status : logged.status;
      return this.result("create_and_log_custom_food", status, {
        input: safeInput(input),
        nutritionSource: input.nutritionSource,
        createCustomFood: created,
        logFood: logged,
        completed: ["written", "already_exists"].includes(logged.status),
        customFoodName: input.name,
        meal: logInput.meal,
        date: logInput.date,
        elapsedMs: Date.now() - startedAt,
      }, logged.warning, logged.source);
    });
  }

  async updateCustomFood(input: CustomFoodUpdateInput & { confirmed?: boolean }) {
    const confirmedWrite = shouldRunConfirmedWrite(input, this.config.writeEnabled);
    const preview = customFoodUpdatePreview(input);
    if (!preview.valid) {
      return this.result("update_custom_food", "needs_manual_step", {
        input: safeInput(input),
        preview,
        browserOpened: false,
        writeAttempted: false,
      }, preview.issues.join(" "));
    }
    const normalizedInput = preview.barcode.normalized
      ? { ...input, barcode: preview.barcode.normalized }
      : input;
    if (confirmedWrite) {
      const backgroundKey = backgroundBrowserJobKey("update_custom_food", {
        foodId: normalizedInput.foodId,
        name: normalizedInput.name,
        newName: normalizedInput.newName,
        servingSize: normalizedInput.servingSize,
        portions: normalizedInput.portions,
        nutrients: normalizedInput.nutrients,
        barcode: normalizedInput.barcode,
      });
      const accepted = this.startBackgroundBrowserJob(
        "update_custom_food",
        backgroundKey,
        safeInput(normalizedInput),
        () => this.runUpdateCustomFood(normalizedInput),
      );
      return this.waitForAcceptedBackgroundJob(
        "update_custom_food",
        accepted,
        normalizedInput.waitForCompletionSeconds ?? DEFAULT_CUSTOM_WRITE_WAIT_SECONDS,
      );
    }
    return this.runUpdateCustomFood(normalizedInput);
  }

  private async runUpdateCustomFood(input: CustomFoodUpdateInput & { confirmed?: boolean }) {
    const confirmedWrite = shouldRunConfirmedWrite(input, this.config.writeEnabled);
    return this.withPage("update_custom_food", async (page) => {
      await this.openApp(page, "#custom-foods");
      const resolved = await resolveCustomFoodTargets(page, input, { maxDetails: 20, timeoutMs: this.config.navigationTimeoutMs });
      if (resolved.targets.length !== 1) {
        return this.result("update_custom_food", "needs_manual_step", {
          input: safeInput(input),
          visibleNames: resolved.names,
          candidates: resolved.targets,
          candidateCount: resolved.targets.length,
          nextStep: resolved.targets.length > 1 ? "Call update_custom_food again with the exact foodId." : "No matching custom food was found.",
        }, resolved.targets.length > 1 ? "Multiple matching custom foods were found; update requires an exact target." : "No matching custom food was found.");
      }

      const before = resolved.targets[0];
      const after = {
        foodId: before.foodId,
        name: input.newName ?? before.name,
        servingSize: input.servingSize ?? before.servingSize,
        nutrients: input.nutrients,
        barcodes: input.barcode ? [...new Set([...(before.barcodes ?? []), input.barcode])] : before.barcodes,
      };
      if (!confirmedWrite) {
        return this.result("update_custom_food", "dry_run", {
          input: safeInput(input),
          before,
          after,
          preview: customFoodUpdatePreview(input),
          reason: writeGateReason(input, this.config.writeEnabled),
          nextStep: "Review the before/after diff, then call with confirmed=true to update this exact custom food.",
        });
      }

      const opened = await openCustomFoodTarget(page, before);
      if (!opened) {
        return this.result("update_custom_food", "needs_manual_step", { input: safeInput(input), before }, "Could not reopen the selected custom food.");
      }

      const nameFilled = input.newName ? await fillCustomFoodName(page, input.newName) : true;
      const servingPreview = customFoodServingPreview(input);
      const serving = input.servingSize !== undefined || input.portions !== undefined
        ? await fillCustomFoodServing(page, servingPreview.servingSize, servingPreview.portions)
        : undefined;
      const barcode = input.barcode ? await fillCustomFoodBarcode(page, input.barcode) : undefined;
      const nutrients = input.nutrients ? await fillCustomFoodNutrients(page, input.nutrients) : [];
      const formIssues = [
        ...(!nameFilled ? ["Could not verify the custom food name field."] : []),
        ...(serving?.warning ? [serving.warning] : []),
        ...(barcode && !["ok", "already_present"].includes(barcode.status) ? [barcode.warning ?? "Could not verify the barcode field."] : []),
        ...nutrients.filter((entry) => entry.status !== "ok").map((entry) => entry.warning ?? `Could not verify ${entry.label}.`),
      ];
      if (formIssues.length > 0) {
        await clickByText(page, /^REVERT CHANGES$/i).catch(() => false);
        return this.result("update_custom_food", "needs_manual_step", {
          input: safeInput(input),
          before,
          nameFilled,
          serving,
          barcode,
          nutrients,
          formIssues,
          writeAttempted: false,
        }, `The detailed custom-food editor could not be filled completely, so cronogpt did not save a partial update. ${formIssues.join(" ")}`);
      }
      markPageWriteAttempted(page);
      const saved = await clickByText(page, /^SAVE CHANGES$/i);
      if (!saved) {
        return this.result("update_custom_food", "needs_manual_step", {
          input: safeInput(input),
          before,
          nameFilled,
          serving,
          barcode,
          nutrients,
          visibleText: compactText(await this.visibleText(page), 12000),
        }, "Filled the custom food editor but could not find Save Changes.");
      }

      await page.waitForTimeout(1200);
      const confirmationClicked = await clickOptionalSaveConfirmation(page);
      if (confirmationClicked) await page.waitForTimeout(1300);
      const afterSaveText = compactText(await this.visibleText(page).catch(() => ""), 12000);
      const finalDetail = await extractCustomFoodDetail(page);
      const verificationInput: CustomFoodInput = {
        name: input.newName ?? before.name,
        servingSize: input.servingSize,
        portions: input.portions,
        nutrients: input.nutrients,
        barcode: input.barcode,
      };
      const verification = verifyCustomFoodWrite(finalDetail, verificationInput, before.foodId);
      return this.result("update_custom_food", verification.verified ? "ok" : "possibly_written_verify_failed", {
        updated: verification.verified,
        possiblyUpdated: !verification.verified,
        writeAttempted: true,
        action: "updated_existing",
        before,
        after: finalDetail ?? after,
        nameFilled,
        serving,
        barcode,
        nutrients,
        confirmationClicked,
        afterSaveText,
        verification,
      }, verification.verified ? undefined : `Cronometer saved the update, but read-back verification failed: ${verification.issues.join(" ")}`);
    });
  }

  async deleteCustomFood(input: CustomFoodDeleteInput & { confirmed?: boolean }) {
    if (!input.name?.trim()) {
      return this.result("delete_custom_food", "needs_manual_step", {
        input: safeInput(input),
        browserOpened: false,
        writeAttempted: false,
        nextStep: "Pass the exact current custom food name; include foodId as well when duplicate names exist.",
      }, "Delete requires the exact current custom food name so cronogpt cannot scan or delete an unintended item by a partially resolved ID.");
    }
    if (shouldRunConfirmedWrite(input, this.config.writeEnabled)) {
      const backgroundKey = backgroundBrowserJobKey("delete_custom_food", {
        foodId: input.foodId,
        name: input.name,
        confirmName: input.confirmName,
        ifUsed: input.ifUsed ?? "retire",
      });
      const accepted = this.startBackgroundBrowserJob(
        "delete_custom_food",
        backgroundKey,
        safeInput(input),
        () => this.runDeleteCustomFood(input),
      );
      return this.waitForAcceptedBackgroundJob(
        "delete_custom_food",
        accepted,
        input.waitForCompletionSeconds ?? DEFAULT_CUSTOM_WRITE_WAIT_SECONDS,
      );
    }
    return this.runDeleteCustomFood(input);
  }

  private async runDeleteCustomFood(input: CustomFoodDeleteInput & { confirmed?: boolean }) {
    const confirmedWrite = shouldRunConfirmedWrite(input, this.config.writeEnabled);
    const ifUsed = input.ifUsed ?? "retire";
    return this.withPage("delete_custom_food", async (page) => {
      await this.openApp(page, "#custom-foods");
      const resolved = await resolveCustomFoodTargets(page, input, { maxDetails: 25, timeoutMs: this.config.navigationTimeoutMs });
      if (resolved.targets.length !== 1) {
        return this.result("delete_custom_food", "needs_manual_step", {
          input: safeInput(input),
          visibleNames: resolved.names,
          candidates: resolved.targets,
          candidateCount: resolved.targets.length,
          nextStep: resolved.targets.length > 1 ? "Call delete_custom_food again with the exact foodId and confirmName." : "No matching custom food was found.",
        }, resolved.targets.length > 1 ? "Multiple matching custom foods were found; delete requires an exact target." : "No matching custom food was found.");
      }

      const target = resolved.targets[0];
      if (input.confirmName !== target.name) {
        return this.result("delete_custom_food", "dry_run", {
          input: safeInput(input),
          target,
          requiredConfirmName: target.name,
          nextStep: "Call delete_custom_food with confirmed=true and confirmName exactly matching the target name.",
        }, "Deletion requires confirmName to match the selected custom food name.");
      }

      if (!confirmedWrite) {
        return this.result("delete_custom_food", "dry_run", {
          input: safeInput(input),
          target,
          reason: writeGateReason(input, this.config.writeEnabled),
          ifUsed,
          nextStep: "Review the target food, then call with confirmed=true and the same confirmName to remove it. When Cronometer offers only Retire, the food is retired (hidden from lists and search) instead of deleted.",
        });
      }

      const opened = await openCustomFoodTarget(page, target);
      if (!opened) {
        return this.result("delete_custom_food", "needs_manual_step", { input: safeInput(input), target }, "Could not reopen the selected custom food.");
      }
      const menuClicked = await clickByText(page, /^more_horiz$/i) || await clickByText(page, /^(MORE|ACTIONS)$/i);
      if (!menuClicked) {
        return this.result("delete_custom_food", "needs_manual_step", {
          input: safeInput(input),
          target,
          visibleText: compactText(await this.visibleText(page), 12000),
        }, "Could not find the custom food actions menu.");
      }
      await page.waitForTimeout(500);
      const deleteClicked = await clickFoodMenuDelete(page);
      if (!deleteClicked) {
        const retirement = await retireOpenFoodNatively(page, target.name, ifUsed !== "stop");
        if (retirement.confirmed) {
          await page.waitForTimeout(1200);
          await dismissSavedItemSuccessNotice(page);
          const removal = await waitForCustomFoodGone(page, target, this.config.navigationTimeoutMs);
          return this.result("delete_custom_food", removal.gone ? "ok" : "possibly_written_verify_failed", {
            deleted: false,
            retired: removal.gone,
            action: "retired",
            target,
            retirement,
            verification: removal,
          }, removal.gone
            ? "Retired, not deleted: Cronometer offers no permanent delete for this custom food. It is now hidden from the custom food list, and existing diary entries and recipes are unchanged."
            : "Retire was confirmed, but the exact custom food still resolved from the Custom Foods list afterward.");
        }
        if (retirement.offered) {
          return this.result("delete_custom_food", "needs_manual_step", {
            input: safeInput(input),
            target,
            writeAttempted: false,
            deleteClicked: false,
            retirement,
            nextStep: ifUsed === "stop"
              ? "Call delete_custom_food with ifUsed='retire' to hide this food while keeping existing diary entries and recipes."
              : "Inspect the food in Cronometer before retrying.",
          }, ifUsed === "stop"
            ? "Cronometer offers only Retire for this custom food, not Delete, and ifUsed='stop' was requested. Nothing was changed."
            : "Cronometer's Retire confirmation did not name exactly this custom food, so nothing was changed.");
        }
        return this.result("delete_custom_food", "needs_manual_step", {
          input: safeInput(input),
          target,
          writeAttempted: false,
          deleteClicked: false,
          visibleText: compactText(await this.visibleText(page), 12000),
        }, "Opened the actions menu but could not find a delete action.");
      }
      await page.waitForTimeout(500);
      const wrongDialog = await cancelUnlessFoodRemovalDialog(page, target.name);
      if (wrongDialog) {
        return this.result("delete_custom_food", "needs_manual_step", {
          input: safeInput(input),
          target,
          writeAttempted: false,
          deleteConfirmation: wrongDialog,
          nextStep: "Inspect the food in Cronometer before retrying.",
        }, `Cronometer's confirmation was not about removing exactly this custom food, so it was not confirmed${wrongDialog.cancelled ? "" : ", but the dialog could not be closed"}.`);
      }
      const confirmation = await handleOptionalDeleteConfirmation(page, target.name, ifUsed);
      if (confirmation.blocked) {
        return this.result("delete_custom_food", "needs_manual_step", {
          input: safeInput(input),
          target,
          deleteConfirmation: confirmation,
          nextStep: "Cronometer warned that this food may be used by existing entries. Call delete_custom_food with ifUsed='retire' to hide it while keeping that history, or ifUsed='force' only after explicit approval.",
        }, "Cronometer showed a dependency warning, so deletion was stopped.");
      }

      if (confirmation.nativeRetired) {
        const status = confirmation.retirementVerified ? "ok" : "possibly_written_verify_failed";
        return this.result("delete_custom_food", status, {
          deleted: false,
          action: "retired_natively",
          target,
          deleteConfirmation: confirmation,
        }, confirmation.retirementVerified
          ? "Cronometer retired the custom food through its native Retire action, preserving historical usage."
          : "Cronometer's native Retire action was clicked, but the success message could not be verified.");
      }

      await page.waitForTimeout(1200);
      await dismissSavedItemSuccessNotice(page);
      const deletion = await waitForCustomFoodGone(page, target, this.config.navigationTimeoutMs);
      return this.result("delete_custom_food", deletion.gone ? "ok" : "possibly_written_verify_failed", {
        deleted: deletion.gone,
        target,
        confirmation,
        verification: deletion,
      }, deletion.gone ? undefined : "Delete was clicked, but the exact custom food still resolved from the Custom Foods list afterward.");
    });
  }

  async retireCustomFood(input: CustomFoodRetireInput & { confirmed?: boolean }) {
    if (!input.name?.trim()) {
      return this.result("retire_custom_food", "needs_manual_step", {
        input: safeInput(input),
        browserOpened: false,
        writeAttempted: false,
        nextStep: "Pass the exact current custom food name; include foodId as well when duplicate names exist.",
      }, "Retire requires the exact current custom food name so cronogpt cannot rename an unintended item by a partially resolved ID.");
    }
    if (shouldRunConfirmedWrite(input, this.config.writeEnabled)) {
      const backgroundKey = backgroundBrowserJobKey("retire_custom_food", {
        foodId: input.foodId,
        name: input.name,
        retiredName: input.retiredName,
      });
      const accepted = this.startBackgroundBrowserJob(
        "retire_custom_food",
        backgroundKey,
        safeInput(input),
        () => this.runRetireCustomFood(input),
      );
      return this.waitForAcceptedBackgroundJob(
        "retire_custom_food",
        accepted,
        input.waitForCompletionSeconds ?? DEFAULT_CUSTOM_WRITE_WAIT_SECONDS,
      );
    }
    return this.runRetireCustomFood(input);
  }

  private async runRetireCustomFood(input: CustomFoodRetireInput & { confirmed?: boolean }) {
    const confirmedWrite = shouldRunConfirmedWrite(input, this.config.writeEnabled);
    return this.withPage("retire_custom_food", async (page) => {
      await this.openApp(page, "#custom-foods");
      const resolved = await resolveCustomFoodTargets(page, input, { maxDetails: 25, timeoutMs: this.config.navigationTimeoutMs });
      if (resolved.targets.length !== 1) {
        return this.result("retire_custom_food", "needs_manual_step", {
          input: safeInput(input),
          visibleNames: resolved.names,
          candidates: resolved.targets,
          candidateCount: resolved.targets.length,
          nextStep: resolved.targets.length > 1 ? "Call retire_custom_food again with the exact foodId." : "No matching custom food was found.",
        }, resolved.targets.length > 1 ? "Multiple matching custom foods were found; retire requires an exact target." : "No matching custom food was found.");
      }

      const target = resolved.targets[0];
      const retiredName = input.retiredName ?? retiredItemName(target.name, target.foodId, this.config.timeZone);
      if (!confirmedWrite) {
        return this.result("retire_custom_food", "dry_run", {
          input: safeInput(input),
          target,
          retiredName,
          reason: writeGateReason(input, this.config.writeEnabled),
          nextStep: "Review the exact target and retiredName, then call with confirmed=true to rename instead of delete.",
        });
      }

      const opened = await openCustomFoodTarget(page, target);
      if (!opened) {
        return this.result("retire_custom_food", "needs_manual_step", { input: safeInput(input), target }, "Could not reopen the selected custom food.");
      }
      const retired = await retireOpenCustomFood(page, target, retiredName);
      const status = retired.saved
        ? "ok"
        : retired.saveClicked
          ? "possibly_written_verify_failed"
          : "needs_manual_step";
      return this.result("retire_custom_food", status, {
        action: "retired",
        target,
        retiredName,
        retired,
      }, retired.saved ? undefined : "The custom food editor opened, but the retired name could not be saved.");
    });
  }

  async listCustomRecipes(input: CustomFoodListInput = {}) {
    return this.withPage("list_custom_recipes", async (page) => {
      const startedAt = Date.now();
      const trace = (step: string, details: Record<string, unknown> = {}) => {
        try {
          console.log(JSON.stringify({ feature: "list_custom_recipes", step, elapsedMs: Date.now() - startedAt, ...details }));
        } catch {
          // Diagnostics must never affect recipe reads.
        }
      };
      trace("open_app_start");
      await this.openApp(page, "#custom-recipes", trace);
      trace("open_app_done");
      const rawText = await waitForCustomItemListText(page, "Custom Recipes", this.config.navigationTimeoutMs);
      const names = filterCustomItemNames(parseCustomItemListNames(rawText, "Custom Recipes"), input.query);
      trace("list_ready", { matchingNameCount: names.length });
      const includeDetails = input.includeDetails === true;
      const maxDetails = Math.max(0, Math.min(input.maxDetails ?? 10, 25));
      trace("details_start", { includeDetails, maxDetails, requestedDetailCount: includeDetails ? Math.min(names.length, maxDetails) : 0 });
      const details = includeDetails ? await customRecipeDetailsForNames(page, names, maxDetails) : [];
      trace("details_done", { detailCount: details.length });
      return this.result("list_custom_recipes", "ok", {
        query: input.query,
        count: names.length,
        names,
        recipes: details.length ? details : names.map((name) => ({ name })),
        duplicateGroups: duplicateGroups(details.length ? details.map((recipe) => recipe.name) : names),
      });
    });
  }

  async createRecipe(input: RecipeInput & { confirmed?: boolean }) {
    const validationIssues = [
      ...(!input.name?.trim() ? ["Recipe name must not be blank."] : []),
      ...(!Array.isArray(input.ingredients) || input.ingredients.length === 0 ? ["A private recipe requires at least one ingredient."] : []),
      ...(input.ingredients ?? []).flatMap((ingredient, index) => ingredient.query?.trim() ? [] : [`Ingredient ${index + 1} query must not be blank.`]),
      ...(input.cookedWeightUnit !== undefined && input.cookedWeight === undefined ? ["cookedWeightUnit requires cookedWeight."] : []),
    ];
    if (validationIssues.length > 0) {
      return this.result("create_recipe", "needs_manual_step", {
        input: safeInput(input),
        validationIssues,
        browserOpened: false,
        writeAttempted: false,
      }, validationIssues.join(" "));
    }
    const preview = {
      recipeName: input.name,
      servings: input.servings,
      servingName: input.servingName,
      cookedWeight: input.cookedWeight,
      cookedWeightUnit: input.cookedWeightUnit,
      ingredients: input.ingredients,
    };

    const confirmedWrite = shouldRunConfirmedWrite(input, this.config.writeEnabled);
    if (!confirmedWrite) {
      return this.result("create_recipe", "dry_run", {
        input: safeInput(input),
        preview,
        browserOpened: false,
        writeAttempted: false,
        reason: writeGateReason(input, this.config.writeEnabled),
        nextStep: this.config.writeEnabled
          ? "Call again with confirmed=true after reviewing exact Cronometer ingredient matches. Leave dryRun unset, or set dryRun=false."
          : "Set CRONOMETER_ENABLE_WRITES=true to allow Cronometer recipe writes.",
      });
    }

    return this.withPage("create_recipe", async (page) => {
      const startedAt = Date.now();
      const traceEntries: RecipeTraceEntry[] = [];
      const trace: RecipeTrace = (step, details) => logRecipeStep(input.name, startedAt, step, details, traceEntries);
      const deadline = Date.now() + Math.max(30000, Math.min(this.config.operationTimeoutMs - 15000, 900000));
      trace("open_app_start", { ingredientCount: input.ingredients.length });
      await this.openApp(page, "#custom-recipes");
      trace("open_app_done");
      trace("ensure_list_view_start");
      const listView = await ensureCustomRecipeListView(page, this.config.navigationTimeoutMs);
      trace("ensure_list_view_done", listView);
      if (!listView.ready) {
        return this.result("create_recipe", "needs_manual_step", {
          input: safeInput(input),
          listView,
          browserOpened: true,
          writeAttempted: false,
        }, "Could not normalize Cronometer into the Custom Recipes list view.");
      }
      const exactExistingNames = listView.names.filter((name) => name.toLowerCase() === input.name.trim().toLowerCase());
      if (exactExistingNames.length > 0) {
        return this.result("create_recipe", "needs_manual_step", {
          input: safeInput(input),
          exactExistingNames,
          browserOpened: true,
          writeAttempted: false,
          nextStep: "Use ensure_private_recipe to compare or repair the existing exact-named recipe instead of creating a duplicate.",
        }, "An exact-named custom recipe already exists, so direct creation was refused to prevent a duplicate.");
      }
      trace("create_button_click_start");
      const createButton = await clickUniqueCreateRecipeButton(page);
      trace("create_button_click_done", createButton);
      if (!createButton.clicked) {
        return this.result("create_recipe", "needs_manual_step", {
          input: safeInput(input),
          listView,
          createButton,
          browserOpened: true,
          writeAttempted: false,
        }, createButton.candidateCount > 1
          ? "Multiple visible CREATE RECIPE controls were found, so no ambiguous control was clicked."
          : "Could not find a unique visible CREATE RECIPE control.");
      }

      await page.waitForTimeout(450);
      trace("fill_basics_start");
      // Cronometer cannot set cooked weight on an ingredient-free draft.
      // Fill and verify that field only after all ingredients are present.
      const initialBasicsInput = { ...input, cookedWeight: undefined, cookedWeightUnit: undefined };
      const basics = await fillRecipeBasics(page, initialBasicsInput);
      trace("fill_basics_done", basics);
      if (!recipeBasicsVerified(basics, initialBasicsInput)) {
        return this.result("create_recipe", "needs_manual_step", {
          recipeName: input.name,
          basics,
          trace: traceEntries.slice(-20),
          browserOpened: true,
          writeAttempted: false,
        }, "The recipe's required name/serving fields did not read back exactly, so Save was not clicked.");
      }

      const addedIngredients = [];
      for (const [index, ingredient] of input.ingredients.entries()) {
        if (Date.now() > deadline - 4500) {
          trace("ingredient_budget_exhausted", { ingredientIndex: index });
          return this.result("create_recipe", "needs_manual_step", {
            recipeName: input.name,
            basics,
            addedIngredients,
            stoppedBeforeIngredient: { index, ingredient },
            trace: traceEntries.slice(-40),
            visibleText: compactText(await this.visibleText(page).catch(() => ""), 10000),
          }, "Stopped before the hosted operation budget expired. Retry with the remaining ingredients or use fewer ingredients per call.");
        }
        trace("ingredient_start", { ingredientIndex: index });
        const ingredientBudgetMs = Math.min(28000, Math.max(9000, deadline - Date.now() - 7000));
        const added = await withTimeout(
          addRecipeIngredient(page, ingredient, {
            deadline: Math.min(deadline, Date.now() + ingredientBudgetMs),
            trace: (step, details) => trace(step, { ingredientIndex: index, ...details }),
          }),
          ingredientBudgetMs,
          `Timed out adding recipe ingredient ${index + 1} (${ingredient.query}) after ${ingredientBudgetMs}ms.`,
        ).catch(async (error) => ({
          status: "ingredient_timeout",
          warning: error instanceof Error ? error.message : String(error),
          editorDebug: await recipeIngredientEditorDebug(page),
          visibleText: compactText(await this.visibleText(page).catch(() => ""), 8000),
        }));
        trace("ingredient_done", { ingredientIndex: index, status: added.status });
        addedIngredients.push({ ingredient, ...added });
        if (added.status !== "ok") break;
      }

      const allAdded = addedIngredients.length === input.ingredients.length && addedIngredients.every((item) => item.status === "ok");
      trace("refill_basics_start", { allAdded });
      const refilledBasics = allAdded ? await fillRecipeBasics(page, input) : undefined;
      trace("refill_basics_done", refilledBasics);
      trace("read_visible_text_start");
      const visibleText = await this.visibleText(page);
      const nameVisible = visibleText.toLowerCase().includes(input.name.toLowerCase());
      trace("read_visible_text_done", { allAdded, nameVisible });
      const basicsVerifiedBeforeSave = recipeBasicsVerified(refilledBasics, input);
      let saveClicked = false;
      if (allAdded && basicsVerifiedBeforeSave && nameVisible) {
        trace("save_click_start");
        markPageWriteAttempted(page);
        saveClicked = await clickByText(page, /^SAVE CHANGES$/i) || await clickByText(page, /^SAVE$/i);
      }
      trace("save_click_done", { saveClicked });
      let postSaveText = "";
      let finalDetail: CustomRecipeDetail | undefined;
      let listVerified = false;
      if (saveClicked) {
        trace("post_save_wait_start");
        await page.waitForTimeout(1200);
        await clickOptionalSaveConfirmation(page).catch(() => false);
        await page.waitForTimeout(1000);
        // A saved-looking draft is not evidence of persistence. Reload and
        // reopen the exact saved recipe before verifying any recipe fields.
        trace("persisted_recipe_reopen_start");
        await page.reload();
        await this.openApp(page, "#custom-recipes");
        const reopened = await resolveCustomRecipeTargets(page, { name: input.name }, { maxDetails: 1, timeoutMs: this.config.navigationTimeoutMs, expectedName: input.name });
        const exactNameCount = reopened.names.filter((name) => name.toLowerCase() === input.name.trim().toLowerCase()).length;
        listVerified = exactNameCount === 1 && reopened.targets.length === 1;
        finalDetail = listVerified ? reopened.targets[0] : undefined;
        postSaveText = await this.visibleText(page).catch(() => "");
        trace("persisted_recipe_reopen_done", { listVerified, exactNameCount, hasFinalDetail: Boolean(finalDetail) });
      }

      const editorVerified = finalDetail?.name.toLowerCase() === input.name.trim().toLowerCase();
      const servingsVerified = recipeServingsVerified(finalDetail, input);
      const ingredientsVerified = recipeIngredientsVerified(finalDetail, addedIngredients);
      const basicsVerified = basicsVerifiedBeforeSave;
      const ok = allAdded && basicsVerified && nameVisible && saveClicked && editorVerified && listVerified && servingsVerified && ingredientsVerified;
      trace("result", { ok, allAdded, basicsVerified, nameVisible, saveClicked, editorVerified, listVerified, servingsVerified, ingredientsVerified });
      return this.result("create_recipe", ok ? "ok" : saveClicked ? "possibly_written_verify_failed" : "needs_manual_step", {
        recipeName: input.name,
        basics,
        refilledBasics,
        addedIngredients,
        saveClicked,
        basicsVerified,
        editorVerified,
        listVerified,
        servingsVerified,
        ingredientsVerified,
        finalDetail,
        trace: traceEntries.slice(-60),
        postSaveText: postSaveText ? compactText(postSaveText, 8000) : undefined,
        visibleText: compactText(visibleText, 12000),
      }, ok
        ? undefined
        : saveClicked
          ? "Recipe Save was clicked, but the saved recipe could not be fully verified. Inspect the recipe before retrying to avoid a duplicate."
          : "Recipe editor could not be completed and verified, so Save was not clicked.");
    });
  }

  async updateCustomRecipe(input: RecipeUpdateInput & { confirmed?: boolean }) {
    if (!input.name?.trim()) {
      return this.result("update_custom_recipe", "needs_manual_step", {
        browserOpened: false,
        writeAttempted: false,
      }, "Pass the exact current recipe name, with recipeId when needed, so the editor can open one target without scanning the recipe library.");
    }
    if (shouldRunConfirmedWrite(input, this.config.writeEnabled)) {
      const accepted = this.startBackgroundBrowserJob(
        "update_custom_recipe",
        backgroundBrowserJobKey("update_custom_recipe", safeInput(input)),
        safeInput(input),
        () => this.runUpdateCustomRecipe(input),
      );
      return this.waitForAcceptedBackgroundJob("update_custom_recipe", accepted, DEFAULT_RECIPE_WRITE_WAIT_SECONDS);
    }
    return this.runUpdateCustomRecipe(input);
  }

  private async runUpdateCustomRecipe(input: RecipeUpdateInput & { confirmed?: boolean }) {
    const confirmedWrite = shouldRunConfirmedWrite(input, this.config.writeEnabled);
    const hasChanges = Boolean(
      input.newName !== undefined
      || (input.ingredientsToAdd?.length ?? 0) > 0
      || (input.ingredientsToReplace?.length ?? 0) > 0
      || input.servings !== undefined
      || input.servingName !== undefined
      || input.cookedWeight !== undefined
      || input.cookedWeightUnit !== undefined
    );
    const validationIssues = [
      ...(!hasChanges ? ["update_custom_recipe requires at least one changed field."] : []),
      ...(input.newName !== undefined && !input.newName.trim() ? ["newName must not be blank."] : []),
      ...(input.cookedWeightUnit !== undefined && input.cookedWeight === undefined ? ["cookedWeightUnit requires cookedWeight."] : []),
      ...(input.ingredientsToAdd ?? []).flatMap((ingredient, index) => ingredient.query?.trim() ? [] : [`Ingredient ${index + 1} query must not be blank.`]),
      ...(input.ingredientsToReplace ?? []).flatMap((replacement, index) =>
        replacement.currentName?.trim() && replacement.ingredient.query?.trim()
          && Number(replacement.ingredient.amount) > 0 && replacement.ingredient.unit?.trim()
          ? [] : [`Replacement ${index + 1} requires an exact current name and a replacement query, amount and unit.`]),
    ];
    if (validationIssues.length > 0) {
      return this.result("update_custom_recipe", "needs_manual_step", {
        input: safeInput(input),
        validationIssues,
        browserOpened: false,
        writeAttempted: false,
      }, validationIssues.join(" "));
    }
    return this.withPage("update_custom_recipe", async (page) => {
      await this.openApp(page, "#custom-recipes");
      const resolved = await resolveCustomRecipeTargets(page, input, { maxDetails: 20, timeoutMs: this.config.navigationTimeoutMs });
      if (resolved.targets.length !== 1) {
        return this.result("update_custom_recipe", "needs_manual_step", {
          input: safeInput(input),
          visibleNames: resolved.names,
          candidates: resolved.targets,
          candidateCount: resolved.targets.length,
          nextStep: resolved.targets.length > 1 ? "Call update_custom_recipe again with the exact recipeId." : "No matching custom recipe was found.",
        }, resolved.targets.length > 1 ? "Multiple matching custom recipes were found; update requires an exact target." : "No matching custom recipe was found.");
      }

      const before = resolved.targets[0];
      const replacementIndices = new Set<number>();
      for (const replacement of input.ingredientsToReplace ?? []) {
        const matches = (before.ingredients ?? []).flatMap((ingredient, index) =>
          normalizeFoodName(ingredient.name) === normalizeFoodName(replacement.currentName)
            && recipeIngredientSourceMatches(ingredient.database, replacement.currentSource) ? [index] : []);
        if (before.ingredientsStatus !== "parsed" || matches.length !== 1 || replacementIndices.has(matches[0])) {
          return this.result("update_custom_recipe", "needs_manual_step", {
            before, replacement, browserOpened: true, writeAttempted: false,
          }, "Every ingredient replacement requires one distinct exact existing ingredient. No recipe edit was attempted.");
        }
        replacementIndices.add(matches[0]);
      }
      const basicsInput: RecipeInput = {
        name: input.newName ?? before.name,
        ingredients: input.ingredientsToAdd ?? [],
        servings: input.servings,
        servingName: input.servingName,
        cookedWeight: input.cookedWeight,
        cookedWeightUnit: input.cookedWeightUnit,
      };
      const after = {
        recipeId: before.recipeId,
        name: basicsInput.name,
        servings: input.servings,
        servingName: input.servingName,
        cookedWeight: input.cookedWeight,
        cookedWeightUnit: input.cookedWeightUnit,
        ingredientsToAdd: input.ingredientsToAdd,
        ingredientsToReplace: input.ingredientsToReplace,
      };
      if (!confirmedWrite) {
        return this.result("update_custom_recipe", "dry_run", {
          input: safeInput(input),
          before,
          after,
          reason: writeGateReason(input, this.config.writeEnabled),
          nextStep: "Review the before/after diff, then call with confirmed=true to update this exact custom recipe.",
        });
      }

      const opened = await openCustomRecipeTarget(page, before);
      if (!opened) {
        return this.result("update_custom_recipe", "needs_manual_step", { input: safeInput(input), before }, "Could not reopen the selected custom recipe.");
      }
      const basics = await fillRecipeBasics(page, basicsInput);
      const addedIngredients = [];
      const removedIngredients = [];
      for (const replacement of input.ingredientsToReplace ?? []) {
        const removed = await removeRecipeIngredient(page, replacement.currentName, replacement.currentSource);
        removedIngredients.push({ replacement, ...removed });
        if (!removed.removed) break;
      }
      const allRemoved = removedIngredients.length === (input.ingredientsToReplace?.length ?? 0)
        && removedIngredients.every((item) => item.removed);
      const ingredientsToAdd = [...(input.ingredientsToAdd ?? []), ...(input.ingredientsToReplace ?? []).map((item) => item.ingredient)];
      for (const ingredient of allRemoved ? ingredientsToAdd : []) {
        const added = await addRecipeIngredient(page, ingredient);
        addedIngredients.push({ ingredient, ...added });
        if (added.status !== "ok") break;
      }
      const allAdded = allRemoved && addedIngredients.length === ingredientsToAdd.length
        && addedIngredients.every((item) => item.status === "ok");
      const refilledBasics = allAdded ? await fillRecipeBasics(page, basicsInput) : undefined;
      const basicsVerified = recipeBasicsVerified(refilledBasics ?? basics, basicsInput);
      const draftDetail = allAdded ? await extractCustomRecipeDetailWithRetry(page, 3, 200) : undefined;
      const draftIngredientsVerified = recipeEditIngredientsVerified(before, draftDetail, addedIngredients, replacementIndices);
      if (!allAdded || !basicsVerified || !draftIngredientsVerified) {
        return this.result("update_custom_recipe", "needs_manual_step", {
          updated: false,
          action: "not_saved",
          before,
          plannedAfter: after,
          basics,
          refilledBasics,
          basicsVerified,
          addedIngredients,
          removedIngredients,
          draftIngredientsVerified,
          browserOpened: true,
          writeAttempted: false,
        }, "The recipe changes did not all read back exactly, so Save was not clicked and no partial update was intentionally persisted.");
      }

      markPageWriteAttempted(page);
      const saveClicked = await clickByText(page, /^SAVE CHANGES$/i) || await clickByText(page, /^SAVE$/i);
      if (!saveClicked) {
        return this.result("update_custom_recipe", "needs_manual_step", {
          updated: false,
          action: "not_saved",
          before,
          plannedAfter: after,
          basics,
          refilledBasics,
          basicsVerified,
          addedIngredients,
          browserOpened: true,
          writeAttempted: false,
        }, "All requested recipe fields were filled, but Save was not available. Nothing was intentionally saved.");
      }
      await page.waitForTimeout(1000);
      await page.reload();
      await this.openApp(page, "#custom-recipes");
      const reopened = await resolveCustomRecipeTargets(page, { name: basicsInput.name, recipeId: before.recipeId }, { maxDetails: 1, timeoutMs: this.config.navigationTimeoutMs, expectedName: basicsInput.name });
      const finalDetail = reopened.targets.length === 1 ? reopened.targets[0] : undefined;
      const nameVerified = normalizeCustomFoodName(finalDetail?.name ?? "") === normalizeCustomFoodName(basicsInput.name);
      const servingsVerified = recipeServingsVerified(finalDetail, basicsInput);
      const ingredientsVerified = recipeEditIngredientsVerified(before, finalDetail, addedIngredients, replacementIndices);
      const verified = nameVerified && servingsVerified && ingredientsVerified;
      return this.result("update_custom_recipe", verified ? "ok" : "possibly_written_verify_failed", {
        updated: verified,
        action: "updated_existing",
        before,
        after: finalDetail ?? after,
        basics,
        refilledBasics,
        basicsVerified,
        addedIngredients,
        removedIngredients,
        saveClicked,
        nameVerified,
        servingsVerified,
        ingredientsVerified,
        visibleText: verified ? undefined : compactText(await this.visibleText(page), 8000),
      }, verified ? undefined : "Recipe Save was clicked, but the updated recipe did not fully verify. Inspect the recipe before retrying.");
    });
  }

  async deleteCustomRecipe(input: RecipeDeleteInput & { confirmed?: boolean }) {
    if (!input.name?.trim()) {
      return this.result("delete_custom_recipe", "needs_manual_step", {
        browserOpened: false,
        writeAttempted: false,
      }, "Pass the exact current recipe name and matching confirmName, with recipeId when needed, so only the intended recipe is inspected.");
    }
    if (shouldRunConfirmedWrite(input, this.config.writeEnabled)) {
      const accepted = this.startBackgroundBrowserJob(
        "delete_custom_recipe",
        backgroundBrowserJobKey("delete_custom_recipe", safeInput(input)),
        safeInput(input),
        () => this.runDeleteCustomRecipe(input),
      );
      return this.waitForAcceptedBackgroundJob("delete_custom_recipe", accepted, DEFAULT_RECIPE_WRITE_WAIT_SECONDS);
    }
    return this.runDeleteCustomRecipe(input);
  }

  private async runDeleteCustomRecipe(input: RecipeDeleteInput & { confirmed?: boolean }) {
    const confirmedWrite = shouldRunConfirmedWrite(input, this.config.writeEnabled);
    const ifUsed = input.ifUsed ?? "retire";
    return this.withPage("delete_custom_recipe", async (page) => {
      await this.openApp(page, "#custom-recipes");
      const resolved = await resolveCustomRecipeTargets(page, input, { maxDetails: 25, timeoutMs: this.config.navigationTimeoutMs });
      if (resolved.targets.length !== 1) {
        return this.result("delete_custom_recipe", "needs_manual_step", {
          input: safeInput(input),
          visibleNames: resolved.names,
          candidates: resolved.targets,
          candidateCount: resolved.targets.length,
          nextStep: resolved.targets.length > 1 ? "Call delete_custom_recipe again with the exact recipeId and confirmName." : "No matching custom recipe was found.",
        }, resolved.targets.length > 1 ? "Multiple matching custom recipes were found; delete requires an exact target." : "No matching custom recipe was found.");
      }

      const target = resolved.targets[0];
      if (input.confirmName !== target.name) {
        return this.result("delete_custom_recipe", "dry_run", {
          input: safeInput(input),
          target,
          requiredConfirmName: target.name,
          nextStep: "Call delete_custom_recipe with confirmed=true and confirmName exactly matching the target recipe name.",
        }, "Deletion requires confirmName to match the selected custom recipe name.");
      }

      if (!confirmedWrite) {
        return this.result("delete_custom_recipe", "dry_run", {
          input: safeInput(input),
          target,
          reason: writeGateReason(input, this.config.writeEnabled),
          ifUsed,
          nextStep: "Review the target recipe, then call with confirmed=true and the same confirmName to delete it. If old diary entries may depend on it, use retire_custom_recipe or ifUsed='retire'.",
        });
      }

      const opened = await openCustomRecipeTarget(page, target);
      if (!opened) {
        return this.result("delete_custom_recipe", "needs_manual_step", { input: safeInput(input), target }, "Could not reopen the selected custom recipe.");
      }
      const menuClicked = await clickByText(page, /^more_horiz$/i) || await clickByText(page, /^(MORE|ACTIONS)$/i);
      if (!menuClicked) {
        return this.result("delete_custom_recipe", "needs_manual_step", {
          input: safeInput(input),
          target,
          visibleText: compactText(await this.visibleText(page), 12000),
        }, "Could not find the custom recipe actions menu.");
      }
      await page.waitForTimeout(500);
      markPageWriteAttempted(page);
      const deleteClicked = await clickByText(page, /^(DELETE|DELETE RECIPE|DELETE \/ RETIRE RECIPE(?:\.\.\.)?|REMOVE)$/i);
      if (!deleteClicked) {
        return this.result("delete_custom_recipe", "needs_manual_step", {
          input: safeInput(input),
          target,
          visibleText: compactText(await this.visibleText(page), 12000),
        }, "Opened the actions menu but could not find a delete action.");
      }
      await page.waitForTimeout(500);
      const confirmation = await handleOptionalDeleteConfirmation(page, target.name, ifUsed);
      if (confirmation.blocked) {
        return this.result("delete_custom_recipe", "needs_manual_step", {
          input: safeInput(input),
          target,
          deleteConfirmation: confirmation,
          nextStep: "Cronometer warned that this recipe may be used by existing entries. Use retire_custom_recipe, or call delete_custom_recipe with ifUsed='force' only after explicit approval.",
        }, "Cronometer showed a dependency warning, so deletion was stopped.");
      }

      if (confirmation.nativeRetired) {
        const status = confirmation.retirementVerified ? "ok" : "possibly_written_verify_failed";
        return this.result("delete_custom_recipe", status, {
          deleted: false,
          action: "retired_natively",
          target,
          deleteConfirmation: confirmation,
        }, confirmation.retirementVerified
          ? "Cronometer retired the custom recipe through its native Retire action, preserving historical usage."
          : "Cronometer's native Retire action was clicked, but the success message could not be verified.");
      }

      await page.waitForTimeout(1200);
      await dismissSavedItemSuccessNotice(page);
      await this.openApp(page, "#custom-recipes");
      const listText = await waitForCustomItemListText(page, "Custom Recipes", this.config.navigationTimeoutMs);
      const stillListed = textHasFoodName(listText, target.name);
      return this.result("delete_custom_recipe", stillListed ? "possibly_written_verify_failed" : "ok", {
        deleted: !stillListed,
        target,
        confirmation,
        visibleText: compactText(listText, 8000),
      }, stillListed ? "Delete was clicked, but the recipe name still appeared in the Custom Recipes list afterward." : undefined);
    });
  }

  async retireCustomRecipe(input: RecipeRetireInput & { confirmed?: boolean }) {
    const confirmedWrite = shouldRunConfirmedWrite(input, this.config.writeEnabled);
    return this.withPage("retire_custom_recipe", async (page) => {
      await this.openApp(page, "#custom-recipes");
      const resolved = await resolveCustomRecipeTargets(page, input, { maxDetails: 25, timeoutMs: this.config.navigationTimeoutMs });
      if (resolved.targets.length !== 1) {
        return this.result("retire_custom_recipe", "needs_manual_step", {
          input: safeInput(input),
          visibleNames: resolved.names,
          candidates: resolved.targets,
          candidateCount: resolved.targets.length,
          nextStep: resolved.targets.length > 1 ? "Call retire_custom_recipe again with the exact recipeId." : "No matching custom recipe was found.",
        }, resolved.targets.length > 1 ? "Multiple matching custom recipes were found; retire requires an exact target." : "No matching custom recipe was found.");
      }

      const target = resolved.targets[0];
      if (!confirmedWrite) {
        return this.result("retire_custom_recipe", "dry_run", {
          input: safeInput(input),
          target,
          reason: writeGateReason(input, this.config.writeEnabled),
          nextStep: "Review the exact target, then call with confirmed=true to use Cronometer's native Retire action. The recipe will not be renamed.",
        });
      }

      const opened = await openCustomRecipeTarget(page, target);
      if (!opened) {
        return this.result("retire_custom_recipe", "needs_manual_step", { input: safeInput(input), target }, "Could not reopen the selected custom recipe.");
      }
      const menuClicked = await clickByText(page, /^more_horiz$/i) || await clickByText(page, /^(MORE|ACTIONS)$/i);
      if (!menuClicked) {
        return this.result("retire_custom_recipe", "needs_manual_step", {
          input: safeInput(input),
          target,
          visibleText: compactText(await this.visibleText(page), 12000),
        }, "Could not find the custom recipe actions menu.");
      }
      await page.waitForTimeout(500);
      markPageWriteAttempted(page);
      const deleteClicked = await clickByText(page, /^(DELETE|DELETE RECIPE|DELETE \/ RETIRE RECIPE(?:\.\.\.)?|REMOVE)$/i);
      if (!deleteClicked) {
        return this.result("retire_custom_recipe", "needs_manual_step", {
          input: safeInput(input),
          target,
          visibleText: compactText(await this.visibleText(page), 12000),
        }, "Opened the actions menu but could not find Cronometer's delete/retire action.");
      }
      await page.waitForTimeout(500);
      const retirement = await handleNativeRetirementOnly(page, target.name);
      const status = retirement.nativeRetired
        ? retirement.retirementVerified ? "ok" : "possibly_written_verify_failed"
        : "needs_manual_step";
      return this.result("retire_custom_recipe", status, {
        action: retirement.nativeRetired ? "retired_natively" : "not_retired",
        target,
        retirement,
      }, retirement.retirementVerified
        ? undefined
        : retirement.nativeRetired
          ? "Cronometer's native Retire action was clicked, but the success message could not be verified."
          : "Cronometer did not offer its native Retire action, so the recipe was left unchanged.");
    });
  }

  async getTargets(input: DateRangeInput) {
    return this.withPage("get_targets", async (page) => {
      await this.openApp(page, "#profile");
      return this.result("get_targets", "needs_manual_step", {
        input: safeInput(input),
        hash: "#profile",
        rawText: compactText(await this.visibleText(page), 14000),
        structureVerified: false,
      }, "Targets are visible, but stable structured target selectors have not been verified. This reader is intentionally hidden from ChatGPT's default tool surface.");
    });
  }

  async setTargets(input: TargetsInput & { confirmed?: boolean }) {
    return this.confirmedPageWrite("set_targets", "#profile", input, "Targets + Profile writes need verified field selectors.");
  }

  async exportData(input: ExportDataInput & { confirmed?: boolean }) {
    const confirmedWrite = shouldRunConfirmedWrite(input, this.config.writeEnabled);
    if (!confirmedWrite) {
      return this.result("export_data", "dry_run", {
        input: safeInput(input),
        reason: writeGateReason(input, this.config.writeEnabled),
        nextStep: this.config.writeEnabled
          ? "Call with confirmed=true to click EXPORT DATA. Leave dryRun unset, or set dryRun=false."
          : "Set CRONOMETER_ENABLE_WRITES=true to allow Cronometer export clicks.",
      });
    }

    return this.withPage("export_data", async (page) => {
      await this.openApp(page, "#account");
      markPageWriteAttempted(page);
      const clicked = await clickByText(page, /^EXPORT DATA$/i);
      return this.result("export_data", clicked ? "possibly_written_verify_failed" : "needs_manual_step", {
        clicked,
        writeAttempted: clicked,
        visibleText: compactText(await this.visibleText(page), 8000),
      }, clicked
        ? "EXPORT DATA was clicked, but Cronometer's asynchronous export/download completion was not verified. Check the account export state before retrying."
        : "Could not find the EXPORT DATA button.");
    });
  }

  async startFast(input: FastInput & { confirmed?: boolean }) {
    return this.confirmedPageWrite("start_fast", "#fasting", input, "Fasting writes need verified selectors.");
  }

  async stopFast(input: FastInput & { confirmed?: boolean }) {
    return this.confirmedPageWrite("stop_fast", "#fasting", input, "Fasting writes need verified selectors.");
  }

  async scheduleRepeatItem(input: RepeatItemInput & { confirmed?: boolean }) {
    return this.confirmedPageWrite("schedule_repeat_item", "#repeat-items", input, "Repeat Item writes need verified selectors.");
  }

  private async readDiarySection(feature: string, input: DateRangeInput, sectionTitles: string[]) {
    const range = normalizeDateRange(input, this.config.timeZone);
    if (range.issues.length > 0) {
      return this.result(feature, "needs_manual_step", {
        input: safeInput(input),
        range,
        browserOpened: false,
      }, range.issues.join(" "));
    }
    return this.withPage(feature, async (page) => {
      const days = [];
      for (const date of range.dates) {
        const dateStatus = await this.openDiary(page, date);
        const section = await extractDiarySectionEntries(page, sectionTitles);
        const rawText = section.structureVerified ? undefined : compactText(await this.waitForDiaryText(page), 14000);
        days.push({ date, dateStatus, ...section, rawText });
        if (!dateStatus.selected || !section.structureVerified) break;
      }
      const complete = days.length === range.dates.length
        && days.every((day) => day.dateStatus.selected && day.structureVerified);
      const single = days.length === 1 ? days[0] : undefined;
      const entries = days.flatMap((day) => day.entries.map((entry) => ({ date: day.date, ...entry })));
      return this.result(feature, complete ? "ok" : "needs_manual_step", {
        startDate: range.startDate,
        endDate: range.endDate,
        date: single?.date,
        dateStatus: single?.dateStatus,
        requestedSections: sectionTitles,
        matchedSections: single?.matchedSections,
        count: entries.length,
        entries,
        structureVerified: complete,
        rawText: single?.rawText,
        days,
      }, complete
        ? undefined
        : days.find((day) => !day.dateStatus.selected)?.dateStatus.warning
          ?? `Cronometer loaded the diary, but no verified ${sectionTitles[0]} section structure was found for the full requested range.`);
    });
  }

  private async readPage(feature: string, hash: string, input: unknown) {
    return this.withPage(feature, async (page) => {
      await this.openApp(page, hash);
      return this.result(feature, "ok", {
        input: safeInput(input),
        hash,
        rawText: compactText(await this.visibleText(page), 14000),
      });
    });
  }

  private async createCustomItem(feature: string, hash: string, createButtonText: string, input: { name: string; dryRun?: boolean; confirmed?: boolean }) {
    const confirmedWrite = shouldRunConfirmedWrite(input, this.config.writeEnabled);
    if (!confirmedWrite) {
      return this.result(feature, "dry_run", {
        input: safeInput(input),
        reason: writeGateReason(input, this.config.writeEnabled),
        nextStep: this.config.writeEnabled
          ? `Call again with confirmed=true to open ${createButtonText}. Leave dryRun unset, or set dryRun=false.`
          : `Set CRONOMETER_ENABLE_WRITES=true to allow Cronometer ${createButtonText.toLowerCase()} writes.`,
      });
    }

    return this.withPage(feature, async (page) => {
      await this.openApp(page, hash);
      const visibleText = compactText(await this.visibleText(page), 10000);

      const created = await clickByText(page, new RegExp(`^${escapeRegExp(createButtonText)}$`, "i"));
      if (!created) {
        return this.result(feature, "needs_manual_step", { input: safeInput(input), visibleText }, `Could not find ${createButtonText}.`);
      }

      await page.waitForTimeout(1000);
      await fillLikelyName(page, input.name);

      return this.result(
        feature,
        "needs_manual_step",
        {
          input: safeInput(input),
          visibleText: compactText(await this.visibleText(page), 10000),
        },
        "Opened the create flow and filled the name when possible. Ingredient/nutrient fields need selector verification before auto-saving.",
      );
    });
  }

  private async writeViaQuickAdd(feature: string, buttonText: string, input: { dryRun?: boolean; confirmed?: boolean }) {
    const confirmedWrite = shouldRunConfirmedWrite(input, this.config.writeEnabled);
    if (!confirmedWrite) {
      return this.result(feature, "dry_run", {
        input: safeInput(input),
        reason: writeGateReason(input, this.config.writeEnabled),
        nextStep: this.config.writeEnabled
          ? `Call again with confirmed=true to open ${buttonText}. Leave dryRun unset, or set dryRun=false.`
          : `Set CRONOMETER_ENABLE_WRITES=true to allow Cronometer ${buttonText.toLowerCase()} writes.`,
      });
    }

    return this.withPage(feature, async (page) => {
      await this.openApp(page, "#diary");

      const clicked = await clickByText(page, new RegExp(`^${escapeRegExp(buttonText)}$`, "i"));
      if (!clicked) {
        return this.result(feature, "needs_manual_step", { input: safeInput(input) }, `Could not find ${buttonText}.`);
      }

      return this.result(
        feature,
        "needs_manual_step",
        {
          input: safeInput(input),
          visibleText: compactText(await this.visibleText(page), 10000),
        },
        "Opened the quick-add flow. Field selectors must be verified before auto-saving this entry type.",
      );
    });
  }

  private async confirmedPageWrite(feature: string, hash: string, input: { dryRun?: boolean; confirmed?: boolean }, warning: string) {
    const confirmedWrite = shouldRunConfirmedWrite(input, this.config.writeEnabled);
    if (!confirmedWrite) {
      return this.result(feature, "dry_run", {
        input: safeInput(input),
        hash,
        reason: writeGateReason(input, this.config.writeEnabled),
        nextStep: this.config.writeEnabled
          ? "Call again with confirmed=true after reviewing the requested change. Leave dryRun unset, or set dryRun=false."
          : "Set CRONOMETER_ENABLE_WRITES=true to allow this Cronometer write.",
      }, warning);
    }

    return this.withPage(feature, async (page) => {
      await this.openApp(page, hash);
      return this.result(feature, "needs_manual_step", {
        input: safeInput(input),
        hash,
        visibleText: compactText(await this.visibleText(page), 10000),
      }, warning);
    });
  }

  private async searchFoodUi(
    page: Page,
    query: string,
    limit: number,
    date?: string,
    options: {
      searchScope?: FoodLogInput["searchScope"];
      selectedName?: string;
      selectedSource?: string;
      provenDateStatus?: DiaryDateStatus;
    } = {},
  ): Promise<FoodSearchOutcome> {
    const dateStatus = options.provenDateStatus
      ? await this.openFoodSearchDialogOnProvenDiary(page, options.provenDateStatus)
      : await this.openFoodSearchDialog(page, date);
    if (!dateStatus.selected) return { results: [], dateStatus };

    const attempts = foodSearchTabAttempts(options.searchScope, options.selectedSource);
    let fallbackTab: string | undefined;
    let fallbackResults: SearchResult[] = [];

    for (const tab of attempts) {
      const alreadyActive = tab === "All" && foodSearchActivity(page).tab === "ALL";
      if (tab && !alreadyActive && !(await clickFoodDialogFilter(page, tab))) continue;

      const results = await searchCurrentFoodDialog(page, query, limit);
      if (results.length === 0) continue;

      if (!fallbackResults.length || tab === "Custom") {
        fallbackTab = tab;
        fallbackResults = results;
      }

      if (hasExactFoodResult(query, results) || chooseFoodLogResult({
        query,
        selectedName: options.selectedName,
        selectedSource: options.selectedSource,
      }, results).result) {
        return { results, dateStatus };
      }
    }

    if (fallbackResults.length > 0) {
      if (fallbackTab) {
        await clickFoodDialogFilter(page, fallbackTab);
      } else {
        await clickFoodDialogFilter(page, "All");
      }
      const visibleResults = await searchCurrentFoodDialog(page, query, limit);
      return { results: visibleResults.length > 0 ? visibleResults : fallbackResults, dateStatus };
    }

    return { results: [], dateStatus };
  }

  private async openFoodSearchDialog(page: Page, date?: string) {
    const dateStatus = await this.openDiary(page, date);
    if (!dateStatus.selected) return dateStatus;
    const alreadyOpen = await foodDialogIsOpen(page);
    if (!alreadyOpen) {
      await clickByText(page, /^FOOD$/i);
    }
    const ready = await waitForFoodDialogReady(page, Math.min(this.config.navigationTimeoutMs, 12000));
    return ready
      ? dateStatus
      : {
          ...dateStatus,
          selected: false,
          warning: "Food search did not become ready on the verified diary date. No food search or write was attempted.",
        };
  }

  private async openFoodSearchDialogOnProvenDiary(page: Page, proven: DiaryDateStatus) {
    if (!proven.selected) return proven;
    const alreadyOpen = await foodDialogIsOpen(page);
    if (!alreadyOpen) {
      const displayedDateLabel = await readDiaryDateLabel(page);
      if (!diaryDateLabelMatches(displayedDateLabel, proven.appliedDate, proven.currentDate)) {
        return {
          ...proven,
          selected: false,
          displayedDateLabel,
          warning: `The proven diary date changed to ${displayedDateLabel || "an unreadable label"} before food search opened. No write was attempted.`,
        };
      }
      foodSearchActivity(page).tab = undefined;
      const clicked = await clickByText(page, /^FOOD$/i);
      if (!clicked) {
        return {
          ...proven,
          selected: false,
          displayedDateLabel,
          warning: "Could not open food search from the already-proven diary document. No write was attempted.",
        };
      }
    }
    const ready = await waitForFoodDialogReady(page, Math.min(this.config.navigationTimeoutMs, 12000));
    if (ready) await waitForFoodSearchIdle(page, 50, 1500);
    return ready
      ? proven
      : {
          ...proven,
          selected: false,
          warning: "Food search did not become ready on the already-proven diary document. No write was attempted.",
        };
  }

  private async openDiary(page: Page, date?: string) {
    await this.openApp(page, "#diary");
    await this.waitForDiaryText(page).catch(() => undefined);
    return this.selectDiaryDate(page, date);
  }

  /**
   * Prefer Cronometer's own exact-date day read for a food log. Anything not
   * fully proven falls back to the document reload in openDiaryForWrite.
   */
  private async openDiaryForLog(page: Page, date: string): Promise<{
    dateStatus: DiaryDateStatus;
    day?: ServerDay;
    snapshot?: StableDiarySnapshot;
  }> {
    const onDiary = page.url() === `${CRONOMETER_ORIGIN}/#diary`;
    const fresh = !page.url().startsWith(CRONOMETER_ORIGIN);
    if (fresh) {
      await this.openApp(page, "#diary");
      await this.waitForDiaryText(page).catch(() => undefined);
    }
    if (onDiary || fresh) {
      let read = await this.readDiaryDayFromServer(page, date).catch(() => undefined);
      if (!read && await this.reloadSignedInDiary(page).catch(() => false)) {
        // Typically a page left open overnight, whose "Today" is yesterday.
        read = await this.readDiaryDayFromServer(page, date).catch(() => undefined);
      }
      if (read && this.confirmAccountByUserId(read.day.userId)) {
        return {
          ...read,
          dateStatus: {
            requestedDate: date,
            normalizedDate: date,
            currentDate: todayIso(this.config.timeZone),
            appliedDate: date,
            selected: true,
            strategy: "arrow",
            displayedDateLabel: read.snapshot.displayedDateLabel,
            contentTransitionRequired: true,
            contentTransitionVerified: true,
            serverDayVerified: true,
          },
        };
      }
    }
    return { dateStatus: await this.openDiaryForWrite(page, date) };
  }

  private async reloadSignedInDiary(page: Page) {
    await page.reload({ waitUntil: "domcontentloaded", timeout: this.config.navigationTimeoutMs });
    if (await this.waitForAppOrLogin(page) !== "authenticated") return false;
    await this.waitForDiaryText(page);
    return true;
  }

  /** Leave and re-enter the date so Cronometer must fetch it, then wait for its rows. */
  private async readDiaryDayFromServer(page: Page, date: string) {
    const today = todayIso(this.config.timeZone);
    await dismissCronometerMarketingOverlays(page);
    const closeDeadline = Date.now() + 600;
    while (await foodDialogIsOpen(page)) {
      if (Date.now() >= closeDeadline) return undefined;
      await page.waitForTimeout(40);
    }
    const shown = diaryDateLabelToIso(await readDiaryDateLabel(page), today);
    if (!shown) return undefined;
    const distance = daysBetweenIso(shown, date);
    if (Math.abs(distance) > 7) return undefined;
    const steps = distance === 0 ? [-1, 1] : Array.from({ length: Math.abs(distance) }, () => Math.sign(distance));

    let position = shown;
    let day: ServerDay | undefined;
    let snapshot: StableDiarySnapshot | undefined;
    for (const step of steps) {
      position = addDaysIso(position, step);
      const answer = observeServerDay(page, position, 2500);
      const arrow = page.locator(step < 0 ? ".diary-date-previous:visible" : ".diary-date-next:visible").first();
      if (!(await arrow.click({ timeout: 1500 }).then(() => true).catch(() => false))) return undefined;
      day = await answer;
      if (!day) return undefined;
      // Food names can arrive after the day itself. Leaving before the rows are
      // drawn lets that late answer disturb the next date's table.
      snapshot = await waitForRenderedServerDay(page, day, today, 3000);
      if (!snapshot) return undefined;
    }
    return day && snapshot && day.date === date ? { day, snapshot } : undefined;
  }

  private confirmAccountByUserId(userId: string) {
    const expectedEmail = normalizeEmail(this.config.email);
    if (!expectedEmail) return true;
    const cached = cachedAccountVerification;
    if (cached?.normalizedEmail !== expectedEmail) return false;
    if (cached.userId === undefined) {
      if (Date.now() - cached.verifiedAt >= ACCOUNT_VERIFICATION_TTL_MS) return false;
      cached.userId = userId;
      return true;
    }
    if (cached.userId !== userId) {
      cachedAccountVerification = undefined;
      return false;
    }
    cached.verifiedAt = Date.now();
    return true;
  }

  /**
   * Establish a server-backed diary date before any mutation.
   *
   * A matching "Today" label is not sufficient: the live incident showed a
   * Today-looking editor whose hidden GWT save target was still the prior day.
   * Start from a full document reload, navigate to the target, then force a
   * previous-day/target-day round trip with observed diary-table mutations.
   */
  private async openDiaryForWrite(page: Page, date?: string): Promise<DiaryDateStatus> {
    await this.openApp(page, "#diary");
    try {
      await page.reload({ waitUntil: "domcontentloaded", timeout: this.config.navigationTimeoutMs });
      await page.waitForTimeout(1200);
      await dismissCronometerMarketingOverlays(page);
      await this.waitForDiaryText(page);
    } catch (error) {
      const currentDate = todayIso(this.config.timeZone);
      const parsed = normalizeDiaryDateInput(date, currentDate);
      return {
        requestedDate: date,
        normalizedDate: parsed.date,
        currentDate,
        appliedDate: parsed.date ?? currentDate,
        selected: false,
        strategy: "not_verified",
        freshDocumentReloadVerified: false,
        roundTripVerified: false,
        warning: `Could not establish a fresh Cronometer diary document before the write: ${error instanceof Error ? error.message : "reload failed"}. No write was attempted.`,
      };
    }

    const selected = await this.selectDiaryDate(page, date);
    if (!selected.selected) {
      return {
        ...selected,
        freshDocumentReloadVerified: true,
        roundTripVerified: false,
      };
    }

    const roundTrip = await proveDiaryDateRoundTrip(
      page,
      selected.appliedDate,
      selected.currentDate,
      Math.min(this.config.navigationTimeoutMs, 15000),
    );
    return {
      ...selected,
      selected: roundTrip.verified,
      displayedDateLabel: roundTrip.displayedDateLabel,
      contentTransitionRequired: true,
      contentTransitionVerified: roundTrip.verified,
      freshDocumentReloadVerified: true,
      roundTripVerified: roundTrip.verified,
      warning: roundTrip.warning,
    };
  }

  private async selectDiaryDate(page: Page, requestedDate?: string): Promise<DiaryDateStatus> {
    const currentDate = todayIso(this.config.timeZone);
    const hasExplicitRequestedDate = Boolean(requestedDate?.trim());
    const parsed = hasExplicitRequestedDate
      ? normalizeDiaryDateInput(requestedDate, currentDate)
      : { date: currentDate };
    const base = {
      requestedDate,
      normalizedDate: parsed.date,
      currentDate,
      appliedDate: parsed.date ?? currentDate,
    };

    const initialDisplayedDateLabel = await readDiaryDateLabel(page);
    const initialDisplayedDate = diaryDateLabelToIso(initialDisplayedDateLabel, currentDate);
    if (!parsed.date) {
      return {
        ...base,
        selected: false,
        strategy: "invalid",
        warning: parsed.warning ?? "Use an ISO diary date like 2026-06-02, or today/yesterday/tomorrow.",
      };
    }

    if (!initialDisplayedDate) {
      return {
        ...base,
        selected: false,
        strategy: "not_verified",
        displayedDateLabel: initialDisplayedDateLabel,
        warning: `Cronometer's current diary date label ${initialDisplayedDateLabel || "could not be read"} was not an understood date. No date-specific write was attempted.`,
      };
    }

    const days = daysBetweenIso(initialDisplayedDate, parsed.date);
    if (days === 0) {
      const selected = diaryDateLabelMatches(initialDisplayedDateLabel, parsed.date, currentDate);
      return {
        ...base,
        selected,
        strategy: selected ? (hasExplicitRequestedDate ? "today" : "current") : "not_verified",
        steps: 0,
        displayedDateLabel: initialDisplayedDateLabel,
        warning: selected ? undefined : `Cronometer's diary date label was ${initialDisplayedDateLabel || "not visible"}; expected Today. No write was attempted.`,
      };
    }
    if (Math.abs(days) > MAX_DIARY_ARROW_DAYS) {
      return {
        ...base,
        selected: false,
        strategy: "out_of_range",
        steps: Math.abs(days),
        warning: `Requested diary date is ${Math.abs(days)} days from the displayed diary date. This hosted browser flow only auto-navigates up to ${MAX_DIARY_ARROW_DAYS} days by Cronometer's day arrows.`,
      };
    }

    const preNavigationDiary = await extractDiaryFoodEntries(page).catch(() => ({ mealSections: [], entries: [] }));
    const previousDiaryFingerprint = diaryEntriesFingerprint(preNavigationDiary);
    const direction = days > 0 ? "next" : "previous";
    for (let index = 0; index < Math.abs(days); index += 1) {
      const mutationWatchId = await armDiaryRowMutationWatch(page);
      const clicked = await clickDiaryDateArrow(page, direction);
      if (!clicked) {
        await clearDiaryRowMutationWatch(page, mutationWatchId);
        return {
          ...base,
          selected: false,
          strategy: "failed",
          steps: index,
          previousDiaryFingerprint,
          contentTransitionRequired: true,
          warning: "Could not find Cronometer's diary date arrow. No date-specific write was attempted.",
        };
      }
      const expectedStepDate = addDaysIso(initialDisplayedDate, direction === "next" ? index + 1 : -(index + 1));
      const displayedDateLabel = await waitForDiaryDateLabel(page, expectedStepDate, currentDate, 3000);
      if (!diaryDateLabelMatches(displayedDateLabel, expectedStepDate, currentDate)) {
        await clearDiaryRowMutationWatch(page, mutationWatchId);
        return {
          ...base,
          selected: false,
          strategy: "not_verified",
          steps: index + 1,
          displayedDateLabel,
          previousDiaryFingerprint,
          contentTransitionRequired: true,
          contentTransitionVerified: false,
          warning: `Clicked Cronometer's ${direction} date control, but the displayed date ${displayedDateLabel || "could not be read"} did not verify as ${expectedStepDate}. No write was attempted.`,
        };
      }
      const contentTransitionVerified = await waitForDiaryRowMutation(page, mutationWatchId, 4000);
      if (!contentTransitionVerified) {
        return {
          ...base,
          selected: false,
          strategy: "not_verified",
          steps: index + 1,
          displayedDateLabel,
          previousDiaryFingerprint,
          contentTransitionRequired: true,
          contentTransitionVerified: false,
          warning: `Cronometer changed the diary date label to ${displayedDateLabel}, but no diary-row refresh was observed. No write was attempted.`,
        };
      }
    }

    await this.waitForDiaryText(page).catch(() => undefined);
    const displayedDateLabel = await readDiaryDateLabel(page);
    const selected = diaryDateLabelMatches(displayedDateLabel, parsed.date, currentDate);
    return {
      ...base,
      selected,
      strategy: selected ? "arrow" : "not_verified",
      steps: Math.abs(days),
      displayedDateLabel,
      previousDiaryFingerprint,
      contentTransitionRequired: true,
      contentTransitionVerified: selected,
      warning: selected ? undefined : `Cronometer date navigation finished, but ${displayedDateLabel || "the missing date label"} did not verify as ${parsed.date}. No write was attempted.`,
    };
  }

  private async openApp(page: Page, hash = "", trace?: (step: string, details?: Record<string, unknown>) => void) {
    trace?.("open_app_dismiss_notice_start");
    await dismissSavedItemSuccessNotice(page);
    trace?.("open_app_dismiss_notice_done");
    // Defend against modal state left by an older server version or an
    // interrupted reused-context operation before navigating the app shell.
    trace?.("open_app_close_food_dialog_start");
    const closedFoodDialog = await closeFoodDialog(page, Math.min(this.config.navigationTimeoutMs, 10000)).catch(() => undefined);
    trace?.("open_app_close_food_dialog_done", { closedFoodDialog });
    const targetUrl = `${CRONOMETER_ORIGIN}/${hash}`;
    if (hash === "#diary" && pagesNeedingDiaryReload.has(page)) {
      await page.reload({ waitUntil: "domcontentloaded", timeout: this.config.navigationTimeoutMs });
      pagesNeedingDiaryReload.delete(page);
    }
    // Reuse the already authenticated app document within one operation.
    // Writes still establish a fresh document in openDiaryForWrite and reload
    // after Save before reporting persisted success.
    trace?.("open_app_reuse_check_start", { sameTargetUrl: page.url() === targetUrl });
    if (page.url() === targetUrl && await this.isLoggedIn(page)) {
      trace?.("open_app_reuse_account_start");
      await this.ensureConfiguredAccount(page, hash);
      trace?.("open_app_reuse_account_done");
      return;
    }
    trace?.("open_app_navigation_start");
    await gotoAllowingAbort(page, targetUrl, this.config.navigationTimeoutMs);
    trace?.("open_app_navigation_done");
    await page.waitForLoadState("domcontentloaded", { timeout: this.config.navigationTimeoutMs }).catch(() => undefined);
    trace?.("open_app_document_loaded");
    await dismissCronometerMarketingOverlays(page);
    trace?.("open_app_readiness_start");
    const readiness = await this.waitForAppOrLogin(page);
    trace?.("open_app_readiness_done", { readiness });
    if (readiness === "authenticated") {
      trace?.("open_app_account_start");
      await this.ensureConfiguredAccount(page, hash);
      trace?.("open_app_account_done");
      if (hash && !page.url().includes(hash)) {
        await gotoAllowingAbort(page, targetUrl, this.config.navigationTimeoutMs);
        await page.waitForLoadState("domcontentloaded", { timeout: this.config.navigationTimeoutMs }).catch(() => undefined);
        await page.waitForTimeout(900);
        await dismissCronometerMarketingOverlays(page);
      }
      return;
    }

    trace?.("open_app_login_start");
    await this.login(page);
    trace?.("open_app_login_done");
    await gotoAllowingAbort(page, targetUrl, this.config.navigationTimeoutMs);
    await page.waitForLoadState("domcontentloaded", { timeout: this.config.navigationTimeoutMs }).catch(() => undefined);
    await dismissCronometerMarketingOverlays(page);
    if (await this.waitForAppOrLogin(page) !== "authenticated") {
      const reason = "Cronometer login succeeded but the app page did not load.";
      this.pauseLoginAttempts(reason);
      throw new Error(reason);
    }
    await this.ensureConfiguredAccount(page, hash);
    if (hash && !page.url().includes(hash)) {
      await gotoAllowingAbort(page, targetUrl, this.config.navigationTimeoutMs);
      await page.waitForLoadState("domcontentloaded", { timeout: this.config.navigationTimeoutMs }).catch(() => undefined);
      await page.waitForTimeout(900);
      await dismissCronometerMarketingOverlays(page);
    }
  }

  private async waitForAppOrLogin(page: Page): Promise<"authenticated" | "login"> {
    // Closing a failed recipe draft retires its browser. The replacement app
    // document can finish loading after DOMContentLoaded; a fixed delay must
    // not turn that authenticated startup into another credential login.
    const deadline = Date.now() + Math.max(1, Math.min(this.config.navigationTimeoutMs, 8000));
    do {
      const remainingMs = Math.max(1, deadline - Date.now());
      const text = await page.locator("body").innerText({ timeout: Math.min(1000, remainingMs) }).catch(() => "");
      if (isLoggedInText(text)) return "authenticated";
      const failure = loginFailureReason(text);
      if (failure) {
        this.pauseLoginAttempts(failure);
        throw new Error(failure);
      }
      if (/\bWelcome Back\b|Science-backed nutrition tracking|Sign Up For Free/i.test(text)
        || /\bLog In\b/i.test(text) && /\b(Email|Password)\b/i.test(text)) {
        return "login";
      }
      const waitMs = Math.min(150, deadline - Date.now());
      if (waitMs > 0) await page.waitForTimeout(waitMs);
    } while (Date.now() < deadline);
    throw new Error("Timed out waiting for Cronometer's authenticated app or an explicit login page. No credentials were submitted.");
  }

  private async ensureConfiguredAccount(page: Page, returnHash: string) {
    const expectedEmail = normalizeEmail(this.config.email);
    if (!expectedEmail) return;

    const cached = cachedAccountVerification;
    if (
      cached?.normalizedEmail === expectedEmail
      && Date.now() - cached.verifiedAt < ACCOUNT_VERIFICATION_TTL_MS
    ) {
      return;
    }

    const currentText = await this.visibleText(page).catch(() => "");
    if (textHasEmail(currentText, expectedEmail)) {
      cachedAccountVerification = { normalizedEmail: expectedEmail, verifiedAt: Date.now(), source: "current-session" };
      return;
    }
    // Cronometer names the signed-in account when the app document starts. It is
    // the same server answer the account page renders, without a detour there.
    const signedInEmails = await signedInAccountEmails(page);
    if (signedInEmails.length === 1 && signedInEmails[0] === expectedEmail) {
      cachedAccountVerification = { normalizedEmail: expectedEmail, verifiedAt: Date.now(), source: "authenticate-response" };
      return;
    }
    const visibleEmails = extractEmails(currentText);
    if (visibleEmails.length > 0) {
      const detected = visibleEmails.map((email) => redactEmail(email)).join(", ");
      throw new Error(`Cronometer session is logged in, but not as the configured account ${redactEmail(this.config.email)}. Current page showed ${detected}.`);
    }

    if (!this.config.strictAccountVerification) {
      cachedAccountVerification = { normalizedEmail: expectedEmail, verifiedAt: Date.now(), source: "current-session:no-visible-email" };
      return;
    }

    const accountCheck = await withTimeout(
      this.verifyConfiguredAccount(page, expectedEmail, returnHash, "account-page"),
      Math.min(this.config.navigationTimeoutMs, 20000),
      "Timed out verifying the logged-in Cronometer account.",
    );
    if (accountCheck.verified) return;
    if (accountCheck.detectedEmails.length === 0) {
      throw new Error(`Cronometer session account could not be verified as the configured account ${redactEmail(this.config.email)} because no account email was visible. Strict account verification refused to continue.`);
    }

    const detected = accountCheck.detectedEmails.map((email) => redactEmail(email)).join(", ");
    throw new Error(`Cronometer session is logged in, but not as the configured account ${redactEmail(this.config.email)}. Account page showed ${detected}.`);
  }

  private async verifyConfiguredAccount(page: Page, expectedEmail: string, returnHash: string, source: string) {
    const currentText = await this.visibleText(page).catch(() => "");
    if (textHasEmail(currentText, expectedEmail)) {
      cachedAccountVerification = { normalizedEmail: expectedEmail, verifiedAt: Date.now(), source };
      return { verified: true, detectedEmails: extractEmails(currentText) };
    }

    const accountText = await this.readAccountPageText(page, returnHash);
    const detectedEmails = extractEmails(accountText);
    if (textHasEmail(accountText, expectedEmail)) {
      cachedAccountVerification = { normalizedEmail: expectedEmail, verifiedAt: Date.now(), source: `${source}:account-page` };
      return { verified: true, detectedEmails };
    }
    return { verified: false, detectedEmails };
  }

  private async readAccountPageText(page: Page, returnHash: string) {
    const timeout = Math.min(this.config.navigationTimeoutMs, 15000);
    await gotoAllowingAbort(page, `${CRONOMETER_ORIGIN}/#account`, timeout);
    await page.waitForLoadState("domcontentloaded", { timeout }).catch(() => undefined);
    await page.waitForTimeout(1200);
    const text = await waitForAccountIdentityText(page, Math.min(timeout, 8000));
    if (returnHash && returnHash !== "#account") {
      await gotoAllowingAbort(page, `${CRONOMETER_ORIGIN}/${returnHash}`, timeout).catch(() => undefined);
      await page.waitForLoadState("domcontentloaded", { timeout }).catch(() => undefined);
      await page.waitForTimeout(600).catch(() => undefined);
    }
    return text;
  }

  private async login(page: Page) {
    const backoff = this.currentLoginBackoff();
    if (Date.now() < backoff.until) {
      const waitSeconds = Math.ceil((backoff.until - Date.now()) / 1000);
      throw new Error(`Cronometer login is paused for ${waitSeconds}s to avoid more rate-limit attempts. Last failure: ${backoff.reason ?? "unknown"}`);
    }

    if (!this.config.browserProfileDir) {
      await page.context().clearCookies().catch(() => undefined);
      await gotoAllowingAbort(page, `${CRONOMETER_ORIGIN}/login/`, this.config.navigationTimeoutMs);
      await page.evaluate(() => {
        localStorage.clear();
        sessionStorage.clear();
      }).catch(() => undefined);
    }
    await gotoAllowingAbort(page, `${CRONOMETER_ORIGIN}/login/`, this.config.navigationTimeoutMs);
    await page.waitForLoadState("domcontentloaded", { timeout: this.config.navigationTimeoutMs }).catch(() => undefined);
    if (await this.waitForAppOrLogin(page) === "authenticated") return;

    if (!this.config.email || !this.config.password) {
      throw new Error("Missing CRONOMETER_EMAIL/CRONOMETER_PASSWORD.");
    }

    let emailInput = await waitForFirstVisibleLocator(page, [
      page.getByLabel(/email/i),
      page.locator("#username"),
      page.locator('input[name="username"]'),
      page.locator('input[type="email"]'),
      page.getByPlaceholder(/email/i),
    ], this.config.navigationTimeoutMs);
    let passwordInput = await waitForFirstVisibleLocator(page, [
      page.getByLabel(/^password$/i),
      page.locator("#password"),
      page.locator('input[name="password"]'),
      page.locator('input[type="password"]'),
      page.getByPlaceholder(/password/i),
    ], this.config.navigationTimeoutMs);
    if (!emailInput || !passwordInput) {
      const clickedLogin = await clickByText(page, /^Log In$/i);
      if (clickedLogin) {
        await page.waitForLoadState("domcontentloaded", { timeout: this.config.navigationTimeoutMs }).catch(() => undefined);
        await page.waitForTimeout(1200);
        emailInput = await waitForFirstVisibleLocator(page, [
          page.getByLabel(/email/i),
          page.locator("#username"),
          page.locator('input[name="username"]'),
          page.locator('input[type="email"]'),
          page.getByPlaceholder(/email/i),
        ], this.config.navigationTimeoutMs);
        passwordInput = await waitForFirstVisibleLocator(page, [
          page.getByLabel(/^password$/i),
          page.locator("#password"),
          page.locator('input[name="password"]'),
          page.locator('input[type="password"]'),
          page.getByPlaceholder(/password/i),
        ], this.config.navigationTimeoutMs);
      }
    }
    if (!emailInput || !passwordInput) {
      const loginText = compactText(await this.visibleText(page).catch(() => ""), 2000);
      if (await this.isLoggedIn(page, loginText)) return;
      const reason = `Cronometer login form did not show expected fields. Visible text: ${loginText}`;
      this.pauseLoginAttempts(reason);
      throw new Error(reason);
    }

    await emailInput.fill(this.config.email);
    await passwordInput.fill(this.config.password);
    await page.getByRole("button", { name: /log in/i }).click();
    await page.waitForLoadState("domcontentloaded", { timeout: this.config.navigationTimeoutMs }).catch(() => undefined);

    const afterLoginText = await waitForVisibleText(
      page,
      (text) => isLoggedInText(text) || Boolean(loginFailureReason(text)),
      this.config.navigationTimeoutMs,
    );
    if (!(await this.isLoggedIn(page, afterLoginText))) {
      const visibleText = compactText(afterLoginText, 1600);
      const failure = loginFailureReason(afterLoginText)
        ?? `Cronometer login did not reach the app. Check credentials, CAPTCHA, or two-factor prompts. Visible text: ${visibleText}`;
      this.pauseLoginAttempts(failure);
      throw new Error(failure);
    }

    loginBackoffUntil = 0;
    lastLoginFailure = undefined;
    clearPersistentLoginBackoff(this.config.loginBackoffFile);
    cachedStorageState = await page.context().storageState().catch(() => cachedStorageState);
    const loggedInEmail = normalizeEmail(this.config.email);
    if (loggedInEmail) {
      cachedAccountVerification = {
        normalizedEmail: loggedInEmail,
        verifiedAt: Date.now(),
        source: "fresh-credential-login",
      };
    }
  }

  private async isLoggedIn(page: Page, text?: string) {
    const bodyText = text ?? (await this.visibleText(page).catch(() => ""));
    return isLoggedInText(bodyText);
  }

  private pauseLoginAttempts(reason: string) {
    lastLoginFailure = reason;
    loginBackoffUntil = Date.now() + this.config.loginBackoffMs;
    writePersistentLoginBackoff(this.config.loginBackoffFile, loginBackoffUntil, reason);
  }

  private currentLoginBackoff() {
    const persisted = readPersistentLoginBackoff(this.config.loginBackoffFile);
    if (persisted && persisted.until > loginBackoffUntil) {
      loginBackoffUntil = persisted.until;
      lastLoginFailure = persisted.reason;
      return persisted;
    }
    if (Date.now() >= loginBackoffUntil) {
      return { until: 0, reason: undefined, source: persisted?.source ?? "none" };
    }
    return { until: loginBackoffUntil, reason: lastLoginFailure, source: "memory" as const };
  }

  private async visibleText(page: Page) {
    return page.locator("body").innerText({ timeout: this.config.navigationTimeoutMs });
  }

  private async waitForDiaryText(page: Page) {
    return waitForVisibleText(
      page,
      (text) => /\bDiary\b/i.test(text) && hasDiaryMealSections(text),
      Math.min(this.config.navigationTimeoutMs, 12000),
    );
  }

  private startBackgroundBrowserJob(
    feature: string,
    key: string,
    input: unknown,
    runner: (job: BackgroundBrowserJob) => Promise<ProviderResult>,
    safety?: { callerIdempotencyKey?: string; semanticPayload?: unknown; expectedExistingMatchCount?: number },
  ): ProviderResult {
    pruneBackgroundBrowserJobs();
    const lock = acquireOperationJournalLock(this.config.operationJournalFile);
    if (!lock.ok) {
      this.journalHealth = lock.health;
      return this.result(feature, "error", {
        browserOpened: false,
        writeAttempted: false,
        journal: this.journalHealth,
        nextAction: "repair_operation_journal",
      }, "Could not acquire the operation-journal lock, so Cronometer write was not scheduled.", "browser");
    }
    try {
    const canonicalPayload = stableJson(safety?.semanticPayload ?? input);
    const semanticKey = backgroundBrowserJobKey(feature, safety?.semanticPayload ?? input);
    const expectedCount = safety?.expectedExistingMatchCount;
    const conflictingSemanticOperation = Array.from(this.persistedOperations.values())
      .filter((operation) =>
        operation.feature === feature
        && (feature !== "log_food_plan" || operation.key !== key)
        && operation.semanticKey === semanticKey
        && ["running", "indeterminate", "completed", "failed"].includes(operation.status)
        && !persistedOperationEffectIsResolved(operation),
      )
      .sort(comparePersistedOperationsNewestFirst)[0];
    if (conflictingSemanticOperation && expectedCount === undefined) {
      return this.result(feature, "possibly_written_verify_failed", {
        operationId: conflictingSemanticOperation.id,
        state: conflictingSemanticOperation.status,
        retryable: false,
        nextAction: "poll_operation",
        operation: conflictingSemanticOperation,
        journal: this.journalHealth,
      }, "A prior unresolved operation has the same canonical write payload. Do not bypass it with a new idempotency key; call get_cronometer_operation and inspect the diary. An intentional repeat requires expectedExistingMatchCount.");
    }
    if (!this.journalHealth.durableAdmission) {
      return this.result(feature, "error", {
        browserOpened: false,
        writeAttempted: false,
        journal: this.journalHealth,
        nextAction: "repair_operation_journal",
      }, "Durable operation-journal admission is unavailable, so Cronometer write was not scheduled.", "browser");
    }

    const existingId = backgroundBrowserJobKeys.get(key);
    const existing = existingId ? backgroundBrowserJobs.get(existingId) : undefined;
    const persistedExisting = Array.from(this.persistedOperations.values())
      .filter((operation) => operation.key === key)
      .sort(comparePersistedOperationsNewestFirst)[0];
    const persistedExistingDidNotWrite = persistedOperationDefinitelyDidNotWrite(persistedExisting);
    const inputObject = input && typeof input === "object" ? input as Record<string, unknown> : {};
    const revalidateLibraryWrite = /^(create_custom_food|update_custom_food|delete_custom_food|retire_custom_food)$/.test(feature)
      && !(feature === "create_custom_food" && inputObject.duplicatePolicy === "create_new");
    const revalidatePersisted = revalidateLibraryWrite && Boolean(persistedExisting && persistedOperationIsVerifiedSuccess(persistedExisting));
    const revalidateExisting = revalidateLibraryWrite && Boolean(existing && persistedOperationIsVerifiedSuccess(existing));
    // A food can be deleted and recreated between two identical library
    // requests. Revalidate through the exact-name upsert/delete flow rather
    // than returning an old success as evidence about the current library.
    // Pending and indeterminate operations keep their no-replay protections.
    if (!revalidatePersisted && persistedExisting && !persistedExistingDidNotWrite && persistedExisting.canonicalPayload && persistedExisting.canonicalPayload !== canonicalPayload) {
      return this.result(feature, "needs_manual_step", {
        operationId: persistedExisting.id,
        idempotencyKey: safety?.callerIdempotencyKey,
        journal: this.journalHealth,
        nextAction: "use_new_idempotency_key",
      }, "This idempotency key is already bound to a different canonical payload. Use a new key after reviewing the previous operation.");
    }
    if (
      !existing
      && persistedExisting?.status === "indeterminate"
      && persistedExisting.legacyVerifierQuarantined
      && expectedCount !== undefined
    ) {
      // A caller that first observed the exact current row count can safely
      // supersede a quarantined optimistic-era record. logFoodOnPage rechecks
      // this count against its fresh round-trip baseline before committing.
      this.persistedOperations.delete(persistedExisting.id);
    } else if (!existing && persistedExisting?.status === "indeterminate") {
      return this.result(feature, "possibly_written_verify_failed", {
        operationId: persistedExisting.id,
        state: "indeterminate",
        retryable: false,
        nextAction: "inspect_diary",
        operation: persistedExisting,
      }, "A previous process started this same operation but restarted before recording a terminal result. Inspect the diary; the operation will not be replayed automatically.");
    }
    if (!existing && persistedExisting?.status === "failed" && !persistedExistingDidNotWrite) {
      return this.result(feature, "possibly_written_verify_failed", {
        operationId: persistedExisting.id,
        state: "indeterminate",
        retryable: false,
        nextAction: "inspect_diary",
        operation: persistedExisting,
      }, "A previous process recorded this same operation as failed without durable proof that no write occurred. Inspect the diary; the operation will not be replayed automatically.");
    }
    if (
      !existing
      && feature === "delete_diary_food_entry"
      && !safety?.callerIdempotencyKey
      && persistedExisting
      && !persistedExistingDidNotWrite
      && persistedOperationIsVerifiedSuccess(persistedExisting)
    ) {
      return this.result(feature, "needs_manual_step", {
        operationId: persistedExisting.id,
        returnedFromJournal: false,
        browserOpened: false,
        writeAttempted: false,
        nextAction: "use_new_idempotency_key",
      }, "A verified earlier delete has the same legacy derived key. CronoGPT will not replay that old success as current diary evidence. Inspect the diary and use a new idempotencyKey for a new user-approved delete intent.");
    }
    if (!revalidatePersisted && !existing && !persistedExistingDidNotWrite && persistedExisting?.status === "completed" && persistedExisting.result && persistedExisting.result.status !== "busy") {
      return this.result(feature, persistedExisting.result.status, {
        ...resultDataObject(persistedExisting.result),
        operationId: persistedExisting.id,
        returnedFromJournal: true,
      }, persistedExisting.result.warning, persistedExisting.result.source);
    }
    if (existing?.status === "running") {
      return this.backgroundBrowserJobAcceptedResult(feature, existing, true);
    }
    if (
      existing?.status === "completed"
      && feature === "delete_diary_food_entry"
      && !safety?.callerIdempotencyKey
      && !providerResultDefinitelyDidNotWrite(existing.result)
      && persistedOperationIsVerifiedSuccess(existing)
    ) {
      return this.result(feature, "needs_manual_step", {
        operationId: existing.id,
        backgroundJob: summarizeBackgroundBrowserJob(existing, Date.now()),
        returnedFromBackgroundJob: false,
        browserOpened: false,
        writeAttempted: false,
        nextAction: "use_new_idempotency_key",
      }, "A verified earlier delete has the same legacy derived key. CronoGPT will not replay that old success as current diary evidence. Inspect the diary and use a new idempotencyKey for a new user-approved delete intent.");
    }
    const existingDidNotWrite = existing?.status === "completed" && providerResultDefinitelyDidNotWrite(existing.result);
    if (!revalidateExisting && existing?.status === "completed" && !existingDidNotWrite && existing.result && existing.result.status !== "busy") {
      return this.result(feature, existing.result.status, {
        ...resultDataObject(existing.result),
        backgroundJob: summarizeBackgroundBrowserJob(existing, Date.now()),
        returnedFromBackgroundJob: true,
      }, existing.result.warning, existing.result.source);
    }
    if (existing?.status === "failed") {
      return this.result(feature, "error", {
        backgroundJob: summarizeBackgroundBrowserJob(existing, Date.now()),
      }, existing.error ?? "Background Cronometer browser job failed.", "browser");
    }

    if (persistedExistingDidNotWrite && persistedExisting) {
      this.persistedOperations.delete(persistedExisting.id);
    }
    if (existingDidNotWrite && existing) {
      backgroundBrowserJobs.delete(existing.id);
      if (backgroundBrowserJobKeys.get(key) === existing.id) backgroundBrowserJobKeys.delete(key);
    }

    const now = Date.now();
    const id = `bg_${now.toString(36)}_${++backgroundBrowserJobSeq}`;
    const job: BackgroundBrowserJob = {
      id,
      key,
      feature,
      status: "running",
      startedAt: now,
      updatedAt: now,
      input,
      canonicalPayload,
      callerIdempotencyKey: safety?.callerIdempotencyKey,
      semanticKey,
      effectVerifierVersion: FOOD_LOG_EFFECT_VERIFIER_VERSION,
    };
    if (!this.persistOperationJournal({ ...job })) {
      return this.result(feature, "error", {
        browserOpened: false,
        writeAttempted: false,
        journal: this.journalHealth,
        nextAction: "repair_operation_journal",
      }, "Could not durably admit the operation journal record, so Cronometer write was not scheduled.", "browser");
    }
    backgroundBrowserJobs.set(id, job);
    backgroundBrowserJobKeys.set(key, id);
    this.persistedOperations.set(id, job);

    void Promise.resolve()
      .then(() => runner(job))
      .then((result) => {
        job.status = result.status === "error" ? "failed" : "completed";
        job.result = result;
        job.error = result.status === "error" ? result.warning : undefined;
        job.updatedAt = Date.now();
        this.persistedOperations.set(job.id, { ...job });
        this.persistOperationJournal();
      })
      .catch((error) => {
        job.status = "failed";
        job.error = error instanceof Error ? error.message : String(error);
        job.updatedAt = Date.now();
        this.persistedOperations.set(job.id, { ...job });
        this.persistOperationJournal();
      });

    return this.backgroundBrowserJobAcceptedResult(feature, job, false);
    } finally {
      lock.release();
    }
  }

  private persistOperationJournal(admission?: PersistedBackgroundBrowserJob) {
    const operations = admission
      ? [...Array.from(this.persistedOperations.values()).filter((operation) => operation.id !== admission.id), admission]
      : Array.from(this.persistedOperations.values());
    const write = writeOperationJournal(this.config.operationJournalFile, operations);
    this.journalHealth = write.health;
    return write.ok;
  }

  private backgroundBrowserJobAcceptedResult(feature: string, job: BackgroundBrowserJob, alreadyRunning: boolean): ProviderResult {
    return this.result(feature, "accepted", {
      operationId: job.id,
      state: "running",
      retryable: false,
      nextAction: "poll",
      input: job.input,
      progress: job.progress,
      browserOpened: false,
      writeAttempted: false,
      writeScheduled: true,
      backgroundJob: summarizeBackgroundBrowserJob(job, Date.now()),
      alreadyRunning,
      nextStep: "Call get_cronometer_operation with this operationId until it completes or fails. Do not retry the write while it is running.",
    });
  }

  private async waitForAcceptedBackgroundJob(feature: string, result: ProviderResult, waitSeconds: number): Promise<ProviderResult> {
    if (result.status !== "accepted") return result;
    const data = resultDataObject(result);
    const backgroundJob = data.backgroundJob && typeof data.backgroundJob === "object"
      ? data.backgroundJob as { id?: unknown }
      : undefined;
    const jobId = typeof backgroundJob?.id === "string" ? backgroundJob.id : undefined;
    const waitMs = Math.max(0, Math.min(600, Math.floor(waitSeconds))) * 1000;
    if (!jobId || waitMs <= 0) return result;

    const startedAt = Date.now();
    const deadline = startedAt + waitMs;
    while (Date.now() < deadline) {
      const job = backgroundBrowserJobs.get(jobId);
      if (!job) {
        return this.result(feature, "error", {
          ...data,
          waitedForCompletionMs: Date.now() - startedAt,
        }, "Background Cronometer browser job disappeared before completion.", "browser");
      }
      if (job.status === "completed" && job.result) {
        return this.result(feature, job.result.status, {
          ...resultDataObject(job.result),
          backgroundJob: summarizeBackgroundBrowserJob(job, Date.now()),
          returnedFromBackgroundJob: true,
          waitedForCompletionMs: Date.now() - startedAt,
        }, job.result.warning, job.result.source);
      }
      if (job.status === "failed") {
        const definitelyDidNotWrite = providerResultDefinitelyDidNotWrite(job.result);
        return this.result(feature, definitelyDidNotWrite ? "error" : "possibly_written_verify_failed", {
          backgroundJob: summarizeBackgroundBrowserJob(job, Date.now()),
          returnedFromBackgroundJob: true,
          waitedForCompletionMs: Date.now() - startedAt,
          state: definitelyDidNotWrite ? "failed" : "indeterminate",
          retryable: false,
          nextAction: definitelyDidNotWrite ? "manual_resolution" : "inspect_diary",
        }, job.error ?? (definitelyDidNotWrite
          ? "Background Cronometer browser job failed before any write attempt."
          : "Background Cronometer browser job failed without proving whether a write occurred. Inspect the diary before retrying."), "browser");
      }
      await delay(50);
    }

    const job = backgroundBrowserJobs.get(jobId);
    return this.result(feature, "accepted", {
      ...data,
      backgroundJob: job ? summarizeBackgroundBrowserJob(job, Date.now()) : data.backgroundJob,
      waitedForCompletionMs: Date.now() - startedAt,
      nextStep: "The background job is still running. Call get_cronometer_operation with its operationId until it completes; do not submit the same batch again.",
    }, result.warning, result.source);
  }

  private async withPage(feature: string, handler: (page: Page) => Promise<ProviderResult>): Promise<ProviderResult> {
    if (!this.hasRunnableBrowser()) {
      return this.result(
        feature,
        "not_configured",
        {
          hasCredentials: Boolean(this.config.email && this.config.password),
          hasRemoteBrowser: Boolean(this.config.remoteWsEndpoint),
          localChromium: this.config.localChromium,
        },
        "Enable CRONOMETER_LOCAL_CHROMIUM or set REMOTE_CHROME_WS_ENDPOINT to a Browserless-compatible Chrome WebSocket endpoint.",
        "browser",
      );
    }

    const operationTimeoutMs = this.featureOperationTimeoutMs(feature);
    const queueWaitMs = this.featureQueueWaitTimeoutMs(feature);
    // Queueing, browser acquisition, retries, the UI transaction, and
    // persisted verification all consume one admitted-operation deadline.
    // This keeps graceful shutdown long enough even when a writer was queued.
    const operationDeadline = Date.now() + operationTimeoutMs;

    return enqueueBrowserJob(
      () => this.withPageAttemptWithRetry(feature, handler, operationDeadline, operationTimeoutMs),
      {
        feature,
        maxQueueWaitMs: Math.min(queueWaitMs, operationTimeoutMs),
        staleJobMs: operationTimeoutMs + 30000,
      },
    ).catch((error) => {
      const message = error instanceof Error ? error.message : "Browser automation job failed before starting.";
      const queue = releaseAndSnapshotBrowserQueue(operationTimeoutMs + queueWaitMs);
      if (/Timed out waiting .* browser queue/i.test(message)) {
        return this.browserBusyResult(feature, queue, operationTimeoutMs, message);
      }
      return this.result(feature, "error", {
        activeBrowserJobs,
        queuedBrowserJobs,
        activeBrowserJob,
        queuedBrowserJobSample: Array.from(queuedBrowserJobEntries.entries()).slice(0, 8).map(([id, job]) => ({
          id,
          feature: job.feature,
          ageMs: Date.now() - job.enqueuedAt,
        })),
      }, message, "browser");
    });
  }

  private async withPageAttemptWithRetry(
    feature: string,
    handler: (page: Page) => Promise<ProviderResult>,
    operationDeadline = Date.now() + this.featureOperationTimeoutMs(feature),
    totalTimeoutMs = this.featureOperationTimeoutMs(feature),
  ): Promise<ProviderResult> {
    const attempts = this.isShortBrowserProbe(feature)
      ? 1
      : Math.max(1, Math.min(this.config.browserRetryCount + 1, 3));
    let lastResult: ProviderResult | undefined;

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const remainingMs = operationDeadline - Date.now();
      if (remainingMs <= 0) break;
      const result = await this.withPageAttempt(feature, handler, attempt, remainingMs, totalTimeoutMs);
      lastResult = result;
      if (result.status !== "error" || attempt >= attempts || !isTransientAutomationError(result.warning ?? "")) {
        return result;
      }
      const retryDelayMs = Math.min(350 * attempt, Math.max(0, operationDeadline - Date.now()));
      if (retryDelayMs > 0) await delay(retryDelayMs);
    }

    return lastResult ?? this.result(
      feature,
      "error",
      { operationTimeoutMs: totalTimeoutMs },
      `Browser automation exhausted its shared ${totalTimeoutMs}ms operation deadline before producing a result.`,
      "browser",
    );
  }

  private async withPageAttempt(
    feature: string,
    handler: (page: Page) => Promise<ProviderResult>,
    attempt: number,
    attemptBudgetMs = this.featureOperationTimeoutMs(feature),
    totalTimeoutMs = attemptBudgetMs,
  ): Promise<ProviderResult> {
    let session: BrowserSession | undefined;
    try {
      const loginBackoff = this.currentLoginBackoff();
      if (Date.now() < loginBackoff.until && !this.storageStateInfo().usable) {
        const waitSeconds = Math.ceil((loginBackoff.until - Date.now()) / 1000);
        return this.loginPausedResult(feature, waitSeconds, loginBackoff.reason, { attempt });
      }
      const operationDeadline = Date.now() + attemptBudgetMs;
      let newSessionTimedOut = false;
      const newSessionPromise = this.newSession().then((openedSession) => {
        if (newSessionTimedOut) void closeBrowserSession(openedSession);
        return openedSession;
      });
      session = await withTimeoutCleanup(
        newSessionPromise,
        attemptBudgetMs,
        `Timed out opening Cronometer browser session within the shared ${totalTimeoutMs}ms browser-operation deadline.`,
        () => {
          newSessionTimedOut = true;
        },
      );
      // A cached page can survive many serialized operations. The possible-
      // write marker is attempt-local evidence, never permanent page state.
      resetPageWriteAttemptMarker(session.page);
      if (pagesUsedByEarlierOperation.has(session.page) && DIARY_READ_FEATURES.test(feature)) {
        pagesNeedingDiaryReload.add(session.page);
      } else {
        pagesNeedingDiaryReload.delete(session.page);
      }
      pagesUsedByEarlierOperation.add(session.page);
      const handlerTimeoutMs = Math.max(1, operationDeadline - Date.now());
      const result = await withTimeoutCleanup(
        handler(session.page),
        handlerTimeoutMs,
        `Timed out running ${feature} within the shared ${totalTimeoutMs}ms browser-operation deadline.`,
        () => closeBrowserSession(session),
      );
      cachedStorageState = await session.context.storageState().catch(() => cachedStorageState);
      // Search and editor tools deliberately leave Cronometer inside a modal
      // while they work. A reused browser must never leak that modal into the
      // next operation, where it can obscure the diary and its selected date.
      // Escape is the bounded normal path after the handler's shared
      // deadline. If it fails, retire a reusable local session instead of
      // extending the operation with another navigation.
      if (session.closeContext === false) {
        if (/^(create_recipe|update_custom_recipe)$/.test(feature) && result.status !== "ok" && !this.config.remoteWsEndpoint && this.config.reuseLocalBrowser) {
          // An unsaved recipe survives Escape and can intercept the next hash
          // navigation. Retire that page after capturing the failure, retaining
          // the authenticated storage state for the next serialized operation.
          await this.closeCachedLocalSession();
          return result;
        }
        const neutralFoodUi = await closeFoodDialog(
          session.page,
          Math.min(this.config.navigationTimeoutMs, 10000),
          false,
        ).catch(() => ({ closed: false, strategy: "error" as const }));
        if (!neutralFoodUi.closed && !this.config.remoteWsEndpoint && this.config.reuseLocalBrowser) {
          await this.closeCachedLocalSession();
        }
      }
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown browser automation error";
      if (!this.config.remoteWsEndpoint && this.config.reuseLocalBrowser) {
        await this.closeCachedLocalSession();
      }
      const loginBackoff = this.currentLoginBackoff();
      if (isLoginCooldownError(message) || Date.now() < loginBackoff.until) {
        const waitSeconds = Math.max(1, Math.ceil((loginBackoff.until - Date.now()) / 1000));
        return this.loginPausedResult(feature, waitSeconds, loginBackoff.reason ?? message, { attempt });
      }
      if (session?.page && pagesWithPossibleWrites.has(session.page)) {
        return this.result(feature, "possibly_written_verify_failed", {
          attempt,
          browserOpened: true,
          writeAttempted: true,
          retry: "A commit control was reached before the browser failed. Inspect the diary or custom-item list before retrying so a duplicate is not created.",
        }, `Cronometer automation failed after reaching a possible write control: ${message}`, "browser");
      }
      if (this.isShortBrowserProbe(feature) && isProbeTimeoutError(message)) {
        return this.result(feature, "needs_manual_step", {
          attempt,
          browserOpened: true,
          writeAttempted: false,
          retry: "Do not retry this browser preflight repeatedly. Proceed with the direct create/log workflow when nutrition data is already known, or retry once later.",
        }, message, "browser");
      }
      return this.result(feature, "error", { attempt }, message, "browser");
    } finally {
      await closeBrowserSession(session);
    }
  }

  private loginPausedResult(feature: string, waitSeconds: number, reason: string | undefined, data: Record<string, unknown> = {}) {
    const status = feature === "log_food" || feature === "log_foods" ? "not_written_login_paused" : "needs_manual_step";
    return this.result(
      feature,
      status,
      {
        ...data,
        browserOpened: false,
        writeAttempted: false,
        loginPauseSecondsRemaining: waitSeconds,
        lastLoginFailure: reason,
        retry: "Do not retry until the login cooldown expires or storage state is refreshed.",
      },
      `Cronometer login is paused for ${waitSeconds}s. No browser action was attempted.`,
      "browser",
    );
  }

  private browserBusyResult(feature: string, queue: ReturnType<typeof releaseAndSnapshotBrowserQueue>, operationTimeoutMs: number, warning?: string) {
    const activeAgeMs = queue.activeBrowserJob?.ageMs ?? 0;
    const retryAfterSeconds = queue.activeBrowserJob
      ? Math.max(5, Math.ceil(Math.max(5000, operationTimeoutMs - activeAgeMs) / 1000))
      : 5;
    return this.result(
      feature,
      "busy",
      {
        browserOpened: false,
        writeAttempted: false,
        queue,
        retryAfterSeconds,
        retry: "Retry this Cronometer browser tool after the active job finishes. Do not start another browser tool in parallel.",
      },
      warning ?? "Cronometer browser queue is busy. No browser action was attempted.",
      "browser",
    );
  }

  private featureOperationTimeoutMs(feature: string) {
    const timeoutMs = this.config.operationTimeoutMs;
    if (/^search_foods$/.test(feature)) {
      return Math.min(timeoutMs, 30000);
    }
    if (/^(refresh_cronometer_session|cronometer_stability_check|list_custom_foods|find_duplicate_custom_foods|list_custom_meals|list_custom_recipes|list_private_recipe_names)$/.test(feature)) {
      return Math.min(timeoutMs, 60000);
    }
    if (/^read_cronometer_page$/.test(feature)) {
      return Math.min(timeoutMs, 60000);
    }
    if (/^(create_recipe|update_custom_recipe|resolve_recipe_ingredients)$/.test(feature)) {
      return Math.min(timeoutMs, 210000);
    }
    return timeoutMs;
  }

  private featureQueueWaitTimeoutMs(feature: string) {
    if (/^(log_food|log_foods|delete_diary_food_entry|create_custom_food|create_and_log_custom_food|update_custom_food|delete_custom_food|retire_custom_food|update_custom_recipe|delete_custom_recipe)$/.test(feature)) {
      return Math.max(10000, Math.min(this.config.operationTimeoutMs, 180000));
    }
    if (/^(refresh_cronometer_session|cronometer_stability_check|search_foods|read_cronometer_page|list_custom_foods|find_duplicate_custom_foods|list_custom_meals|list_custom_recipes|list_private_recipe_names)$/.test(feature)) return 5000;
    if (/^(create_recipe|update_custom_recipe|resolve_recipe_ingredients)$/.test(feature)) return 45000;
    if (/^(list_custom_recipes|list_custom_foods|list_custom_meals)$/.test(feature)) return 20000;
    return 10000;
  }

  private isShortBrowserProbe(feature: string) {
    return /^(refresh_cronometer_session|cronometer_stability_check|search_foods|read_cronometer_page|list_custom_foods|find_duplicate_custom_foods|list_custom_meals|list_custom_recipes|list_private_recipe_names)$/.test(feature);
  }

  private async newSession(): Promise<BrowserSession> {
    if (!this.config.remoteWsEndpoint && this.config.reuseLocalBrowser) {
      const cached = await this.usableCachedLocalSession();
      if (cached) return cached;
    }

    if (!this.config.remoteWsEndpoint && this.config.browserProfileDir) {
      await this.closeCachedLocalSession();
      const context = await chromium.launchPersistentContext(this.config.browserProfileDir, {
        executablePath: resolveChromiumExecutablePath(this.config.chromiumExecutablePath),
        args: this.localChromiumArgs(),
        viewport: BROWSER_VIEWPORT,
        locale: "en-US",
        timezoneId: this.config.timeZone,
        headless: true,
        timeout: this.config.navigationTimeoutMs,
      });
      await this.seedPersistentProfile(context);
      const page = context.pages().find((candidate) => candidate.url().includes("cronometer.com")) ?? context.pages()[0] ?? await context.newPage();
      await blockHeavyBrowserAssets(page);
      page.setDefaultTimeout(this.config.navigationTimeoutMs);
      page.setDefaultNavigationTimeout(this.config.navigationTimeoutMs);
      const session = {
        browser: context.browser() ?? undefined,
        context,
        page,
        closeContext: this.config.reuseLocalBrowser ? false : true,
        closeBrowser: false,
      };
      if (this.config.reuseLocalBrowser) cachedLocalSession = session;
      return session;
    }

    const browser = this.config.remoteWsEndpoint
      ? await chromium.connectOverCDP(this.config.remoteWsEndpoint, {
          timeout: this.config.navigationTimeoutMs,
        })
      : await this.launchLocalChromium();
    if (this.config.remoteWsEndpoint && this.config.reuseRemoteContext) {
      const context = browser.contexts()[0] ?? await browser.newContext({
        viewport: BROWSER_VIEWPORT,
        locale: "en-US",
        timezoneId: this.config.timeZone,
        storageState: this.storageState(),
      });
      const page = context.pages().find((candidate) => candidate.url().includes("cronometer.com")) ?? context.pages()[0] ?? await context.newPage();
      await blockHeavyBrowserAssets(page);
      page.setDefaultTimeout(this.config.navigationTimeoutMs);
      page.setDefaultNavigationTimeout(this.config.navigationTimeoutMs);
      return { browser, context, page, closeContext: false, closeBrowser: false };
    }

    if (!this.config.remoteWsEndpoint && this.config.reuseLocalBrowser) {
      await this.closeCachedLocalSession();
      const context = await browser.newContext({
        viewport: BROWSER_VIEWPORT,
        locale: "en-US",
        timezoneId: this.config.timeZone,
        storageState: this.storageState(),
      });
      const page = await context.newPage();
      await blockHeavyBrowserAssets(page);
      page.setDefaultTimeout(this.config.navigationTimeoutMs);
      page.setDefaultNavigationTimeout(this.config.navigationTimeoutMs);
      cachedLocalSession = { browser, context, page, closeContext: false, closeBrowser: false };
      return cachedLocalSession;
    }

    const context = await browser.newContext({
      viewport: BROWSER_VIEWPORT,
      locale: "en-US",
      timezoneId: this.config.timeZone,
      storageState: this.storageState(),
    });
    const page = await context.newPage();
    await blockHeavyBrowserAssets(page);
    page.setDefaultTimeout(this.config.navigationTimeoutMs);
    page.setDefaultNavigationTimeout(this.config.navigationTimeoutMs);
    return { browser, context, page };
  }

  private async usableCachedLocalSession(): Promise<BrowserSession | undefined> {
    if (!cachedLocalSession) return undefined;
    if ((cachedLocalSession.browser && !cachedLocalSession.browser.isConnected()) || cachedLocalSession.page.isClosed()) {
      await this.closeCachedLocalSession();
      return undefined;
    }
    return cachedLocalSession;
  }

  private async closeCachedLocalSession() {
    const cached = cachedLocalSession;
    cachedLocalSession = undefined;
    await cached?.context.close().catch(() => undefined);
    await cached?.browser?.close().catch(() => undefined);
  }

  private hasRunnableBrowser() {
    return Boolean(this.config.remoteWsEndpoint || this.config.localChromium);
  }

  private async seedPersistentProfile(context: BrowserContext) {
    const state = this.storageStateInfo().state;
    if (!state || state.cookies.length === 0) return;

    const existingCookies = await context.cookies(CRONOMETER_ORIGIN).catch(() => []);
    const storedCronometerCookies = state.cookies.filter((cookie) => cookie.domain.includes("cronometer.com"));
    if (existingCookies.length >= storedCronometerCookies.length && storedCronometerCookies.length > 0) return;

    await context.addCookies(state.cookies).catch(() => undefined);
    const cronometerOrigins = state.origins.filter((origin) => origin.origin.startsWith(CRONOMETER_ORIGIN));
    if (cronometerOrigins.length === 0) return;

    const page = context.pages()[0] ?? await context.newPage();
    for (const origin of cronometerOrigins) {
      if (origin.localStorage.length === 0) continue;
      await page.goto(origin.origin, { waitUntil: "domcontentloaded", timeout: this.config.navigationTimeoutMs }).catch(() => undefined);
      await page.evaluate((entries) => {
        for (const entry of entries) localStorage.setItem(entry.name, entry.value);
      }, origin.localStorage).catch(() => undefined);
    }
  }

  private storageState(): ParsedStorageState | undefined {
    return this.storageStateInfo().state;
  }

  private storageStateInfo(): StorageStateInfo {
    if (cachedStorageState) {
      const stats = storageStateStats(cachedStorageState);
      return {
        configured: Boolean(this.config.storageState),
        usable: stats.usable,
        source: "warm-cache",
        state: cachedStorageState,
        cookieCount: stats.cookieCount,
        originCount: stats.originCount,
      };
    }
    if (!this.config.storageState) return { configured: false, usable: false, source: "none" };
    const raw = this.config.storageState.trim();
    try {
      const state = JSON.parse(raw.startsWith("{") ? raw : Buffer.from(raw, "base64url").toString("utf8"));
      const stats = storageStateStats(state);
      return {
        configured: true,
        usable: stats.usable,
        source: stats.usable ? "env" : "invalid",
        state: stats.state,
        cookieCount: stats.cookieCount,
        originCount: stats.originCount,
      };
    } catch {
      try {
        const state = JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
        const stats = storageStateStats(state);
        return {
          configured: true,
          usable: stats.usable,
          source: stats.usable ? "env" : "invalid",
          state: stats.state,
          cookieCount: stats.cookieCount,
          originCount: stats.originCount,
        };
      } catch {
        return { configured: true, usable: false, source: "invalid" };
      }
    }
  }

  private async launchLocalChromium() {
    return chromium.launch({
      executablePath: resolveChromiumExecutablePath(this.config.chromiumExecutablePath),
      args: this.localChromiumArgs(),
      headless: true,
      timeout: this.config.navigationTimeoutMs,
    });
  }

  private localChromiumArgs() {
    return [
        "--disable-background-networking",
        "--disable-client-side-phishing-detection",
        "--disable-component-update",
        "--disable-default-apps",
        "--disable-dev-shm-usage",
        "--disable-extensions",
        "--disable-gpu",
        "--disable-hang-monitor",
        "--disable-popup-blocking",
        "--disable-prompt-on-repost",
        "--disable-sync",
        "--disable-features=AudioServiceOutOfProcess,BackForwardCache,CalculateNativeWinOcclusion,MediaRouter,OptimizationHints,Translate",
        "--disable-application-cache",
        "--disk-cache-size=1",
        "--metrics-recording-only",
        "--mute-audio",
        "--no-first-run",
        "--no-sandbox",
        "--no-zygote",
        "--password-store=basic",
        "--renderer-process-limit=1",
        "--use-mock-keychain",
        "--blink-settings=imagesEnabled=false",
      ];
  }
}

async function clickByText(page: Page, label: string | RegExp) {
  await dismissCronometerMarketingOverlays(page);
  const candidates = [
    page.getByRole("button", { name: label }),
    page.getByRole("link", { name: label }),
    page.locator(clickableTextSelector()).filter({ hasText: label }),
    label instanceof RegExp ? page.getByText(label) : page.getByText(label, { exact: true }),
    ...(typeof label === "string" ? [page.getByText(label)] : []),
  ];

  for (const candidate of candidates) {
    if (await clickFirstVisible(candidate)) return true;
  }

  const box = await findVisibleTextClickBox(page, label);
  if (box) {
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForTimeout(300);
    return true;
  }
  return false;
}

async function gotoAllowingAbort(page: Page, url: string, timeout: number) {
  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/net::ERR_ABORTED|navigation.*interrupted/i.test(message)) throw error;
  }
}

async function clickOptionalSaveConfirmation(page: Page) {
  const dialog = page.locator(".gwt-DialogBox:visible, [role='dialog']:visible, .modal:visible, .popupContent:visible").last();
  if ((await dialog.count().catch(() => 0)) === 0 || !(await dialog.isVisible().catch(() => false))) return false;
  markPageWriteAttempted(page);
  return clickFirstVisible(dialog.locator(clickableTextSelector()).filter({ hasText: /^(SAVE|CONFIRM|YES|OK)$/i }));
}

async function dismissSavedItemSuccessNotice(page: Page) {
  const dialog = page.locator(".pretty-dialog:visible,.gwt-DialogBox:visible,[role='dialog']:visible,.popupContent:visible")
    .filter({ hasText: /Successfully (?:deleted|retired)\b/i }).last();
  if (await dialog.count() === 0) return { dismissed: false };
  const text = (await dialog.innerText()).replace(/\s+/g, " ").trim();
  if (!/^(?:Message )?Successfully (?:deleted|retired) .+ OK$/i.test(text)) return { dismissed: false };
  const ok = dialog.getByRole("button", { name: /^OK$/i });
  if (await ok.count() !== 1) return { dismissed: false };
  await ok.click({ timeout: 3000 });
  await dialog.waitFor({ state: "hidden", timeout: 3000 });
  return { dismissed: true };
}

export async function __dismissSavedItemSuccessNoticeForTests(page: Page) {
  return dismissSavedItemSuccessNotice(page);
}

const CONFIRMATION_DIALOG_SELECTOR = ".gwt-DialogBox:visible, [role='dialog']:visible, .modal:visible, .popupContent:visible";

/**
 * Clicks Delete only inside the food's own open menu. Foods with several
 * measures also show a delete control on every measure row of the editor.
 */
async function clickFoodMenuDelete(page: Page) {
  const menuItem = page.locator(".popup-menu-item:visible")
    .filter({ hasText: /^\s*DELETE (?:\/ RETIRE )?FOOD(?:\.\.\.|…)?\s*$/i });
  if (await menuItem.count() !== 1) return false;
  markPageWriteAttempted(page);
  await menuItem.click({ timeout: 3000 });
  return true;
}

/** True only for a dialog that deletes or retires a food and quotes its exact name. */
export function isFoodRemovalDialog(dialogText: string, name: string) {
  const text = normalizeCustomFoodName(dialogText);
  const target = normalizeCustomFoodName(name);
  const quoted = [`'${target}'`, `"${target}"`, `“${target}”`, `‘${target}’`].find((candidate) => text.includes(candidate));
  if (!quoted) return false;
  const question = text.replaceAll(quoted, " ");
  return /\b(?:delete|retire)\b/.test(question) && /\bfood\b/.test(question) && !/\bmeasure\b/.test(question);
}

/** Answers No to any open confirmation that is not about removing this exact food. */
async function cancelUnlessFoodRemovalDialog(page: Page, name: string) {
  const dialog = page.locator(CONFIRMATION_DIALOG_SELECTOR).last();
  if (!(await dialog.isVisible().catch(() => false))) return undefined;
  const dialogText = compactText(await dialog.innerText().catch(() => ""), 2000);
  if (isFoodRemovalDialog(dialogText, name)) return undefined;
  const cancelled = await cancelVisibleDialog(page, dialog);
  return { dialogVisible: true, dialogText, clicked: false, cancelled };
}

/**
 * Cronometer's food menu offers "Retire Food..." where it used to offer Delete.
 * Retiring asks a plain Yes/No question that quotes the food's name.
 */
async function retireOpenFoodNatively(page: Page, name: string, allowed: boolean) {
  const outcome = { offered: false, confirmed: false, dialogText: undefined as string | undefined };
  const menuItem = page.locator(".popup-menu-item:visible").filter({ hasText: /^\s*RETIRE FOOD(?:\.\.\.|…)?\s*$/i });
  if (await menuItem.count() !== 1) return outcome;
  outcome.offered = true;
  if (!allowed) {
    await page.keyboard.press("Escape");
    return outcome;
  }
  await menuItem.click({ timeout: 3000 });
  const dialog = page.getByRole("dialog").filter({ hasText: /Retire Food\?/i });
  await dialog.first().waitFor({ state: "visible", timeout: 5000 }).catch(() => undefined);
  if (await dialog.count() !== 1) {
    outcome.dialogText = (await cancelUnlessFoodRemovalDialog(page, name))?.dialogText;
    return outcome;
  }
  outcome.dialogText = compactText(await dialog.innerText(), 2000);
  const quotedName = outcome.dialogText.match(/Retire\s+[“"'](.+)[”"']\?\s+This hides it/i)?.[1];
  const yes = dialog.getByRole("button", { name: /^\s*YES\s*$/i });
  if (!quotedName || normalizeCustomFoodName(quotedName) !== normalizeCustomFoodName(name) || await yes.count() !== 1) {
    await cancelVisibleDialog(page, dialog);
    return outcome;
  }
  markPageWriteAttempted(page);
  await yes.click({ timeout: 3000 });
  await dialog.waitFor({ state: "hidden", timeout: 5000 }).catch(() => undefined);
  outcome.confirmed = true;
  return outcome;
}

interface DeleteConfirmationOutcome {
  dialogVisible: boolean;
  dialogText?: string;
  dependencyWarning: boolean;
  clicked: boolean;
  cancelled: boolean;
  blocked: boolean;
  nativeRetired: boolean;
  retirementVerified: boolean;
  retirementMessage?: string;
}

async function handleOptionalDeleteConfirmation(page: Page, name: string, ifUsed: "stop" | "retire" | "force" = "stop"): Promise<DeleteConfirmationOutcome> {
  const dialog = page.locator(".gwt-DialogBox:visible, [role='dialog']:visible, .modal:visible, .popupContent:visible").last();
  if ((await dialog.count().catch(() => 0)) === 0 || !(await dialog.isVisible().catch(() => false))) {
    return { dialogVisible: false, dependencyWarning: false, clicked: false, cancelled: false, blocked: false, nativeRetired: false, retirementVerified: false };
  }
  const dialogText = await dialog.innerText().catch(() => "");
  if (dialogText && !dialogText.toLowerCase().includes(name.toLowerCase()) && !/\b(delete|remove)\b/i.test(dialogText)) {
    return { dialogVisible: true, dialogText, dependencyWarning: false, clicked: false, cancelled: false, blocked: false, nativeRetired: false, retirementVerified: false };
  }

  const dependencyWarning = deleteDialogHasDependencyWarning(dialogText);
  if (dependencyWarning && ifUsed !== "force") {
    if (ifUsed === "retire") {
      return clickNativeRetireInDialog(page, dialog, dialogText);
    }
    const cancelled = await cancelVisibleDialog(page, dialog);
    return {
      dialogVisible: true,
      dialogText,
      dependencyWarning,
      clicked: false,
      cancelled,
      blocked: true,
      nativeRetired: false,
      retirementVerified: false,
    };
  }

  markPageWriteAttempted(page);
  const clicked = await clickFirstVisible(dialog.locator(clickableTextSelector()).filter({ hasText: /^(DELETE|REMOVE|YES|OK|CONFIRM)$/i }));
  return { dialogVisible: true, dialogText, dependencyWarning, clicked, cancelled: false, blocked: false, nativeRetired: false, retirementVerified: false };
}

async function handleNativeRetirementOnly(page: Page, name: string): Promise<DeleteConfirmationOutcome> {
  const dialog = page.locator(".gwt-DialogBox:visible, [role='dialog']:visible, .modal:visible, .popupContent:visible").last();
  if ((await dialog.count().catch(() => 0)) === 0 || !(await dialog.isVisible().catch(() => false))) {
    return { dialogVisible: false, dependencyWarning: false, clicked: false, cancelled: false, blocked: true, nativeRetired: false, retirementVerified: false };
  }
  const dialogText = await dialog.innerText().catch(() => "");
  if (dialogText && !dialogText.toLowerCase().includes(name.toLowerCase()) && !/\b(delete|retire)\b/i.test(dialogText)) {
    return { dialogVisible: true, dialogText, dependencyWarning: false, clicked: false, cancelled: false, blocked: true, nativeRetired: false, retirementVerified: false };
  }
  if (!deleteDialogHasDependencyWarning(dialogText)) {
    const cancelled = await cancelVisibleDialog(page, dialog);
    return { dialogVisible: true, dialogText, dependencyWarning: false, clicked: false, cancelled, blocked: true, nativeRetired: false, retirementVerified: false };
  }
  return clickNativeRetireInDialog(page, dialog, dialogText);
}

async function clickNativeRetireInDialog(
  page: Page,
  dialog: ReturnType<Page["locator"]>,
  dialogText: string,
): Promise<DeleteConfirmationOutcome> {
  markPageWriteAttempted(page);
  const clicked = await clickFirstVisible(dialog.locator(clickableTextSelector()).filter({ hasText: /^RETIRE$/i }));
  if (!clicked) {
    const cancelled = await cancelVisibleDialog(page, dialog);
    return {
      dialogVisible: true,
      dialogText,
      dependencyWarning: true,
      clicked: false,
      cancelled,
      blocked: true,
      nativeRetired: false,
      retirementVerified: false,
    };
  }

  const success = await waitForNativeRetirementMessage(page);
  return {
    dialogVisible: true,
    dialogText,
    dependencyWarning: true,
    clicked: true,
    cancelled: false,
    blocked: false,
    nativeRetired: true,
    retirementVerified: success.verified,
    retirementMessage: success.message,
  };
}

async function waitForNativeRetirementMessage(page: Page) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const dialogs = page.locator(".gwt-DialogBox:visible, [role='dialog']:visible, .modal:visible, .popupContent:visible");
    const count = await dialogs.count().catch(() => 0);
    for (let index = Math.max(0, count - 3); index < count; index += 1) {
      const candidate = dialogs.nth(index);
      const message = compactText(await candidate.innerText().catch(() => ""), 2000);
      if (!isNativeRetirementSuccessMessage(message)) continue;
      await clickFirstVisible(candidate.locator(clickableTextSelector()).filter({ hasText: /^(OK|CLOSE|DONE)$/i }));
      return { verified: true, message };
    }
    await page.waitForTimeout(200);
  }
  return { verified: false, message: undefined };
}

export function isNativeRetirementSuccessMessage(message: string) {
  return /\bsuccessfully\s+retired\b/i.test(message.replace(/\s+/g, " ").trim());
}

function markPageWriteAttempted(page: Page) {
  pagesWithPossibleWrites.add(page);
}

function resetPageWriteAttemptMarker(page: Page) {
  pagesWithPossibleWrites.delete(page);
}

export function __exercisePageWriteAttemptMarkerForTests(page: Page) {
  markPageWriteAttempted(page);
  const marked = pagesWithPossibleWrites.has(page);
  resetPageWriteAttemptMarker(page);
  return { marked, cleared: !pagesWithPossibleWrites.has(page) };
}

function deleteDialogHasDependencyWarning(text: string) {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return false;
  return /\b(used|in use|referenced|associated|linked|logged|diary|entries|servings|recipes|meals|history)\b/i.test(normalized)
    && /\b(delete|remove|deleting|removing)\b/i.test(normalized);
}

async function cancelVisibleDialog(page: Page, dialog: ReturnType<Page["locator"]>) {
  const clicked = await clickFirstVisible(dialog.locator(clickableTextSelector()).filter({ hasText: /^(CANCEL|NO|KEEP|CLOSE|BACK)$/i }));
  if (clicked) return true;
  await page.keyboard.press("Escape").catch(() => undefined);
  await page.waitForTimeout(350);
  return !(await dialog.isVisible().catch(() => false));
}

async function clickFirstVisible(locator: ReturnType<Page["locator"]>) {
  const count = await locator.count().catch(() => 0);
  for (let index = 0; index < Math.min(count, 12); index += 1) {
    const item = locator.nth(index);
    if (!(await item.isVisible().catch(() => false))) continue;
    await item.scrollIntoViewIfNeeded().catch(() => undefined);
    try {
      await item.click({ timeout: 2500 });
      return true;
    } catch {
      try {
        await item.click({ timeout: 2500, force: true });
        return true;
      } catch {
        // Keep trying lower-confidence candidates.
      }
    }
  }
  return false;
}

function clickableTextSelector() {
  return [
    "button",
    "a",
    "[role='button']",
    "input[type='button']",
    "input[type='submit']",
    "[onclick]",
    "[tabindex]",
    ".gwt-Button",
    ".gwt-ToggleButton",
    ".button-panel-btn",
    ".btn",
    ".clickable",
  ].join(",");
}

async function findVisibleTextClickBox(page: Page, label: string | RegExp) {
  return page.evaluate((matcher) => {
    const normalize = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").trim();
    const regex = matcher.kind === "regex" ? new RegExp(matcher.source, matcher.flags) : undefined;
    const expected = matcher.kind === "text" ? normalize(matcher.value).toLowerCase() : undefined;
    const selector = matcher.clickableSelector;

    const textMatches = (value: string) => {
      const normalized = normalize(value);
      if (!normalized) return false;
      if (regex) return regex.test(normalized);
      return Boolean(expected && normalized.toLowerCase().includes(expected));
    };

    const isVisible = (element: Element) => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };

    const depth = (element: Element) => {
      let current: Element | null = element;
      let total = 0;
      while (current) {
        total += 1;
        current = current.parentElement;
      }
      return total;
    };

    const candidates = Array.from(document.querySelectorAll("body *"))
      .filter((element): element is HTMLElement => element instanceof HTMLElement && isVisible(element))
      .map((element) => {
        const text =
          normalize(element.innerText) ||
          normalize(element.textContent) ||
          normalize(element.getAttribute("aria-label")) ||
          normalize(element.getAttribute("title")) ||
          (element instanceof HTMLInputElement ? normalize(element.value) : "");
        if (!textMatches(text)) return undefined;

        const rect = element.getBoundingClientRect();
        const clickable = element.closest(selector);
        return {
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
          score: [
            regex || text.toLowerCase() === expected ? 0 : 1,
            clickable ? 0 : 1,
            Math.round(rect.width * rect.height),
            -depth(element),
          ],
        };
      })
      .filter((candidate): candidate is NonNullable<typeof candidate> => Boolean(candidate))
      .sort((a, b) => {
        for (let index = 0; index < a.score.length; index += 1) {
          const delta = a.score[index] - b.score[index];
          if (delta !== 0) return delta;
        }
        return 0;
      });

    return candidates[0] ? {
      x: candidates[0].x,
      y: candidates[0].y,
      width: candidates[0].width,
      height: candidates[0].height,
    } : undefined;
  }, serializeTextMatcher(label));
}

function serializeTextMatcher(label: string | RegExp) {
  if (label instanceof RegExp) {
    return {
      kind: "regex" as const,
      source: label.source,
      flags: label.flags.replace(/[gy]/g, ""),
      clickableSelector: clickableTextSelector(),
    };
  }
  return {
    kind: "text" as const,
    value: label,
    clickableSelector: clickableTextSelector(),
  };
}

async function enqueueBrowserJob<T>(
  task: () => Promise<T>,
  options: { feature: string; maxQueueWaitMs: number; staleJobMs?: number },
): Promise<T> {
  releaseAndSnapshotBrowserQueue(options.staleJobMs);
  const epoch = browserQueueEpoch;
  const id = ++browserJobSeq;
  const enqueuedAt = Date.now();
  let started = false;
  let canceled = false;
  let dequeued = false;
  queuedBrowserJobs += 1;
  queuedBrowserJobEntries.set(id, { feature: options.feature, enqueuedAt });

  const dequeue = () => {
    if (dequeued) return;
    dequeued = true;
    queuedBrowserJobs = Math.max(0, queuedBrowserJobs - 1);
    queuedBrowserJobEntries.delete(id);
  };

  const result = new Promise<T>((resolve, reject) => {
    const queueTimer = setTimeout(() => {
      if (started) return;
      canceled = true;
      dequeue();
      reject(new Error(`Timed out waiting ${options.maxQueueWaitMs}ms for the Cronometer browser queue before starting ${options.feature}. Try again after the active browser job finishes.`));
    }, options.maxQueueWaitMs);

    browserQueue = browserQueue
      .catch(() => undefined)
      .then(async () => {
        if (canceled) return;
        if (epoch !== browserQueueEpoch) {
          clearTimeout(queueTimer);
          dequeue();
          reject(new Error(`Cronometer browser queue was reset before ${options.feature} started.`));
          return;
        }
        started = true;
        clearTimeout(queueTimer);
        dequeue();
        activeBrowserJobs += 1;
        activeBrowserJob = { id, feature: options.feature, startedAt: Date.now(), staleJobMs: options.staleJobMs };
        try {
          resolve(await task());
        } catch (error) {
          reject(error);
        } finally {
          if (epoch === browserQueueEpoch) {
            activeBrowserJobs = Math.max(0, activeBrowserJobs - 1);
            if (activeBrowserJob?.id === id) activeBrowserJob = undefined;
          }
        }
      });
  });

  return result;
}

export function releaseAndSnapshotBrowserQueue(staleJobMs = 240000, now = Date.now()) {
  const activeStaleJobMs = activeBrowserJob?.staleJobMs ?? staleJobMs;
  const staleActiveJob = activeBrowserJob && now - activeBrowserJob.startedAt > activeStaleJobMs
    ? { ...activeBrowserJob, ageMs: now - activeBrowserJob.startedAt, staleJobMs: activeStaleJobMs }
    : undefined;

  return {
    activeBrowserJobs,
    queuedBrowserJobs,
    activeBrowserJob: activeBrowserJob
      ? {
        ...activeBrowserJob,
        ageMs: now - activeBrowserJob.startedAt,
      }
      : undefined,
    queuedBrowserJobSample: Array.from(queuedBrowserJobEntries.entries()).slice(0, 8).map(([id, job]) => ({
      id,
      feature: job.feature,
      ageMs: now - job.enqueuedAt,
    })),
    staleActiveJob,
  };
}

export function __resetBrowserQueueForTests() {
  browserQueueEpoch += 1;
  browserQueue = Promise.resolve();
  activeBrowserJobs = 0;
  queuedBrowserJobs = 0;
  activeBrowserJob = undefined;
  queuedBrowserJobEntries.clear();
}

export function __runBrowserQueueJobForTests<T>(
  feature: string,
  task: () => Promise<T>,
  options: { maxQueueWaitMs?: number; staleJobMs?: number } = {},
) {
  return enqueueBrowserJob(task, {
    feature,
    maxQueueWaitMs: options.maxQueueWaitMs ?? 1000,
    staleJobMs: options.staleJobMs,
  });
}

export function __setActiveBrowserJobForTests(feature: string, startedAt: number) {
  activeBrowserJobs = 1;
  activeBrowserJob = { id: ++browserJobSeq, feature, startedAt };
}

function acquireOperationJournalLock(filePath?: string) {
  if (!filePath) return { ok: false, health: { configured: false, readable: true, writable: false, durableAdmission: false, reason: "No operation journal file is configured." } satisfies OperationJournalHealth, release: () => undefined };
  const lockPath = `${filePath}.lock`;
  try {
    mkdirSync(lockPath, { mode: 0o700 });
    return {
      ok: true,
      health: { configured: true, readable: true, writable: true, durableAdmission: true } satisfies OperationJournalHealth,
      release: () => { try { rmdirSync(lockPath); } catch { /* best effort */ } },
    };
  } catch (error) {
    return {
      ok: false,
      health: { configured: true, readable: existsSync(filePath), writable: false, durableAdmission: false, reason: error instanceof Error ? error.message : "Operation journal lock unavailable." } satisfies OperationJournalHealth,
      release: () => undefined,
    };
  }
}

function recoverPersistedBrowserOperation(operation: PersistedBackgroundBrowserJob): PersistedBackgroundBrowserJob {
  if (operation.status === "running") {
    return {
      ...operation,
      status: "indeterminate",
      error: "The process restarted before this operation reached a terminal state.",
    };
  }

  // Older saved-food deletes marked the page before looking for the menu
  // action. This exact branch returned only when no delete control was clicked.
  if (operation.feature === "delete_custom_food" && operation.status === "completed"
    && operation.result?.status === "needs_manual_step"
    && operation.result.warning === "Opened the actions menu but could not find a delete action.") {
    operation = { ...operation, result: { ...operation.result, data: { ...resultDataObject(operation.result), writeAttempted: false, deleteClicked: false } } };
  }

  const foodEffectFeatures = new Set([
    "log_food",
    "log_foods",
    "log_food_plan",
    "create_and_log_custom_food",
  ]);
  const legacyVerifier = !Number.isInteger(operation.effectVerifierVersion)
    || (operation.effectVerifierVersion ?? 0) < FOOD_LOG_EFFECT_VERIFIER_VERSION;
  if (
    operation.status === "completed"
    && operation.result?.status === "written"
    && foodEffectFeatures.has(operation.feature)
    && legacyVerifier
  ) {
    return {
      ...operation,
      status: "indeterminate",
      result: undefined,
      legacyVerifierQuarantined: true,
      error: "This food-write result predates the persisted exact-date/meal/amount verifier and was quarantined instead of being replayed as a success. Inspect the diary before retrying.",
    };
  }

  return operation;
}

function readOperationJournal(filePath?: string): { operations: PersistedBackgroundBrowserJob[]; health: OperationJournalHealth } {
  if (!filePath) return { operations: [], health: { configured: false, readable: true, writable: false, durableAdmission: false, reason: "No operation journal file is configured." } };
  if (!existsSync(filePath)) return { operations: [], health: { configured: true, readable: true, writable: true, durableAdmission: true } };
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as { operations?: unknown };
    if (!Array.isArray(parsed.operations)) throw new Error("missing operations array");
    const operations = parsed.operations.filter((value): value is PersistedBackgroundBrowserJob => {
      if (!value || typeof value !== "object") return false;
      const item = value as Record<string, unknown>;
      return typeof item.id === "string"
        && typeof item.key === "string"
        && typeof item.feature === "string"
        && ["running", "completed", "failed", "indeterminate"].includes(String(item.status))
        && typeof item.startedAt === "number"
        && typeof item.updatedAt === "number";
    });
    return { operations, health: { configured: true, readable: true, writable: true, durableAdmission: true } };
  } catch (error) {
    return { operations: [], health: { configured: true, readable: false, writable: false, durableAdmission: false, reason: error instanceof Error ? error.message : "Operation journal is unreadable." } };
  }
}

function writeOperationJournal(filePath: string | undefined, operations: PersistedBackgroundBrowserJob[]) {
  if (!filePath) return { ok: false, health: { configured: false, readable: true, writable: false, durableAdmission: false, reason: "No operation journal file is configured." } satisfies OperationJournalHealth };
  const maxAgeMs = 24 * 60 * 60 * 1000;
  const now = Date.now();
  // Never age or cap away an unresolved side effect or a verified idempotent
  // success. A large experiment history may bound known-safe no-write
  // diagnostics, but old crash/indeterminate and success records must continue
  // blocking blind replay.
  const durableSafetyRecords = operations
    .filter((operation) =>
      !persistedOperationEffectIsResolved(operation)
      || persistedOperationIsVerifiedSuccess(operation),
    )
    .sort(comparePersistedOperationsNewestFirst);
  const terminalHistory = operations
    .filter((operation) =>
      persistedOperationEffectIsResolved(operation)
      && !persistedOperationIsVerifiedSuccess(operation)
      && now - operation.updatedAt <= maxAgeMs,
    )
    .sort(comparePersistedOperationsNewestFirst)
    .slice(0, 100);
  const retained = [...durableSafetyRecords, ...terminalHistory].sort(comparePersistedOperationsNewestFirst);
  const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(temporaryPath, JSON.stringify({ version: 2, operations: retained }, null, 2), { mode: 0o600, flag: "wx" });
    chmodSync(temporaryPath, 0o600);
    renameSync(temporaryPath, filePath);
    chmodSync(filePath, 0o600);
    return { ok: true, health: { configured: true, readable: true, writable: true, durableAdmission: true } satisfies OperationJournalHealth };
  } catch (error) {
    try { unlinkSync(temporaryPath); } catch { /* best effort */ }
    return { ok: false, health: { configured: true, readable: existsSync(filePath), writable: false, durableAdmission: false, reason: error instanceof Error ? error.message : "Operation journal write failed." } satisfies OperationJournalHealth };
  }
}

function backgroundBrowserJobKey(feature: string, input: unknown) {
  const digest = createHash("sha256").update(stableJson(input)).digest("hex").slice(0, 24);
  return `${feature}:${digest}`;
}

function canonicalFoodLogPayload(normalized: NormalizedFoodLog) {
  return {
    date: normalized.date,
    meal: normalized.meal,
    query: normalized.query,
    selectedName: normalized.selectedName,
    selectedSource: normalized.selectedSource,
    amount: normalized.amount,
    unit: normalized.unit,
    portion: normalized.portion,
    timestamp: normalized.timestamp,
  };
}

function canonicalDiaryFoodDeletePayload(target: NormalizedDiaryFoodDelete) {
  return {
    date: target.date,
    meal: target.meal,
    name: target.name.normalize("NFKC").toLowerCase().replace(/[,()[\]{}%]/g, " ").replace(/\s+/g, " ").trim(),
    amount: target.amount,
    unit: target.unit,
    deleteCount: target.deleteCount,
  };
}

function expectedExistingMatchCount(input: unknown) {
  const value = input && typeof input === "object"
    ? (input as Record<string, unknown>).expectedExistingMatchCount
    : undefined;
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function pruneBackgroundBrowserJobs(now = Date.now()) {
  const maxAgeMs = 6 * 60 * 60 * 1000;
  const completed = Array.from(backgroundBrowserJobs.values())
    .filter((job) => job.status !== "running")
    .sort((left, right) => right.updatedAt - left.updatedAt || compareStringsOrdinal(left.id, right.id));
  const keepCompleted = new Set(completed.slice(0, 20).map((job) => job.id));

  for (const job of backgroundBrowserJobs.values()) {
    if (job.status === "running") continue;
    if (keepCompleted.has(job.id) && now - job.updatedAt <= maxAgeMs) continue;
    backgroundBrowserJobs.delete(job.id);
    if (backgroundBrowserJobKeys.get(job.key) === job.id) backgroundBrowserJobKeys.delete(job.key);
  }
}

function summarizeBackgroundBrowserJobs(now = Date.now()) {
  pruneBackgroundBrowserJobs(now);
  const jobs = Array.from(backgroundBrowserJobs.values());
  const running = jobs
    .filter((job) => job.status === "running")
    .sort((left, right) => left.startedAt - right.startedAt || compareStringsOrdinal(left.id, right.id))
    .map((job) => summarizeBackgroundBrowserJob(job, now));
  const recent = jobs
    .filter((job) => job.status !== "running")
    .sort((left, right) => right.updatedAt - left.updatedAt || compareStringsOrdinal(left.id, right.id))
    .slice(0, 10)
    .map((job) => summarizeBackgroundBrowserJob(job, now));
  return {
    runningCount: running.length,
    recentCount: recent.length,
    running,
    recent,
  };
}

function summarizeBackgroundBrowserJob(job: BackgroundBrowserJob, now = Date.now()) {
  return {
    id: job.id,
    feature: job.feature,
    status: job.status,
    startedAt: job.startedAt,
    updatedAt: job.updatedAt,
    ageMs: now - job.startedAt,
    finishedAgoMs: job.status === "running" ? undefined : now - job.updatedAt,
    result: job.result ? summarizeProviderResultForBackground(job.result) : undefined,
    error: job.error,
    progress: job.progress,
  };
}

function summarizeProviderResultForBackground(result: ProviderResult) {
  const data = resultDataObject(result);
  return {
    feature: result.feature,
    status: result.status,
    warning: result.warning,
    source: result.source,
    data: compactBackgroundResultData(data),
  };
}

function resultDataObject(result: ProviderResult): Record<string, unknown> {
  return result.data && typeof result.data === "object" && !Array.isArray(result.data)
    ? result.data as Record<string, unknown>
    : {};
}

export function providerResultDefinitelyDidNotWrite(result: ProviderResult | undefined) {
  if (!result || result.status === "written" || result.status === "already_exists" || result.status === "possibly_written_verify_failed") {
    return false;
  }
  return resultDataObject(result).writeAttempted === false;
}

function persistedOperationDefinitelyDidNotWrite(operation: PersistedBackgroundBrowserJob | undefined) {
  return Boolean(
    operation
    && ["completed", "failed"].includes(operation.status)
    && providerResultDefinitelyDidNotWrite(operation.result),
  );
}

function persistedOperationEffectIsResolved(operation: PersistedBackgroundBrowserJob) {
  if (persistedOperationDefinitelyDidNotWrite(operation)) return true;
  return persistedOperationIsVerifiedSuccess(operation);
}

function persistedOperationIsVerifiedSuccess(operation: PersistedBackgroundBrowserJob) {
  if (operation.status !== "completed" || !operation.result) return false;
  return ["written", "already_exists", "ok"].includes(operation.result.status)
    && Number.isInteger(operation.effectVerifierVersion)
    && (operation.effectVerifierVersion ?? 0) >= FOOD_LOG_EFFECT_VERIFIER_VERSION;
}

function comparePersistedOperationsNewestFirst(
  left: PersistedBackgroundBrowserJob,
  right: PersistedBackgroundBrowserJob,
) {
  return right.updatedAt - left.updatedAt
    || right.startedAt - left.startedAt
    || compareStringsOrdinal(right.id, left.id);
}

function compactBackgroundResultData(data: Record<string, unknown>) {
  const compacted: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (/^(visibleText|rawText|afterSaveText)$/i.test(key)) continue;
    if (key === "createCustomFood" || key === "logFood") {
      compacted[key] = compactNestedProviderResult(value);
      continue;
    }
    compacted[key] = value;
  }
  return compacted;
}

function compactNestedProviderResult(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const result = value as ProviderResult;
  return {
    feature: result.feature,
    status: result.status,
    warning: result.warning,
    source: result.source,
    data: resultDataObject(result).visibleText ? compactBackgroundResultData(resultDataObject(result)) : result.data,
  };
}

async function blockHeavyBrowserAssets(page: Page) {
  watchAuthentication(page);
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    const resourceType = route.request().resourceType();
    const isCronometer = url.hostname === "cronometer.com" || url.hostname.endsWith(".cronometer.com");
    if (!isCronometer || resourceType === "image" || resourceType === "media" || resourceType === "font") {
      await route.abort().catch(() => undefined);
      return;
    }
    await route.continue().catch(() => undefined);
  }).catch(() => undefined);
}

async function dismissCronometerMarketingOverlays(page: Page) {
  return page.evaluate(() => {
    const selectors = [
      ".ab-iam-root",
      ".ab-page-blocker",
      "[class*='ab-iam-root']",
    ];
    const elements = new Set<Element>();
    for (const selector of selectors) {
      for (const element of document.querySelectorAll(selector)) elements.add(element);
    }
    for (const element of elements) element.remove();
    return elements.size;
  }).catch(() => 0);
}

async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function withTimeoutCleanup<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
  onTimeout: () => void | Promise<void>,
): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  promise.catch(() => undefined);
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timeout = setTimeout(() => {
          void Promise.resolve(onTimeout()).catch(() => undefined);
          reject(new Error(message));
        }, ms);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function closeBrowserSession(session: BrowserSession | undefined) {
  if (session?.closeContext !== false) await session?.context.close().catch(() => undefined);
  if (session?.closeBrowser !== false) await session?.browser?.close().catch(() => undefined);
}

function isTransientAutomationError(message: string) {
  if (/Too Many Attempts|captcha|robot|verify|invalid|incorrect|two.factor|2fa|login is paused/i.test(message)) return false;
  if (/Timed out (running|opening)/i.test(message)) return false;
  return /Target page|context.*closed|browser.*closed|browser.*disconnected|Execution context|Navigation timeout|Timeout .* exceeded|Timed out|Protocol error|net::ERR|ECONNRESET|EPIPE/i.test(message);
}

function shouldRunConfirmedWrite(input: { dryRun?: boolean; confirmed?: boolean }, writeEnabled: boolean) {
  return writeEnabled && input.confirmed === true && input.dryRun !== true;
}

function writeGateReason(input: { dryRun?: boolean; confirmed?: boolean }, writeEnabled: boolean) {
  if (!writeEnabled) return "Cronometer writes are disabled on the server.";
  if (input.dryRun === true) return "Dry-run preview requested.";
  if (input.confirmed !== true) return "User confirmation is required before this write tool opens Cronometer.";
  return "Write gate did not pass.";
}

function writeGateReasonForFoodLog(input: { dryRun?: boolean; confirmed?: boolean }, writeEnabled: boolean, requireFoodConfirmation: boolean) {
  if (!writeEnabled) return "Cronometer writes are disabled on the server.";
  if (input.dryRun === true) return "Dry-run preview requested.";
  if (input.confirmed === false) return "The request explicitly declined confirmation.";
  if (requireFoodConfirmation && input.confirmed !== true) return "Food log confirmation is required by CRONOMETER_REQUIRE_FOOD_CONFIRMATION.";
  return "Food log write gate did not pass.";
}

function normalizedToFoodInput(normalized: NormalizedFoodLog, original: FoodLogInput): FoodLogInput {
  return {
    ...original,
    query: normalized.query,
    meal: normalized.meal,
    date: normalized.date,
    amount: normalized.portion ? undefined : normalized.amount,
    unit: normalized.portion ? undefined : normalized.unit,
    portion: original.portion,
    timestamp: normalized.timestamp,
    selectedName: normalized.selectedName,
    selectedSource: normalized.selectedSource,
    idempotencyKey: normalized.idempotencyKey,
  };
}

function duplicateNormalizedFoodLogItems(items: ReturnType<typeof normalizeFoodLogBatchItems>) {
  const bySemanticKey = new Map<string, number[]>();
  for (const item of items) {
    const normalized = item.normalized;
    const semanticKey = foodLogIdempotencyKey({
      date: normalized.date,
      meal: normalized.meal,
      query: normalized.query,
      amount: normalized.amount,
      unit: normalized.unit,
      portion: normalized.portion,
      timestamp: normalized.timestamp,
      selectedName: normalized.selectedName,
      selectedSource: normalized.selectedSource,
    });
    const indices = bySemanticKey.get(semanticKey) ?? [];
    indices.push(item.index);
    bySemanticKey.set(semanticKey, indices);
  }
  return Array.from(bySemanticKey.entries())
    .filter(([, indices]) => indices.length > 1)
    .map(([semanticKey, indices]) => ({ semanticKey, indices }));
}

function normalizeFoodLogBatchItems(input: FoodLogBatchInput, timeZone: string) {
  return (input.items ?? []).map((item, index) => {
    const merged: FoodLogInput = {
      ...item,
      date: input.date,
      meal: input.meal,
      expectedExistingMatchCount: item.expectedExistingMatchCount ?? input.expectedExistingMatchCount?.[index],
      dryRun: item.dryRun ?? input.dryRun,
      confirmed: item.confirmed ?? input.confirmed,
    };
    return {
      index,
      input: merged,
      normalized: normalizeFoodLogInput(merged, timeZone),
    };
  });
}

function summarizeBatchFoodLogResult(index: number, normalized: NormalizedFoodLog, result: ProviderResult) {
  const data = resultDataObject(result);
  const logged = data.logged && typeof data.logged === "object" ? data.logged as Record<string, unknown> : undefined;
  const selection = data.selection && typeof data.selection === "object" ? data.selection as Record<string, unknown> : undefined;
  const selectedResult = selection?.result && typeof selection.result === "object"
    ? selection.result as Record<string, unknown>
    : undefined;
  return {
    index,
    query: normalized.query,
    date: normalized.date,
    meal: normalized.meal,
    amount: normalized.amount,
    unit: normalized.unit,
    portion: normalized.portion,
    idempotencyKey: normalized.idempotencyKey,
    status: result.status,
    warning: result.warning,
    selectedName: stringValue(logged?.selectedName) ?? stringValue(selectedResult?.name) ?? normalized.selectedName,
    selectedSource: stringValue(logged?.selectedSource) ?? stringValue(selectedResult?.source) ?? normalized.selectedSource,
    queryUsed: stringValue(data.queryUsed),
    writeAttempted: data.writeAttempted === true,
    verification: data.verification,
    mealNutrition: data.mealNutrition,
    selection: result.status === "not_written_ambiguous" ? data.selection : undefined,
    nextStep: stringValue(data.nextStep),
    retry: data.retry,
  };
}

function stringValue(value: unknown) {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function foodLogBatchItemSucceeded(status: ProviderResult["status"]) {
  return status === "written" || status === "already_exists";
}

function countBatchFoodLogStatuses(statuses: Array<ProviderResult["status"]>) {
  const counts: Record<string, number> = {};
  for (const status of statuses) {
    counts[status] = (counts[status] ?? 0) + 1;
  }
  return counts;
}

function batchFoodLogStatus(statuses: Array<ProviderResult["status"]>, expectedCount: number): ProviderResult["status"] {
  if (statuses.length === 0) return "needs_manual_step";
  if (statuses.length < expectedCount) return "needs_manual_step";
  if (statuses.every(foodLogBatchItemSucceeded)) return "written";
  if (statuses.some((status) => status === "possibly_written_verify_failed")) return "possibly_written_verify_failed";
  if (statuses.some((status) => status === "error")) return "error";
  if (statuses.every((status) => status === "not_written_login_paused")) return "not_written_login_paused";
  if (statuses.every((status) => status === "not_written_not_found")) return "not_written_not_found";
  if (statuses.every((status) => status === "not_written_ambiguous")) return "not_written_ambiguous";
  if (statuses.every((status) => status === "busy")) return "busy";
  return "needs_manual_step";
}

function batchFoodLogWarning(
  status: ProviderResult["status"],
  attemptedCount: number,
  expectedCount: number,
  counts: Record<string, number>,
) {
  if (status === "written") return undefined;
  const writtenCount = (counts.written ?? 0) + (counts.already_exists ?? 0);
  if (status === "possibly_written_verify_failed") {
    return `At least one batch item may have been written but did not verify. ${writtenCount}/${expectedCount} items were written or already present. Inspect per-item statuses before retrying anything.`;
  }
  if (attemptedCount < expectedCount) {
    return `Batch stopped after ${attemptedCount}/${expectedCount} items. ${writtenCount} items were written or already present.`;
  }
  return `Batch completed with ${writtenCount}/${expectedCount} items written or already present. Inspect per-item statuses and retry only unresolved items.`;
}

function normalizeDiaryFoodDeleteInput(input: DiaryFoodDeleteInput, timeZone: string): NormalizedDiaryFoodDelete {
  return {
    original: input,
    date: normalizeFoodLogDate(input.date, timeZone),
    meal: normalizeFoodLogMeal(input.meal),
    name: input.name?.replace(/\s+/g, " ").trim() ?? "",
    amount: input.amount,
    unit: normalizeFoodLogUnit(input.unit),
    deleteCount: input.deleteCount ?? 1,
    validationIssues: [
      ...(!isValidFoodLogDate(normalizeFoodLogDate(input.date, timeZone)) ? ["Invalid diary date."] : []),
      ...(!isKnownFoodLogMeal(normalizeFoodLogMeal(input.meal)) ? [`Unsupported meal. Use one of: ${FOOD_LOG_MEALS.join(", ")}.`] : []),
      ...(input.deleteCount !== undefined && (!Number.isSafeInteger(input.deleteCount) || input.deleteCount <= 0) ? ["deleteCount must be a positive integer."] : []),
    ],
  };
}

function diaryDeleteTargetAsFoodLog(target: NormalizedDiaryFoodDelete): NormalizedFoodLog {
  return {
    original: {
      query: target.name,
      date: target.date,
      meal: target.meal,
      amount: target.amount,
      unit: target.unit,
      selectedName: target.name,
    },
    query: target.name,
    searchQueries: [target.name],
    meal: target.meal,
    date: target.date,
    amount: target.amount,
    unit: target.unit,
    selectedName: target.name,
    idempotencyKey: "",
    validationIssues: target.validationIssues,
  };
}

function verifyDiaryFoodDeletionEffect(
  beforeEntries: DiaryFoodEntry[],
  afterEntries: DiaryFoodEntry[],
  target: NormalizedFoodLog,
) {
  const beforeMatches = matchFoodLogInDiaryEntries(beforeEntries, target).matches;
  const afterMatches = matchFoodLogInDiaryEntries(afterEntries, target).matches;
  const targetCountDelta = foodLogCountDelta(beforeMatches.length, afterMatches.length, -1);
  const totalCountDelta = foodLogCountDelta(beforeEntries.length, afterEntries.length, -1);
  return {
    verified: targetCountDelta.verified && totalCountDelta.verified,
    beforeMatches,
    afterMatches,
    targetCountDelta,
    totalCountDelta,
  };
}

export function __verifyDiaryFoodDeletionEffectForTests(
  beforeEntries: DiaryFoodEntry[],
  afterEntries: DiaryFoodEntry[],
  input: DiaryFoodDeleteInput,
  timeZone = "UTC",
) {
  const target = normalizeDiaryFoodDeleteInput(input, timeZone);
  return verifyDiaryFoodDeletionEffect(beforeEntries, afterEntries, diaryDeleteTargetAsFoodLog(target));
}

function findDiaryFoodEntryMatches(text: string, target: NormalizedDiaryFoodDelete): DiaryFoodEntryMatch[] {
  const sectionText = diaryMealSectionText(text, target.meal);
  if (!sectionText) return [];
  const normalizedTargetName = normalizeFoodName(target.name);
  const lines = sectionText
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const matches: DiaryFoodEntryMatch[] = [];
  const normalizedFoodLog = diaryDeleteTargetAsFoodLog(target);

  for (let index = 0; index < lines.length; index += 1) {
    if (normalizeFoodName(lines[index]) !== normalizedTargetName) continue;
    const entryText = lines.slice(index, index + 8).join("\n");
    const verification = verifyFoodLogInDiaryText(`${target.meal}\n${entryText}`, normalizedFoodLog);
    if (verification.status === "verified") matches.push({ entryText });
  }

  return matches;
}

function diaryMealSectionText(text: string, meal: string) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim().toLowerCase() === meal.toLowerCase());
  if (start < 0) return "";
  const knownMeals = new Set(["breakfast", "lunch", "dinner", "snacks", "supplements", "health"]);
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    const normalized = lines[index].trim().toLowerCase();
    if (knownMeals.has(normalized)) {
      end = index;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

async function inspectDiaryEntrySelections(page: Page) {
  return page.evaluate(() => {
    const normalize = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").trim();
    const visible = (element: Element) => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    const dialogSelector = ".pretty-dialog,[role='dialog'],.gwt-DialogBox,.popupContent";
    const diaryTables = Array.from(document.querySelectorAll("table"))
      .filter((table) => table.querySelector(".diary-group-title") && visible(table) && !table.closest(dialogSelector));
    const diaryTableSet = new Set(diaryTables);
    const selectedControls = diaryTables.flatMap((table) => Array.from(table.querySelectorAll(
      "input[type='checkbox']:checked,[role='checkbox'][aria-checked='true']",
    ))).filter((control) => {
      const row = control.closest("tr");
      return !control.closest(dialogSelector) && Boolean(row ? visible(row) : visible(control));
    });
    const selectedRows = Array.from(document.querySelectorAll(
      "tr[aria-selected='true'],tr.selected,tr.is-selected,tr.gwt-TableRow-selected",
    )).filter((row) => {
      const table = row.closest("table");
      return Boolean(table && diaryTableSet.has(table) && visible(row) && !row.closest(dialogSelector));
    });
    const selectedEntries = new Set<Element>();
    for (const control of selectedControls) selectedEntries.add(control.closest("tr") ?? control);
    for (const row of selectedRows) selectedEntries.add(row);
    return {
      checkedControlCount: selectedControls.length,
      selectedRowIndicatorCount: selectedRows.length,
      selectedEntryCount: selectedEntries.size,
      samples: Array.from(selectedEntries).slice(0, 5).map((entry) => compactSelectionText(normalize(entry.textContent))),
    };

    function compactSelectionText(value: string) {
      return value.length > 240 ? `${value.slice(0, 237)}...` : value;
    }
  });
}

async function clearDiaryEntrySelections(page: Page) {
  const before = await inspectDiaryEntrySelections(page);
  await page.keyboard.press("Escape").catch(() => undefined);
  await page.waitForTimeout(150);
  const afterEscape = await inspectDiaryEntrySelections(page);
  let checkedControlClicks = 0;

  // Only checkbox-like controls are safe to toggle automatically. A selected
  // row without one is reported and blocks the delete instead of guessing that
  // clicking it again will deselect rather than open an editor.
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const controls = page.locator([
      "table:has(.diary-group-title) input[type='checkbox']:checked",
      "table:has(.diary-group-title) [role='checkbox'][aria-checked='true']",
    ].join(","));
    const count = await controls.count().catch(() => 0);
    let clicked = false;
    for (let index = 0; index < count; index += 1) {
      const control = controls.nth(index);
      const belongsToVisibleDiary = await control.evaluate((element) => {
        const dialog = element.closest(".pretty-dialog,[role='dialog'],.gwt-DialogBox,.popupContent");
        const table = element.closest("table");
        const row = element.closest("tr");
        if (dialog || !table?.querySelector(".diary-group-title")) return false;
        const subject = row ?? element;
        const style = window.getComputedStyle(subject);
        const rect = subject.getBoundingClientRect();
        return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
      }).catch(() => false);
      if (!belongsToVisibleDiary) continue;
      clicked = await control.click({ force: true }).then(() => true).catch(async () =>
        control.evaluate((element) => {
          if (!(element instanceof HTMLElement)) return false;
          element.click();
          return true;
        }).catch(() => false));
      if (clicked) {
        checkedControlClicks += 1;
        await page.waitForTimeout(150);
        break;
      }
    }
    if (!clicked) break;
  }

  const after = await inspectDiaryEntrySelections(page);
  return {
    cleared: after.selectedEntryCount === 0,
    before,
    afterEscape,
    after,
    checkedControlClicks,
  };
}

export async function __clearDiaryEntrySelectionsForTests(page: Page) {
  return clearDiaryEntrySelections(page);
}

async function clickDiaryFoodEntryRow(page: Page, target: NormalizedDiaryFoodDelete) {
  const rows = page.locator("tr");
  const scopedRowIndices = await rows.evaluateAll((elements, requestedMeal) => {
    const normalize = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
    const knownMeals = new Set(["breakfast", "lunch", "dinner", "snacks", "supplements"]);
    const visible = (element: Element) => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    let currentTable: Element | null = null;
    let currentMeal = "";
    const indices: number[] = [];
    elements.forEach((row, index) => {
      const table = row.closest("table");
      if (table !== currentTable) {
        currentTable = table;
        currentMeal = "";
      }
      if (!visible(row) || row.closest(".pretty-dialog,[role='dialog'],.gwt-DialogBox,.popupContent")) return;
      const title = normalize(row.querySelector(".diary-group-title")?.textContent);
      if (title) {
        currentMeal = knownMeals.has(title) ? title : "";
        return;
      }
      if (currentMeal === normalize(requestedMeal)) indices.push(index);
    });
    return indices;
  }, target.meal).catch(() => [] as number[]);

  for (const index of scopedRowIndices) {
    const row = rows.nth(index);
    const rowText = await row.innerText().catch(() => "");
    if (!rowText || !normalizeFoodName(rowText).includes(normalizeFoodName(target.name))) continue;
    if (!findDiaryFoodEntryMatches(`${target.meal}\n${rowText}`, target).length) continue;
    await row.scrollIntoViewIfNeeded().catch(() => undefined);
    // Click the uniquely identified food-name cell, not a fixed offset into
    // the row. Cronometer's leading cells can be timestamp/amount editors; a
    // click there may look successful to Playwright without selecting the
    // diary entry in GWT's internal selection model.
    const cells = row.locator("td,[role='gridcell'],[role='cell']");
    const exactNameCellIndices = await cells.evaluateAll((elements, requestedName) => {
      const normalize = (value: string | null | undefined) => (value ?? "")
        .replace(/\u00a0/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase();
      const expected = normalize(requestedName);
      return elements.flatMap((element, cellIndex) => normalize(element.textContent) === expected ? [cellIndex] : []);
    }, target.name).catch(() => [] as number[]);
    if (exactNameCellIndices.length !== 1) {
      return {
        clicked: false as const,
        targetCorrelated: false as const,
        warning: exactNameCellIndices.length > 1
          ? "The matching diary row exposed more than one exact food-name cell. Refused to guess which cell selects the entry."
          : "The matching diary row did not expose one exact food-name cell. Refused to click an editable amount or timestamp cell.",
        rowText: compactText(rowText, 500),
      };
    }
    const nameCell = cells.nth(exactNameCellIndices[0]);
    const clicked = await nameCell.click().then(() => true).catch(async () =>
      nameCell.click({ force: true }).then(() => true).catch(() => false));
    if (!clicked) {
      return {
        clicked: false as const,
        targetCorrelated: false as const,
        warning: "Could not click the uniquely matched diary food-name cell.",
        rowText: compactText(rowText, 500),
      };
    }
    await page.waitForTimeout(500);
    return {
      clicked: true as const,
      targetCorrelated: true as const,
      strategy: "exact-food-name-cell" as const,
      rowText: compactText(rowText, 500),
      clickedCellText: target.name,
    };
  }

  return {
    clicked: false as const,
    warning: "Could not prove a matching row inside the requested diary meal section. Refused to use a global food-name click.",
  };
}

export async function __clickDiaryFoodEntryRowForTests(
  page: Page,
  input: DiaryFoodDeleteInput,
  timeZone = "UTC",
) {
  return clickDiaryFoodEntryRow(page, normalizeDiaryFoodDeleteInput(input, timeZone));
}

/**
 * Prove selection without depending on Cronometer's obfuscated GWT row class.
 *
 * The Delete key is a safe probe: Cronometer does not mutate the diary until
 * the subsequent confirmation is accepted. An exact confirmation appearing
 * after a fresh-document, exact-target click is stronger evidence than a CSS
 * class name and remains fail-closed when the click did not select an entry.
 */
async function proveTargetedDiaryEntrySelection(
  page: Page,
  dateStatus: DiaryDateStatus,
  click: { clicked: boolean; targetCorrelated?: boolean; strategy?: string },
): Promise<{
  verified: boolean;
  strategy: "structural-indicator-and-confirmation" | "fresh-targeted-click-and-confirmation" | "not_verified";
  selectedAfterClick: Awaited<ReturnType<typeof inspectDiaryEntrySelections>>;
  deleteTrigger?: Awaited<ReturnType<typeof triggerSelectedDiaryEntryDelete>>;
  warning?: string;
}> {
  const selectedAfterClick = await inspectDiaryEntrySelections(page);
  if (!dateStatus.freshDocumentReloadVerified || !dateStatus.roundTripVerified || !click.clicked || !click.targetCorrelated) {
    return {
      verified: false,
      strategy: "not_verified",
      selectedAfterClick,
      warning: "The delete selection was not rooted in a fresh, exact-date diary document and one exact food-name-cell click. No delete command was sent.",
    };
  }
  if (selectedAfterClick.selectedEntryCount > 1) {
    return {
      verified: false,
      strategy: "not_verified",
      selectedAfterClick,
      warning: "Selecting the target exposed more than one selected diary row. No delete command was sent.",
    };
  }

  const deleteTrigger = await triggerSelectedDiaryEntryDelete(page);
  if (!deleteTrigger.triggered) {
    return {
      verified: false,
      strategy: "not_verified",
      selectedAfterClick,
      deleteTrigger,
      warning: "The exact target-row click did not open Cronometer's selected-entry delete confirmation. No delete was confirmed.",
    };
  }
  return {
    verified: true,
    strategy: selectedAfterClick.selectedEntryCount === 1
      ? "structural-indicator-and-confirmation"
      : "fresh-targeted-click-and-confirmation",
    selectedAfterClick,
    deleteTrigger,
  };
}

export async function __proveTargetedDiaryEntrySelectionForTests(
  page: Page,
  dateStatus: DiaryDateStatus,
  click: { clicked: boolean; targetCorrelated?: boolean; strategy?: string },
) {
  return proveTargetedDiaryEntrySelection(page, dateStatus, click);
}

async function confirmSelectedDiaryEntryDelete(page: Page) {
  const text = await page.locator("body").innerText({ timeout: 2000 }).catch(() => "");
  const expected = /Delete Items\?\s*Delete the selected entries\?/i.test(text);
  if (!expected) {
    return {
      confirmed: false as const,
      dialogText: compactText(text.match(/Delete[\s\S]{0,400}/i)?.[0] ?? text, 700),
      warning: "Expected Cronometer's selected-entry delete confirmation did not appear.",
    };
  }

  const ok = page.getByText(/^OK$/).last();
  if (!(await ok.isVisible().catch(() => false))) {
    return {
      confirmed: false as const,
      dialogText: compactText(text.match(/Delete[\s\S]{0,400}/i)?.[0] ?? text, 700),
      warning: "Delete confirmation appeared, but the OK button was not visible.",
    };
  }
  markPageWriteAttempted(page);
  await ok.click().catch(async () => ok.click({ force: true }));
  return {
    confirmed: true as const,
    dialogText: "Delete Items? Delete the selected entries?",
  };
}

async function triggerSelectedDiaryEntryDelete(page: Page) {
  // Cronometer documents Delete as the web diary's selected-entry action.
  // Backspace and broad visible "delete" fallbacks can target an inline editor
  // or an unrelated menu, so determinism requires this single stable action.
  const pressed = await page.keyboard.press("Delete").then(() => true).catch(() => false);
  if (!pressed) {
    return { triggered: false as const, attempts: ["keyboard:Delete"], warning: "Could not send the Delete key to the exact selected diary row." };
  }
  await page.waitForTimeout(700);
  if (await deleteConfirmationVisible(page)) {
    return { triggered: true as const, strategy: "keyboard:Delete" as const, attempts: [] as string[] };
  }
  return {
    triggered: false as const,
    attempts: ["keyboard:Delete"],
    warning: "Delete did not open Cronometer's exact selected-entry confirmation.",
  };
}

async function deleteConfirmationVisible(page: Page) {
  const text = await page.locator("body").innerText({ timeout: 1200 }).catch(() => "");
  return /Delete Items\?\s*Delete the selected entries\?/i.test(text);
}

async function extractDiaryFoodEntries(page: Page): Promise<{ mealSections: string[]; entries: DiaryFoodEntry[]; mealNutrition?: DiaryMealNutrition[] }> {
  return page.evaluate((knownMeals) => {
    const normalize = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").replace(/\u00a0/g, " ").trim();
    const numberValue = (value: string | null | undefined) => {
      const normalized = normalize(value).replace(/,/g, "");
      return /^[-+]?(?:\d+\.?\d*|\.\d+)$/.test(normalized) ? Number(normalized) : undefined;
    };
    const visible = (element: Element) => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    const mealSet = new Set(knownMeals.map((meal) => meal.toLowerCase()));
    const mealSections: string[] = [];
    const entries: DiaryFoodEntry[] = [];
    const mealNutrition: DiaryMealNutrition[] = [];
    let currentMeal: string | undefined;
    let currentTable: Element | null = null;

    for (const row of Array.from(document.querySelectorAll("tr"))) {
      if (!visible(row)) continue;
      // Food-editor/search dialogs also contain tables and can temporarily
      // mirror the requested amount/meal before the server has committed it.
      // They are never diary evidence.
      if (row.closest(".pretty-dialog,[role='dialog'],.gwt-DialogBox,.popupContent")) continue;
      const table = row.closest("table");
      if (table !== currentTable) {
        currentTable = table;
        currentMeal = undefined;
      }
      // Never carry a meal heading into a neighboring nutrition/search table.
      // Only a table containing Cronometer's semantic diary group marker can
      // contribute persisted diary rows.
      if (!table || !table.querySelector(".diary-group-title")) continue;
      const title = normalize(row.querySelector(".diary-group-title")?.textContent);
      if (title) {
        currentMeal = mealSet.has(title.toLowerCase())
          ? knownMeals.find((meal) => meal.toLowerCase() === title.toLowerCase())
          : undefined;
        if (currentMeal && !mealSections.includes(currentMeal)) mealSections.push(currentMeal);
        if (currentMeal) {
          const header = normalize((row as HTMLElement).innerText);
          const metric = (pattern: RegExp) => {
            const match = header.match(pattern);
            return match ? Number(match[1].replace(/,/g, "")) : undefined;
          };
          const energyKcal = metric(/([\d,.]+)\s*kcal\b/i);
          const proteinG = metric(/([\d,.]+)\s*g\s*protein\b/i);
          const carbsG = metric(/([\d,.]+)\s*g\s*(?:net\s*)?carbs\b/i);
          const fatG = metric(/([\d,.]+)\s*g\s*fat\b/i);
          if ([energyKcal, proteinG, carbsG, fatG].every((value) => value !== undefined && Number.isFinite(value) && value >= 0)) {
            mealNutrition.push({ meal: currentMeal, energyKcal: energyKcal!, proteinG: proteinG!, carbsG: carbsG!, fatG: fatG!, rounded: true, source: "persisted_diary_meal_header" });
          }
        }
        continue;
      }
      if (!currentMeal) continue;
      const cells = Array.from(row.children).filter((cell): cell is HTMLElement => cell instanceof HTMLElement);
      if (cells.length < 6) continue;
      const name = normalize(cells[1]?.innerText);
      if (!name) continue;
      const amount = numberValue(cells[2]?.innerText);
      const unit = normalize(cells[3]?.innerText) || undefined;
      const energy = numberValue(cells[4]?.innerText);
      const energyUnit = normalize(cells[5]?.innerText);
      entries.push({
        meal: currentMeal,
        name,
        amount,
        unit,
        energyKcal: /^kcal$/i.test(energyUnit) ? energy : undefined,
      });
    }

    return { mealSections, entries, mealNutrition };
  }, [...FOOD_LOG_MEALS]);
}

async function waitForStableDiaryFoodEntries(
  page: Page,
  expectedDate: string,
  currentDate: string,
  timeoutMs: number,
  stableForMs: number,
) {
  const deadline = Date.now() + timeoutMs;
  let lastKey = "";
  let stableSince = 0;
  let identicalSamples = 0;
  let displayedDateLabel = "";
  let diary: Awaited<ReturnType<typeof extractDiaryFoodEntries>> = { mealSections: [], entries: [] };

  while (Date.now() < deadline) {
    displayedDateLabel = await readDiaryDateLabel(page);
    diary = await extractDiaryFoodEntries(page).catch(() => ({ mealSections: [], entries: [] }));
    const exactDate = diaryDateLabelMatches(displayedDateLabel, expectedDate, currentDate);
    const completeStructure = FOOD_LOG_MEALS.every((meal) => diary.mealSections.includes(meal));
    const key = JSON.stringify({ displayedDateLabel, mealSections: diary.mealSections, entries: diary.entries, mealNutrition: diary.mealNutrition });

    if (exactDate && completeStructure && key === lastKey) {
      identicalSamples += 1;
      if (stableSince > 0 && identicalSamples >= 3 && Date.now() - stableSince >= stableForMs) {
        return {
          stable: true as const,
          expectedDate,
          displayedDateLabel,
          stableForMs: Date.now() - stableSince,
          identicalSamples,
          diary,
        };
      }
    } else if (exactDate && completeStructure) {
      lastKey = key;
      stableSince = Date.now();
      identicalSamples = 1;
    } else {
      lastKey = "";
      stableSince = 0;
      identicalSamples = 0;
    }

    await page.waitForTimeout(250);
  }

  return {
    stable: false as const,
    expectedDate,
    displayedDateLabel,
    stableForMs: stableSince > 0 ? Date.now() - stableSince : 0,
    identicalSamples,
    diary,
    warning: diaryDateLabelMatches(displayedDateLabel, expectedDate, currentDate)
      ? "The diary row structure did not remain identical long enough to prove a settled read."
      : `The displayed diary date ${displayedDateLabel || "could not be read"} did not remain on ${expectedDate}.`,
  };
}

type StableDiarySnapshot = Extract<Awaited<ReturnType<typeof waitForStableDiaryFoodEntries>>, { stable: true }>;

/** The table is settled when it shows exactly the servings the server returned. */
async function waitForRenderedServerDay(
  page: Page,
  day: ServerDay,
  currentDate: string,
  timeoutMs: number,
): Promise<StableDiarySnapshot | undefined> {
  const startedAt = Date.now();
  let lastKey = "";
  while (Date.now() - startedAt < timeoutMs) {
    const displayedDateLabel = await readDiaryDateLabel(page);
    const diary = await extractDiaryFoodEntries(page).catch(() => ({ mealSections: [] as string[], entries: [] as DiaryFoodEntry[] }));
    const matchesServer = diaryDateLabelMatches(displayedDateLabel, day.date, currentDate)
      && FOOD_LOG_MEALS.every((meal) => {
        const rows = diary.entries.filter((entry) => entry.meal === meal);
        const servings = day.servings.filter((serving) => serving.meal === meal);
        const rowGrams = rows.filter((row) => row.unit === "g").map((row) => row.amount ?? Number.NaN);
        return diary.mealSections.includes(meal)
          && rows.length === servings.length
          && rowGrams.every((grams) => servings.some((serving) => Math.abs(serving.grams - grams) <= 0.01));
      });
    const key = matchesServer ? JSON.stringify(diary) : "";
    if (key && key === lastKey) {
      return { stable: true, expectedDate: day.date, displayedDateLabel, stableForMs: Date.now() - startedAt, identicalSamples: 2, diary };
    }
    lastKey = key;
    await page.waitForTimeout(50);
  }
  return undefined;
}

function foodLogTimer() {
  const startedAt = Date.now();
  let previous = startedAt;
  const stages: Record<string, number> = {};
  return {
    mark: (stage: string) => {
      const now = Date.now();
      stages[stage] = now - previous;
      previous = now;
    },
    finish: (status: string) => {
      const timings = { ...stages, total: Date.now() - startedAt };
      console.log(JSON.stringify({ feature: "log_food", status, timingsMs: timings }));
      return timings;
    },
  };
}

interface PersistedFoodLogVerificationOptions {
  commitWatch?: CommitWatch;
  readServerDay?: (added: AddServingRequest) => Promise<{ day: ServerDay; snapshot: StableDiarySnapshot } | undefined>;
  mark?: (stage: string) => void;
  page: Page;
  editor: ReturnType<Page["locator"]>;
  normalized: NormalizedFoodLog;
  beforeMatchCount?: number;
  timeZone: string;
  navigationTimeoutMs: number;
  selectDiaryDate: () => Promise<DiaryDateStatus>;
  settleMs?: number;
  postReloadMs?: number;
  stableForMs?: number;
  snapshotTimeoutMs?: number;
}

/**
 * Commit and verify against a fresh server-backed diary document. Keeping the
 * click/reload/count-delta transaction in one shared function lets the DOM
 * regression exercise the exact production evidence path.
 */
async function commitAndVerifyPersistedFoodLog(options: PersistedFoodLogVerificationOptions) {
  const {
    page,
    editor,
    normalized,
    beforeMatchCount,
    timeZone,
    navigationTimeoutMs,
    selectDiaryDate,
    commitWatch,
    readServerDay,
    mark,
    settleMs = 4000,
    postReloadMs = 1200,
    stableForMs = 2500,
    snapshotTimeoutMs = Math.min(navigationTimeoutMs, 15000),
  } = options;

  markPageWriteAttempted(page);
  const saved = await commitFoodEditor(editor);
  if (!saved) {
    return {
      saved: false as const,
      blockedReason: undefined,
      persistedStructureVerified: false,
      timestampPersistenceVerified: !normalized.timestamp,
      countVerified: false,
    };
  }

  const acknowledged = await commitWatch?.acknowledged(8000) ?? false;
  mark?.("save_request");
  const blockedReason = commitWatch?.blocked();
  if (blockedReason) {
    return {
      saved: false as const,
      blockedReason,
      persistedStructureVerified: false,
      timestampPersistenceVerified: !normalized.timestamp,
      countVerified: false,
    };
  }

  let persistedDateStatus: DiaryDateStatus | undefined;
  let persistedSnapshot: Awaited<ReturnType<typeof waitForStableDiaryFoodEntries>> | undefined;
  let persistenceWarning: string | undefined;
  let verificationMethod: "server_day_read" | "document_reload" = "document_reload";

  // Fast evidence: the server acknowledged this exact write, a later read of
  // the same date gained exactly that one serving, and the table shows it.
  const added = commitWatch?.added();
  const serverRead = acknowledged && added && readServerDay
    ? await readServerDay(added).catch(() => undefined)
    : undefined;
  if (serverRead && beforeMatchCount !== undefined
    && foodLogCountDelta(beforeMatchCount, matchFoodLogInDiaryEntries(serverRead.snapshot.diary.entries, normalized).count).verified) {
    verificationMethod = "server_day_read";
    persistedSnapshot = serverRead.snapshot;
    persistedDateStatus = {
      requestedDate: normalized.date,
      normalizedDate: normalized.date,
      currentDate: todayIso(timeZone),
      appliedDate: normalized.date,
      selected: true,
      strategy: "arrow",
      displayedDateLabel: serverRead.snapshot.displayedDateLabel,
      serverDayVerified: true,
    };
  } else {
    // Cronometer may briefly render the editor's draft as an optimistic diary
    // row. Only a full reload plus repeated, exact structured reads can turn a
    // possible write into a reported success.
    await page.waitForTimeout(acknowledged ? 0 : settleMs);
    try {
      await page.reload({ waitUntil: "domcontentloaded", timeout: navigationTimeoutMs });
      await page.waitForTimeout(postReloadMs);
      persistedDateStatus = await selectDiaryDate();
      if (persistedDateStatus.selected) {
        persistedSnapshot = await waitForStableDiaryFoodEntries(
          page,
          normalized.date,
          todayIso(timeZone),
          snapshotTimeoutMs,
          stableForMs,
        );
      } else {
        persistenceWarning = persistedDateStatus.warning;
      }
    } catch (error) {
      persistenceWarning = error instanceof Error ? error.message : "Cronometer failed during the persisted diary reload.";
    }
  }
  mark?.("verify");

  const afterDiary = persistedSnapshot?.stable ? persistedSnapshot.diary : undefined;
  const afterText = afterDiary ? JSON.stringify(afterDiary.entries) : "";
  const afterMatch = afterDiary?.mealSections.length
    ? matchFoodLogInDiaryEntries(afterDiary.entries, normalized)
    : undefined;
  const visibleText = afterText || await page.locator("body").innerText().catch(() => "");
  const verification = afterMatch?.verification
    ?? verifyFoodLogInDiaryText(visibleText, normalized);
  const countDelta = beforeMatchCount !== undefined && afterMatch
    ? foodLogCountDelta(beforeMatchCount, afterMatch.count)
    : undefined;
  const persistedStructureVerified = Boolean(
    persistedDateStatus?.selected
    && persistedSnapshot?.stable
    && afterDiary
    && FOOD_LOG_MEALS.every((meal) => afterDiary.mealSections.includes(meal)),
  );
  // The current diary rows do not expose time. Timestamped writes therefore
  // receive real-key-event and delayed precommit protection, but cannot be
  // reported as fully verified until Cronometer exposes server-backed time.
  const timestampPersistenceVerified = !normalized.timestamp;
  const countVerified = persistedStructureVerified
    && countDelta?.verified === true
    && timestampPersistenceVerified;

  return {
    saved: true as const,
    verificationMethod,
    persistedDateStatus,
    persistedSnapshot,
    persistenceWarning,
    afterDiary,
    afterMatch,
    verification,
    countDelta,
    persistedStructureVerified,
    timestampPersistenceVerified,
    countVerified,
  };
}

export async function __commitAndVerifyPersistedFoodLogForTests(
  page: Page,
  normalized: NormalizedFoodLog,
  beforeMatchCount: number,
  timeZone: string,
  options: {
    editorSelector?: string;
    navigationTimeoutMs?: number;
    settleMs?: number;
    postReloadMs?: number;
    stableForMs?: number;
    snapshotTimeoutMs?: number;
  } = {},
) {
  const currentDate = todayIso(timeZone);
  return commitAndVerifyPersistedFoodLog({
    page,
    editor: page.locator(options.editorSelector ?? ".pretty-dialog,[role='dialog']").first(),
    normalized,
    beforeMatchCount,
    timeZone,
    navigationTimeoutMs: options.navigationTimeoutMs ?? 3000,
    settleMs: options.settleMs ?? 50,
    postReloadMs: options.postReloadMs ?? 50,
    stableForMs: options.stableForMs ?? 300,
    snapshotTimeoutMs: options.snapshotTimeoutMs ?? 2500,
    selectDiaryDate: async () => {
      const displayedDateLabel = await readDiaryDateLabel(page);
      const selected = diaryDateLabelMatches(displayedDateLabel, normalized.date, currentDate);
      return {
        requestedDate: normalized.date,
        normalizedDate: normalized.date,
        currentDate,
        appliedDate: normalized.date,
        selected,
        strategy: selected ? "today" : "not_verified",
        displayedDateLabel,
        warning: selected ? undefined : `Persisted fixture landed on ${displayedDateLabel || "an unreadable date"}, not ${normalized.date}.`,
      };
    },
  });
}

function diaryEntriesFingerprint(diary: { mealSections: string[]; entries: DiaryFoodEntry[] }) {
  return createHash("sha256")
    .update(JSON.stringify({ mealSections: diary.mealSections, entries: diary.entries }))
    .digest("hex")
    .slice(0, 24);
}

async function extractDiarySectionEntries(page: Page, requestedTitles: string[]) {
  return page.evaluate((requestedTitles) => {
    const normalize = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").replace(/\u00a0/g, " ").trim();
    const visible = (element: Element) => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    const requested = new Map(requestedTitles.map((title) => [title.toLowerCase(), title]));
    const matchedSections: string[] = [];
    const entries: Array<{ section: string; name?: string; value?: number; unit?: string; cells: string[] }> = [];
    let currentSection: string | undefined;

    for (const row of Array.from(document.querySelectorAll("tr"))) {
      if (!visible(row)) continue;
      const title = normalize(row.querySelector(".diary-group-title")?.textContent);
      if (title) {
        currentSection = requested.get(title.toLowerCase());
        if (currentSection && !matchedSections.includes(currentSection)) matchedSections.push(currentSection);
        continue;
      }
      if (!currentSection || row.classList.contains("table-header")) continue;
      const cells = Array.from(row.querySelectorAll("td"))
        .map((cell) => normalize(cell.textContent))
        .filter(Boolean);
      if (cells.length === 0) continue;
      const name = cells[0];
      if (!name || /^(description|amount|unit|energy|calories|target)$/i.test(name)) continue;
      const numericCell = cells.find((cell, index) => index > 0 && /^[-+]?(?:\d+\.?\d*|\.\d+)$/.test(cell.replace(/,/g, "")));
      const value = numericCell === undefined ? undefined : Number(numericCell.replace(/,/g, ""));
      const valueIndex = numericCell === undefined ? -1 : cells.indexOf(numericCell);
      const unit = valueIndex >= 0 && cells[valueIndex + 1] && !/^[-+]?\d/.test(cells[valueIndex + 1])
        ? cells[valueIndex + 1]
        : undefined;
      entries.push({ section: currentSection, name, value, unit, cells });
    }

    return {
      requestedSections: requestedTitles,
      matchedSections,
      entries,
      structureVerified: matchedSections.length > 0,
    };
  }, requestedTitles).catch(() => ({
    requestedSections: requestedTitles,
    matchedSections: [] as string[],
    entries: [] as Array<{ section: string; name?: string; value?: number; unit?: string; cells: string[] }>,
    structureVerified: false,
  }));
}

async function clickDiaryDateArrow(page: Page, direction: "previous" | "next") {
  const className = direction === "previous" ? ".diary-date-previous:visible" : ".diary-date-next:visible";
  const arrow = page.locator(className).first();
  if (!(await arrow.isVisible().catch(() => false))) return false;
  return arrow.click().then(() => true).catch(() => false);
}

async function proveDiaryDateRoundTrip(
  page: Page,
  targetDate: string,
  currentDate: string,
  timeoutMs: number,
) {
  const initialLabel = await readDiaryDateLabel(page);
  if (!diaryDateLabelMatches(initialLabel, targetDate, currentDate)) {
    return {
      verified: false as const,
      displayedDateLabel: initialLabel,
      warning: `The freshly loaded diary label was ${initialLabel || "not visible"}, not ${targetDate}. No write was attempted.`,
    };
  }

  const adjacentDate = addDaysIso(targetDate, -1);
  const stepTimeoutMs = Math.max(1200, Math.min(5000, timeoutMs));
  const previousWatchId = await armDiaryRowMutationWatch(page);
  if (!(await clickDiaryDateArrow(page, "previous"))) {
    await clearDiaryRowMutationWatch(page, previousWatchId);
    return {
      verified: false as const,
      displayedDateLabel: initialLabel,
      warning: "Could not start the required diary date round trip. No write was attempted.",
    };
  }
  const adjacentLabel = await waitForDiaryDateLabel(page, adjacentDate, currentDate, stepTimeoutMs);
  if (!diaryDateLabelMatches(adjacentLabel, adjacentDate, currentDate)) {
    await clearDiaryRowMutationWatch(page, previousWatchId);
    return {
      verified: false as const,
      displayedDateLabel: adjacentLabel,
      warning: `The write-safety round trip did not reach ${adjacentDate}. No write was attempted.`,
    };
  }
  if (!(await waitForDiaryRowMutation(page, previousWatchId, stepTimeoutMs))) {
    return {
      verified: false as const,
      displayedDateLabel: adjacentLabel,
      warning: "Cronometer changed the date label during the write-safety round trip without an observable diary-table refresh. No write was attempted.",
    };
  }
  const adjacentSnapshot = await waitForStableDiaryFoodEntries(
    page,
    adjacentDate,
    currentDate,
    Math.max(1500, Math.min(timeoutMs, 7000)),
    500,
  );
  if (!adjacentSnapshot.stable) {
    return {
      verified: false as const,
      displayedDateLabel: adjacentSnapshot.displayedDateLabel,
      warning: "The adjacent diary day did not settle during the write-safety round trip. No write was attempted.",
    };
  }

  const targetWatchId = await armDiaryRowMutationWatch(page);
  if (!(await clickDiaryDateArrow(page, "next"))) {
    await clearDiaryRowMutationWatch(page, targetWatchId);
    return {
      verified: false as const,
      displayedDateLabel: adjacentLabel,
      warning: "Could not return to the requested diary date during the write-safety round trip. No write was attempted.",
    };
  }
  const targetLabel = await waitForDiaryDateLabel(page, targetDate, currentDate, stepTimeoutMs);
  if (!diaryDateLabelMatches(targetLabel, targetDate, currentDate)) {
    await clearDiaryRowMutationWatch(page, targetWatchId);
    return {
      verified: false as const,
      displayedDateLabel: targetLabel,
      warning: `The write-safety round trip returned to ${targetLabel || "an unreadable date"}, not ${targetDate}. No write was attempted.`,
    };
  }
  if (!(await waitForDiaryRowMutation(page, targetWatchId, stepTimeoutMs))) {
    return {
      verified: false as const,
      displayedDateLabel: targetLabel,
      warning: "Cronometer returned the requested date label without proving that its diary rows and save target refreshed. No write was attempted.",
    };
  }
  const targetSnapshot = await waitForStableDiaryFoodEntries(
    page,
    targetDate,
    currentDate,
    Math.max(1500, Math.min(timeoutMs, 7000)),
    750,
  );
  if (!targetSnapshot.stable) {
    return {
      verified: false as const,
      displayedDateLabel: targetSnapshot.displayedDateLabel,
      warning: "The requested diary date did not settle after the write-safety round trip. No write was attempted.",
    };
  }

  return {
    verified: true as const,
    displayedDateLabel: targetSnapshot.displayedDateLabel,
    warning: undefined,
  };
}

async function armDiaryRowMutationWatch(page: Page) {
  return page.evaluate(() => {
    const windowWithWatches = window as typeof window & {
      __cronogptDiaryMutationWatches?: Record<string, { changed: boolean; observer: MutationObserver }>;
    };
    const watches = windowWithWatches.__cronogptDiaryMutationWatches ??= {};
    const id = `diary-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const rowTouched = (node: Node | null) => {
      const element = node instanceof Element ? node : node?.parentElement;
      if (!element) return false;
      const containingTable = element.closest("table");
      if (containingTable?.querySelector(".diary-group-title")) return true;
      // A whole diary table/container can be added or removed, in which case
      // closest() may not reach the live document. Require the mutated subtree
      // itself to contain Cronometer's diary section marker; unrelated visible
      // tables must never satisfy this gate.
      return Boolean(
        element.matches("table,.diary-group-title") && (element.matches(".diary-group-title") || element.querySelector(".diary-group-title"))
        || element.querySelector("table .diary-group-title"),
      );
    };
    const observer = new MutationObserver((mutations) => {
      if (!mutations.some((mutation) =>
        rowTouched(mutation.target)
        || [...mutation.addedNodes].some(rowTouched)
        || [...mutation.removedNodes].some(rowTouched)
      )) return;
      const watch = watches[id];
      if (watch) watch.changed = true;
      observer.disconnect();
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    watches[id] = { changed: false, observer };
    return id;
  });
}

async function waitForDiaryRowMutation(page: Page, watchId: string, timeoutMs: number) {
  const changed = await page.waitForFunction((id) => {
    const watches = (window as typeof window & {
      __cronogptDiaryMutationWatches?: Record<string, { changed: boolean }>;
    }).__cronogptDiaryMutationWatches;
    return watches?.[id]?.changed === true;
  }, watchId, { timeout: timeoutMs }).then(() => true).catch(() => false);
  await clearDiaryRowMutationWatch(page, watchId);
  return changed;
}

async function clearDiaryRowMutationWatch(page: Page, watchId: string) {
  await page.evaluate((id) => {
    const windowWithWatches = window as typeof window & {
      __cronogptDiaryMutationWatches?: Record<string, { changed: boolean; observer: MutationObserver }>;
    };
    const watch = windowWithWatches.__cronogptDiaryMutationWatches?.[id];
    watch?.observer.disconnect();
    if (windowWithWatches.__cronogptDiaryMutationWatches) {
      delete windowWithWatches.__cronogptDiaryMutationWatches[id];
    }
  }, watchId).catch(() => undefined);
}

async function readDiaryDateLabel(page: Page) {
  return (await page.locator(".diary-date-btn:visible").first().innerText({ timeout: 2500 }).catch(() => ""))
    .replace(/\s+/g, " ")
    .trim();
}

async function waitForDiaryDateLabel(page: Page, expectedDate: string, currentDate: string, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  let label = "";
  while (Date.now() < deadline) {
    label = await readDiaryDateLabel(page);
    if (diaryDateLabelMatches(label, expectedDate, currentDate)) return label;
    await page.waitForTimeout(100);
  }
  return label;
}

export function diaryDateLabelToIso(label: string, currentDate: string) {
  const normalized = label.replace(/\s+/g, " ").trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === "today") return currentDate;
  if (/^\d{4}-\d{2}-\d{2}$/.test(normalized) && isValidIsoDate(normalized)) return normalized;

  const match = normalized.match(/^([a-z]+)\s+(\d{1,2})(?:,\s*(\d{4}))?$/);
  if (!match) return undefined;
  const monthNames = [
    ["jan", "january"], ["feb", "february"], ["mar", "march"], ["apr", "april"],
    ["may"], ["jun", "june"], ["jul", "july"], ["aug", "august"],
    ["sep", "sept", "september"], ["oct", "october"], ["nov", "november"], ["dec", "december"],
  ];
  const month = monthNames.findIndex((names) => names.includes(match[1])) + 1;
  const day = Number(match[2]);
  if (month <= 0 || !Number.isInteger(day)) return undefined;

  const explicitYear = match[3] ? Number(match[3]) : undefined;
  const currentYear = Number(currentDate.slice(0, 4));
  const candidates = (explicitYear ? [explicitYear] : [currentYear - 1, currentYear, currentYear + 1])
    .map((year) => `${year.toString().padStart(4, "0")}-${month.toString().padStart(2, "0")}-${day.toString().padStart(2, "0")}`)
    .filter(isValidIsoDate)
    .sort((left, right) => Math.abs(daysBetweenIso(currentDate, left)) - Math.abs(daysBetweenIso(currentDate, right)));
  return candidates[0];
}

function diaryDateLabelMatches(label: string, expectedDate: string, currentDate: string) {
  return diaryDateLabelToIso(label, currentDate) === expectedDate;
}

function normalizeDiaryDateInput(value: string | undefined, today: string): { date?: string; warning?: string } {
  const normalized = value?.trim();
  if (!normalized) return {};

  const lower = normalized.toLowerCase();
  if (lower === "today") return { date: today };
  if (lower === "yesterday") return { date: addDaysIso(today, -1) };
  if (lower === "tomorrow") return { date: addDaysIso(today, 1) };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalized)) {
    return { warning: "cronogpt currently accepts diary dates as YYYY-MM-DD, today, yesterday, or tomorrow." };
  }

  return isValidIsoDate(normalized)
    ? { date: normalized }
    : { warning: `Invalid diary date: ${normalized}` };
}

function todayIso(timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const get = (type: string) => parts.find((part) => part.type === type)?.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function isValidIsoDate(value: string) {
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function addDaysIso(value: string, days: number) {
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return date.toISOString().slice(0, 10);
}

function daysBetweenIso(from: string, to: string) {
  const fromTime = isoDateMs(from);
  const toTime = isoDateMs(to);
  return Math.round((toTime - fromTime) / 86400000);
}

function isoDateMs(value: string) {
  const [year, month, day] = value.split("-").map(Number);
  return Date.UTC(year, month - 1, day);
}

async function waitForVisibleText(page: Page, isReady: (text: string) => boolean, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  let lastText = "";

  while (Date.now() < deadline) {
    lastText = await page.locator("body").innerText({ timeout: Math.min(3000, timeoutMs) }).catch(() => lastText);
    if (isReady(lastText)) return lastText;
    await page.waitForTimeout(Math.min(600, Math.max(0, deadline - Date.now())));
  }

  return lastText || page.locator("body").innerText({ timeout: 3000 }).catch(() => "");
}

async function waitForAccountIdentityText(page: Page, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  let lastText = "";

  while (Date.now() < deadline) {
    lastText = await accountIdentityText(page);
    if (extractEmails(lastText).length > 0) return lastText;
    await page.waitForTimeout(Math.min(400, Math.max(50, deadline - Date.now())));
  }

  return lastText || accountIdentityText(page);
}

async function accountIdentityText(page: Page) {
  const visibleText = await page.locator("body").innerText({ timeout: 3000 }).catch(() => "");
  const controlValues = await page.locator("input, textarea, [contenteditable=true], [data-email], [aria-label], [title]")
    .evaluateAll((elements) => {
      const values = new Set<string>();
      const emailPattern = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;
      for (const element of elements) {
        const candidates = [
          "value" in element ? String((element as HTMLInputElement | HTMLTextAreaElement).value ?? "") : "",
          element.textContent ?? "",
          element.getAttribute("placeholder") ?? "",
          element.getAttribute("data-email") ?? "",
          element.getAttribute("aria-label") ?? "",
          element.getAttribute("title") ?? "",
        ];
        for (const candidate of candidates) {
          if (emailPattern.test(candidate)) values.add(candidate);
        }
      }
      return Array.from(values);
    })
    .catch(() => [] as string[]);
  return [visibleText, ...controlValues].filter(Boolean).join("\n");
}

function hasDiaryMealSections(text: string) {
  return DIARY_MEAL_SECTION_RE.test(text);
}

function storageStateStats(state: unknown): {
  usable: boolean;
  cookieCount: number;
  originCount: number;
  state?: ParsedStorageState;
} {
  if (!state || typeof state !== "object") {
    return { usable: false, cookieCount: 0, originCount: 0 };
  }
  const maybeState = state as { cookies?: unknown[]; origins?: unknown[] };
  const cookieCount = Array.isArray(maybeState.cookies) ? maybeState.cookies.length : 0;
  const originCount = Array.isArray(maybeState.origins) ? maybeState.origins.length : 0;
  const usable = (cookieCount > 0 || originCount > 0) && Array.isArray(maybeState.cookies) && Array.isArray(maybeState.origins);
  return {
    usable,
    cookieCount,
    originCount,
    state: usable ? (state as ParsedStorageState) : undefined,
  };
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type LoginBackoffSnapshot = { until: number; reason?: string; source: "memory" | "file" | "none" };

function readPersistentLoginBackoff(filePath?: string): LoginBackoffSnapshot | undefined {
  if (!filePath || !existsSync(filePath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as { until?: unknown; reason?: unknown };
    const until = typeof parsed.until === "number" ? parsed.until : 0;
    const reason = typeof parsed.reason === "string" ? parsed.reason : undefined;
    if (Date.now() >= until) {
      clearPersistentLoginBackoff(filePath);
      return { until: 0, reason, source: "none" };
    }
    return { until, reason, source: "file" };
  } catch {
    return { until: 0, reason: "Ignored unreadable Cronometer login cooldown file.", source: "none" };
  }
}

function writePersistentLoginBackoff(filePath: string | undefined, until: number, reason: string) {
  if (!filePath) return;
  try {
    writeFileSync(filePath, JSON.stringify({ until, reason, updatedAt: Date.now() }, null, 2), { mode: 0o600 });
  } catch {
    // Cooldown persistence should never make a browser operation fail harder.
  }
}

function clearPersistentLoginBackoff(filePath?: string) {
  if (!filePath || !existsSync(filePath)) return;
  try {
    unlinkSync(filePath);
  } catch {
    // Ignore cleanup errors; the in-memory state is still authoritative.
  }
}

function resolveChromiumExecutablePath(configuredPath?: string) {
  if (configuredPath) return configuredPath;
  for (const candidate of [
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

async function runUiStep(page: Page, step: UiFlowStep) {
  if (step.action === "read") {
    return { status: "ok" as const };
  }

  if (step.action === "wait") {
    const ms = Math.max(0, Math.min(step.ms ?? 1000, 5000));
    await page.waitForTimeout(ms);
    return { status: "ok" as const, waitedMs: ms };
  }

  if (step.action === "press") {
    if (!step.key) return { status: "not_found" as const, warning: "Missing key." };
    await page.keyboard.press(step.key);
    return { status: "ok" as const, key: step.key };
  }

  if (step.action === "clickText") {
    if (!step.text) return { status: "not_found" as const, warning: "Missing text." };
    const clicked = await clickByText(page, step.exact === false ? new RegExp(escapeRegExp(step.text), "i") : new RegExp(`^${escapeRegExp(step.text)}$`, "i"));
    return clicked ? { status: "ok" as const, clickedText: step.text } : { status: "not_found" as const, warning: `Could not find clickable text: ${step.text}` };
  }

  if (step.action === "fillLabel") {
    if (!step.label || step.value === undefined) return { status: "not_found" as const, warning: "Missing label or value." };
    const locator = page.getByLabel(new RegExp(escapeRegExp(step.label), "i")).first();
    if (!(await locator.isVisible().catch(() => false))) {
      return { status: "not_found" as const, warning: `Could not find visible label: ${step.label}` };
    }
    await locator.fill(step.value);
    return { status: "ok" as const, filledLabel: step.label };
  }

  if (step.action === "fillPlaceholder") {
    if (!step.placeholder || step.value === undefined) return { status: "not_found" as const, warning: "Missing placeholder or value." };
    const locator = page.getByPlaceholder(new RegExp(escapeRegExp(step.placeholder), "i")).first();
    if (!(await locator.isVisible().catch(() => false))) {
      return { status: "not_found" as const, warning: `Could not find visible placeholder: ${step.placeholder}` };
    }
    await locator.fill(step.value);
    return { status: "ok" as const, filledPlaceholder: step.placeholder };
  }

  return { status: "not_found" as const, warning: `Unsupported action: ${step.action}` };
}

function isDangerousClickText(value: string) {
  return /\b(delete|remove|erase|save|add|create|update|submit|confirm|export|publish|send|connect|disconnect|start fast|stop fast|cancel subscription|reset account)\b/i.test(value);
}

function activeDialog(page: Page) {
  return page.locator(".pretty-dialog:visible, [role='dialog']:visible, .gwt-DialogBox:visible, .popupContent:visible").last();
}

async function foodEditorDiagnostics(page: Page) {
  return page.locator(".pretty-dialog:visible, [role='dialog']:visible, .gwt-DialogBox:visible, .popupContent:visible").evaluateAll((elements) =>
    elements.map((element) => ({
      tag: element.tagName,
      className: String(element.className ?? ""),
      text: (element.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 1500),
      controlCount: element.querySelectorAll("input, button, select").length,
      buttons: Array.from(element.querySelectorAll("button,[role='button'],input[type='button'],input[type='submit']"))
        .map((control) => ((control instanceof HTMLInputElement ? control.value : control.textContent) ?? "").replace(/\s+/g, " ").trim())
        .filter(Boolean)
        .slice(0, 30),
    })),
  ).catch(() => []);
}

async function waitForUniqueFoodEditor(page: Page, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const editor = await foodEditor(page);
    if (editor) return editor;
    await page.waitForTimeout(100);
  }
  return undefined;
}

async function foodEditor(page: Page) {
  const editors = page.locator(".pretty-dialog:visible, [role='dialog']:visible, .gwt-DialogBox:visible, .popupContent:visible").filter({ hasText: /(Add Food to Diary|Description\s+Source)/i });
  const count = await editors.count().catch(() => 0);
  const candidates: Array<ReturnType<Page["locator"]>> = [];
  for (let index = 0; index < count; index += 1) {
    const editor = editors.nth(index);
    const semantic = await editor.evaluate((element) => {
      const isSemanticEditor = (candidate: Element) => {
        const text = (candidate.textContent ?? "").replace(/\s+/g, " ");
        const controls = candidate.querySelectorAll("input, button, select");
        return /(Add Food to Diary|Description\s+Source)/i.test(text)
          && controls.length >= 3
          && /\b(ADD|ADD FOOD|ADD TO DIARY|ADD SERVING|SAVE|DONE)\b/i.test(text);
      };
      if (!isSemanticEditor(element)) return false;
      const nestedDialogs = element.querySelectorAll(".pretty-dialog, [role='dialog'], .gwt-DialogBox, .popupContent");
      return !Array.from(nestedDialogs).some((candidate) => candidate !== element && isSemanticEditor(candidate));
    }).catch(() => false);
    if (semantic) candidates.push(editor);
  }
  return candidates.length === 1 ? candidates[0] : undefined;
}

async function foodDialogIsOpen(page: Page) {
  return page.locator(".pretty-dialog:visible, [role='dialog']:visible, .gwt-DialogBox:visible, .popupContent:visible").evaluateAll((elements) =>
    elements.some((element) => {
      const text = (element.textContent ?? "").replace(/\s+/g, " ");
      if (/(Add Food to Diary|Description\s+Source)/i.test(text)) return true;

      // Cronometer can expose a search-only phase before the final food editor
      // exists. Recognize it without treating every generic SEARCH dialog as a
      // food dialog.
      const searchInput = Array.from(element.querySelectorAll("input")).some((input) =>
        /search.*food|food.*search/i.test(`${input.getAttribute("placeholder") ?? ""} ${input.getAttribute("aria-label") ?? ""}`),
      );
      const searchControl = Array.from(element.querySelectorAll("button,[role='button'],input[type='button'],input[type='submit']")).some((control) =>
        /^SEARCH$/i.test(((control instanceof HTMLInputElement ? control.value : control.textContent) ?? "").trim()),
      );
      return searchInput && searchControl;
    }),
  ).catch(() => false);
}

async function closeFoodDialog(page: Page, navigationTimeoutMs = 10000, reloadFallback = true) {
  if (!(await foodDialogIsOpen(page))) {
    return { closed: true as const, strategy: "not-open" as const };
  }

  await page.keyboard.press("Escape").catch(() => undefined);
  const escapeDeadline = Date.now() + 350;
  while (Date.now() < escapeDeadline && await foodDialogIsOpen(page)) await page.waitForTimeout(50);
  if (!(await foodDialogIsOpen(page))) {
    return { closed: true as const, strategy: "escape" as const };
  }

  if (!reloadFallback) {
    return { closed: false as const, strategy: "still-open" as const };
  }

  await page.reload({ waitUntil: "domcontentloaded", timeout: navigationTimeoutMs }).catch(() => undefined);
  await page.waitForTimeout(600);
  const closed = !(await foodDialogIsOpen(page));
  return { closed, strategy: closed ? "reload" as const : "failed" as const };
}

export async function __closeFoodDialogForTests(page: Page, reloadFallback = true) {
  return closeFoodDialog(page, 2500, reloadFallback);
}

async function waitForFoodDialogReady(page: Page, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  let sawFoodDialog = false;

  while (Date.now() < deadline) {
    const dialog = activeDialog(page);
    const text = await dialog.innerText({ timeout: 1000 }).catch(() => "");
    sawFoodDialog ||= /\b(Add Food to Diary|Description\s+Source|SEARCH)\b/i.test(text);
    if (sawFoodDialog && !/Loading(?:\.\.\.)?/i.test(text)) return true;
    await page.waitForTimeout(50);
  }

  return sawFoodDialog;
}

async function clickDialogButton(page: Page, label: string | RegExp) {
  const dialog = activeDialog(page);
  const scopes = [
    dialog,
    page.locator("body"),
  ];

  for (const scope of scopes) {
    const candidates = [
      scope.getByRole("button", { name: label }),
      scope.locator("button,.gwt-Button,[role='button'],input[type='button'],input[type='submit']").filter({ hasText: label }),
    ];

    for (const candidate of candidates) {
      if ((await candidate.count().catch(() => 0)) === 0) continue;
      const first = candidate.first();
      if (!(await first.isVisible().catch(() => false))) continue;
      await first.click();
      return true;
    }

    if (await clickVisibleControlByLabel(scope, label)) return true;
  }

  return false;
}

async function clickVisibleControlByLabel(scope: ReturnType<Page["locator"]>, label: string | RegExp) {
  const controls = scope.locator(clickableTextSelector());
  const count = await controls.count().catch(() => 0);
  for (let index = 0; index < Math.min(count, 60); index += 1) {
    const control = controls.nth(index);
    const meta = await control.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const style = window.getComputedStyle(element);
      const input = element instanceof HTMLInputElement ? element : undefined;
      return {
        visible: rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden",
        text: (element.textContent ?? "").replace(/\s+/g, " ").trim(),
        innerText: element instanceof HTMLElement ? element.innerText.replace(/\s+/g, " ").trim() : "",
        aria: element.getAttribute("aria-label") ?? "",
        title: element.getAttribute("title") ?? "",
        value: input?.value ?? "",
      };
    }).catch(() => undefined);
    if (!meta?.visible) continue;
    const labels = [meta.innerText, meta.text, meta.aria, meta.title, meta.value].filter(Boolean);
    if (!labels.some((value) => matchesButtonLabel(value, label))) continue;
    await control.click({ timeout: 2500 }).catch(async () => control.click({ timeout: 2500, force: true }));
    return true;
  }
  return false;
}

function matchesButtonLabel(value: string, label: string | RegExp) {
  const normalized = value.replace(/\s+/g, " ").trim();
  if (!normalized) return false;
  if (typeof label === "string") return normalized === label;
  label.lastIndex = 0;
  return label.test(normalized);
}

async function clickFoodDialogFilter(page: Page, label: string) {
  const dialog = activeDialog(page);
  const exact = new RegExp(`^${escapeRegExp(label)}$`, "i");
  const candidates = [
    dialog.getByRole("tab", { name: exact }),
    dialog.getByRole("button", { name: exact }),
    dialog.locator(".gwt-TabBarItem,.gwt-Button,.gwt-ToggleButton,[role='tab'],button").filter({ hasText: exact }),
    dialog.locator("td,div,span").filter({ hasText: exact }),
  ];

  for (const candidate of candidates) {
    const count = await candidate.count().catch(() => 0);
    for (let index = 0; index < Math.min(count, 8); index += 1) {
      const item = candidate.nth(index);
      if (!(await item.isVisible().catch(() => false))) continue;
      foodSearchActivity(page);
      await item.click().catch(() => undefined);
      await waitForFoodSearchIdle(page, 150, 1500);
      await waitForFoodDialogReady(page, 5000).catch(() => false);
      return true;
    }
  }

  const box = await foodDialogFilterClickBox(page, label);
  if (!box) return false;
  foodSearchActivity(page);
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await waitForFoodSearchIdle(page, 150, 1500);
  await waitForFoodDialogReady(page, 5000).catch(() => false);
  return true;
}

async function foodDialogFilterClickBox(page: Page, label: string) {
  return page.evaluate((label) => {
    const normalize = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").trim();
    const expected = normalize(label).toLowerCase();
    const isVisible = (element: Element) => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    const dialogs = Array.from(document.querySelectorAll(".pretty-dialog, [role='dialog'], .gwt-DialogBox, .popupContent"))
      .filter(isVisible);
    const root = dialogs.at(-1) ?? document.body;
    const candidates = Array.from(root.querySelectorAll("button,[role='tab'],.gwt-TabBarItem,.gwt-ToggleButton,td,div,span"))
      .filter((element): element is HTMLElement => element instanceof HTMLElement && isVisible(element))
      .map((element) => {
        const text = normalize(element.innerText || element.textContent || element.getAttribute("aria-label"));
        const rect = element.getBoundingClientRect();
        const tabLike = element.matches("button,[role='tab'],.gwt-TabBarItem,.gwt-ToggleButton")
          || Boolean(element.closest("[role='tablist'],.gwt-TabBar,.tab-bar,.tabs"));
        return {
          text,
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
          tabLike,
          area: rect.width * rect.height,
        };
      })
      .filter((candidate) => candidate.text.toLowerCase() === expected)
      .sort((a, b) => Number(b.tabLike) - Number(a.tabLike) || a.area - b.area || a.y - b.y || a.x - b.x);
    return candidates[0];
  }, label).catch(() => undefined);
}

async function searchCurrentFoodDialog(page: Page, query: string, limit: number) {
  await waitForFoodDialogReady(page, 8000);
  const searchBox = await waitForFoodSearchInput(page, 8000);
  if (!searchBox) {
    throw new Error("Food search input was not found after opening the Cronometer food dialog.");
  }

  const previousResults = await collectFoodSearchResults(page, Math.min(limit, 5)).catch(() => []);
  const previousKey = foodResultsKey(previousResults);
  const previousInputValue = await searchBox.inputValue().catch(() => "");
  await searchBox.click();
  await searchBox.press("Control+A");
  await searchBox.pressSequentially(query, { delay: 10 });
  const queryReadback = await searchBox.inputValue();
  if (queryReadback !== query) {
    throw new Error(`Cronometer food search retained ${JSON.stringify(queryReadback)} instead of the exact requested query.`);
  }

  // One exact query gets one submission. Enter plus button clicks used to
  // create overlapping searches whose late result could replace the intended
  // result table immediately before selection.
  const searchButton = activeDialog(page).getByRole("button", { name: /^SEARCH$/i });
  const searchButtonCount = await searchButton.count().catch(() => 0);
  if (searchButtonCount !== 1 || !(await searchButton.isVisible().catch(() => false))) {
    throw new Error(`Cronometer food search exposed ${searchButtonCount} exact SEARCH buttons; expected one.`);
  }
  // Let the dialog's own opening search finish first so its late answer cannot
  // be mistaken for, or replace, the answer to this query.
  await waitForFoodSearchIdle(page, 0, 1500);
  const activity = foodSearchActivity(page);
  activity.answered = 0;
  await searchButton.click();
  await waitForFoodSearchSettle(page, previousKey, Math.min(limit, 5), 2600);

  const results = await collectFoodSearchResults(page, limit);
  const latestKey = foodResultsKey(results.slice(0, Math.min(limit, 5)));
  if (
    results.length > 0 &&
    latestKey === previousKey &&
    previousInputValue.trim().toLowerCase() !== query.trim().toLowerCase()
  ) {
    return [];
  }
  return results;
}

export async function __searchCurrentFoodDialogForTests(page: Page, query: string, limit = 20) {
  return searchCurrentFoodDialog(page, query, limit);
}

const latestAuthentication = new WeakMap<Page, Promise<string>>();

function watchAuthentication(page: Page) {
  if (latestAuthentication.has(page)) return;
  latestAuthentication.set(page, Promise.resolve(""));
  page.on("response", (response) => {
    if (rpcMethod(response.request().postData()) !== "authenticate") return;
    latestAuthentication.set(page, response.text().then((body) => (body.startsWith("//OK") ? body : ""), () => ""));
  });
}

async function signedInAccountEmails(page: Page) {
  const body = await latestAuthentication.get(page);
  return extractEmails(body ?? "");
}

interface FoodSearchActivity {
  pending: Set<Request>;
  answered: number;
  /** The result tab named by Cronometer's latest search request. */
  tab?: string;
}

const foodSearchActivities = new WeakMap<Page, FoodSearchActivity>();

function foodSearchActivity(page: Page): FoodSearchActivity {
  const existing = foodSearchActivities.get(page);
  if (existing) return existing;
  const activity: FoodSearchActivity = { pending: new Set(), answered: 0 };
  foodSearchActivities.set(page, activity);
  page.on("request", (request) => {
    if (!/\/food-search\//.test(request.url())) return;
    activity.pending.add(request);
    activity.tab = new URL(request.url()).searchParams.get("selectedTab") ?? undefined;
  });
  const finished = (request: Request) => {
    if (activity.pending.delete(request)) activity.answered += 1;
  };
  page.on("requestfinished", finished);
  page.on("requestfailed", finished);
  return activity;
}

async function waitForFoodSearchIdle(page: Page, minimumMs: number, timeoutMs: number) {
  const activity = foodSearchActivity(page);
  const startedAt = Date.now();
  if (minimumMs > 0) await page.waitForTimeout(minimumMs);
  while (activity.pending.size > 0 && Date.now() - startedAt < timeoutMs) await page.waitForTimeout(25);
}

async function waitForFoodSearchSettle(page: Page, previousKey: string, limit: number, timeoutMs: number) {
  const activity = foodSearchActivity(page);
  const startedAt = Date.now();
  let answeredAt = 0;
  let lastKey: string | undefined;

  while (Date.now() - startedAt < timeoutMs) {
    await page.waitForTimeout(50);
    if (activity.pending.size > 0) continue;
    if (activity.answered > 0) answeredAt ||= Date.now();
    // Without an observed request, keep the original minimum wait.
    else if (Date.now() - startedAt < 350) continue;

    const results = await collectFoodSearchResults(page, limit).catch(() => []);
    const key = foodResultsKey(results);
    const settled = key === lastKey;
    lastKey = key;
    if (!settled) continue;
    if (results.length > 0 && key !== previousKey) return;
    // The server answered but the list did not change: same results or none.
    if (answeredAt && Date.now() - answeredAt >= 400) return;

    const dialogText = await activeDialog(page).innerText({ timeout: 500 }).catch(() => "");
    if (/\b(no results|no foods found|did not match|nothing found)\b/i.test(dialogText)) return;
  }
}

function foodResultsKey(results: SearchResult[]) {
  return results
    .map((result) => `${normalizeFoodName(result.name)}|${normalizeSource(result.source)}`)
    .join("\n");
}

async function foodSearchBox(page: Page) {
  return firstVisibleLocator(page, [
    activeDialog(page).getByPlaceholder(/Search all foods/i),
    activeDialog(page).getByPlaceholder(/Search/i),
    activeDialog(page).locator("input.gwt-TextBox.search-field:visible").last(),
    activeDialog(page).locator('input[type="text"]:visible').last(),
  ]);
}

async function clickFoodSearchResult(page: Page, selectedName: string, selectedSource?: string) {
  const dialog = activeDialog(page);
  const rows = dialog.locator("tr:visible");
  const matchingRows: Array<ReturnType<Page["locator"]>> = [];
  // One read for the whole table: a search can return 250 rows.
  for (const [index, text] of (await rows.allInnerTexts().catch(() => [])).entries()) {
    const parsed = parseFoodRowText(text);
    if (!parsed) continue;
    if (normalizeFoodName(parsed.name) !== normalizeFoodName(selectedName)) continue;
    if (selectedSource && normalizeSource(parsed.source) !== normalizeSource(selectedSource)) continue;
    matchingRows.push(rows.nth(index));
  }
  if (matchingRows.length === 1) {
    const row = matchingRows[0];
    try {
      const handle = await row.elementHandle();
      if (!handle) return false;
      const finalParsed = parseFoodRowText(await handle.innerText());
      if (!finalParsed) return false;
      if (normalizeFoodName(finalParsed.name) !== normalizeFoodName(selectedName)) return false;
      if (selectedSource && normalizeSource(finalParsed.source) !== normalizeSource(selectedSource)) return false;
      await handle.scrollIntoViewIfNeeded();
      await handle.click();
      return true;
    } catch {
      return false;
    }
  }
  if (matchingRows.length > 1) return false;

  if (selectedSource) return false;

  const exactCell = dialog.locator(".gwt-HTML").filter({ hasText: new RegExp(`^${escapeRegExp(selectedName)}$`, "i") });
  const visibleExactCells: Array<ReturnType<Page["locator"]>> = [];
  const exactCellCount = await exactCell.count().catch(() => 0);
  for (let index = 0; index < exactCellCount; index += 1) {
    if (await exactCell.nth(index).isVisible().catch(() => false)) visibleExactCells.push(exactCell.nth(index));
  }
  if (visibleExactCells.length === 1) {
    return visibleExactCells[0].click().then(() => true).catch(() => false);
  }
  if (visibleExactCells.length > 1) return false;

  const fallbackRows = dialog.locator("tr:visible").filter({ hasText: selectedName }).filter({ hasNotText: /^DescriptionSource$/i });
  if ((await fallbackRows.count().catch(() => 0)) === 1) {
    return fallbackRows.first().click().then(() => true).catch(() => false);
  }

  return false;
}

export async function __clickFoodSearchResultForTests(page: Page, selectedName: string, selectedSource?: string) {
  return clickFoodSearchResult(page, selectedName, selectedSource);
}

async function fillFoodAmount(page: Page, editor: ReturnType<Page["locator"]>, amount?: number, selectedName?: string, settleMs = 350) {
  if (amount === undefined) return { filled: true as const, skipped: true as const };
  const textBoxes = editor.locator("input.text-box:visible");
  const count = await textBoxes.count().catch(() => 0);
  const selectedPanel = count === 0 ? await recipeIngredientSelectedPanel(page, selectedName) : undefined;
  const input = count > 0
    ? textBoxes.nth(count - 1)
    : await editableAmountInputInScope(editor, selectedPanel);
  if (!input) return { filled: false as const, warning: "No visible food amount input was found." };
  const value = String(amount);
  // Cronometer's GWT editor can read the visible DOM value while retaining its
  // previous model value if automation only assigns/fills the input. Real key
  // events plus blur are required so a later ADD cannot silently persist the
  // default 100 g amount.
  try {
    await input.click();
    await input.press("Control+A");
    await input.pressSequentially(value, { delay: 25 });
    await input.press("Tab");
  } catch (error) {
    return {
      filled: false as const,
      value,
      selectedPanel,
      warning: `Food amount could not be entered with required real keyboard and blur events: ${error instanceof Error ? error.message : "interaction failed"}. No food was written.`,
    };
  }
  await page.waitForTimeout(settleMs);
  const actualValue = await input.inputValue().catch(() => "");
  const blurred = await input.evaluate((element) => document.activeElement !== element).catch(() => false);
  if (!numericInputMatches(actualValue, amount) || !blurred) {
    return {
      filled: false as const,
      value,
      actualValue,
      blurred,
      selectedPanel,
      warning: `Food amount did not verify after filling. Requested ${value}, current value is ${actualValue || "blank"}.`,
    };
  }
  return { filled: true as const, value, actualValue, blurred, selectedPanel };
}

export async function __fillFoodAmountForTests(page: Page, editorSelector: string, amount: number) {
  return fillFoodAmount(page, page.locator(editorSelector).first(), amount);
}

async function fillFoodTime(page: Page, editor: ReturnType<Page["locator"]>, timestamp?: string) {
  if (!timestamp) return { filled: true as const, skipped: true as const };
  const parsed = parseTime(timestamp);
  if (!parsed) return { filled: false as const, timestamp, warning: "Food time was not in a supported unambiguous format." };

  const textBoxes = editor.locator("input.text-box:visible");
  if ((await textBoxes.count().catch(() => 0)) < 2) {
    return { filled: false as const, timestamp, warning: "The food editor did not expose both hour and minute inputs." };
  }

  const hourInput = textBoxes.nth(0);
  const minuteInput = textBoxes.nth(1);
  try {
    await hourInput.click();
    await hourInput.press("Control+A");
    await hourInput.pressSequentially(String(parsed.hour12), { delay: 25 });
    await hourInput.press("Tab");
    await minuteInput.click();
    await minuteInput.press("Control+A");
    await minuteInput.pressSequentially(String(parsed.minute).padStart(2, "0"), { delay: 25 });
    await minuteInput.press("Tab");
  } catch (error) {
    return {
      filled: false as const,
      timestamp,
      warning: `Food time could not be entered with required real keyboard and blur events: ${error instanceof Error ? error.message : "interaction failed"}. No food was written.`,
    };
  }
  // GWT can expose the assigned input value before its backing model receives
  // the keyboard/blur events. Delay the first readback and repeat it again at
  // the final pre-commit gate.
  await page.waitForTimeout(350);
  const actualHour = await textBoxes.nth(0).inputValue().catch(() => "");
  const actualMinute = await textBoxes.nth(1).inputValue().catch(() => "");
  const minuteBlurred = await minuteInput.evaluate((element) => document.activeElement !== element).catch(() => false);
  if (Number(actualHour) !== parsed.hour12 || Number(actualMinute) !== parsed.minute || !minuteBlurred) {
    return {
      filled: false as const,
      timestamp,
      actualHour,
      actualMinute,
      minuteBlurred,
      warning: `Food time inputs did not read back as ${parsed.hour12}:${String(parsed.minute).padStart(2, "0")}.`,
    };
  }

  const periodButton = editor.locator("button.dropdown-toggle:visible").filter({ hasText: /^(AM|PM)$/i }).first();
  if ((await periodButton.count().catch(() => 0)) === 0) {
    return { filled: false as const, timestamp, actualHour, actualMinute, warning: "The food editor did not expose an AM/PM control." };
  }
  const current = (await periodButton.innerText().catch(() => "")).trim().toUpperCase();
  if (current !== parsed.period) {
    await periodButton.click();
    const option = page.locator(".dropdown-item:visible").filter({ hasText: new RegExp(`^${parsed.period}$`, "i") }).last();
    if (!(await option.isVisible().catch(() => false))) {
      await page.keyboard.press("Escape").catch(() => undefined);
      return { filled: false as const, timestamp, actualHour, actualMinute, currentPeriod: current, warning: `The ${parsed.period} food-time option was not visible.` };
    }
    try {
      await option.click();
    } catch (error) {
      return {
        filled: false as const,
        timestamp,
        actualHour,
        actualMinute,
        currentPeriod: current,
        warning: `The ${parsed.period} food-time option could not be selected: ${error instanceof Error ? error.message : "interaction failed"}.`,
      };
    }
    await page.waitForTimeout(350);
  }
  const actualPeriod = (await periodButton.innerText().catch(() => "")).trim().toUpperCase();
  if (actualPeriod !== parsed.period) {
    return { filled: false as const, timestamp, actualHour, actualMinute, actualPeriod, warning: `Food time period did not verify as ${parsed.period}.` };
  }
  return {
    filled: true as const,
    timestamp,
    normalizedTimestamp: parsed.normalized,
    actualHour,
    actualMinute,
    minuteBlurred,
    actualPeriod,
  };
}

async function readFoodEditorTime(editor: ReturnType<Page["locator"]>, timestamp?: string) {
  if (!timestamp) return { matches: true as const, skipped: true as const };
  const parsed = parseTime(timestamp);
  if (!parsed) return { matches: false as const, timestamp, warning: "Timestamp could not be parsed during final readback." };
  const textBoxes = editor.locator("input.text-box:visible");
  const inputCount = await textBoxes.count().catch(() => 0);
  if (inputCount < 2) {
    return { matches: false as const, timestamp, inputCount, warning: "Food time inputs disappeared before commit." };
  }
  const actualHour = await textBoxes.nth(0).inputValue().catch(() => "");
  const actualMinute = await textBoxes.nth(1).inputValue().catch(() => "");
  const periodButtons = editor.locator("button.dropdown-toggle:visible").filter({ hasText: /^(AM|PM)$/i });
  const periodControlCount = await periodButtons.count().catch(() => 0);
  const actualPeriod = periodControlCount === 1
    ? (await periodButtons.first().innerText().catch(() => "")).trim().toUpperCase()
    : "";
  return {
    matches: Number(actualHour) === parsed.hour12
      && Number(actualMinute) === parsed.minute
      && actualPeriod === parsed.period,
    timestamp,
    normalizedTimestamp: parsed.normalized,
    actualHour,
    actualMinute,
    actualPeriod,
    inputCount,
    periodControlCount,
  };
}

async function fillFoodUnit(page: Page, editor: ReturnType<Page["locator"]>, unit?: string) {
  if (!unit) return { filled: true as const, skipped: true as const };
  const normalizedUnit = unit.trim();
  const unitButton = await foodLogUnitDropdownButton(editor);
  if (!unitButton) {
    return { filled: false as const, unit: normalizedUnit, warning: "No visible food unit dropdown was found." };
  }
  const currentUnitText = await unitButton.innerText().catch(() => "");
  if (foodLogUnitTextMatches(currentUnitText, normalizedUnit)) {
    return { filled: true as const, unit: normalizedUnit, strategy: "already-selected" as const, currentUnitText };
  }
  await unitButton.click();
  await waitForVisibleUnitOptions(page, 1800);
  const clicked = await clickExactFoodLogUnitOption(page, normalizedUnit)
    || (normalizedUnit.toLowerCase() !== "g" && await clickVisibleUnitOption(page, normalizedUnit));
  if (!clicked) {
    await page.keyboard.press("Escape").catch(() => undefined);
    return {
      filled: false as const,
      unit: normalizedUnit,
      currentUnitText,
      warning: `Requested unit ${normalizedUnit} was not available as an exact serving unit. No food was written.`,
    };
  }
  const updatedUnitText = await waitForFoodLogUnitText(page, unitButton, normalizedUnit, 1800);
  if (!foodLogUnitTextMatches(updatedUnitText, normalizedUnit)) {
    return {
      filled: false as const,
      unit: normalizedUnit,
      strategy: "dropdown-option" as const,
      currentUnitText: updatedUnitText,
      warning: `Clicked a unit option, but the unit is still ${updatedUnitText || "unknown"}. No food was written.`,
    };
  }
  return { filled: true as const, unit: normalizedUnit, strategy: "dropdown-option" as const, currentUnitText: updatedUnitText };
}

export async function __fillFoodUnitForTests(page: Page, editorSelector: string, unit: string) {
  return fillFoodUnit(page, page.locator(editorSelector), unit);
}

async function foodLogUnitDropdownButton(scope: ReturnType<Page["locator"]>) {
  const buttons = scope.locator("button.dropdown-toggle:visible, button.dropdown-btn:visible");
  const count = await buttons.count().catch(() => 0);
  for (let index = count - 1; index >= 0; index -= 1) {
    const button = buttons.nth(index);
      const meta = await button.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const text = (element.textContent ?? "").replace(/\s+/g, " ").trim();
        return {
          text,
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        };
      }).catch(() => undefined);
      if (!meta || meta.width < 20 || meta.height < 16) continue;
      if (/\b(AM|PM|All|Custom|NCCDB|USDA|CRDB|Category|Source|Show score)\b/i.test(meta.text)) continue;
      if (foodLogUnitTextLooksSelectable(meta.text)) return button;
  }
  return undefined;
}

export function foodLogUnitTextLooksSelectable(text: string) {
  const normalized = text.replace(/\s+/g, " ").trim();
  return gramsPerServingUnit(normalized) !== undefined
    || /\b(g|gram|grams|oz|ounce|ounces|lb|pound|pounds|ml|milliliter|millilitre|cup|tbsp|tablespoon|tsp|teaspoon|serving|size|pint|pt|quart|liter|litre|piece|slice|bar|clove|scoop|bottle|can|container|package|packet|pouch|pat|large|medium|small)\b/i.test(normalized);
}

async function waitForFoodLogUnitText(page: Page, unitButton: ReturnType<Page["locator"]>, unit: string, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  let latest = await unitButton.innerText().catch(() => "");
  while (Date.now() < deadline) {
    latest = await unitButton.innerText().catch(() => latest);
    if (foodLogUnitTextMatches(latest, unit)) return latest;
    await page.waitForTimeout(150);
  }
  return latest;
}

async function clickExactFoodLogUnitOption(page: Page, unit: string) {
  const labels = [unit.trim().toLowerCase(), ...unitAliases(unit)];
  const labelPattern = labels.map(escapeRegExp).join("|");
  const exactPattern = new RegExp(`^\\s*(?:1(?:\\.0+)?\\s+)?(?:${labelPattern})\\s*$`, "i");
  const candidates = page
    .locator(".dropdown-item:visible,[role='option']:visible,.gwt-MenuItem:visible,.dropdown-menu li:visible,.dropdown-menu td:visible,.gwt-PopupPanel li:visible,.gwt-PopupPanel td:visible,.select-popup li:visible,.select-popup td:visible")
    .filter({ hasText: exactPattern });
  const count = await candidates.count().catch(() => 0);
  for (let index = 0; index < count; index += 1) {
    const candidate = candidates.nth(index);
    if (!(await candidate.isVisible().catch(() => false))) continue;
    const text = await candidate.innerText().catch(() => "");
    if (!foodLogUnitTextMatches(text, unit)) continue;
    await candidate.click({ timeout: 1500 });
    return true;
  }
  return false;
}

export function foodLogUnitTextMatches(text: string, unit: string) {
  const normalized = text.replace(/\s+/g, " ").trim().toLowerCase();
  const normalizedUnit = unit.trim().toLowerCase();
  const labels = [normalizedUnit, ...unitAliases(unit)];
  const withoutServingPrefix = normalized
    .replace(/^(?:1(?:\.0+)?|×)\s+/, "")
    .trim();
  if (normalizedUnit === "g" && gramsPerServingUnit(normalized) === 1) return true;
  return labels.some((label) =>
    withoutServingPrefix === label
    || withoutServingPrefix.startsWith(`${label} `)
    || withoutServingPrefix.startsWith(`${label}—`)
    || withoutServingPrefix.startsWith(`${label} —`)
    || withoutServingPrefix.startsWith(`${label}-`)
    || withoutServingPrefix.startsWith(`${label} -`)
  );
}

async function fillLikelyAmount(page: Page, amount?: number, selectedName?: string) {
  if (amount === undefined) return { filled: true, skipped: true };
  const amountText = String(amount);
  const dialogText = await activeDialog(page).innerText({ timeout: 800 }).catch(() => "");
  const selectedPanel = await recipeIngredientSelectedPanel(page, selectedName);
  if (/\bDescription\s+Source\b/i.test(dialogText) && !selectedPanel) {
    return { filled: false, warning: "Still on ingredient search results; refused to fill the search box as an amount." };
  }
  const input = await firstVisibleLocator(page, [
    activeDialog(page).getByRole("textbox", { name: /^Amount$/i }),
    page.getByRole("textbox", { name: /^Amount$/i }),
  ]) ?? await editableAmountInput(page, 2500, selectedPanel);
  if (!input) {
    return { filled: false, warning: "No editable amount input was found; refused to fill radio/checkbox controls." };
  }
  const elementType = await input.evaluate((element) => element instanceof HTMLInputElement ? element.type : "").catch(() => "");
  if (/^(radio|checkbox|button|submit)$/i.test(elementType)) {
    return { filled: false, warning: `Refused to fill non-text ingredient amount input: ${elementType}.` };
  }
  await input.click();
  await input.press("Control+A");
  await input.pressSequentially(amountText, { delay: 10 });
  await input.press("Tab");
  await page.waitForTimeout(120);
  const actualValue = await input.inputValue().catch(() => "");
  if (!numericInputMatches(actualValue, amount)) {
    return {
      filled: false,
      value: amountText,
      actualValue,
      inputType: elementType || undefined,
      selectedPanel,
      warning: `Ingredient amount did not verify after filling. Requested ${amountText}, current value is ${actualValue || "blank"}.`,
    };
  }
  return { filled: true, value: amountText, actualValue, inputType: elementType || undefined, selectedPanel };
}

async function editableAmountInput(page: Page, timeoutMs: number, selectedPanel?: { x: number; y: number; width: number; height: number }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const dialog = activeDialog(page);
    const input = await editableAmountInputInScope(dialog, selectedPanel) ?? await editableAmountInputInScope(page.locator("body"), selectedPanel);
    if (input) return input;
    await page.waitForTimeout(150);
  }
  return undefined;
}

async function editableAmountInputInScope(scope: ReturnType<Page["locator"]>, selectedPanel?: { x: number; y: number; width: number; height: number }) {
  const inputs = scope.locator("input:visible");
  const count = await inputs.count().catch(() => 0);
  const candidates: Array<{ input: ReturnType<Page["locator"]>; score: number }> = [];
  for (let index = count - 1; index >= 0; index -= 1) {
    const input = inputs.nth(index);
    const meta = await input.evaluate((element) => {
      if (!(element instanceof HTMLInputElement)) return undefined;
      const rect = element.getBoundingClientRect();
      return {
        type: element.type,
        readOnly: element.readOnly,
        disabled: element.disabled,
        placeholder: element.placeholder,
        className: String(element.className ?? ""),
        name: element.name,
        id: element.id,
        aria: element.getAttribute("aria-label") ?? "",
        value: element.value,
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
      };
    }).catch(() => undefined);
    if (!meta || meta.disabled || meta.readOnly) continue;
    if (!/^(text|number|tel|decimal|)$/i.test(meta.type)) continue;
    const haystack = `${meta.placeholder} ${meta.className} ${meta.name} ${meta.id} ${meta.aria}`.toLowerCase();
    if (/\b(search|filter|barcode)\b/.test(haystack)) continue;
    if (meta.className.includes("search-field")) continue;
    let score = 0;
    if (meta.type === "number" || /number-box/.test(meta.className)) score += 30;
    if (/\b(amount|serving|quantity|qty)\b/.test(haystack)) score += 20;
    if (selectedPanel) {
      const panelBottom = selectedPanel.y + selectedPanel.height;
      const verticalDistance = Math.abs(meta.y - panelBottom);
      const horizontallyNear = meta.x + meta.width >= selectedPanel.x - 80 && meta.x <= selectedPanel.x + selectedPanel.width + 260;
      if (meta.y >= selectedPanel.y - 20 && meta.y <= selectedPanel.y + 360) score += 30;
      if (horizontallyNear) score += 15;
      score -= Math.min(verticalDistance / 25, 20);
    }
    candidates.push({ input, score });
  }
  return candidates.sort((a, b) => b.score - a.score)[0]?.input;
}

function numericInputMatches(actualValue: string, expected: number) {
  const normalized = actualValue.replace(/,/g, "").trim();
  if (!normalized) return false;
  const actual = Number(normalized);
  if (!Number.isFinite(actual)) return normalized === String(expected);
  return Math.abs(actual - expected) <= Math.max(0.000001, Math.abs(expected) * 0.000001);
}

async function fillLikelyUnit(page: Page, unit?: string) {
  if (!unit) return { filled: true, skipped: true };
  const normalizedUnit = unit.trim();
  const selects = page.locator("select");
  const count = await selects.count().catch(() => 0);
  for (let index = 0; index < count; index += 1) {
    const select = selects.nth(index);
    if (!(await select.isVisible().catch(() => false))) continue;
    const selected = await select.selectOption({ label: normalizedUnit }, { timeout: 700 }).then(() => true).catch(() => false);
    if (selected) return { filled: true, unit: normalizedUnit, strategy: "select-label" };
  }

  const unitButton = await recipeUnitDropdownButton(page);
  if (!unitButton) return { filled: false, unit: normalizedUnit, warning: "No visible unit dropdown was found." };
  const currentUnitText = await unitButton.innerText().catch(() => "");
  if (unitTextAlreadyMatches(currentUnitText, normalizedUnit)) {
    return { filled: true, unit: normalizedUnit, strategy: "already-selected", currentUnitText };
  }

  await unitButton.click({ timeout: 2500 }).catch(async () => unitButton.click({ timeout: 2500, force: true }));
  await waitForVisibleUnitOptions(page, 1800);
  const clicked = await clickVisibleUnitOption(page, normalizedUnit);
  if (clicked) {
    const updatedUnitText = await waitForUnitText(page, unitButton, normalizedUnit, 1800);
    if (unitTextAlreadyMatches(updatedUnitText, normalizedUnit)) {
      return { filled: true, unit: normalizedUnit, strategy: "dropdown-option", currentUnitText: updatedUnitText };
    }
    return { filled: false, unit: normalizedUnit, strategy: "dropdown-option", currentUnitText: updatedUnitText, warning: `Clicked a unit option, but the unit is still ${updatedUnitText || "unknown"}.` };
  }

  await page.keyboard.press("Escape").catch(() => undefined);
  const updatedUnitText = await unitButton.innerText().catch(() => currentUnitText);
  return { filled: false, unit: normalizedUnit, currentUnitText: updatedUnitText, warning: `Could not select unit option: ${normalizedUnit}.` };
}

export async function __fillRecipeIngredientFieldsForTests(page: Page, amount: number, unit: string, selectedName?: string) {
  const unitResult = await fillLikelyUnit(page, unit);
  const amountResult = unitResult.filled ? await fillLikelyAmount(page, amount, selectedName) : undefined;
  return { unit: unitResult, amount: amountResult };
}

async function waitForVisibleUnitOptions(page: Page, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const visible = await page
      .locator("[role='option']:visible,.dropdown-item:visible,.dropdown-menu:visible *,.popupContent:visible *,.gwt-PopupPanel:visible *")
      .first()
      .isVisible()
      .catch(() => false);
    if (visible) return true;
    await page.waitForTimeout(100);
  }
  return false;
}

async function waitForUnitText(page: Page, unitButton: ReturnType<Page["locator"]>, unit: string, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  let latest = await unitButton.innerText({ timeout: 300 }).catch(() => "");
  while (Date.now() < deadline) {
    latest = await unitButton.innerText({ timeout: 300 }).catch(() => latest);
    if (unitTextAlreadyMatches(latest, unit)) return latest;
    await page.waitForTimeout(100);
  }
  return latest;
}

async function currentRecipeUnitText(page: Page) {
  const unitButton = await recipeUnitDropdownButton(page);
  return unitButton ? unitButton.innerText().catch(() => "") : "";
}

async function currentFoodLogUnitText(editor: ReturnType<Page["locator"]>, selectedName?: string) {
  const unitButton = await foodLogUnitDropdownButton(editor);
  const buttonText = unitButton ? await unitButton.innerText().catch(() => "") : "";
  if (buttonText.trim()) return buttonText;
  return foodLogVisibleServingUnitText(editor, selectedName);
}

async function foodLogVisibleServingUnitText(editor: ReturnType<Page["locator"]>, selectedName?: string) {
  return editor.evaluate((root, selectedName) => {
    const normalize = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").trim();
    const target = normalize(selectedName).toLowerCase();
    const gramsPerServingUnit = (text: string) => {
      const normalized = normalize(text).toLowerCase();
      const exact = normalized.match(/^([0-9]+(?:\.[0-9]+)?)\s*(?:g|gram|grams)$/i);
      if (exact?.[1]) return Number(exact[1]);
      const annotated = normalized.match(/[—-]\s*([0-9]+(?:\.[0-9]+)?)\s*(?:g|gram|grams)\b/i)
        ?? normalized.match(/\(\s*([0-9]+(?:\.[0-9]+)?)\s*(?:g|gram|grams)\s*\)/i)
        ?? normalized.match(/\b([0-9]+(?:\.[0-9]+)?)\s*(?:g|gram|grams)\b/i);
      return annotated?.[1] ? Number(annotated[1]) : undefined;
    };
    const isVisible = (element: Element) => {
      const rect = element.getBoundingClientRect();
      const style = window.getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
    };
    const candidates = Array.from(root.querySelectorAll(".food-search-serving-size,[class*='serving'][class*='size'],[class*='Serving'][class*='Size']"))
      .filter(isVisible)
      .map((element) => {
        const text = normalize(element.textContent);
        const rect = element.getBoundingClientRect();
        const nearbyText = normalize(element.parentElement?.textContent).toLowerCase();
        const targetNearby = !target || nearbyText.includes(target);
        return { text, width: rect.width, height: rect.height, gramsPerServing: gramsPerServingUnit(text), targetNearby };
      })
      .filter((candidate) => candidate.text && candidate.gramsPerServing && candidate.targetNearby)
      .sort((a, b) => {
        const score = (candidate: typeof a) => {
          let total = 0;
          if (candidate.targetNearby) total += 60;
          total -= Math.min(candidate.text.length, 80);
          total -= Math.min(candidate.width * candidate.height / 2000, 30);
          return total;
        };
        return score(b) - score(a);
      });
    return candidates[0]?.text ?? "";
  }, selectedName).catch(() => "");
}

async function convertFoodLogGramAmountForCurrentServingUnit(page: Page, editor: ReturnType<Page["locator"]>, amount?: number, unit?: string, selectedName?: string, settleMs?: number) {
  if (amount === undefined || unit?.trim().toLowerCase() !== "g") return undefined;
  const unitText = await currentFoodLogUnitText(editor, selectedName);
  const gramsPerServing = gramsPerServingUnit(unitText);
  if (!gramsPerServing) return { converted: false, unitText, warning: "Current food log serving unit does not expose a gram weight for conversion." };
  const convertedAmount = Number((amount / gramsPerServing).toFixed(6));
  const filled = await fillFoodAmount(page, editor, convertedAmount, selectedName, settleMs);
  return {
    converted: filled?.filled === true,
    originalAmount: amount,
    originalUnit: unit,
    convertedAmount,
    currentUnitText: unitText,
    gramsPerServing,
    amount: filled,
  };
}

function convertedFoodLogUnitFill(unit: string | undefined, currentUnitText: string) {
  return {
    filled: true as const,
    skipped: false as const,
    unit: unit?.trim() ?? "",
    strategy: "converted-current-serving" as const,
    currentUnitText,
  };
}

function unitTextAlreadyMatches(text: string, unit: string) {
  const normalizedText = text.replace(/\s+/g, " ").trim().toLowerCase();
  const normalizedUnit = unit.trim().toLowerCase();
  const labels = [normalizedUnit, ...unitAliases(normalizedUnit)];
  const withoutSingleServingPrefix = normalizedText.replace(/^1(?:\.0+)?\s+/, "");
  if (normalizedUnit === "g" && gramsPerServingUnit(normalizedText) === 1) return true;
  return labels.some((label) =>
    normalizedText === label ||
    normalizedText.startsWith(`${label} `) ||
    normalizedText.startsWith(`${label}—`) ||
    normalizedText.startsWith(`${label} —`) ||
    normalizedText.startsWith(`${label}-`) ||
    normalizedText.startsWith(`${label} -`) ||
    withoutSingleServingPrefix === label ||
    withoutSingleServingPrefix.startsWith(`${label} `) ||
    withoutSingleServingPrefix.startsWith(`${label}—`) ||
    withoutSingleServingPrefix.startsWith(`${label} —`) ||
    withoutSingleServingPrefix.startsWith(`${label}-`) ||
    withoutSingleServingPrefix.startsWith(`${label} -`)
  );
}

async function recipeUnitDropdownButton(page: Page) {
  const dialog = activeDialog(page);
  const buttons = dialog.locator("button.dropdown-toggle:visible, button.dropdown-btn:visible");
  const count = await buttons.count().catch(() => 0);
  let fallback: ReturnType<Page["locator"]> | undefined;
  for (let index = count - 1; index >= 0; index -= 1) {
    const button = buttons.nth(index);
    const meta = await button.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const text = (element.textContent ?? "").replace(/\s+/g, " ").trim();
      return {
        text,
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      };
    }).catch(() => undefined);
    if (!meta || meta.width < 30 || meta.height < 20) continue;
    if (/\b(AM|PM|All|Custom|NCCDB|USDA|CRDB|Category|Source|Show score)\b/i.test(meta.text)) continue;
    if (/\b(g|gram|oz|lb|ml|cup|tbsp|tsp|large|small|medium|serving|pat|slice|piece)\b/i.test(meta.text)) return button;
    fallback ??= button;
  }
  return fallback;
}

async function clickVisibleOptionByExactText(page: Page, value?: string) {
  if (!value) return false;
  const normalizedValue = value.replace(/\s+/g, " ").trim().toLowerCase();
  const roleOption = page.getByRole("option", { name: new RegExp(`^${escapeRegExp(value)}$`, "i") }).last();
  if ((await roleOption.count().catch(() => 0)) > 0 && (await roleOption.isVisible().catch(() => false))) {
    return roleOption.click({ timeout: 1000 }).then(() => true).catch(() => false);
  }
  const box = await page.evaluate((normalizedValue) => {
    const normalize = (text: string | null | undefined) => (text ?? "").replace(/\s+/g, " ").trim();
    const isVisible = (element: Element) => {
      const rect = element.getBoundingClientRect();
      const style = window.getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
    };
    const candidates = Array.from(document.querySelectorAll(".dropdown-menu *,.popupContent *,.gwt-PopupPanel *,.select-popup *,.dropdown-item,li,button,div,td"))
      .filter(isVisible)
      .map((element) => {
        const text = normalize(element.textContent);
        const rect = element.getBoundingClientRect();
        return { text, x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      })
      .filter((candidate) => candidate.text.toLowerCase() === normalizedValue)
      .sort((a, b) => (a.width * a.height) - (b.width * b.height) || a.y - b.y || a.x - b.x);
    return candidates[0];
  }, normalizedValue).catch(() => undefined);
  if (!box) return false;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  return true;
}

async function clickVisibleUnitOption(page: Page, unit: string) {
  const normalizedUnit = unit.replace(/\s+/g, " ").trim().toLowerCase();
  const options = page.locator("[role='option'],.dropdown-item,.gwt-MenuItem,.dropdown-menu li,.dropdown-menu td,.gwt-PopupPanel li,.gwt-PopupPanel td,.select-popup li,.select-popup td");
  const index = await options.evaluateAll((elements, normalizedUnit) => {
    const normalize = (text: string | null | undefined) => (text ?? "").replace(/\s+/g, " ").trim();
    const aliases = (value: string) => {
      if (value === "g") return ["gram", "grams"];
      if (value === "oz") return ["ounce", "ounces"];
      if (value === "ml") return ["milliliter", "milliliters", "millilitre", "millilitres"];
      if (value === "tsp") return ["teaspoon", "teaspoons"];
      if (value === "tbsp") return ["tablespoon", "tablespoons", "tbs"];
      return [];
    };
    const gramsPerServingUnit = (text: string) => {
      const normalized = normalize(text).toLowerCase();
      const exact = normalized.match(/^([0-9]+(?:\.[0-9]+)?)\s*(?:g|gram|grams)$/i);
      if (exact?.[1]) return Number(exact[1]);
      const annotated = normalized.match(/[—-]\s*([0-9]+(?:\.[0-9]+)?)\s*(?:g|gram|grams)\b/i)
        ?? normalized.match(/\(\s*([0-9]+(?:\.[0-9]+)?)\s*(?:g|gram|grams)\s*\)/i)
        ?? normalized.match(/\b([0-9]+(?:\.[0-9]+)?)\s*(?:g|gram|grams)\b/i);
      return annotated?.[1] ? Number(annotated[1]) : undefined;
    };
    const matches = (text: string, unit: string) => {
      const normalizedText = normalize(text).toLowerCase();
      const labels = [unit, ...aliases(unit)];
      const withoutSingleServingPrefix = normalizedText.replace(/^1(?:\.0+)?\s+/, "");
      if (unit === "g" && gramsPerServingUnit(normalizedText)) return true;
      return labels.some((label) =>
        normalizedText === label ||
        normalizedText.startsWith(`${label} `) ||
        normalizedText.startsWith(`${label}—`) ||
        normalizedText.startsWith(`${label} —`) ||
        normalizedText.startsWith(`${label}-`) ||
        normalizedText.startsWith(`${label} -`) ||
        withoutSingleServingPrefix === label ||
        withoutSingleServingPrefix.startsWith(`${label} `) ||
        withoutSingleServingPrefix.startsWith(`${label}—`) ||
        withoutSingleServingPrefix.startsWith(`${label} —`) ||
        withoutSingleServingPrefix.startsWith(`${label}-`) ||
        withoutSingleServingPrefix.startsWith(`${label} -`)
      );
    };
    const isVisible = (element: Element) => {
      const rect = element.getBoundingClientRect();
      const style = window.getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
    };
    // Unit labels also occur throughout the background nutrition tables.
    // Only real menu options can change the ingredient's unit.
    const candidates = elements.map((element, index) => ({ element, index }))
      .filter(({ element }) => isVisible(element))
      .map(({ element, index }) => {
        const text = normalize(element.textContent);
        const rect = element.getBoundingClientRect();
        const gramWeight = normalizedUnit === "g" ? gramsPerServingUnit(text) : undefined;
        const exactText = text.toLowerCase() === normalizedUnit;
        const optionLike = element.matches("[role='option'],.dropdown-item,li,button,td")
          || Boolean(element.closest("[role='listbox'],[role='menu'],.dropdown-menu,.select-popup"));
        return { index, text, x: rect.x, y: rect.y, width: rect.width, height: rect.height, gramWeight, exactText, optionLike };
      })
      .filter((candidate) => candidate.text && matches(candidate.text, normalizedUnit) && (normalizedUnit !== "g" || candidate.optionLike || candidate.exactText))
      .sort((a, b) => {
        const score = (candidate: typeof a) => {
          let total = 0;
          if (candidate.exactText) total += 80;
          if (candidate.gramWeight === 1) total += 70;
          else if (candidate.gramWeight) total += 20;
          total -= Math.min(candidate.width * candidate.height / 1000, 30);
          return total;
        };
        return score(b) - score(a);
      });
    return candidates[0]?.index;
  }, normalizedUnit).catch(() => undefined);
  if (index === undefined) return false;
  return options.nth(index).click({ timeout: 1500 }).then(() => true).catch(() => false);
}

function unitAliases(unit: string) {
  const normalized = unit.trim().toLowerCase();
  if (normalized === "g") return ["gram", "grams"];
  if (normalized === "oz") return ["ounce", "ounces"];
  if (normalized === "ml") return ["milliliter", "milliliters"];
  if (normalized === "tsp") return ["teaspoon", "teaspoons"];
  if (normalized === "tbsp") return ["tablespoon", "tablespoons", "tbs"];
  return [];
}

async function fillCustomFoodName(page: Page, name: string) {
  const nameInput = await customFoodNameInput(page);
  if (!nameInput) return false;
  await nameInput.click({ timeout: 2500 }).catch(() => undefined);
  await page.keyboard.press("ControlOrMeta+A").catch(() => undefined);
  await page.keyboard.type(name, { delay: 15 }).catch(() => undefined);
  await nameInput.evaluate((element, value) => {
    if (!(element instanceof HTMLInputElement)) return;
    element.value = value;
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  }, name).catch(() => undefined);
  await page.keyboard.press("Tab").catch(() => undefined);
  await page.waitForTimeout(550);
  const updatedValue = await nameInput.inputValue().catch(() => "");
  return updatedValue.trim() === name;
}

async function customFoodNameInput(page: Page) {
  const inputs = page.locator("#main-food-editor-info-area input.text-box:visible");
  const count = await inputs.count().catch(() => 0);
  let fallback: ReturnType<Page["locator"]> | undefined;

  for (let index = 0; index < Math.min(count, 12); index += 1) {
    const input = inputs.nth(index);
    if (!(await input.isVisible().catch(() => false))) continue;
    const value = (await input.inputValue().catch(() => "")).trim();
    if (/^New Food$/i.test(value)) return input;
    if (!fallback && value && !/^(Serving|g|gram|grams|n\/a)$/i.test(value) && !/^\d+(?:\.\d+)?$/.test(value)) {
      fallback = input;
    }
  }

  return fallback ?? firstVisibleLocator(page, [inputs.first()]);
}

async function openCustomFoodByName(page: Page, name: string) {
  const clicked = await clickByText(page, new RegExp(`^${escapeRegExp(name)}$`, "i"));
  if (!clicked) return false;
  await page.waitForTimeout(1200);
  const text = await page.locator("body").innerText({ timeout: 5000 }).catch(() => "");
  return textHasFoodName(text, name) && /\b(Food Name|Nutrition Label|ADD TO DIARY)\b/i.test(text);
}

async function fillCustomFoodBarcode(page: Page, requestedBarcode: string) {
  const validation = validateBarcode(requestedBarcode);
  if (!validation.valid || !validation.normalized) {
    return {
      status: "invalid" as const,
      requested: requestedBarcode,
      normalized: validation.normalized,
      warning: validation.warning ?? "Barcode is invalid.",
    };
  }

  await dismissCronometerMarketingOverlays(page);
  const advancedToggle = page.locator("a[aria-controls='main-food-editor-advanced-area']");
  if ((await advancedToggle.count().catch(() => 0)) !== 1) {
    return {
      status: "not_found" as const,
      requested: requestedBarcode,
      normalized: validation.normalized,
      warning: "Could not find Cronometer's Advanced Info section.",
    };
  }
  if ((await advancedToggle.getAttribute("aria-expanded").catch(() => "false")) !== "true") {
    const expanded = await advancedToggle.click({ timeout: 2500, force: true }).then(() => true).catch(() => false);
    if (!expanded) {
      return {
        status: "not_found" as const,
        requested: requestedBarcode,
        normalized: validation.normalized,
        warning: "Could not expand Cronometer's Advanced Info section.",
      };
    }
    await page.waitForTimeout(200);
  }

  const barcodeInputs = page.locator("#main-food-editor-advanced-area table.crono-table input.gwt-TextBox");
  let inputCount = await barcodeInputs.count().catch(() => 0);
  const existingValues: string[] = [];
  let emptyInputIndex: number | undefined;
  for (let index = 0; index < inputCount; index += 1) {
    const value = (await barcodeInputs.nth(index).inputValue().catch(() => "")).replace(/[\s-]+/g, "");
    if (!value && emptyInputIndex === undefined) emptyInputIndex = index;
    if (value) existingValues.push(value);
  }
  if (existingValues.includes(validation.normalized)) {
    return {
      status: "already_present" as const,
      requested: requestedBarcode,
      normalized: validation.normalized,
      format: validation.format,
      existingValues,
      verified: true,
    };
  }

  let targetIndex = emptyInputIndex;
  if (targetIndex === undefined) {
    const addBarcode = page.locator("#main-food-editor-advanced-area [title='Add Barcode...']");
    if ((await addBarcode.count().catch(() => 0)) !== 1) {
      return {
        status: "not_found" as const,
        requested: requestedBarcode,
        normalized: validation.normalized,
        existingValues,
        warning: "Could not find Cronometer's Add Barcode control.",
      };
    }
    const previousInputCount = inputCount;
    await addBarcode.scrollIntoViewIfNeeded({ timeout: 2500 }).catch(() => undefined);
    const activationAttempts = [
      () => addBarcode.click({ timeout: 3000, force: true }),
      () => addBarcode.dispatchEvent("click"),
      () => addBarcode.evaluate((element) => {
        if (element instanceof HTMLElement) element.click();
      }),
    ];
    let added = false;
    for (const activate of activationAttempts) {
      await activate().catch(() => undefined);
      await page.waitForTimeout(300);
      inputCount = await barcodeInputs.count().catch(() => 0);
      if (inputCount > previousInputCount) {
        added = true;
        break;
      }
    }
    if (!added) {
      return {
        status: "not_found" as const,
        requested: requestedBarcode,
        normalized: validation.normalized,
        existingValues,
        warning: "Cronometer's Add Barcode control did not create an editable barcode row.",
      };
    }
    targetIndex = inputCount - 1;
  }

  await page.waitForTimeout(350);
  const normalizedBarcode = validation.normalized;
  const input = barcodeInputs.nth(targetIndex);
  const fillAttempts = [
    () => input.fill(normalizedBarcode, { timeout: 3000 }),
    async () => {
      await input.click({ timeout: 3000, force: true });
      await input.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
      await input.pressSequentially(normalizedBarcode, { delay: 15 });
    },
    () => input.evaluate((element, value) => {
      if (!(element instanceof HTMLInputElement)) return;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(element, value);
      element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
      element.blur();
    }, normalizedBarcode),
  ];
  let actual = "";
  for (const fill of fillAttempts) {
    await fill().catch(() => undefined);
    await page.waitForTimeout(120);
    actual = (await input.inputValue().catch(() => "")).replace(/[\s-]+/g, "");
    if (actual === normalizedBarcode) break;
  }
  if (actual !== normalizedBarcode) {
    return {
      status: "not_found" as const,
      requested: requestedBarcode,
      normalized: validation.normalized,
      existingValues,
      actual,
      warning: "Could not fill Cronometer's barcode input.",
    };
  }
  await input.press("Tab").catch(() => undefined);
  const verified = actual === normalizedBarcode;
  return {
    status: verified ? ("ok" as const) : ("unverified" as const),
    requested: requestedBarcode,
    normalized: validation.normalized,
    format: validation.format,
    existingValues,
    actual,
    verified,
    warning: verified ? undefined : "Filled the barcode field, but its value could not be verified before saving.",
  };
}

export function parseServingSize(value?: string) {
  const match = value?.trim().match(/^([0-9]+(?:\.[0-9]+)?)\s*([a-zA-Z][a-zA-Z ]{0,40}|µg|mcg|mL|ml|oz|fl oz)$/i);
  if (!match) return undefined;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return undefined;
  const unit = normalizeServingUnit(match[2] ?? "");
  if (!unit) return undefined;
  return { amount, amountText: match[1], unit };
}

export function normalizeServingUnit(unit: string) {
  const normalized = unit.replace(/\s+/g, " ").trim();
  if (!normalized) return undefined;
  const lower = normalized.toLowerCase();
  const aliases: Record<string, string> = {
    gram: "g", grams: "g", milligram: "mg", milligrams: "mg", microgram: "mcg", micrograms: "mcg",
    ug: "mcg", "µg": "mcg", milliliter: "ml", milliliters: "ml", millilitre: "ml", millilitres: "ml",
    ounce: "oz", ounces: "oz", serving: "serving", servings: "serving",
  };
  return aliases[lower] ?? normalized;
}

export function servingSizeRowMatches(rowText: string, amountText: string, unit: string) {
  const normalized = rowText.replace(/\s+/g, " ").trim().toLowerCase();
  const amountMatches = new RegExp(`(^|\\D)${escapeRegExp(amountText)}(\\D|$)`).test(normalized);
  const unitLower = unit.toLowerCase();
  const unitAliases = [unitLower, ...servingUnitAliases(unitLower)];
  return amountMatches && unitAliases.some((alias) => new RegExp(`(^|\\W)${escapeRegExp(alias)}(\\W|$)`, "i").test(normalized));
}

export function servingUnitAliases(unit: string) {
  if (unit === "g") return ["gram", "grams"];
  if (unit === "mg") return ["milligram", "milligrams"];
  if (unit === "mcg") return ["microgram", "micrograms", "ug", "µg"];
  if (unit === "ml") return ["milliliter", "milliliters", "millilitre", "millilitres"];
  if (unit === "oz") return ["ounce", "ounces"];
  if (unit === "serving") return ["servings"];
  return [];
}

async function fillCustomFoodServing(page: Page, servingSize?: string, portions: FoodPortionDefinition[] = []) {
  const parsed = parseServingSize(servingSize);
  const expectedRows = parsed
    ? [
        { amount: parsed.amount, amountText: parsed.amountText, measure: parsed.unit, grams: parsed.unit.toLowerCase() === "g" ? undefined : undefined },
        ...portions.map((portion) => ({ amount: 1, amountText: "1", measure: portion.name, grams: portion.weightGrams })),
      ]
    : [];
  const result = {
    requested: servingSize,
    parsed,
    requestedPortions: portions,
    expectedRows,
    actualRows: [] as CustomFoodServingRow[],
    amountFilled: false,
    measureFilled: false,
    verified: false,
    warning: undefined as string | undefined,
  };

  if (!parsed) {
    result.warning = servingSize ? "Could not parse servingSize. Expected values like '100 g'." : undefined;
    return result;
  }

  const initial = await customFoodServingTableSnapshot(page);
  if (!initial.tableFound) {
    result.warning = "Could not uniquely identify Cronometer's serving-size table by its #, Measure, and Grams headers.";
    return result;
  }

  let snapshot = await customFoodServingTableSnapshot(page);
  while (snapshot.rows.length < expectedRows.length) {
    const beforeCount = snapshot.rows.length;
    if (!await addCustomFoodServingRow(page, beforeCount)) {
      result.warning = "Cronometer's Add Serving Size control did not create the required serving row.";
      return result;
    }
    snapshot = await customFoodServingTableSnapshot(page);
  }

  while (snapshot.rows.length > expectedRows.length) {
    if (!await removeLastCustomFoodServingRow(page, snapshot.rows.length)) {
      result.warning = "Could not remove surplus Cronometer serving rows; refusing to save a partially replaced portion table.";
      return result;
    }
    snapshot = await customFoodServingTableSnapshot(page);
  }
  if (snapshot.rows.length !== expectedRows.length) {
    result.warning = `Expected ${expectedRows.length} serving rows but Cronometer exposed ${snapshot.rows.length}.`;
    return result;
  }

  for (let rowIndex = 0; rowIndex < expectedRows.length; rowIndex += 1) {
    const expected = expectedRows[rowIndex]!;
    const values = [expected.amountText, expected.measure, ...(rowIndex > 0 ? [formatServingNumber(expected.grams!)] : [])];
    for (let cellIndex = 0; cellIndex < values.length; cellIndex += 1) {
      const alreadyMatches = rowIndex < snapshot.rows.length && servingCellMatches(snapshot.rows[rowIndex], cellIndex, values[cellIndex]!);
      if (alreadyMatches) continue;
      if (!await fillServingSizeCell(page, rowIndex, cellIndex, values[cellIndex]!)) {
        result.warning = `Could not edit serving row ${rowIndex + 1}, column ${cellIndex + 1}.`;
        return result;
      }
    }
  }

  snapshot = await customFoodServingTableSnapshot(page);
  result.actualRows = snapshot.rows;
  result.amountFilled = Boolean(snapshot.rows[0] && servingNumbersEqual(snapshot.rows[0].amount, parsed.amount));
  result.measureFilled = normalizeServingMeasure(snapshot.rows[0]?.measure) === normalizeServingMeasure(parsed.unit);
  result.verified = customFoodServingRowsMatch(snapshot.rows, expectedRows);
  if (!result.verified) {
    result.warning = "Could not verify the complete Cronometer serving-size table after editing.";
  }
  return result;
}

export interface CustomFoodServingRow {
  amount: number;
  amountText: string;
  measure: string;
  grams?: number;
  gramsText?: string;
}

export function parseCustomFoodServingTables(tables: string[][][]) {
  const normalize = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").replace(/ /g, " ").trim();
  const matchingTables = tables.filter((rows) => rows.some((cells) => {
    const headers = cells.map((cell) => normalize(cell).toLowerCase());
    return headers[0] === "#" && headers[1] === "measure" && headers[2] === "grams";
  }));
  if (matchingTables.length !== 1) return { tableFound: false, ambiguous: matchingTables.length > 1, rows: [] as CustomFoodServingRow[] };
  const rows = matchingTables[0]!;
  const headerIndex = rows.findIndex((cells) => {
    const headers = cells.map((cell) => normalize(cell).toLowerCase());
    return headers[0] === "#" && headers[1] === "measure" && headers[2] === "grams";
  });
  const parsedRows = rows.slice(headerIndex + 1).flatMap((cells) => {
    const amountText = normalize(cells[0]);
    const measure = normalize(cells[1]);
    const gramsText = normalize(cells[2]);
    const amount = Number(amountText);
    if (!Number.isFinite(amount) || amount <= 0 || !measure) return [];
    const grams = /^(?:n\/?a|-)?$/i.test(gramsText) ? undefined : Number(gramsText);
    return [{ amount, amountText, measure, grams: Number.isFinite(grams) && grams! > 0 ? grams : undefined, gramsText }];
  });
  return { tableFound: true, ambiguous: false, rows: parsedRows };
}

function customFoodServingRowsMatch(
  actual: CustomFoodServingRow[],
  expected: Array<{ amount: number; measure: string; grams?: number }>,
) {
  return actual.length === expected.length && actual.every((row, index) => {
    const wanted = expected[index]!;
    return servingNumbersEqual(row.amount, wanted.amount)
      && normalizeServingMeasure(row.measure) === normalizeServingMeasure(wanted.measure)
      && (wanted.grams === undefined ? row.grams === undefined : servingNumbersEqual(row.grams, wanted.grams));
  });
}

function normalizeServingMeasure(value?: string) {
  return normalizeServingUnit(value ?? "")?.toLowerCase();
}

function servingCellMatches(row: CustomFoodServingRow | undefined, cellIndex: number, value: string) {
  if (!row) return false;
  if (cellIndex === 0) return servingNumbersEqual(row.amount, Number(value));
  if (cellIndex === 1) return normalizeServingMeasure(row.measure) === normalizeServingMeasure(value);
  return servingNumbersEqual(row.grams, Number(value));
}

function servingNumbersEqual(actual: number | undefined, expected: number | undefined) {
  return actual !== undefined && expected !== undefined && Math.abs(actual - expected) <= 0.000001;
}

function formatServingNumber(value: number) {
  return String(value);
}

async function customFoodServingTableSnapshot(page: Page) {
  const tables = await page.evaluate(() => Array.from(document.querySelectorAll("#main-food-editor-info-area table.crono-table")).map((table) =>
    Array.from(table.querySelectorAll("tr")).map((row) => Array.from(row.querySelectorAll("th,td")).map((cell) => {
      const input = cell.querySelector("input");
      return input instanceof HTMLInputElement && input.value ? input.value : cell.textContent ?? "";
    }))))
    .catch(() => [] as string[][][]);
  return parseCustomFoodServingTables(tables);
}

async function servingTableElement(page: Page) {
  const tables = page.locator("#main-food-editor-info-area table.crono-table");
  const matches = [];
  for (let index = 0; index < await tables.count().catch(() => 0); index += 1) {
    const cells = await tables.nth(index).locator("tr").first().locator("th,td").allTextContents().catch(() => []);
    const headers = cells.map((cell) => cell.replace(/\s+/g, " ").trim().toLowerCase());
    if (headers[0] === "#" && headers[1] === "measure" && headers[2] === "grams") matches.push(tables.nth(index));
  }
  return matches.length === 1 ? matches[0] : undefined;
}

async function addCustomFoodServingRow(page: Page, previousCount: number) {
  const table = await servingTableElement(page);
  if (!table) return false;
  const area = page.locator("#main-food-editor-info-area");
  const exact = area.locator("[title='Add Measure']");
  const candidates = [];
  for (let index = 0; index < await exact.count().catch(() => 0); index += 1) {
    candidates.push(exact.nth(index));
  }
  if (candidates.length !== 1) return false;
  const candidate = candidates[0]!;
  const activated = await candidate.click({ force: true, timeout: 3000 }).then(() => true).catch(async () =>
    candidate.dispatchEvent("click").then(() => true).catch(() => false));
  if (!activated) return false;
  await page.waitForTimeout(350);
  return (await customFoodServingTableSnapshot(page)).rows.length === previousCount + 1;
}

async function removeLastCustomFoodServingRow(page: Page, previousCount: number) {
  const table = await servingTableElement(page);
  if (!table) return false;
  const rows = table.locator("tr");
  const lastRow = rows.last();
  const actionCell = lastRow.locator("td").last();
  const action = actionCell.locator("button, [role='button'], [title], img, .gwt-Label").last();
  if (await action.count().catch(() => 0) !== 1 || !await action.isVisible().catch(() => false)) return false;
  await action.click({ force: true, timeout: 3000 }).catch(() => undefined);
  await page.waitForTimeout(350);
  return (await customFoodServingTableSnapshot(page)).rows.length === previousCount - 1;
}

async function fillServingSizeCell(page: Page, rowIndex: number, cellIndex: number, value: string) {
  const table = await servingTableElement(page);
  if (!table) return false;
  const rows = table.locator("tr");
  const row = rows.nth(rowIndex + 1);
  const cell = row.locator("td").nth(cellIndex);
  if (!await cell.isVisible().catch(() => false)) return false;
  await cell.scrollIntoViewIfNeeded().catch(() => undefined);
  await cell.click({ force: true, timeout: 3000 }).catch(() => undefined);
  await page.waitForTimeout(250);
  const editor = cell.locator("input:visible").first();
  const activeEditor = await editor.count().catch(() => 0) === 1
    ? editor
    : page.locator("#main-food-editor-info-area input.number-box:focus, #main-food-editor-info-area input.text-box:focus").first();
  if (await activeEditor.count().catch(() => 0) !== 1) return false;
  if (!await activeEditor.fill(value).then(() => true).catch(() => false)) return false;
  await activeEditor.press("Enter").catch(() => undefined);
  await page.waitForTimeout(300);
  const snapshot = await customFoodServingTableSnapshot(page);
  const actual = snapshot.rows[rowIndex];
  if (!actual) return false;
  if (cellIndex === 0) return servingNumbersEqual(actual.amount, Number(value));
  if (cellIndex === 1) return normalizeServingMeasure(actual.measure) === normalizeServingMeasure(value);
  return servingNumbersEqual(actual.grams, Number(value));
}

async function fillCustomFoodNutrients(page: Page, nutrients: Record<string, number>) {
  const entries = customFoodNutrientEntries(nutrients);
  const results = [];
  for (const entry of entries) {
    const filled = await fillCustomFoodNutrient(page, entry.label, entry.value);
    results.push({ ...entry, ...filled });
  }
  return results;
}

export function customFoodNutrientEntries(nutrients: Record<string, number>) {
  const candidates = Object.entries(nutrients)
    .filter(([, value]) => Number.isFinite(value) && value >= 0)
    .flatMap(([sourceKey, value]) => {
      const metadata = customFoodNutrientMetadataForKey(sourceKey);
      return metadata.label ? [{ ...metadata, label: metadata.label, sourceKey, value }] : [];
    })
    .sort((left, right) => left.order - right.order
      || left.aliasPriority - right.aliasPriority
      || compareStringsOrdinal(left.sourceKey, right.sourceKey));

  const mapped = new Map<string, (typeof candidates)[number]>();
  for (const candidate of candidates) {
    if (!mapped.has(candidate.label)) mapped.set(candidate.label, candidate);
  }
  return Array.from(mapped.values()).map(({ label, value, sourceKey }) => ({ label, value, sourceKey }));
}

export function customFoodWritePreview(input: { name?: string; servingSize?: string; portions?: FoodPortionDefinition[]; nutrients?: Record<string, number>; barcode?: string }) {
  const servingPreview = customFoodServingPreview(input);
  const parsedServingSize = parseServingSize(servingPreview.servingSize);
  const nutrientEntries = customFoodNutrientEntries(input.nutrients ?? {});
  const validNutrientValues = Object.entries(input.nutrients ?? {})
    .filter(([, value]) => Number.isFinite(value) && value >= 0);
  const unknownNutrients = validNutrientValues
    .filter(([sourceKey]) => !customFoodNutrientMetadataForKey(sourceKey).label)
    .sort(([left], [right]) => compareStringsOrdinal(left, right))
    .map(([sourceKey, value]) => ({
      sourceKey,
      value,
      warning: "Unknown nutrient key. Use a key, alias, or exact label returned by custom_food_nutrient_schema.",
    }));
  const nutrientAliasesByLabel = new Map<string, Array<{ sourceKey: string; value: number }>>();
  for (const [sourceKey, value] of validNutrientValues) {
    const label = customFoodNutrientMetadataForKey(sourceKey).label;
    if (!label) continue;
    const aliases = nutrientAliasesByLabel.get(label) ?? [];
    aliases.push({ sourceKey, value });
    nutrientAliasesByLabel.set(label, aliases);
  }
  const duplicateNutrients = Array.from(nutrientAliasesByLabel.entries())
    .filter(([, aliases]) => aliases.length > 1)
    .sort(([left], [right]) => compareStringsOrdinal(left, right))
    .map(([label, aliases]) => ({ label, aliases }));
  const ignoredNutrients = Object.entries(input.nutrients ?? {})
    .filter(([, value]) => !Number.isFinite(value) || value < 0)
    .sort(([left], [right]) => compareStringsOrdinal(left, right))
    .map(([sourceKey, value]) => ({
      sourceKey,
      value: Number.isNaN(value) ? "NaN" : String(value),
      warning: Number.isFinite(value) && value < 0
        ? "Nutrient values cannot be negative."
        : "Nutrient value must be a finite number.",
    }));
  const barcode = validateBarcode(input.barcode);
  const issues = [
    ...(typeof input.name === "string" && !input.name.trim() ? ["Custom food name cannot be empty."] : []),
    ...servingPreview.issues,
    ...(input.servingSize !== undefined && !parsedServingSize ? ["Could not parse servingSize. Use values like '100 g', '1 serving', '250 ml', or '1 oz'."] : []),
    ...(!barcode.valid && barcode.warning ? [barcode.warning] : []),
    ...ignoredNutrients.map((item) => `${item.sourceKey}: ${item.warning}`),
    ...unknownNutrients.map((item) => `${item.sourceKey}: ${item.warning}`),
    ...duplicateNutrients.map((item) => `${item.label} was supplied more than once via ${item.aliases.map((alias) => alias.sourceKey).join(", ")}. Supply exactly one key for each Cronometer nutrient.`),
  ];
  return {
    valid: issues.length === 0,
    issues,
    servingSize: {
      requested: servingPreview.servingSize,
      parsed: parsedServingSize,
      warning: servingPreview.servingSize !== undefined && !parsedServingSize
        ? "Could not parse servingSize. Use values like '100 g', '1 serving', '250 ml', or '1 oz'."
        : undefined,
    },
    nutrients: nutrientEntries,
    portions: servingPreview.portions,
    ignoredNutrients,
    unknownNutrients,
    duplicateNutrients,
    nutrientCount: nutrientEntries.length,
    barcode,
  };
}

export function customFoodCreatePreview(input: { name?: string; servingSize?: string; portions?: FoodPortionDefinition[]; nutrients?: Record<string, number>; barcode?: string }) {
  const preview = customFoodWritePreview(input);
  const issues = [
    ...preview.issues,
    ...(!input.name?.trim() ? ["Custom food name is required."] : []),
    ...(!customFoodServingPreview(input).servingSize ? ["Custom food servingSize is required unless portions are supplied."] : []),
    ...(Object.keys(input.nutrients ?? {}).length === 0 ? ["At least one package-label nutrient is required."] : []),
    ...(Object.keys(input.nutrients ?? {}).length > 0 && preview.nutrientCount === 0 ? ["No supplied nutrient could be mapped to a supported Cronometer field."] : []),
  ];
  return {
    ...preview,
    valid: issues.length === 0,
    issues: [...new Set(issues)],
  };
}

export function customFoodUpdatePreview(input: CustomFoodUpdateInput) {
  const writePreview = customFoodWritePreview({
    name: input.newName,
    servingSize: input.servingSize,
    portions: input.portions,
    nutrients: input.nutrients,
    barcode: input.barcode,
  });
  const hasSelector = Boolean(input.name?.trim());
  const hasChange = input.newName !== undefined
    || input.servingSize !== undefined
    || input.portions !== undefined
    || input.barcode !== undefined
    || Boolean(input.nutrients && Object.keys(input.nutrients).length > 0);
  const issues = [
    ...(!hasSelector ? ["Update requires the exact current custom food name and optionally its foodId."] : []),
    ...(!hasChange ? ["Update requires at least one changed field: newName, servingSize, portions, barcode, or a nutrient value."] : []),
    ...writePreview.issues,
  ];
  return {
    ...writePreview,
    valid: issues.length === 0,
    issues,
    hasSelector,
    hasChange,
  };
}

export function verifyCustomFoodWrite(
  detail: {
    foodId?: string;
    name?: string;
    servingSize?: string;
    portions?: FoodPortionDefinition[];
    barcodes?: string[];
    nutrients?: Record<string, { value: number; unit: string }>;
  } | undefined,
  input: { name: string; servingSize?: string; portions?: FoodPortionDefinition[]; barcode?: string; nutrients?: Record<string, number> },
  expectedFoodId?: string,
) {
  const issues: string[] = [];
  const foodIdVerified = !expectedFoodId || detail?.foodId === expectedFoodId;
  if (!foodIdVerified) issues.push(`Expected foodId ${JSON.stringify(expectedFoodId)} but read back ${JSON.stringify(detail?.foodId)}.`);
  const nameVerified = Boolean(
    detail?.name
      && normalizeCustomFoodName(detail.name) === normalizeCustomFoodName(input.name),
  );
  if (!nameVerified) issues.push(`Expected food name ${JSON.stringify(input.name)} was not read back exactly.`);

  const expectedServing = parseServingSize(input.servingSize);
  const actualServing = parseServingSize(detail?.servingSize);
  const servingVerified = !input.servingSize || Boolean(
    expectedServing
      && actualServing
      && expectedServing.unit.toLowerCase() === actualServing.unit.toLowerCase()
      && Math.abs(expectedServing.amount - actualServing.amount) <= 0.000001,
  );
  if (!servingVerified) {
    issues.push(`Expected serving size ${JSON.stringify(input.servingSize)} but read back ${JSON.stringify(detail?.servingSize)}.`);
  }

  const expectedPortions = customFoodServingPreview(input).portions;
  const actualPortions = detail?.portions ?? [];
  const portionsVerified = input.portions === undefined || customFoodServingRowsMatch(
    actualPortions.map((portion) => ({ amount: 1, amountText: "1", measure: portion.name, grams: portion.weightGrams })),
    expectedPortions.map((portion) => ({ amount: 1, measure: portion.name, grams: portion.weightGrams })),
  );
  if (!portionsVerified) {
    issues.push(`Expected portions ${JSON.stringify(expectedPortions)} but read back ${JSON.stringify(actualPortions)}.`);
  }

  const barcode = validateBarcode(input.barcode);
  const actualBarcodes = (detail?.barcodes ?? []).map((value) => value.replace(/[\s-]+/g, ""));
  const barcodeVerified = !input.barcode || Boolean(barcode.valid && barcode.normalized && actualBarcodes.includes(barcode.normalized));
  if (!barcodeVerified) {
    issues.push(`Expected barcode ${JSON.stringify(barcode.normalized ?? input.barcode)} was not present after save.`);
  }

  const nutrientResults = customFoodNutrientEntries(input.nutrients ?? {}).map((expected) => {
    const actual = detail?.nutrients?.[expected.label];
    const tolerance = Math.max(0.0051, Math.abs(expected.value) * 0.00001);
    const valueVerified = Boolean(actual && Number.isFinite(actual.value) && Math.abs(actual.value - expected.value) <= tolerance);
    const expectedUnit = customFoodNutrientMetadataForKey(expected.sourceKey).unit;
    const unitVerified = !expectedUnit || Boolean(actual && normalizeNutritionUnit(actual.unit) === normalizeNutritionUnit(expectedUnit));
    const verified = valueVerified && unitVerified;
    if (!verified) {
      issues.push(
        `${expected.label} expected ${expected.value}${expectedUnit ? ` ${expectedUnit}` : ""} but read back ${actual ? `${actual.value} ${actual.unit}` : "no value"}.`,
      );
    }
    return {
      ...expected,
      expectedUnit,
      actual,
      tolerance,
      valueVerified,
      unitVerified,
      verified,
    };
  });

  return {
    verified: issues.length === 0,
    issues,
    foodIdVerified,
    nameVerified,
    servingVerified,
    portionsVerified,
    barcodeVerified,
    expectedBarcode: barcode.normalized,
    actualBarcodes,
    nutrientsVerified: nutrientResults.every((result) => result.verified),
    nutrientResults,
  };
}

function normalizeCustomFoodName(value: string) {
  return value.replace(/\s+/g, " ").trim().toLowerCase();
}

function normalizeNutritionUnit(value: string) {
  const normalized = value.replace(/µ/g, "u").trim().toLowerCase();
  if (normalized === "ug") return "mcg";
  return normalized;
}

async function fillCustomFoodNutrient(page: Page, label: string, value: number) {
  await scrollNutrientRowIntoView(page, label);
  await page.waitForTimeout(60);
  const cellBox = await nutrientAmountCellBox(page, label);
  if (!cellBox) {
    const fallback = await fillNutritionLabelNutrient(page, label, value);
    if (fallback) return fallback;
    return { status: "not_found" as const, warning: `Could not find nutrient row: ${label}` };
  }

  const clickedCellBox = await clickNutrientAmountCell(page, label);
  if (!clickedCellBox) {
    await page.mouse.click(cellBox.x + cellBox.width / 2, cellBox.y + cellBox.height / 2);
  }
  const fastFill = await fillFocusedCellInput(page, clickedCellBox ?? cellBox, value);
  if (fastFill) {
    const rowText = await nutrientRowText(page, label);
    const verified = rowTextIncludesValue(rowText, value);
    return {
      status: verified ? ("ok" as const) : ("unverified" as const),
      rowText,
      warning: verified ? undefined : `Filled ${label}, but the updated row text could not be verified.`,
    };
  }
  await page.waitForTimeout(100);

  const inputCountsBeforeClick = await visibleInputCounts(page, ["input.number-box:visible"]);
  const input = await focusedOrNearestInput(page, clickedCellBox ?? cellBox, ["input.number-box:visible"])
    ?? await newestVisibleInputIfAdded(page, ["input.number-box:visible"], inputCountsBeforeClick);
  if (!input) {
    const fallback = await fillNutritionLabelNutrient(page, label, value);
    if (fallback) return fallback;
    return { status: "not_found" as const, warning: `No editable amount input appeared for ${label}.` };
  }

  await input.fill(String(value));
  await page.keyboard.press("Enter").catch(() => undefined);
  await page.waitForTimeout(120);

  const rowText = await nutrientRowText(page, label);
  const verified = rowTextIncludesValue(rowText, value);
  return {
    status: verified ? ("ok" as const) : ("unverified" as const),
    rowText,
    warning: verified ? undefined : `Filled ${label}, but the updated row text could not be verified.`,
  };
}

async function fillNutritionLabelNutrient(page: Page, label: string, value: number) {
  const nutritionLabel = customFoodNutritionLabel(label);
  if (!nutritionLabel) return undefined;

  const cellBox = await nutritionLabelAmountCellBox(page, nutritionLabel);
  if (!cellBox) {
    return { status: "not_found" as const, warning: `Could not find nutrition label amount for ${nutritionLabel}.` };
  }

  const selectors = ["input.number-box:visible", "input.text-box:visible"];
  await page.mouse.click(cellBox.x + cellBox.width / 2, cellBox.y + cellBox.height / 2);
  const fastFill = await fillFocusedCellInput(page, cellBox, value);
  if (fastFill) {
    const rowText = await nutritionLabelText(page, nutritionLabel);
    const verified = rowTextIncludesValue(rowText, value);
    return {
      status: verified ? ("ok" as const) : ("unverified" as const),
      rowText,
      source: "nutrition_label" as const,
      warning: verified ? undefined : `Filled ${nutritionLabel}, but the updated nutrition label text could not be verified.`,
    };
  }
  await page.waitForTimeout(100);
  const inputCountsBeforeClick = await visibleInputCounts(page, selectors);
  const input = await focusedOrNearestInput(page, cellBox, selectors)
    ?? await newestVisibleInputIfAdded(page, selectors, inputCountsBeforeClick);
  if (!input) {
    return { status: "not_found" as const, warning: `No editable nutrition label input appeared for ${nutritionLabel}.` };
  }

  const filled = await input.fill(String(value)).then(() => true).catch(() => false);
  if (!filled) {
    return { status: "not_found" as const, warning: `Could not fill nutrition label input for ${nutritionLabel}.` };
  }
  await page.keyboard.press("Enter").catch(() => undefined);
  await page.waitForTimeout(120);

  const labelText = await nutritionLabelText(page, nutritionLabel);
  const verified = rowTextIncludesValue(labelText, value);
  return {
    status: verified ? ("ok" as const) : ("unverified" as const),
    rowText: labelText,
    source: "nutrition_label" as const,
    warning: verified ? undefined : `Filled ${nutritionLabel}, but the updated nutrition label text could not be verified.`,
  };
}

async function fillFocusedCellInput(page: Page, box: { x: number; y: number; width: number; height: number }, value: number) {
  await page.waitForTimeout(35);
  const focusedIsNearCell = await page.evaluate((box) => {
    const element = document.activeElement;
    if (!(element instanceof HTMLInputElement)) return false;
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const inputCenter = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    const boxCenter = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    return Math.hypot(inputCenter.x - boxCenter.x, inputCenter.y - boxCenter.y) <= 240;
  }, box).catch(() => false);
  if (!focusedIsNearCell) return undefined;

  const input = page.locator("input.number-box:focus, input.text-box:focus").first();
  const filled = await input.fill(String(value), { timeout: 800 }).then(() => true).catch(() => false);
  if (!filled) return undefined;
  await page.keyboard.press("Enter").catch(() => undefined);
  await page.waitForTimeout(35);
  return {
    status: "filled" as const,
    verification: "skipped_for_speed" as const,
  };
}

function customFoodNutritionLabel(label: string) {
  const labels: Record<string, string> = {
    Energy: "Calories",
    Sodium: "Sodium",
    Protein: "Protein",
  };
  return labels[label];
}

async function focusedOrNearestInput(page: Page, box: { x: number; y: number; width: number; height: number }, selectors: string[]) {
  const focused = await firstVisibleLocator(page, [
    page.locator("input.number-box:focus").first(),
    page.locator("input.text-box:focus").first(),
  ]);
  if (focused) return focused;

  const boxCenter = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  let best: { selector: string; index: number; distance: number } | undefined;
  for (const selector of selectors) {
    const locator = page.locator(selector);
    const count = await locator.count().catch(() => 0);
    for (let index = 0; index < Math.min(count, 20); index += 1) {
      const candidate = locator.nth(index);
      if (!(await candidate.isVisible().catch(() => false))) continue;
      const candidateBox = await candidate.boundingBox().catch(() => undefined);
      if (!candidateBox) continue;
      const candidateCenter = {
        x: candidateBox.x + candidateBox.width / 2,
        y: candidateBox.y + candidateBox.height / 2,
      };
      const distance = Math.hypot(candidateCenter.x - boxCenter.x, candidateCenter.y - boxCenter.y);
      if (distance > 220) continue;
      if (!best || distance < best.distance) best = { selector, index, distance };
    }
  }
  return best ? page.locator(best.selector).nth(best.index) : undefined;
}

async function visibleInputCounts(page: Page, selectors: string[]) {
  const counts = [];
  for (const selector of selectors) {
    const locator = page.locator(selector);
    const count = await locator.count().catch(() => 0);
    let visibleCount = 0;
    for (let index = 0; index < Math.min(count, 30); index += 1) {
      if (await locator.nth(index).isVisible().catch(() => false)) visibleCount += 1;
    }
    counts.push(visibleCount);
  }
  return counts;
}

async function newestVisibleInputIfAdded(page: Page, selectors: string[], beforeCounts: number[]) {
  for (const [selectorIndex, selector] of selectors.entries()) {
    const locator = page.locator(selector);
    const count = await locator.count().catch(() => 0);
    const beforeCount = beforeCounts[selectorIndex] ?? 0;
    if (count <= beforeCount) continue;
    for (let index = count - 1; index >= beforeCount; index -= 1) {
      const candidate = locator.nth(index);
      if (await candidate.isVisible().catch(() => false)) return candidate;
    }
  }
  return undefined;
}

async function nutritionLabelAmountCellBox(page: Page, label: string) {
  return page.evaluate((label) => {
    const normalize = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").replace(/\u00a0/g, " ").trim();
    const isVisible = (element: Element) => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    const rectJson = (rect: DOMRect) => ({ x: rect.x, y: rect.y, width: rect.width, height: rect.height });
    const elements = Array.from(document.querySelectorAll("body *")).filter((element): element is HTMLElement => element instanceof HTMLElement && isVisible(element));
    const labelElements = elements.filter((element) => normalize(element.innerText || element.textContent) === label);

    for (const labelElement of labelElements) {
      const labelRect = labelElement.getBoundingClientRect();
      const ancestors: HTMLElement[] = [];
      let current: HTMLElement | null = labelElement;
      while (current && current !== document.body) {
        ancestors.push(current);
        current = current.parentElement;
      }

      for (const ancestor of ancestors.slice(0, 6)) {
        const text = normalize(ancestor.textContent);
        if (!text.includes(label) || text.length > 600) continue;
        const candidates = Array.from(ancestor.querySelectorAll("*"))
          .filter((element): element is HTMLElement => element instanceof HTMLElement && isVisible(element))
          .map((element) => {
            const rect = element.getBoundingClientRect();
            const elementText = normalize(element.innerText || element.textContent);
            const smallAmountText = /^(?:-|[0-9]+(?:\.[0-9]+)?)(?:\s*(?:kcal|g|mg|mcg|%))?$/i.test(elementText);
            const horizontallyNear = rect.left >= labelRect.left - 8 && rect.left <= labelRect.right + 240;
            const verticallyNear = Math.abs((rect.top + rect.height / 2) - (labelRect.top + labelRect.height / 2)) <= 70;
            if (!smallAmountText || !horizontallyNear || !verticallyNear) return undefined;
            return { rect, distance: Math.abs(rect.left - labelRect.right) + Math.abs(rect.top - labelRect.top), text: elementText };
          })
          .filter((candidate): candidate is NonNullable<typeof candidate> => Boolean(candidate))
          .sort((a, b) => a.distance - b.distance);
        if (candidates[0]) return rectJson(candidates[0].rect);
      }

      return {
        x: Math.min(Math.max(labelRect.right + 28, labelRect.left + 20), window.innerWidth - 30),
        y: labelRect.y + labelRect.height / 2,
        width: 24,
        height: Math.max(labelRect.height, 18),
      };
    }
    return undefined;
  }, label);
}

async function nutritionLabelText(page: Page, label: string) {
  return page.evaluate((label) => {
    const normalize = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").replace(/\u00a0/g, " ").trim();
    const isVisible = (element: Element) => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    const elements = Array.from(document.querySelectorAll("body *")).filter((element): element is HTMLElement => element instanceof HTMLElement && isVisible(element));
    const labelElement = elements.find((element) => normalize(element.innerText || element.textContent) === label);
    let current: HTMLElement | null | undefined = labelElement;
    while (current && current !== document.body) {
      const text = normalize(current.textContent);
      if (text.includes(label) && text.length <= 600) return text;
      current = current.parentElement;
    }
    return "";
  }, label).catch(() => "");
}

async function scrollNutrientRowIntoView(page: Page, label: string) {
  await page.evaluate((label) => {
    const normalize = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").replace(/\u00a0/g, " ").trim();
    const isVisible = (element: Element) => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    const isHeader = (cells: Element[]) => normalize(cells[1]?.textContent).toLowerCase() === "amount";
    const expected = normalize(label).toLowerCase();
    const rows = Array.from(document.querySelectorAll(".food-editor-nutrition-summary table.crono-table tr"))
      .filter((row) => isVisible(row));
    for (const row of rows) {
      const cells = Array.from(row.children)
        .filter((child): child is HTMLTableCellElement => child instanceof HTMLTableCellElement && child.tagName === "TD");
      if (cells.length < 3 || normalize(cells[0]?.textContent).toLowerCase() !== expected) continue;
      if (isHeader(cells)) continue;
      const rect = (cells[1] ?? cells[0]).getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      {
        row.scrollIntoView({ block: "center" });
        return;
      }
    }
  }, label).catch(() => undefined);
}

async function nutrientAmountCellBox(page: Page, label: string) {
  return page.evaluate((label) => {
    const normalize = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").replace(/\u00a0/g, " ").trim();
    const isVisible = (element: Element) => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    const isHeader = (cells: Element[]) => normalize(cells[1]?.textContent).toLowerCase() === "amount";
    const expected = normalize(label).toLowerCase();
    const rows = Array.from(document.querySelectorAll(".food-editor-nutrition-summary table.crono-table tr"))
      .filter((row) => isVisible(row));
    for (const row of rows) {
      const cells = Array.from(row.children)
        .filter((child): child is HTMLTableCellElement => child instanceof HTMLTableCellElement && child.tagName === "TD");
      if (cells.length < 3 || normalize(cells[0]?.textContent).toLowerCase() !== expected) continue;
      if (isHeader(cells)) continue;
      const target = cells[1] ?? cells[0];
      const rect = target.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    }
    return undefined;
  }, label);
}

async function clickNutrientAmountCell(page: Page, label: string) {
  return page.evaluate((label) => {
    const normalize = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").replace(/\u00a0/g, " ").trim();
    const isHeader = (cells: Element[]) => normalize(cells[1]?.textContent).toLowerCase() === "amount";
    const expected = normalize(label).toLowerCase();
    const rows = Array.from(document.querySelectorAll(".food-editor-nutrition-summary table.crono-table tr"));
    for (const row of rows) {
      const cells = Array.from(row.querySelectorAll("td"));
      if (cells.length < 3 || normalize(cells[0]?.textContent).toLowerCase() !== expected) continue;
      if (isHeader(cells)) continue;
      const target = cells[1] ?? cells[0];
      target.scrollIntoView({ block: "center" });
      const rect = target.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      for (const type of ["mousedown", "mouseup", "click"]) {
        target.dispatchEvent(new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          view: window,
          clientX: rect.x + rect.width / 2,
          clientY: rect.y + rect.height / 2,
        }));
      }
      const nextRect = target.getBoundingClientRect();
      return { x: nextRect.x, y: nextRect.y, width: nextRect.width, height: nextRect.height };
    }
    return undefined;
  }, label).catch(() => undefined);
}

async function nutrientRowText(page: Page, label: string) {
  return page.evaluate((label) => {
    const normalize = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").replace(/\u00a0/g, " ").trim();
    const isHeader = (cells: Element[]) => normalize(cells[1]?.textContent).toLowerCase() === "amount";
    const expected = normalize(label).toLowerCase();
    const rows = Array.from(document.querySelectorAll(".food-editor-nutrition-summary table.crono-table tr"));
    for (const row of rows) {
      const cells = Array.from(row.querySelectorAll("td"));
      if (cells.length < 3 || normalize(cells[0]?.textContent).toLowerCase() !== expected) continue;
      if (isHeader(cells)) continue;
      return normalize(row.textContent);
    }
    return "";
  }, label).catch(() => "");
}

function rowTextIncludesValue(rowText: string, value: number) {
  const normalized = rowText.replace(/,/g, "");
  const valueText = String(value);
  if (new RegExp(`(^|\\D)${escapeRegExp(valueText)}(\\D|$)`).test(normalized)) return true;
  return normalized.includes(String(Number(value.toFixed(4))));
}

function textHasFoodName(text: string, name: string) {
  return text.toLowerCase().includes(name.toLowerCase());
}

type CustomFoodTraceEntry = { step: string; elapsedMs: number; details: Record<string, unknown> };
type RecipeTrace = (step: string, details?: Record<string, unknown>) => void;
type RecipeTraceEntry = { step: string; elapsedMs: number; details: Record<string, unknown> };

function logCustomFoodStep(foodName: string, startedAt: number, step: string, details: Record<string, unknown> = {}, entries?: CustomFoodTraceEntry[]) {
  const elapsedMs = Date.now() - startedAt;
  entries?.push({ step, elapsedMs, details });
  if (entries && entries.length > 50) entries.splice(0, entries.length - 50);
  try {
    console.log(JSON.stringify({
      feature: "create_custom_food",
      foodName,
      step,
      elapsedMs,
      ...details,
    }));
  } catch {
    // Logging must never affect Cronometer writes.
  }
}

function summarizeFillResults(results: Array<{ status?: string; warning?: string }>) {
  const counts = new Map<string, number>();
  let warningCount = 0;
  for (const result of results) {
    counts.set(result.status ?? "unknown", (counts.get(result.status ?? "unknown") ?? 0) + 1);
    if (result.warning) warningCount += 1;
  }
  return {
    total: results.length,
    warningCount,
    statuses: Object.fromEntries(counts.entries()),
  };
}

function logRecipeStep(recipeName: string, startedAt: number, step: string, details: Record<string, unknown> = {}, entries?: RecipeTraceEntry[]) {
  const elapsedMs = Date.now() - startedAt;
  entries?.push({ step, elapsedMs, details });
  if (entries && entries.length > 80) entries.splice(0, entries.length - 80);
  try {
    console.log(JSON.stringify({
      feature: "create_recipe",
      recipeName,
      step,
      elapsedMs,
      ...details,
    }));
  } catch {
    // Logging must never affect Cronometer writes.
  }
}

function parseCustomItemListNames(rawText: string, sectionTitle: string) {
  const lines = rawText.split(/\n+/).map((line) => line.trim()).filter(Boolean);
  const startIndex = Math.max(
    lines.findIndex((line) => /^Sorted by/i.test(line)),
    lines.findIndex((line) => line === sectionTitle),
  );
  const navAndAction = /^(menu|Dashboard|Diary|Trends|Foods|Custom Meals|Custom Recipes|Custom Foods|Repeat Items|Suggest Food|Ask the Oracle|Search Foods|More|Plans|Support|About|Account|campaign|CREATE FOOD|CREATE RECIPE|IMPORT RECIPE|BACK TO FOODS LIST|BACK TO RECIPES? LIST|Create a new food|Create a new recipe|Sorted by)/i;
  return lines
    .slice(Math.max(0, startIndex + 1))
    .filter((line) => !navAndAction.test(line))
    .filter((line) => !isCustomItemEmptyStateLine(line))
    .filter((line) => !/^(Food #\d+|Recipe #\d+|Data Source:|Info|Serving Sizes|Nutrition Label|Nutrition Facts|ADD TO DIARY|more_horiz)$/i.test(line));
}

function isCustomItemEmptyStateLine(line: string) {
  return /^Create a custom (food|recipe|meal) using the button above\.?$/i.test(line)
    || /^Create your own recipe or import a recipe from a website using the buttons above\.?$/i.test(line)
    || /^No custom (foods|recipes|meals)(?: found)?\.?$/i.test(line)
    || /^You have no custom (foods|recipes|meals)\.?$/i.test(line);
}

function filterCustomItemNames(names: string[], query?: string) {
  const normalizedQuery = query?.trim().toLowerCase();
  const filtered = normalizedQuery ? names.filter((name) => name.toLowerCase().includes(normalizedQuery)) : names;
  return filtered.filter(Boolean);
}

function duplicateGroups(names: string[]) {
  const grouped = new Map<string, string[]>();
  for (const name of names) {
    const key = name.replace(/\s+/g, " ").trim().toLowerCase();
    if (!key) continue;
    grouped.set(key, [...(grouped.get(key) ?? []), name]);
  }
  return Array.from(grouped.entries())
    .filter(([, values]) => values.length > 1)
    .map(([normalizedName, values]) => ({ normalizedName, count: values.length, names: values }));
}

async function customFoodDetailsForNames(page: Page, names: string[], maxDetails: number) {
  return (await readCustomFoodDetails(page, names, { offset: 0, maxDetails })).details;
}

/** Reads foods in list order and stops before the deadline, reporting where to continue. */
async function readCustomFoodDetails(
  page: Page,
  names: string[],
  options: { offset: number; maxDetails: number; deadline?: number },
) {
  const details: CustomFoodDetail[] = [];
  const occurrences = new Map<string, number>();
  const end = Math.min(names.length, options.offset + options.maxDetails);
  let nextIndex = Math.max(options.offset, end);
  for (const [listIndex, name] of names.slice(0, end).entries()) {
    if (listIndex > options.offset && options.deadline !== undefined && Date.now() >= options.deadline) {
      nextIndex = listIndex;
      break;
    }
    const normalized = name.toLowerCase();
    const occurrence = occurrences.get(normalized) ?? 0;
    occurrences.set(normalized, occurrence + 1);
    if (listIndex < options.offset) continue;
    await page.goto(`${CRONOMETER_ORIGIN}/#custom-foods`);
    await page.waitForLoadState("domcontentloaded").catch(() => undefined);
    const listText = await waitForCustomItemListText(page, "Custom Foods", 12000).catch(() => "");
    if (!customItemTextIsReady(listText, "Custom Foods")) continue;
    const clicked = await clickCustomListItemByName(page, name, occurrence);
    if (!clicked) {
      continue;
    }
    await page.waitForTimeout(1000);
    const detail = await extractCustomFoodDetail(page);
    details.push({ ...(detail ?? { name }), name: detail?.name ?? name, listIndex, occurrence });
  }
  await page.goto(`${CRONOMETER_ORIGIN}/#custom-foods`).catch(() => undefined);
  await waitForCustomItemListText(page, "Custom Foods", 12000).catch(() => undefined);
  return { details, nextIndex };
}

async function resolveCustomFoodTargets(
  page: Page,
  selector: CustomFoodSelectorInput,
  options: { maxDetails: number; timeoutMs?: number; lightweightExactName?: boolean },
) {
  const rawText = await waitForCustomItemListText(page, "Custom Foods", options.timeoutMs ?? 12000);
  const names = parseCustomItemListNames(rawText, "Custom Foods");
  const query = selector.name;
  const matchingNames = query ? exactOrFuzzyCustomItemNames(names, query) : names;
  if (query && matchingNames.length === 0 && !selector.foodId) {
    return { names, targets: [] };
  }
  if (query && options.lightweightExactName && !selector.foodId) {
    const lightweightTargets = exactCustomItemTargets(names, query);
    if (lightweightTargets.length === 1) {
      return { names, targets: lightweightTargets };
    }
  }
  const candidateNames = query && matchingNames.length === 0 ? [query] : matchingNames;
  const details = await customFoodDetailsForNames(page, candidateNames, options.maxDetails);
  const targets = details.filter((detail) => {
    if (selector.foodId && detail.foodId && detail.foodId !== selector.foodId) return false;
    if (selector.foodId && !detail.foodId && (!selector.name || detail.name.toLowerCase() !== selector.name.toLowerCase())) return false;
    if (selector.name && detail.name.toLowerCase() !== selector.name.toLowerCase()) return false;
    return Boolean(selector.foodId || selector.name);
  });
  // A same-named food whose own ID was read and rejected is a different food,
  // so it must never stand in for the requested ID.
  const rejectedById = Boolean(selector.foodId) && details.some((detail) => detail.foodId && detail.foodId !== selector.foodId);
  if (targets.length === 0 && query && !rejectedById) {
    const exactVisibleTargets = exactCustomItemTargets(names, query);
    if (exactVisibleTargets.length === 1) {
      return {
        names,
        targets: exactVisibleTargets.map((target) => ({ ...target, foodId: selector.foodId })),
      };
    }
  }
  return { names, targets };
}

async function waitForCustomFoodGone(page: Page, target: CustomFoodDetail, timeoutMs: number) {
  const deadline = Date.now() + Math.max(5000, Math.min(timeoutMs, 30000));
  let lastResolved: Awaited<ReturnType<typeof resolveCustomFoodTargets>> | undefined;

  do {
    await page.goto(`${CRONOMETER_ORIGIN}/#custom-foods`).catch(() => undefined);
    await page.waitForLoadState("domcontentloaded").catch(() => undefined);
    const remaining = Math.max(3000, deadline - Date.now());
    lastResolved = await resolveCustomFoodTargets(page, {
      foodId: target.foodId,
      name: target.name,
    }, {
      maxDetails: 5,
      timeoutMs: Math.min(remaining, 12000),
    }).catch(() => lastResolved);
    if (lastResolved && lastResolved.targets.length === 0) {
      return {
        gone: true,
        visibleNameCount: lastResolved?.names.length ?? 0,
        candidateCount: 0,
      };
    }
    await page.waitForTimeout(1000);
  } while (Date.now() < deadline);

  return {
    gone: false,
    visibleNames: lastResolved?.names.slice(0, 25) ?? [],
    candidates: lastResolved?.targets ?? [],
    candidateCount: lastResolved?.targets.length ?? 0,
  };
}

async function customRecipeDetailsForNames(page: Page, names: string[], maxDetails: number, expectedName?: string) {
  const details: CustomRecipeDetail[] = [];
  const occurrences = new Map<string, number>();
  const limitedNames = names.slice(0, maxDetails);
  for (const [listIndex, name] of limitedNames.entries()) {
    const normalized = name.toLowerCase();
    const occurrence = occurrences.get(normalized) ?? 0;
    occurrences.set(normalized, occurrence + 1);
    await page.goto(`${CRONOMETER_ORIGIN}/#custom-recipes`);
    await page.waitForLoadState("domcontentloaded").catch(() => undefined);
    const listText = await waitForCustomItemListText(page, "Custom Recipes", 12000, expectedName).catch(() => "");
    if (!customItemTextIsReady(listText, "Custom Recipes")) continue;
    const clicked = await clickCustomListItemByName(page, name, occurrence);
    if (!clicked) continue;
    const opened = await waitForVisibleText(page, (text) =>
      textHasFoodName(text, name) && /\b(BACK TO RECIPES? LIST|Recipe #|Ingredients|ADD TO DIARY)\b/i.test(text),
      6000,
    ).then(() => true).catch(() => false);
    if (opened) await expandRecipeAdvancedInfo(page);
    const detail = opened ? await extractCustomRecipeDetailWithRetry(page, 3, 350) : undefined;
    details.push({
      ...(detail ?? { name, ingredientsStatus: "extraction_failed" as const }),
      name: detail?.name ?? name,
      listIndex,
      occurrence,
    });
  }
  await waitForCustomItemListText(page, "Custom Recipes", 12000).catch(() => undefined);
  return details;
}

async function extractCustomRecipeDetailWithRetry(page: Page, attempts: number, delayMs: number) {
  let last: CustomRecipeDetail | undefined;
  for (let attempt = 0; attempt < Math.max(1, attempts); attempt += 1) {
    last = await extractCustomRecipeDetail(page).catch(() => undefined);
    if (last?.ingredientsStatus === "parsed" || last?.ingredientsStatus === "empty_confirmed") return last;
    if (attempt < attempts - 1) await page.waitForTimeout(delayMs);
  }
  return last;
}

async function resolveCustomRecipeTargets(page: Page, selector: CustomRecipeSelectorInput, options: { maxDetails: number; timeoutMs?: number; expectedName?: string }) {
  const rawText = await waitForCustomItemListText(page, "Custom Recipes", options.timeoutMs ?? 12000, options.expectedName);
  const names = parseCustomItemListNames(rawText, "Custom Recipes");
  const query = selector.name;
  const matchingNames = query ? exactOrFuzzyCustomItemNames(names, query) : names;
  const candidateNames = query && matchingNames.length === 0 ? [query] : matchingNames;
  const details = await customRecipeDetailsForNames(page, candidateNames, options.maxDetails, options.expectedName);
  const targets = details.filter((detail) => {
    if (selector.recipeId && detail.recipeId !== selector.recipeId) return false;
    if (selector.name && detail.name.toLowerCase() !== selector.name.toLowerCase()) return false;
    return Boolean(selector.recipeId || selector.name);
  });
  return { names, targets };
}

async function customRecipeExistsInList(page: Page, name: string, timeoutMs: number) {
  await page.goto(`${CRONOMETER_ORIGIN}/#custom-recipes`).catch(() => undefined);
  await page.waitForLoadState("domcontentloaded").catch(() => undefined);
  const rawText = await waitForCustomItemListText(page, "Custom Recipes", timeoutMs);
  return parseCustomItemListNames(rawText, "Custom Recipes").some((candidate) => candidate.toLowerCase() === name.toLowerCase());
}

async function ensureCustomRecipeListView(page: Page, timeoutMs: number) {
  const visibleText = await waitForCustomItemListText(page, "Custom Recipes", timeoutMs).catch(() => "");
  const ready = customItemTextIsReady(visibleText, "Custom Recipes");
  return {
    ready,
    names: ready ? parseCustomItemListNames(visibleText, "Custom Recipes") : [],
    hasCreateRecipe: /\bCREATE RECIPE\b/i.test(visibleText),
    hasBackToRecipes: /\bBACK TO RECIPES? LIST\b/i.test(visibleText),
    visibleText: compactText(visibleText, 3000),
  };
}

async function clickUniqueCreateRecipeButton(page: Page) {
  await dismissCronometerMarketingOverlays(page);
  const candidates = await page.evaluate(() => {
    const normalize = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").trim();
    const isVisible = (element: Element) => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    return Array.from(document.querySelectorAll("button,a,[role='button']"))
      .filter(isVisible)
      .filter((element) => normalize(element.textContent).replace(/^[^A-Za-z]+/, "").toUpperCase() === "CREATE RECIPE")
      .map((element) => {
        const rect = element.getBoundingClientRect();
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      });
  }).catch(() => [] as Array<{ x: number; y: number; width: number; height: number }>);
  if (candidates.length !== 1) return { clicked: false, candidateCount: candidates.length };
  const [box] = candidates;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForTimeout(350);
  return { clicked: true, candidateCount: 1 };
}

function exactOrFuzzyCustomItemNames(names: string[], query: string) {
  const normalizedQuery = query.toLowerCase();
  const exact = names.filter((name) => name.toLowerCase() === normalizedQuery);
  return exact.length ? exact : names.filter((name) => name.toLowerCase().includes(normalizedQuery));
}

function exactCustomItemTargets(names: string[], query: string): CustomFoodDetail[] {
  const normalizedQuery = query.toLowerCase();
  const occurrences = new Map<string, number>();
  const targets: CustomFoodDetail[] = [];

  names.forEach((name, listIndex) => {
    const normalizedName = name.toLowerCase();
    const occurrence = occurrences.get(normalizedName) ?? 0;
    occurrences.set(normalizedName, occurrence + 1);
    if (normalizedName === normalizedQuery) {
      targets.push({ name, listIndex, occurrence });
    }
  });

  return targets;
}

async function openCustomFoodTarget(page: Page, target: CustomFoodDetail) {
  await page.goto(`${CRONOMETER_ORIGIN}/#custom-foods`);
  await page.waitForLoadState("domcontentloaded").catch(() => undefined);
  await waitForCustomItemListText(page, "Custom Foods", 12000).catch(() => "");
  const clicked = await clickCustomListItemByName(page, target.name, target.occurrence ?? 0);
  if (!clicked) return false;
  const openedDetail = await waitForVisibleText(page, (text) =>
    textHasFoodName(text, target.name) && /\b(BACK TO FOODS LIST|Nutrition Label|Food Name|ADD TO DIARY)\b/i.test(text),
    5000,
  ).then(() => true).catch(() => false);
  if (!openedDetail) return false;
  const detail = await extractCustomFoodDetail(page);
  if (!target.foodId) return Boolean(detail?.foodId && normalizeCustomFoodName(detail.name) === normalizeCustomFoodName(target.name));
  return detail?.foodId === target.foodId;
}

async function openCustomRecipeTarget(page: Page, target: CustomRecipeDetail) {
  await page.goto(`${CRONOMETER_ORIGIN}/#custom-recipes`);
  await page.waitForLoadState("domcontentloaded").catch(() => undefined);
  await waitForCustomItemListText(page, "Custom Recipes", 12000).catch(() => "");
  const clicked = await clickCustomListItemByName(page, target.name, target.occurrence ?? 0);
  if (!clicked) return false;
  const openedDetail = await waitForVisibleText(page, (text) =>
    textHasFoodName(text, target.name) && /\b(BACK TO RECIPES? LIST|Recipe #|Ingredients|ADD TO DIARY)\b/i.test(text),
    5000,
  ).then(() => true).catch(() => false);
  if (!openedDetail) return false;
  if (!target.recipeId) return true;
  const detail = await extractCustomRecipeDetailWithRetry(page, 3, 300);
  return detail?.recipeId === target.recipeId;
}

async function clickCustomListItemByName(page: Page, name: string, occurrence: number) {
  const roleButton = page.getByRole("button", { name: new RegExp(`^${escapeRegExp(name)}$`, "i") });
  const roleButtonCount = await roleButton.count().catch(() => 0);
  if (roleButtonCount > 0) {
    const button = roleButton.nth(Math.min(occurrence, roleButtonCount - 1));
    if (await button.isVisible().catch(() => false)) {
      await button.click({ timeout: 2500 }).catch(async () => {
        const box = await button.boundingBox();
        if (box) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      });
      return true;
    }
  }

  const box = await page.evaluate(({ name, occurrence }) => {
    const normalize = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").trim();
    const normalizedName = normalize(name);
    const isVisible = (element: Element) => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    const depth = (element: Element) => {
      let total = 0;
      let current: Element | null = element;
      while (current) {
        total += 1;
        current = current.parentElement;
      }
      return total;
    };
    const textMatches = (element: HTMLElement) => {
      const innerText = normalize(element.innerText || element.textContent);
      if (innerText === normalizedName) return { exact: true, line: true };
      const lines = (element.innerText || element.textContent || "").split(/\n+/).map(normalize).filter(Boolean);
      return { exact: false, line: lines.includes(normalizedName) };
    };
    const clickableAncestor = (element: HTMLElement) => {
      let current: HTMLElement | null = element;
      while (current && current !== document.body) {
        if (
          current.matches("button,a,[role='button'],[role='link'],li,tr,.list-item,.food-list-item,.ReactVirtualized__Table__row,.ag-row")
          || current.onclick
        ) return current;
        current = current.parentElement;
      }
      return element;
    };
    const candidates = Array.from(document.querySelectorAll("body *"))
      .filter((element): element is HTMLElement => element instanceof HTMLElement && isVisible(element))
      .map((element) => ({ element, match: textMatches(element) }))
      .filter((candidate) => candidate.match.exact || candidate.match.line)
      .map((candidate) => {
        const element = clickableAncestor(candidate.element);
        return {
          element,
          rect: element.getBoundingClientRect(),
          depth: depth(element),
          exact: candidate.match.exact,
          area: element.getBoundingClientRect().width * element.getBoundingClientRect().height,
        };
      })
      .filter((candidate) => candidate.rect.y > 120)
      .sort((a, b) => Number(b.exact) - Number(a.exact) || a.area - b.area || b.depth - a.depth || a.rect.y - b.rect.y || a.rect.x - b.rect.x);
    const target = candidates[occurrence]?.element ?? candidates[0]?.element;
    if (!target) return undefined;
    target.scrollIntoView({ block: "center" });
    const rect = target.getBoundingClientRect();
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  }, { name, occurrence }).catch(() => undefined);
  if (!box) return false;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  return true;
}

async function waitForCustomItemListText(page: Page, sectionTitle: string, timeoutMs: number, expectedName?: string) {
  const hash = sectionTitle === "Custom Foods" ? "#custom-foods" : "#custom-recipes";
  const backPattern = sectionTitle === "Custom Foods" ? /^BACK TO FOODS LIST$/i : /^BACK TO RECIPES? LIST$/i;
  const hasBackLink = (value: string) => sectionTitle === "Custom Foods" ? /BACK TO FOODS LIST/i.test(value) : /BACK TO RECIPES? LIST/i.test(value);
  const budget = Math.max(4000, Math.min(timeoutMs, 20000));
  const deadline = Date.now() + budget;
  const remainingMs = () => Math.max(1, deadline - Date.now());
  const waitForListOrDetail = async (waitMs: number, allowDetail = true) => {
    const waitDeadline = Math.min(deadline, Date.now() + waitMs);
    let text = "";
    let stableKey = "";
    let stableSince = 0;
    let shellSince = 0;
    let hasShell = false;
    do {
      text = await page.locator("body").innerText({ timeout: Math.min(1000, remainingMs()) }).catch(() => "");
      hasShell = new RegExp(`\\b${escapeRegExp(sectionTitle)}\\b`, "i").test(text) && /Sorted by/i.test(text)
        && (sectionTitle === "Custom Foods" ? /\bCREATE FOOD\b/i : /\bCREATE RECIPE\b/i).test(text);
      if (hasShell && !shellSince) shellSince = Date.now();
      const names = hasShell ? parseCustomItemListNames(text, sectionTitle) : [];
      const rowNames = hasShell ? await page.locator("div[role='button'] > .gwt-Label").evaluateAll((elements) =>
        elements.filter((element) => {
          const style = window.getComputedStyle(element);
          const rect = element.getBoundingClientRect();
          return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
        }).map((element) => (element.textContent ?? "").replace(/\s+/g, " ").trim()).filter(Boolean),
      ).catch(() => [] as string[]) : [];
      const populated = names.length > 0 && rowNames.some((name) => names.includes(name))
        && (!expectedName || rowNames.some((name) => name.toLowerCase() === expectedName.trim().toLowerCase()));
      // Cronometer renders the instructional "Create a custom..." prompt
      // before existing rows arrive. That prompt never proves an empty list.
      const explicitEmpty = !expectedName && names.length === 0 && rowNames.length === 0
        && text.split(/\n+/).some((line) => /^(?:No custom (?:foods|recipes|meals)(?: found)?|You have no custom (?:foods|recipes|meals))\.?$/i.test(line.trim()));
      const candidateKey = customItemTextIsReady(text, sectionTitle) && (populated || explicitEmpty)
        ? JSON.stringify({ names, rowNames, explicitEmpty }) : "";
      if (candidateKey && candidateKey === stableKey) {
        if (Date.now() - stableSince >= 500 && (!explicitEmpty || Date.now() - shellSince >= 2000)) {
          return { text, ready: true, hasShell };
        }
      } else {
        stableKey = candidateKey;
        stableSince = Date.now();
      }
      if (!candidateKey && allowDetail && hasBackLink(text)) return { text, ready: false, hasShell };
      const wait = Math.min(150, waitDeadline - Date.now());
      if (wait > 0) await page.waitForTimeout(wait);
    } while (Date.now() < waitDeadline);
    return { text, ready: false, hasShell };
  };
  let state = await waitForListOrDetail(Math.min(2500, remainingMs()));

  if (!state.ready && hasBackLink(state.text)) {
    await clickByText(page, backPattern).catch(() => false);
    await page.waitForTimeout(250);
    await discardUnsavedCustomItemPrompt(page);
    state = await waitForListOrDetail(Math.min(5000, remainingMs()), false);
  }

  if (!state.ready && state.hasShell && Date.now() < deadline) {
    // The right list is mounting data. Restarting its document here would
    // discard progress, especially when the expected saved row arrives late.
    state = await waitForListOrDetail(remainingMs(), false);
  }

  if (!state.ready && Date.now() < deadline) {
    // A same-hash SPA navigation can leave Cronometer inside the recipe editor.
    // A cache-busting query forces a real document navigation back to the list.
    await page.goto(`${CRONOMETER_ORIGIN}/?cronogpt_list=${Date.now()}${hash}`, { waitUntil: "domcontentloaded", timeout: remainingMs() }).catch(() => undefined);
    state = await waitForListOrDetail(Math.min(7000, remainingMs()));
    if (!state.ready && hasBackLink(state.text)) {
      await clickByText(page, backPattern).catch(() => false);
      await page.waitForTimeout(250);
      await discardUnsavedCustomItemPrompt(page);
      state = await waitForListOrDetail(Math.min(5000, remainingMs()), false);
    }
  }

  if (!state.ready) {
    throw new Error(`Cronometer did not verify populated rows or an explicitly empty ${sectionTitle} list within ${budget}ms. The list may still be loading; absence is unproven.`);
  }
  return state.text;
}

export async function __waitForCustomItemListTextForTests(page: Page, sectionTitle: string, timeoutMs = 4000, expectedName?: string) {
  return waitForCustomItemListText(page, sectionTitle, timeoutMs, expectedName);
}

async function discardUnsavedCustomItemPrompt(page: Page) {
  const dialog = page.locator(".gwt-DialogBox:visible, [role='dialog']:visible, .modal:visible, .popupContent:visible").last();
  if (!(await dialog.isVisible().catch(() => false))) return false;
  const text = await dialog.innerText().catch(() => "");
  if (!/Save Changes\?/i.test(text)) return false;
  const discard = dialog.getByRole("button", { name: /^(No|Discard|Don't Save)$/i });
  const clicked = await clickFirstVisible(discard);
  if (clicked) await page.waitForTimeout(500);
  return clicked;
}

function customItemTextIsReady(text: string, sectionTitle: string) {
  if (!new RegExp(`\\b${escapeRegExp(sectionTitle)}\\b`, "i").test(text)) return false;
  if (!/Sorted by/i.test(text)) return false;
  if (!(sectionTitle === "Custom Foods" ? /\bCREATE FOOD\b/i : /\bCREATE RECIPE\b/i).test(text)) return false;
  return parseCustomItemListNames(text, sectionTitle).length > 0
    || text.split(/\n+/).some((line) => /^(?:No custom (?:foods|recipes|meals)(?: found)?|You have no custom (?:foods|recipes|meals))\.?$/i.test(line.trim()));
}

async function extractCustomFoodDetail(page: Page): Promise<CustomFoodDetail | undefined> {
  return page.evaluate(() => {
    const normalize = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").replace(/\u00a0/g, " ").trim();
    const numberFromText = (value: string | null | undefined) => {
      const match = normalize(value).match(/-?[0-9]+(?:\.[0-9]+)?/);
      return match ? Number(match[0]) : undefined;
    };
    const isVisible = (element: Element) => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    const bodyText = normalize(document.body.innerText);
    const foodId = bodyText.match(/Food\s+#(\d+)/i)?.[1];
    const nameInput = Array.from(document.querySelectorAll("#main-food-editor-info-area input.text-box"))
      .find((element): element is HTMLInputElement => element instanceof HTMLInputElement && isVisible(element) && Boolean(normalize(element.value)));
    const titleName = bodyText.match(/BACK TO FOODS LIST\s+(.+?)\s+(?:ADD TO DIARY|more_horiz|Food #)/i)?.[1];
    const name = normalize(nameInput?.value || titleName || "");
    if (!name) return undefined;

    const barcodes = Array.from(document.querySelectorAll("#main-food-editor-advanced-area table.crono-table input.gwt-TextBox"))
      .filter((element): element is HTMLInputElement => element instanceof HTMLInputElement)
      .map((element) => normalize(element.value).replace(/[\s-]+/g, ""))
      .filter((value) => /^\d+$/.test(value));

    let servingSize: string | undefined;
    let portions: FoodPortionDefinition[] = [];
    const servingTables = Array.from(document.querySelectorAll("#main-food-editor-info-area table.crono-table")).map((table) =>
      Array.from(table.querySelectorAll("tr")).map((row) => Array.from(row.querySelectorAll("th,td")).map((cell) => {
        const input = cell.querySelector("input");
        return normalize(input instanceof HTMLInputElement && input.value ? input.value : cell.textContent);
      })));
    const servingTable = servingTables.find((rows) => rows.some((cells) =>
      cells[0] === "#" && cells[1]?.toLowerCase() === "measure" && cells[2]?.toLowerCase() === "grams"));
    const servingHeaderIndex = servingTable?.findIndex((cells) =>
      cells[0] === "#" && cells[1]?.toLowerCase() === "measure" && cells[2]?.toLowerCase() === "grams") ?? -1;
    const servingRows = servingHeaderIndex >= 0 ? servingTable!.slice(servingHeaderIndex + 1).flatMap((cells) => {
      const amount = Number(cells[0]);
      const measure = normalize(cells[1]);
      const grams = Number(cells[2]);
      return Number.isFinite(amount) && amount > 0 && measure
        ? [{ amount, amountText: normalize(cells[0]), measure, grams: Number.isFinite(grams) && grams > 0 ? grams : undefined }]
        : [];
    }) : [];
    if (servingRows[0]) {
      servingSize = `${servingRows[0].amountText} ${servingRows[0].measure}`;
      portions = servingRows.slice(1).flatMap((row) => row.grams === undefined ? [] : [{ name: row.measure, weightGrams: row.grams }]);
    }

    const nutrients: Record<string, { value: number; unit: string; percentDailyValue?: number }> = {};
    const rows = Array.from(document.querySelectorAll(".food-editor-nutrition-summary table.crono-table tr"))
      .filter((row) => isVisible(row));
    for (const row of rows) {
      const cells = Array.from(row.children)
        .filter((child): child is HTMLTableCellElement => child instanceof HTMLTableCellElement && child.tagName === "TD");
      if (cells.length < 3) continue;
      const label = normalize(cells[0]?.textContent);
      const amountText = normalize(cells[1]?.textContent);
      const unit = normalize(cells[2]?.textContent);
      if (!label || amountText.toLowerCase() === "amount" || amountText === "-") continue;
      const value = numberFromText(amountText);
      if (value === undefined || !Number.isFinite(value)) continue;
      const percentDailyValue = numberFromText(cells[3]?.textContent);
      nutrients[label] = { value, unit, percentDailyValue };
    }

    const macros: Record<string, { value: number; unit: string }> = {};
    for (const label of ["Protein", "Total Carbs", "Fat", "Sugars", "Added Sugars", "Sugar Alcohol", "Allulose", "Fiber", "Sodium"]) {
      const nutrient = nutrients[label];
      if (nutrient) macros[label] = { value: nutrient.value, unit: nutrient.unit };
    }

    return {
      foodId,
      name,
      servingSize,
      portions,
      barcodes,
      energy: nutrients.Energy ? { value: nutrients.Energy.value, unit: nutrients.Energy.unit } : undefined,
      macros,
      nutrients,
      rawText: bodyText.slice(0, 8000),
    };
  }).catch(() => undefined);
}

export function parseCustomRecipeIngredientTables(tables: string[][][]) {
  const normalize = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").replace(/\u00a0/g, " ").trim();
  const numberFromText = (value: string | null | undefined) => {
    const match = normalize(value).match(/-?[0-9]+(?:\.[0-9]+)?/);
    return match ? Number(match[0]) : undefined;
  };
  const headerMatches = (value: string, pattern: RegExp) => pattern.test(normalize(value));
  let ingredientsTableFound = false;
  let ingredients: CustomRecipeIngredientDetail[] = [];

  for (const rows of tables) {
    const headerIndex = rows.findIndex((row) =>
      row.some((cell) => headerMatches(cell, /^Description\b/i))
      && row.some((cell) => headerMatches(cell, /^(Database|Source)\b/i))
      && row.some((cell) => headerMatches(cell, /^Amount\b/i)));
    if (headerIndex < 0) continue;
    ingredientsTableFound = true;
    const header = rows[headerIndex] ?? [];
    const columnIndex = (pattern: RegExp, fallback: number) => {
      const index = header.findIndex((cell) => headerMatches(cell, pattern));
      return index >= 0 ? index : fallback;
    };
    const descriptionIndex = columnIndex(/^Description\b/i, 0);
    const databaseIndex = columnIndex(/^(Database|Source)\b/i, 1);
    const amountIndex = columnIndex(/^Amount\b/i, 2);
    const unitIndex = columnIndex(/^Unit\b/i, 3);
    const energyIndex = columnIndex(/^Energy\b/i, 4);
    const weightIndex = columnIndex(/^Weight\b/i, 5);
    const parsed = rows.slice(headerIndex + 1).flatMap((cells) => {
      const name = normalize(cells[descriptionIndex]);
      if (!name || /^Description$/i.test(name)) return [];
      const databaseCell = normalize(cells[databaseIndex]);
      return [{
        name,
        database: /^Custom$/i.test(databaseCell) ? "Custom Food" : databaseCell || undefined,
        amount: numberFromText(cells[amountIndex]),
        unit: normalize(cells[unitIndex]) || undefined,
        energyKcal: numberFromText(cells[energyIndex]),
        weight: normalize(cells[weightIndex]) || undefined,
      } satisfies CustomRecipeIngredientDetail];
    });
    if (parsed.length > ingredients.length) ingredients = parsed;
  }

  return { ingredientsTableFound, ingredients };
}

async function extractCustomRecipeDetail(page: Page): Promise<CustomRecipeDetail | undefined> {
  const snapshot = await page.evaluate(() => {
    const normalize = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").replace(/\u00a0/g, " ").trim();
    const isVisible = (element: Element) => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    const bodyText = normalize(document.body.innerText);
    const recipeId = bodyText.match(/Recipe\s+#(\d+)/i)?.[1];
    const nameInput = Array.from(document.querySelectorAll("input.text-box"))
      .find((element): element is HTMLInputElement => element instanceof HTMLInputElement && isVisible(element) && Boolean(normalize(element.value)));
    const titleName = bodyText.match(/BACK TO RECIPES? LIST\s+(.+?)\s+(?:ADD TO DIARY|more_horiz|Recipe #|Info)/i)?.[1];
    const name = normalize(nameInput?.value || titleName || "");

    const editorValues = Array.from(document.querySelectorAll("input.text-box, input.number-box"))
      .filter((element): element is HTMLInputElement => element instanceof HTMLInputElement && isVisible(element))
      .filter((element) => !String(element.className ?? "").includes("search-field"))
      .filter((element) => !element.closest(".popupContent,.gwt-DialogBox,[role='dialog']"))
      .map((element) => ({ element, rect: element.getBoundingClientRect() }))
      .sort((a, b) => a.rect.y - b.rect.y || a.rect.x - b.rect.x)
      .map((candidate) => candidate.element.value);
    const tables = Array.from(document.querySelectorAll("table"))
      .map((table) => Array.from(table.querySelectorAll("tr"))
        .filter(isVisible)
        .map((row) => Array.from(row.querySelectorAll("td,th")).map((cell) => {
          const input = cell.querySelector("input");
          const inputValue = input instanceof HTMLInputElement ? input.value : "";
          return normalize(cell.textContent) || normalize(inputValue);
        })))
      .filter((rows) => rows.length > 0);
    const ingredientsSectionVisible = /\bIngredients\b/i.test(bodyText) && /\badd ingredients\b/i.test(bodyText);
    return { bodyText, recipeId, name, editorValues, tables, ingredientsSectionVisible };
  }).catch(() => undefined);
  if (!snapshot?.name) return undefined;

  const numberFromText = (value: string | null | undefined) => {
    const match = (value ?? "").replace(/\s+/g, " ").trim().match(/-?[0-9]+(?:\.[0-9]+)?/);
    return match ? Number(match[0]) : undefined;
  };
  const parsedIngredients = parseCustomRecipeIngredientTables(snapshot.tables);
  const cookedWeightMatch = snapshot.bodyText.match(/(?:Cooked(?:\s+Recipe)?|Final|Total)\s+Weight\s*:?[ ]*([0-9]+(?:\.[0-9]+)?)\s*(g|kg|oz|lb)?/i)
    ?? snapshot.bodyText.match(/Recipe\s+Weight\s*:?[ ]*([0-9]+(?:\.[0-9]+)?)\s*(g|kg|oz|lb)?/i);
  const ingredientsStatus = parsedIngredients.ingredients.length > 0
    ? "parsed" as const
    : parsedIngredients.ingredientsTableFound
      ? "empty_confirmed" as const
      : "extraction_failed" as const;

  return {
    recipeId: snapshot.recipeId,
    name: snapshot.name,
    servingName: snapshot.editorValues[1]?.replace(/\s+/g, " ").trim() || undefined,
    servings: numberFromText(snapshot.editorValues[2]),
    cookedWeight: cookedWeightMatch ? Number(cookedWeightMatch[1]) : undefined,
    cookedWeightUnit: cookedWeightMatch?.[2],
    ingredientsStatus,
    ingredients: await readPreciseCustomRecipeIngredientAmounts(page, parsedIngredients.ingredients),
    rawText: snapshot.bodyText.slice(0, 8000),
  };
}

export async function __extractCustomRecipeDetailForTests(page: Page) {
  return extractCustomRecipeDetail(page);
}

function recipeServingsVerified(detail: CustomRecipeDetail | undefined, input: RecipeInput) {
  if (input.servings !== undefined && (detail?.servings === undefined || Math.abs(detail.servings - input.servings) > 0.000001)) return false;
  if (input.cookedWeight !== undefined) {
    const expected = recipeWeightInGrams(input.cookedWeight, input.cookedWeightUnit);
    const actual = detail?.cookedWeight === undefined ? undefined : recipeWeightInGrams(detail.cookedWeight, detail.cookedWeightUnit);
    if (expected === undefined || actual === undefined || Math.abs(expected - actual) > 0.001) return false;
  }
  return true;
}

function recipeIngredientsVerified(
  detail: CustomRecipeDetail | undefined,
  addedIngredients: Array<{ status?: string; selectedCandidate?: SearchResult; [key: string]: unknown }>,
) {
  const expected = addedIngredients
    .filter((item) => item.status === "ok")
    .map((item) => ({
      name: item.selectedCandidate?.name,
      source: item.selectedCandidate?.source,
      amount: (item.ingredient as RecipeInput["ingredients"][number] | undefined)?.amount,
      unit: (item.ingredient as RecipeInput["ingredients"][number] | undefined)?.unit,
    }))
    .filter((item): item is { name: string; source: string | undefined; amount: number | undefined; unit: string | undefined } => Boolean(item.name));
  if (detail?.ingredientsStatus === "extraction_failed") return false;
  if (expected.length === 0) return true;
  if ((detail?.ingredients?.length ?? 0) < expected.length) return false;
  return expected.every((item) => {
    const normalized = normalizeFoodName(item.name);
    return (detail?.ingredients ?? []).some((candidate) =>
      normalizeFoodName(candidate.name) === normalized
      && recipeIngredientSourceMatches(candidate.database, item.source)
      && recipeIngredientAmountMatches(candidate.amount, candidate.unit, item.amount, item.unit, candidate.weight));
  });
}

function recipeEditIngredientsVerified(
  before: CustomRecipeDetail,
  after: CustomRecipeDetail | undefined,
  added: Array<{ status?: string; selectedCandidate?: SearchResult; [key: string]: unknown }>,
  replacedIndices: Set<number>,
) {
  if (before.ingredientsStatus !== "parsed" || after?.ingredientsStatus !== "parsed") return false;
  const expected = (before.ingredients ?? []).filter((_, index) => !replacedIndices.has(index));
  for (const item of added) {
    const ingredient = item.ingredient as RecipeInput["ingredients"][number] | undefined;
    if (item.status !== "ok" || !item.selectedCandidate?.name || !ingredient) return false;
    expected.push({ name: item.selectedCandidate.name, database: item.selectedCandidate.source, amount: ingredient.amount, unit: ingredient.unit });
  }
  const unmatched = [...(after.ingredients ?? [])];
  if (expected.length !== unmatched.length) return false;
  for (const ingredient of expected) {
    const index = unmatched.findIndex((candidate) =>
      normalizeFoodName(candidate.name) === normalizeFoodName(ingredient.name)
        && recipeIngredientSourceMatches(candidate.database, ingredient.database)
        && recipeIngredientAmountMatches(candidate.amount, candidate.unit, ingredient.amount, ingredient.unit, candidate.weight));
    if (index < 0) return false;
    unmatched.splice(index, 1);
  }
  return unmatched.length === 0;
}

async function removeRecipeIngredient(page: Page, name: string, source?: string) {
  let row = page.locator("tr:not(:has(tr))").filter({ has: page.getByText(name, { exact: true }) });
  if (source) row = row.filter({ has: page.getByText(source === "Custom Food" ? "Custom" : source, { exact: true }) });
  if (await row.count() !== 1) return { removed: false, reason: "ingredient_row_not_unique" };
  const control = row.getByRole("img", { name: "Delete", exact: true });
  if (await control.count() !== 1) return { removed: false, reason: "ingredient_delete_control_not_unique" };
  await control.click({ timeout: 5000 });
  for (let attempt = 0; attempt < 5; attempt++) {
    if (await row.count() === 0) return { removed: true };
    await page.waitForTimeout(150);
  }
  return { removed: false, reason: "ingredient_removal_not_verified" };
}

async function expandRecipeAdvancedInfo(page: Page) {
  const advanced = page.getByRole("button", { name: /^Advanced Info/i });
  if (await advanced.count() === 1 && await advanced.isVisible() && await advanced.getAttribute("aria-expanded") !== "true") {
    await advanced.click({ timeout: 5000 });
  }
}

export async function __removeRecipeIngredientForTests(page: Page, name: string, source?: string) {
  return removeRecipeIngredient(page, name, source);
}

export function __recipeEditIngredientsVerifiedForTests(before: CustomRecipeDetail, after: CustomRecipeDetail, added: Parameters<typeof recipeEditIngredientsVerified>[2], replaced: number[]) {
  return recipeEditIngredientsVerified(before, after, added, new Set(replaced));
}

function recipeIngredientSourceMatches(actual?: string, expected?: string) {
  if (!expected) return true;
  const normalize = (value: string) => value.replace(/\s+/g, " ").trim().toLowerCase().replace(/^custom$/, "custom food");
  return Boolean(actual && normalize(actual) === normalize(expected));
}

async function retireOpenCustomFood(page: Page, target: CustomFoodDetail, retiredName: string) {
  const nameFilled = await fillCustomFoodName(page, retiredName);
  markPageWriteAttempted(page);
  const saved = await clickByText(page, /^SAVE CHANGES$/i);
  if (saved) {
    await page.waitForTimeout(1200);
    await clickOptionalSaveConfirmation(page).catch(() => false);
    await page.waitForTimeout(900);
  }
  const finalDetail = await extractCustomFoodDetail(page).catch(() => undefined);
  const nameVerified = normalizeCustomFoodName(finalDetail?.name ?? "") === normalizeCustomFoodName(retiredName);
  return {
    target,
    retiredName,
    nameFilled,
    saveClicked: saved,
    saved: Boolean(saved && nameFilled && nameVerified),
    nameVerified,
    finalDetail,
    visibleText: compactText(await page.locator("body").innerText().catch(() => ""), 8000),
  };
}

export function retiredItemName(name: string, id: string | undefined, timeZone: string, now = new Date()) {
  const today = isoDateInTimeZone(timeZone, now);
  const suffix = id ? ` #${id}` : "";
  const base = name.replace(/^Retired\s+-\s+/i, "").trim();
  return `Retired - ${base}${suffix} - ${today}`;
}

async function readFoodEditorMeal(editor: ReturnType<Page["locator"]>, expectedMeal: string) {
  const dropdown = editor.locator("button.dropdown-toggle:visible")
    .filter({ hasText: /(Breakfast|Lunch|Dinner|Snacks|Snack|Supplements)/i });
  const count = await dropdown.count().catch(() => 0);
  if (count !== 1) return { matches: false, currentMeal: "", editorMealControlCount: count };
  const currentMeal = (await dropdown.first().innerText().catch(() => "")).trim();
  return { matches: foodLogMealTextMatches(currentMeal, expectedMeal), currentMeal, editorMealControlCount: count };
}

async function readFoodEditorIdentity(
  editor: ReturnType<Page["locator"]>,
  expectedName: string,
  expectedSource?: string,
) {
  const identityCandidates = editor.locator([
    ".food-search-name:visible",
    ".selected-food:visible",
    "[data-testid*='food-name' i]:visible",
    "[aria-label*='selected food' i]:visible",
  ].join(","));
  const candidateCount = await identityCandidates.count().catch(() => 0);
  const candidateTexts: string[] = [];
  for (let index = 0; index < candidateCount; index += 1) {
    const text = (await identityCandidates.nth(index).innerText().catch(() => ""))
      .replace(/\s+/g, " ")
      .trim();
    if (text && !candidateTexts.includes(text)) candidateTexts.push(text);
  }
  // Some GWT versions render the selected name as a plain exact HTML cell.
  const exactHtml = editor.locator(".gwt-HTML:visible").filter({
    hasText: new RegExp(`^${escapeRegExp(expectedName)}$`, "i"),
  });
  const exactHtmlCount = await exactHtml.count().catch(() => 0);
  for (let index = 0; index < exactHtmlCount; index += 1) {
    const text = (await exactHtml.nth(index).innerText().catch(() => ""))
      .replace(/\s+/g, " ")
      .trim();
    if (text && !candidateTexts.includes(text)) candidateTexts.push(text);
  }
  const normalizedExpectedName = normalizeFoodName(expectedName);
  const matchingTexts = candidateTexts.filter((text) => normalizeFoodName(text) === normalizedExpectedName);
  const editorText = await editor.innerText().catch(() => "");
  const sourceVisible = Boolean(expectedSource && normalizeUiText(editorText).includes(normalizeUiText(expectedSource)));
  const anyKnownSourceVisible = /\b(Custom Recipe|Custom Food|Custom Meal|Recipe|NCCDB|USDA|FDC UPC|CRDB|CNF|Nutritionix|CoFID|NEVO|NUTTAB|CFCD|Restaurant|Brand|Common Food|Survey|Label)\b/i.test(editorText);
  const sourceVerified = !expectedSource || !anyKnownSourceVisible || sourceVisible;
  return {
    matches: matchingTexts.length === 1 && sourceVerified,
    expectedName,
    expectedSource,
    matchingTexts,
    candidateTexts,
    sourceVisible,
    sourceVerified,
    warning: matchingTexts.length === 1 && sourceVerified
      ? undefined
      : !sourceVerified
        ? `The food editor exposed a different source than ${expectedSource} for ${expectedName}.`
        : `The food editor did not expose exactly one selected-food identity matching ${expectedName}.`,
  };
}

export async function __readFoodEditorIdentityForTests(
  page: Page,
  editorSelector: string,
  expectedName: string,
  expectedSource?: string,
) {
  return readFoodEditorIdentity(page.locator(editorSelector).first(), expectedName, expectedSource);
}

/** Wait for the food's own name, default amount and unit to load and hold still. */
async function waitForFoodEditorSettled(
  page: Page,
  editor: ReturnType<Page["locator"]>,
  expectedName: string,
  expectedSource: string | undefined,
  timeoutMs: number,
) {
  const deadline = Date.now() + timeoutMs;
  let lastKey = "";
  while (Date.now() < deadline) {
    const identity = await readFoodEditorIdentity(editor, expectedName, expectedSource);
    const amount = await editor.locator("input.text-box:visible").last().inputValue({ timeout: 100 }).catch(() => "");
    const unit = await currentFoodLogUnitText(editor, expectedName);
    const key = identity.matches && amount.trim() && unit.trim() ? `${amount}|${unit}` : "";
    if (key && key === lastKey) return identity;
    lastKey = key;
    await page.waitForTimeout(100);
  }
  return undefined;
}

async function readFoodEditorAmount(editor: ReturnType<Page["locator"]>, expectedAmount?: number) {
  if (expectedAmount === undefined) return { matches: true as const, skipped: true as const };
  const textBoxes = editor.locator("input.text-box:visible");
  const count = await textBoxes.count().catch(() => 0);
  if (count === 0) return { matches: false as const, actualValue: "", expectedAmount, inputCount: count };
  const actualValue = await textBoxes.nth(count - 1).inputValue().catch(() => "");
  return {
    matches: numericInputMatches(actualValue, expectedAmount),
    actualValue,
    expectedAmount,
    inputCount: count,
  };
}

async function readFoodEditorUnit(
  editor: ReturnType<Page["locator"]>,
  expectedUnit?: string,
  expectedVisibleUnit?: string,
) {
  if (!expectedUnit) return { matches: true as const, skipped: true as const };
  const currentUnitText = await currentFoodLogUnitText(editor);
  const matches = expectedVisibleUnit
    ? normalizeUiText(currentUnitText) === normalizeUiText(expectedVisibleUnit)
    : foodLogUnitTextMatches(currentUnitText, expectedUnit);
  return { matches, currentUnitText, expectedUnit, expectedVisibleUnit };
}

function normalizeUiText(value: string) {
  return value.replace(/\s+/g, " ").trim().toLowerCase();
}

async function commitFoodEditor(editor: ReturnType<Page["locator"]>) {
  const controls = editor.locator("button,.gwt-Button,[role='button'],input[type='button'],input[type='submit']");
  const count = await controls.count().catch(() => 0);
  const commits: Array<ReturnType<Page["locator"]>> = [];
  for (let index = 0; index < count; index += 1) {
    const control = controls.nth(index);
    if (!(await control.isVisible().catch(() => false))) continue;
    const label = await control.evaluate((element) => {
      const input = element instanceof HTMLInputElement ? element.value : "";
      return `${element.textContent ?? ""} ${element.getAttribute("aria-label") ?? ""} ${input}`.replace(/\s+/g, " ").trim();
    }).catch(() => "");
    if (/^(ADD|ADD FOOD|ADD TO DIARY|ADD SERVING|SAVE|SAVE CHANGES|DONE)$/i.test(label)) commits.push(control);
  }
  if (commits.length !== 1) return false;
  await commits[0].click();
  return true;
}

export async function __exerciseFoodEditorSafetyForTests(page: Page, meal: string, waitMs = 0) {
  const editor = waitMs > 0 ? await waitForUniqueFoodEditor(page, waitMs) : await foodEditor(page);
  if (!editor) return { editorCount: 0, selected: false, readback: { matches: false }, committed: false };
  const selected = await chooseMeal(page, editor, meal);
  const readback = await readFoodEditorMeal(editor, meal);
  const committed = selected.selected && readback.matches ? await commitFoodEditor(editor) : false;
  return { editorCount: 1, selected, readback, committed };
}

async function foodEditorMenuOption(
  page: Page,
  editor: ReturnType<Page["locator"]>,
  trigger: ReturnType<Page["locator"]>,
  label: string,
) {
  const triggerBox = await trigger.boundingBox().catch(() => null);
  if (!triggerBox) return undefined;
  const options = page.locator(".dropdown-item:visible,[role='option']:visible,.gwt-MenuItem:visible");
  const count = await options.count().catch(() => 0);
  const matches: Array<{ option: ReturnType<Page["locator"]>; distance: number }> = [];
  for (let index = 0; index < count; index += 1) {
    const option = options.nth(index);
    const text = (await option.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
    if (text.toLowerCase() !== label.toLowerCase()) continue;
    const box = await option.boundingBox().catch(() => null);
    if (!box) continue;
    const distance = Math.abs(box.x - triggerBox.x) + Math.abs(box.y - (triggerBox.y + triggerBox.height));
    if (distance <= 1200) matches.push({ option, distance });
  }
  matches.sort((a, b) => a.distance - b.distance);
  if (matches.length !== 1 || !editor) return undefined;
  return matches[0].option;
}

async function chooseMeal(page: Page, editor: ReturnType<Page["locator"]>, meal?: string) {
  if (!meal) return { selected: false as const, warning: "No meal was supplied." };
  const normalizedMeal = meal.trim();
  const mealDropdown = editor
    .locator("button.dropdown-toggle:visible")
    .filter({ hasText: /(Breakfast|Lunch|Dinner|Snacks|Snack|Supplements)/i })
    .first();
  if ((await mealDropdown.count().catch(() => 0)) === 0) {
    return {
      selected: false as const,
      requestedMeal: normalizedMeal,
      warning: "The food editor did not expose a verifiable meal dropdown. No food was written.",
    };
  }
  const current = (await mealDropdown.innerText().catch(() => "")).trim();
  if (foodLogMealTextMatches(current, normalizedMeal)) {
    return { selected: true as const, requestedMeal: normalizedMeal, previousMeal: current, currentMeal: current, strategy: "already-selected" as const };
  }
  if (!(await mealDropdown.click().then(() => true).catch(() => false))) {
    return { selected: false as const, requestedMeal: normalizedMeal, previousMeal: current, warning: "Could not open the meal dropdown. No food was written." };
  }
  const option = await foodEditorMenuOption(page, editor, mealDropdown, normalizedMeal);
  if (!option) {
    await page.keyboard.press("Escape").catch(() => undefined);
    return { selected: false as const, requestedMeal: normalizedMeal, previousMeal: current, warning: `The ${normalizedMeal} option was not uniquely associated with Cronometer's food-editor meal dropdown. No food was written.` };
  }
  await option.click().catch(() => undefined);
  let updated = "";
  const deadline = Date.now() + 1800;
  while (Date.now() < deadline) {
    updated = (await mealDropdown.innerText().catch(() => "")).trim();
    if (foodLogMealTextMatches(updated, normalizedMeal)) break;
    await page.waitForTimeout(80);
  }
  if (!foodLogMealTextMatches(updated, normalizedMeal)) {
    return {
      selected: false as const,
      requestedMeal: normalizedMeal,
      previousMeal: current,
      currentMeal: updated,
      warning: `Clicked ${normalizedMeal}, but Cronometer still showed ${updated || "an unreadable meal"}. No food was written.`,
    };
  }
  return { selected: true as const, requestedMeal: normalizedMeal, previousMeal: current, currentMeal: updated, strategy: "dropdown-option" as const };
}

function foodLogMealTextMatches(actual: string, expected: string) {
  return normalizeFoodLogMeal(actual) === normalizeFoodLogMeal(expected)
    && isKnownFoodLogMeal(normalizeFoodLogMeal(actual));
}

async function fillLikelyName(page: Page, name: string) {
  const selectors = [
    page.getByLabel(/name|description/i),
    page.locator('input[type="text"]:visible').first(),
  ];
  for (const selector of selectors) {
    if ((await selector.count().catch(() => 0)) === 0) continue;
    if (!(await selector.first().isVisible().catch(() => false))) continue;
    const input = selector.first();
    await input.fill(name);
    const actual = await input.inputValue().catch(() => "");
    return actual.trim() === name.trim();
  }
  return false;
}

async function fillRecipeBasics(page: Page, input: RecipeInput) {
  const result = {
    nameFilled: false,
    servingNameFilled: false,
    servingsFilled: false,
    cookedWeightFilled: false,
    cookedWeightUnitFilled: false,
  };
  result.nameFilled = await fillRecipeEditorInput(page, 0, input.name);
  if (!result.nameFilled) {
    result.nameFilled = await fillLikelyName(page, input.name);
  }

  if (input.servingName) {
    result.servingNameFilled = await fillRecipeEditorInput(page, 1, input.servingName);
  }

  if (input.servings) {
    result.servingsFilled = await fillRecipeEditorInput(page, 2, String(input.servings));
  }

  if (input.cookedWeight !== undefined) {
    result.cookedWeightFilled = await fillRecipeCookedWeight(page, input.cookedWeight, input.cookedWeightUnit);
    result.cookedWeightUnitFilled = Boolean(input.cookedWeightUnit && result.cookedWeightFilled);
  }
  return result;
}

function recipeBasicsVerified(
  basics: Awaited<ReturnType<typeof fillRecipeBasics>> | undefined,
  input: Pick<RecipeInput, "servingName" | "servings" | "cookedWeight" | "cookedWeightUnit">,
) {
  if (!basics?.nameFilled) return false;
  if (input.servingName !== undefined && !basics.servingNameFilled) return false;
  if (input.servings !== undefined && !basics.servingsFilled) return false;
  if (input.cookedWeight !== undefined && !basics.cookedWeightFilled) return false;
  if (input.cookedWeightUnit !== undefined && !basics.cookedWeightUnitFilled) return false;
  return true;
}

async function fillRecipeEditorInput(page: Page, index: number, value: string) {
  const inputs = page.locator("input.text-box:visible, input.number-box:visible");
  const inputIndex = await inputs.evaluateAll((elements, index) => {
    const isVisible = (element: Element) => {
      const rect = element.getBoundingClientRect();
      const style = window.getComputedStyle(element);
      return rect.width >= 40 && rect.height >= 18 && style.display !== "none" && style.visibility !== "hidden";
    };
    const candidates = elements.map((element, domIndex) => ({ element, domIndex, rect: element.getBoundingClientRect() }))
      .filter(({ element }) => element instanceof HTMLInputElement && isVisible(element))
      .filter(({ element }) => !String(element.className ?? "").includes("search-field"))
      .filter(({ element }) => !element.closest(".pretty-dialog,.popupContent,.gwt-DialogBox,[role='dialog']"))
      .sort((a, b) => a.rect.y - b.rect.y || a.rect.x - b.rect.x)
      .map(({ domIndex }) => domIndex);
    return candidates[index] ?? -1;
  }, index).catch(() => -1);
  if (inputIndex < 0) return false;
  const input = inputs.nth(inputIndex);
  // GWT must receive real keys and blur before enabling the ingredient editor.
  // Assigning the DOM value only proved the text, not the widget's model value.
  await input.click();
  await input.press("Control+A");
  await input.pressSequentially(value, { delay: 10 });
  await input.press("Tab");
  await page.waitForTimeout(150);
  return await input.inputValue().catch(() => "") === value;
}

export async function __fillRecipeBasicsForTests(page: Page, input: RecipeInput) {
  return fillRecipeBasics(page, input);
}

async function fillRecipeCookedWeight(page: Page, cookedWeight: number, unit?: string) {
  const grams = recipeWeightInGrams(cookedWeight, unit);
  if (grams === undefined) return false;
  const advanced = page.getByRole("button", { name: /^Advanced Info/i }).first();
  if (await advanced.isVisible().catch(() => false) && await advanced.getAttribute("aria-expanded") !== "true") {
    await advanced.click();
  }
  const setWeight = page.getByText(/^Set Cooked Recipe Weight$/i);
  const cookedRow = page.getByText(/^Cooked Recipe Weight$/i).locator("..").locator("..");
  const rowButton = cookedRow.getByRole("button");
  const opened = await setWeight.isVisible().catch(() => false)
    ? await setWeight.click().then(() => true).catch(() => false)
    : await rowButton.count().catch(() => 0) === 1
      ? await rowButton.click().then(() => true).catch(() => false)
      : false;
  if (opened) {
    const dialog = page.locator(".pretty-dialog:visible").filter({ hasText: /Set Cooked Weight/i });
    if (await dialog.count() !== 1) return false;
    const weightInput = dialog.locator("input:visible");
    if (await weightInput.count() !== 1) return false;
    await weightInput.click();
    await weightInput.press("Control+A");
    await weightInput.pressSequentially(String(grams), { delay: 15 });
    await weightInput.press("Tab");
    if (!numericInputMatches(await weightInput.inputValue(), grams)) return false;
    await dialog.getByRole("button", { name: /^Save$/i }).click();
    await dialog.waitFor({ state: "hidden", timeout: 5000 });
    const detail = await extractCustomRecipeDetailWithRetry(page, 4, 200);
    return detail?.cookedWeight !== undefined && Math.abs((recipeWeightInGrams(detail.cookedWeight, detail.cookedWeightUnit) ?? NaN) - grams) <= 0.001;
  }
  return false;
}

function recipeWeightInGrams(amount: number, unit = "g") {
  const factors: Record<string, number> = { g: 1, gram: 1, grams: 1, kg: 1000, oz: 28.349523125, lb: 453.59237 };
  const factor = factors[unit.trim().toLowerCase()];
  return Number.isFinite(amount) && amount > 0 && factor ? amount * factor : undefined;
}

export async function __fillRecipeCookedWeightForTests(page: Page, amount: number, unit?: string) {
  return fillRecipeCookedWeight(page, amount, unit);
}

export function chooseRecipeIngredientCandidate(ingredient: RecipeInput["ingredients"][number], candidates: SearchResult[]) {
  if (candidates.length === 0) return undefined;

  const selectedName = ingredient.selectedName?.trim();
  const selectedSource = ingredient.selectedSource?.trim();
  if (selectedName) {
    const matches = candidates.filter((candidate) =>
      normalizeFoodName(candidate.name) === normalizeFoodName(selectedName) &&
      (!selectedSource || normalizeSource(candidate.source) === normalizeSource(selectedSource))
    );
    return matches.length === 1 ? matches[0] : undefined;
  }

  const canonical = chooseCanonicalFoodResult(ingredient.query, rankFoodResults(ingredient.query, candidates), normalizeSource(selectedSource));
  if (canonical) return canonical;
  if (plainMilkKey(ingredient.query)) return undefined;

  const exactQueryMatches = candidates.filter((candidate) => normalizeFoodName(candidate.name) === normalizeFoodName(ingredient.query));
  if (exactQueryMatches.length === 1) return exactQueryMatches[0];
  const officialExactMatches = exactQueryMatches.filter((candidate) => sourcePriority(candidate.source) >= 40);
  if (officialExactMatches.length > 0) return rankFoodResults(ingredient.query, officialExactMatches)[0];

  const confident = confidentRecipeIngredientCandidate(ingredient.query, candidates);
  if (confident && candidates.filter((candidate) =>
    normalizeFoodName(candidate.name) === normalizeFoodName(confident.name)
    && normalizeSource(candidate.source) === normalizeSource(confident.source)
  ).length === 1) return confident;

  return undefined;
}

function confidentRecipeIngredientCandidate(query: string, candidates: SearchResult[]) {
  const ranked = rankFoodResults(query, candidates);
  const top = ranked[0];
  if (!top) return undefined;

  const normalizedQuery = normalizeFoodName(query);
  const normalizedTop = normalizeFoodName(top.name);
  const queryTokens = meaningfulFoodTokens(normalizedQuery);
  const topTokens = meaningfulFoodTokens(normalizedTop);
  const tokenCoverage = queryTokens.length > 0
    ? queryTokens.filter((token) => topTokens.includes(token)).length / queryTokens.length
    : 0;
  const nameCoverage = topTokens.length > 0
    ? topTokens.filter((token) => queryTokens.includes(token)).length / topTokens.length
    : 0;
  const topScore = foodResultScore(top, normalizedQuery);
  const nextScore = ranked[1] ? foodResultScore(ranked[1], normalizedQuery) : -Infinity;
  const official = sourcePriority(top.source) >= 40;

  if (official && tokenCoverage >= 0.95) return top;
  if (official && tokenCoverage >= 0.75 && nameCoverage >= 0.5 && topScore - nextScore >= 15) return top;
  if (official && topScore - nextScore >= 35 && tokenCoverage >= 0.5) return top;
  if (tokenCoverage >= 0.95 && nameCoverage >= 0.5 && topScore - nextScore >= 20) return top;
  if (tokenCoverage >= 0.95 && normalizedTop.startsWith(normalizedQuery) && topScore - nextScore >= 10) return top;
  return undefined;
}

function meaningfulFoodTokens(value: string) {
  return value
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 1)
    .filter((token) => !/^(the|a|an|and|or|of|with|plain|fresh|raw|dry|dried|cooked|natural|organic)$/.test(token));
}

async function addRecipeIngredient(page: Page, ingredient: RecipeInput["ingredients"][number], options: { deadline?: number; trace?: RecipeTrace } = {}) {
  options.trace?.("ingredient_add_button_click_start");
  const clickedAdd = await clickByText(page, /^ADD INGREDIENTS$/i);
  options.trace?.("ingredient_add_button_click_done", { clickedAdd });
  if (!clickedAdd) return { status: "add_button_not_found", warning: "ADD INGREDIENTS button was not found." };

  options.trace?.("ingredient_search_input_wait_start");
  const search = await waitForFoodSearchInput(page, Math.min(8000, Math.max(1000, (options.deadline ?? Date.now() + 8000) - Date.now() - 10000)));
  options.trace?.("ingredient_search_input_wait_done", { found: Boolean(search) });
  if (!search) {
    return { status: "search_input_not_found", warning: "Ingredient search input was not found.", editorDebug: await recipeIngredientEditorDebug(page) };
  }

  // Cronometer remembers the last food-search tab across dialog openings.
  // Resolve each ingredient against its requested source instead of inheriting
  // a preceding custom-food lookup's Custom tab.
  const searchScope = normalizeSource(ingredient.selectedSource).includes("custom") ? "Custom" : "All";
  options.trace?.("ingredient_search_scope_start", { searchScope });
  const scopeSelected = await selectRecipeIngredientSearchScope(page, searchScope);
  options.trace?.("ingredient_search_scope_done", { searchScope, scopeSelected });
  if (!scopeSelected) {
    return {
      status: "search_scope_not_selected",
      warning: `The ${searchScope} ingredient search scope could not be selected. No ingredient search or add was attempted.`,
      searchScope,
      editorDebug: await recipeIngredientEditorDebug(page),
    };
  }

  const searchText = ingredient.selectedName ?? ingredient.query;
  options.trace?.("ingredient_search_submit_start");
  const searchResults = await searchCurrentFoodDialog(page, searchText, 20);
  options.trace?.("ingredient_search_submit_done", { candidateCount: searchResults.length });

  options.trace?.("ingredient_collect_results_start");
  const candidates = rankFoodResults(
    ingredient.query,
    searchResults,
    ingredient.selectedName,
    ingredient.selectedSource,
  );
  options.trace?.("ingredient_collect_results_done", { candidateCount: candidates.length });
  const selectedCandidate = chooseRecipeIngredientCandidate(ingredient, candidates);
  options.trace?.("ingredient_candidate_selected", {
    selected: Boolean(selectedCandidate),
    selectedName: selectedCandidate?.name,
    selectedSource: selectedCandidate?.source,
    topCandidates: selectedCandidate ? undefined : candidates.slice(0, 5),
  });
  if (!selectedCandidate) {
    return {
      status: candidates.length > 0 ? "ambiguous_result" : "no_results",
      warning: candidates.length > 0
        ? "No exact selectedName/selectedSource match was found. Call resolve_recipe_ingredients and pass the chosen selectedName and selectedSource."
        : "No ingredient candidates found.",
      candidates,
    };
  }

  options.trace?.("ingredient_row_wait_start", { selectedName: selectedCandidate.name });
  const selectedSource = ingredient.selectedSource ?? selectedCandidate.source;
  await waitForRecipeSearchResultRow(page, selectedCandidate.name, selectedSource, Math.min(6000, Math.max(700, (options.deadline ?? Date.now() + 6000) - Date.now() - 2500)));
  options.trace?.("ingredient_row_wait_done");
  options.trace?.("ingredient_row_select_start");
  const selected = await selectRecipeIngredientSearchResult(page, selectedCandidate.name, selectedSource);
  options.trace?.("ingredient_row_select_done", { selected });
  if (!selected) {
    const selectionDebug = await recipeIngredientSelectionDebug(page, selectedCandidate.name);
    return { status: "result_not_selected", warning: "Could not select the exact searched ingredient row.", selectedCandidate, candidates, selectionDebug };
  }

  options.trace?.("ingredient_editor_wait_start");
  const editorReady = await waitForRecipeIngredientEditor(page, 3500, selectedCandidate.name);
  options.trace?.("ingredient_editor_wait_done", { editorReady });
  if (!editorReady) {
    return { status: "editor_not_opened", warning: "Selected ingredient result did not open the ingredient amount editor.", selectedCandidate };
  }

  options.trace?.("ingredient_unit_fill_start");
  const unit = await fillLikelyUnit(page, ingredient.unit);
  options.trace?.("ingredient_unit_fill_done", { filled: unit?.filled, skipped: unit?.skipped, strategy: unit?.strategy });
  const convertedAmount = unit?.filled === false
    ? await convertGramAmountForCurrentServingUnit(page, ingredient.amount, ingredient.unit, selectedCandidate.name)
    : undefined;
  if (convertedAmount) options.trace?.("ingredient_unit_convert_done", { converted: convertedAmount.converted });
  if (unit?.filled === false && convertedAmount?.converted !== true) {
    return { status: "unit_not_found", warning: unit.warning ?? convertedAmount?.warning ?? "Ingredient unit could not be selected or converted safely.", selectedCandidate, unit, convertedAmount };
  }
  options.trace?.("ingredient_amount_fill_start");
  const amount = convertedAmount?.converted === true
    ? convertedAmount.amount
    : await fillLikelyAmount(page, ingredient.amount, selectedCandidate.name);
  options.trace?.("ingredient_amount_fill_done", { filled: amount?.filled, skipped: amount?.skipped });
  if (amount?.filled === false) {
    return { status: "amount_not_filled", warning: amount.warning ?? "Ingredient amount input was not found.", selectedCandidate, amount, unit, convertedAmount };
  }

  options.trace?.("ingredient_confirm_add_start");
  const added = await clickDialogButton(page, /^(ADD|ADD INGREDIENT|ADD TO RECIPE|ADD SERVING|SAVE|DONE|OK)$/i);
  const addVerified = added ? await waitForRecipeIngredientAdded(
    page,
    selectedCandidate.name,
    3500,
    ingredient.amount,
    ingredient.unit,
    selectedSource,
  ) : false;
  options.trace?.("ingredient_confirm_add_done", { added, addVerified });
  const verificationCandidates = added && !addVerified
    ? await readVisibleRecipeIngredientRows(page, selectedCandidate.name).catch(() => [])
    : undefined;
  if (!added || !addVerified) return {
    status: !added ? "add_button_not_found" : "added_ingredient_not_verified",
    warning: !added
      ? "Could not find the ingredient add/save button after selecting amount."
      : "Cronometer added the ingredient, but its exact source, amount, and unit did not read back as requested. Save was not clicked.",
    selectedCandidate,
    amount,
    unit,
    convertedAmount,
    verificationCandidates,
    editorDebug: await recipeIngredientEditorDebug(page),
  };

  return { status: "ok", selectedCandidate, amount, unit, convertedAmount, addVerified };
}

export async function __addRecipeIngredientForTests(page: Page, ingredient: RecipeInput["ingredients"][number]) {
  return addRecipeIngredient(page, ingredient);
}

async function selectRecipeIngredientSearchScope(page: Page, scope: "All" | "Custom") {
  if (!(await clickFoodDialogFilter(page, scope))) return false;
  // GWT versions expose selection through either ARIA or selected/down
  // classes. When that state is available, an ignored click must fail closed.
  return activeDialog(page).evaluate((dialog, expected) => {
    const visible = (element: Element) => {
      const rect = element.getBoundingClientRect();
      const style = window.getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
    };
    const filters = Array.from(dialog.querySelectorAll("button,[role='tab'],.gwt-TabBarItem,.gwt-ToggleButton"))
      .filter(visible)
      .filter((element) => /^(All|Custom|Favorites)$/i.test((element.textContent ?? "").trim()));
    const selected = filters.filter((element) => element.getAttribute("aria-selected") === "true"
      || element.getAttribute("aria-pressed") === "true"
      || /(?:^|[-_\s])(active|selected|down)(?:$|[-_\s])/i.test(String(element.className)));
    const exposesState = selected.length > 0 || filters.some((element) => element.hasAttribute("aria-selected") || element.hasAttribute("aria-pressed"));
    return !exposesState || selected.some((element) => (element.textContent ?? "").trim().toLowerCase() === expected.toLowerCase());
  }, scope).catch(() => false);
}

async function recipeIngredientEditorDebug(page: Page) {
  return page.evaluate(() => {
    const normalize = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").trim();
    const isVisible = (element: Element) => {
      const rect = element.getBoundingClientRect();
      const style = window.getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
    };
    const dialog = Array.from(document.querySelectorAll(".pretty-dialog, [role='dialog'], .gwt-DialogBox, .popupContent"))
      .filter(isVisible)
      .at(-1) ?? document.body;
    const controls = Array.from(dialog.querySelectorAll("input, button, select, .gwt-Button, [role='button']"))
      .filter(isVisible)
      .map((element) => {
        const rect = element.getBoundingClientRect();
        const input = element instanceof HTMLInputElement ? element : undefined;
        return {
          tag: element.tagName,
          className: String((element as HTMLElement).className ?? ""),
          role: element.getAttribute("role") ?? "",
          text: normalize(element.textContent),
          type: input?.type,
          value: input?.value,
          placeholder: input?.placeholder,
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        };
      });
    const selectedPanels = Array.from(dialog.querySelectorAll(".food-search-name, .d-flex, .my-3"))
      .filter(isVisible)
      .map((element) => {
        const rect = element.getBoundingClientRect();
        return {
          tag: element.tagName,
          className: String((element as HTMLElement).className ?? ""),
          text: normalize(element.textContent).slice(0, 240),
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        };
      });
    return { controls, selectedPanels };
  }).catch((error) => ({ error: error instanceof Error ? error.message : String(error) }));
}

async function recipeIngredientSelectionDebug(page: Page, selectedName: string) {
  return page.evaluate((selectedName) => {
    const normalize = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").trim();
    const target = normalize(selectedName).toLowerCase();
    const isVisible = (element: Element) => {
      const rect = element.getBoundingClientRect();
      const style = window.getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
    };
    const containers = Array.from(document.querySelectorAll(".pretty-dialog, [role='dialog'], .gwt-DialogBox, .popupContent"))
      .filter(isVisible)
      .map((element) => ({
        tag: element.tagName,
        className: String((element as HTMLElement).className ?? ""),
        textStart: normalize(element.textContent).slice(0, 240),
        hasTarget: normalize(element.textContent).toLowerCase().includes(target),
        hasDescriptionSource: /description\s+source/i.test(element.textContent ?? ""),
      }));
    const matchingElements = Array.from(document.querySelectorAll("body *"))
      .filter(isVisible)
      .map((element) => {
        const rect = element.getBoundingClientRect();
        const text = normalize(element.textContent);
        return {
          tag: element.tagName,
          className: String((element as HTMLElement).className ?? ""),
          role: element.getAttribute("role") ?? "",
          text,
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        };
      })
      .filter((element) => element.text.toLowerCase().includes(target))
      .sort((a, b) => a.text.length - b.text.length)
      .slice(0, 20);
    return { target: selectedName, containers, matchingElements };
  }, selectedName).catch((error) => ({ target: selectedName, error: error instanceof Error ? error.message : String(error) }));
}

async function selectRecipeIngredientSearchResult(page: Page, selectedName: string, selectedSource?: string) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const clicked = await clickRecipeFoodResultRow(page, selectedName, selectedSource, attempt === 1);
    if (!clicked) return false;
    if (await waitForRecipeIngredientEditor(page, 1600, selectedName)) return true;
  }
  return false;
}

async function clickRecipeFoodResultRow(page: Page, selectedName: string, selectedSource: string | undefined, doubleClick: boolean) {
  const box = await page.evaluate(({ selectedName, selectedSource }) => {
    const normalize = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
    const target = normalize(selectedName);
    const sourceTarget = normalize(selectedSource);
    const isVisible = (element: Element) => {
        const rect = element.getBoundingClientRect();
        const style = window.getComputedStyle(element);
        return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
    };
    const containers = Array.from(document.querySelectorAll(".pretty-dialog, [role='dialog'], .gwt-DialogBox, .popupContent"))
      .filter(isVisible);
    const dialog = containers
      .slice()
      .reverse()
      .find((element) => normalize(element.textContent).includes(target) && /description\s+source/i.test(element.textContent ?? ""))
      ?? containers.slice().reverse().find((element) => normalize(element.textContent).includes(target))
      ?? document.body;

    const rows = Array.from(dialog.querySelectorAll("tr"));
    for (const row of rows) {
      const cells = Array.from(row.querySelectorAll("td,th"));
      const firstCellText = normalize(cells[0]?.textContent);
      const rowText = normalize(row.textContent);
      if (firstCellText !== target && !rowText.startsWith(`${target} `)) continue;
      if (sourceTarget && !rowText.includes(sourceTarget)) continue;
      const targetElement = (cells[0] as HTMLElement | undefined) ?? (row as HTMLElement);
      targetElement.scrollIntoView({ block: "center" });
      const rect = targetElement.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return undefined;
      return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    }

    if (!sourceTarget) {
      const exactTextElements = Array.from(dialog.querySelectorAll("*"))
        .filter(isVisible)
        .filter((element) => normalize(element.textContent) === target)
        .map((element) => ({ element, rect: element.getBoundingClientRect(), depth: elementDepth(element) }))
        .filter((candidate) => candidate.rect.width > 0 && candidate.rect.height > 0)
        .sort((a, b) => b.depth - a.depth || a.rect.y - b.rect.y);
      if (exactTextElements[0]) {
        const rect = exactTextElements[0].rect;
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      }

      const prefixElements = Array.from(dialog.querySelectorAll("*"))
        .filter(isVisible)
        .map((element) => {
          const text = normalize(element.textContent);
          const rect = element.getBoundingClientRect();
          return { element, text, rect, depth: elementDepth(element), area: rect.width * rect.height };
        })
        .filter((candidate) => candidate.rect.width > 0 && candidate.rect.height > 0)
        .filter((candidate) => candidate.text.startsWith(target) && candidate.text.length <= target.length + 30)
        .sort((a, b) => a.area - b.area || b.depth - a.depth || a.rect.y - b.rect.y);
      if (prefixElements[0]) {
        const rect = prefixElements[0].rect;
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      }
    }
    return undefined;

    function elementDepth(element: Element) {
      let depth = 0;
      let current: Element | null = element;
      while (current) {
        depth += 1;
        current = current.parentElement;
      }
      return depth;
    }
  }, { selectedName, selectedSource }).catch(() => undefined);
  if (!box) return false;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  if (doubleClick) {
    await page.mouse.dblclick(x, y);
  } else {
    await page.mouse.click(x, y);
  }
  await page.keyboard.press("Enter").catch(() => undefined);
  await page.waitForTimeout(250);
  return true;
}

async function waitForRecipeIngredientEditor(page: Page, timeoutMs: number, selectedName?: string) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await recipeIngredientSelectedPanel(page, selectedName)) return true;
    const dialogText = await activeDialog(page).innerText({ timeout: 500 }).catch(() => "");
    const hasSearchResults = /\bDescription\s+Source\b/i.test(dialogText);
    const hasAddButton = /\b(ADD TO RECIPE|ADD SERVING|DONE|SAVE|OK)\b/i.test(dialogText);
    if (!hasSearchResults && hasAddButton) return true;
    await page.waitForTimeout(150);
  }
  return false;
}

async function waitForRecipeIngredientAdded(
  page: Page,
  selectedName: string,
  timeoutMs: number,
  expectedAmount?: number,
  expectedUnit?: string,
  expectedSource?: string,
) {
  const deadline = Date.now() + timeoutMs;
  const target = normalizeFoodName(selectedName);
  while (Date.now() < deadline) {
    const dialogText = await activeDialog(page).innerText({ timeout: 500 }).catch(() => "");
    const bodyText = await page.locator("body").innerText({ timeout: 800 }).catch(() => "");
    const dialogStillSearching = /\bDescription\s+Source\b/i.test(dialogText);
    const visibleInRecipe = normalizeFoodName(bodyText).includes(target);
    if (!dialogStillSearching && visibleInRecipe) {
      // Verify against every visible ingredient row. Cronometer can retain a
      // previous search-results table in the DOM ahead of the recipe table,
      // which makes a single-table detail extraction reject a correct row.
      const visibleIngredients = await readVisibleRecipeIngredientRows(page, selectedName).catch(() => []);
      const exactIngredient = visibleIngredients.find((ingredient) =>
        normalizeFoodName(ingredient.name) === target
        && recipeIngredientSourceMatches(ingredient.database, expectedSource)
        && recipeIngredientAmountMatches(ingredient.amount, ingredient.unit, expectedAmount, expectedUnit, ingredient.weight));
      if (exactIngredient || (expectedAmount === undefined && expectedUnit === undefined && expectedSource === undefined)) return true;
    }
    await page.waitForTimeout(150);
  }
  return false;
}

async function readVisibleRecipeIngredientRows(page: Page, selectedName?: string) {
  const ingredients = await page.evaluate((selectedName) => {
    const normalize = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").replace(/\u00a0/g, " ").trim();
    const normalizeName = (value: string | null | undefined) => normalize(value).toLowerCase();
    const target = normalizeName(selectedName);
    const numberFromText = (value: string | null | undefined) => {
      const match = normalize(value).match(/-?[0-9]+(?:\.[0-9]+)?/);
      return match ? Number(match[0]) : undefined;
    };
    const isVisible = (element: Element) => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };

    return Array.from(document.querySelectorAll("tr"))
      .filter(isVisible)
      .map((row) => Array.from(row.querySelectorAll("td,th")).map((cell) => {
        const input = cell.querySelector("input");
        const inputValue = input instanceof HTMLInputElement ? input.value : "";
        return normalize(cell.textContent) || normalize(inputValue);
      }))
      .filter((cells) => cells.length >= 4)
      .filter((cells) => !target || normalizeName(cells[0]) === target)
      .map((cells) => ({
        name: cells[0],
        database: /^Custom$/i.test(cells[1] ?? "") ? "Custom Food" : cells[1] || undefined,
        amount: numberFromText(cells[2]),
        unit: cells[3] || undefined,
        energyKcal: numberFromText(cells[4]),
        weight: cells[5] || undefined,
      }));
  }, selectedName);
  return readPreciseCustomRecipeIngredientAmounts(page, ingredients);
}

async function readPreciseCustomRecipeIngredientAmounts(page: Page, ingredients: CustomRecipeIngredientDetail[]) {
  const preciseIngredients: CustomRecipeIngredientDetail[] = [];
  for (const ingredient of ingredients) {
    const gramsPerServing = gramsPerServingUnit(ingredient.unit ?? "");
    const knownWeight = Boolean(ingredient.weight && /[0-9]+(?:\.[0-9]+)?\s*(?:g|kg|oz|lb)\b/i.test(ingredient.weight));
    if (!recipeIngredientSourceMatches(ingredient.database, "Custom Food") || !gramsPerServing || gramsPerServing === 1 || knownWeight) {
      preciseIngredients.push(ingredient);
      continue;
    }
    // Custom servings can have a gram name without native gram metadata.
    // Their recipe table rounds quantities to two decimals and says Unknown
    // for weight. Read the committed quantity from that exact row's editor;
    // a pre-add input value cannot prove what Cronometer actually retained.
    const precise = await readRecipeIngredientRowAmount(page, ingredient.name, ingredient.database, ingredient.unit);
    preciseIngredients.push({
      ...ingredient,
      amount: precise?.amount,
      ...(precise ? { amountReadback: { source: "row_editor" as const, displayedAmount: ingredient.amount, actualValue: precise.actualValue } } : {}),
    });
  }
  return preciseIngredients;
}

async function readRecipeIngredientRowAmount(page: Page, name: string, source?: string, unit?: string) {
  let row = page.locator("tr:not(:has(tr)):visible").filter({ has: page.getByText(name, { exact: true }) });
  if (source) {
    const sourceText = recipeIngredientSourceMatches(source, "Custom Food") ? /^Custom(?: Food)?$/i : new RegExp(`^${escapeRegExp(source)}$`, "i");
    row = row.filter({ has: page.getByText(sourceText, { exact: true }) });
  }
  if (await row.count().catch(() => 0) !== 1) return undefined;
  const cells = row.locator(":scope > td");
  if (await cells.count().catch(() => 0) < 6) return undefined;
  const table = row.locator("xpath=ancestor::table[1]");
  const header = table.locator("tr").filter({ has: page.getByText(/^Description$/i, { exact: true }) })
    .filter({ has: page.getByText(/^(Database|Source)$/i, { exact: true }) })
    .filter({ has: page.getByText(/^Amount$/i, { exact: true }) });
  if (await header.count().catch(() => 0) !== 1) return undefined;
  const headerCells = header.locator(":scope > td, :scope > th");
  if (await headerCells.count().catch(() => 0) < 6 || !/^Amount$/i.test((await headerCells.nth(2).innerText()).trim())) return undefined;
  const amountHeader = headerCells.nth(2);
  const amountCell = cells.nth(2);
  const editor = amountCell.locator("input:visible");
  const originalDisplay = await amountCell.innerText().catch(() => "");
  const normalize = (value: string) => value.replace(/\s+/g, " ").trim().toLowerCase();
  const rowIdentityMatches = async () => recipeIngredientSourceMatches(await cells.nth(1).innerText().catch(() => ""), source)
    && normalize(await cells.nth(3).innerText().catch(() => "")) === normalize(unit ?? "");
  if (!(await rowIdentityMatches())) return undefined;
  const inspect = async () => {
    let precise: { amount: number; actualValue: string } | undefined;
    let editorClosed = false;
    try {
      await amountCell.click({ timeout: 1500 });
      await editor.first().waitFor({ state: "visible", timeout: 900 });
      if (await editor.count() === 1 && await rowIdentityMatches()) {
        const actualValue = await editor.inputValue();
        const amount = Number(actualValue.trim());
        if (actualValue.trim() && Number.isFinite(amount) && amount > 0) precise = { amount, actualValue };
      }
    } catch {
      precise = undefined;
    } finally {
      // Cronometer ignores Escape, Enter and ordinary blur here. Clicking the
      // Amount header in this same table closes the editor without changing
      // its value or opening the source-cell replacement dialog.
      if (await editor.count().catch(() => 0) > 0) {
        await amountHeader.click({ timeout: 1000 }).catch(() => undefined);
      }
      editorClosed = await editor.first().waitFor({ state: "hidden", timeout: 900 }).then(() => true).catch(() => false);
    }
    const unchanged = editorClosed && await row.count().catch(() => 0) === 1 && await rowIdentityMatches()
      && await amountCell.innerText().catch(() => "") === originalDisplay;
    return unchanged ? precise : undefined;
  };
  const first = await inspect();
  if (!first) return undefined;
  // Reopen after closure to prove that leaving the editor retained its exact
  // quantity rather than writing the rounded two-decimal display value.
  const second = await inspect();
  return second && Math.abs(second.amount - first.amount) <= 0.000000001 ? second : undefined;
}

async function recipeIngredientSelectedPanel(page: Page, selectedName?: string) {
  return page.evaluate((selectedName) => {
    const normalize = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").trim();
    const target = normalize(selectedName).toLowerCase();
    const isVisible = (element: Element) => {
      const rect = element.getBoundingClientRect();
      const style = window.getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
    };
    const dialogs = Array.from(document.querySelectorAll(".pretty-dialog, [role='dialog'], .gwt-DialogBox, .popupContent"))
      .filter(isVisible);
    const root = dialogs.at(-1) ?? document.body;
    const panels = Array.from(root.querySelectorAll(".food-search-name, .selected-food, .food-search-serving-size, .d-flex.justify-content-center.my-3"))
      .filter(isVisible)
      .map((element) => {
        const rect = element.getBoundingClientRect();
        const text = normalize(element.textContent);
        return {
          text,
          className: String((element as HTMLElement).className ?? ""),
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        };
      })
      .filter((panel) => panel.text && (!target || panel.text.toLowerCase().includes(target)));
    return panels[0];
  }, selectedName).catch(() => undefined);
}

async function waitForRecipeSearchResultRow(page: Page, selectedName: string, selectedSource: string | undefined, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await page.evaluate(({ selectedName, selectedSource }) => {
      const normalize = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
      const target = normalize(selectedName);
      const sourceTarget = normalize(selectedSource);
      const isVisible = (element: Element) => {
        const rect = element.getBoundingClientRect();
        const style = window.getComputedStyle(element);
        return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
      };
      return Array.from(document.querySelectorAll("tr,td,.gwt-HTML,.food-search-name"))
        .filter(isVisible)
        .some((element) => {
          const text = normalize(element.textContent);
          return text.includes(target) && (!sourceTarget || text.includes(sourceTarget));
        });
    }, { selectedName, selectedSource }).catch(() => false);
    if (found) return true;
    await page.waitForTimeout(200);
  }
  return false;
}

async function convertGramAmountForCurrentServingUnit(page: Page, amount?: number, unit?: string, selectedName?: string) {
  if (amount === undefined || unit?.trim().toLowerCase() !== "g") return undefined;
  const unitText = await currentRecipeUnitText(page);
  const gramsPerServing = gramsPerServingUnit(unitText);
  if (!gramsPerServing) return { converted: false, unitText, warning: "Current serving unit does not expose a gram weight for conversion." };
  const convertedAmount = Number((amount / gramsPerServing).toFixed(6));
  const filled = await fillLikelyAmount(page, convertedAmount, selectedName);
  const roundedActualValue = Number((filled as { actualValue?: string } | undefined)?.actualValue);
  const acceptedUiRounding = Number.isFinite(roundedActualValue)
    && recipeIngredientAmountMatches(roundedActualValue, unitText, amount, "g");
  const amountResult = acceptedUiRounding && filled?.filled !== true
    ? { ...filled, filled: true, acceptedUiRounding: true }
    : filled;
  return {
    converted: filled?.filled === true || acceptedUiRounding,
    originalAmount: amount,
    originalUnit: unit,
    convertedAmount,
    currentUnitText: unitText,
    gramsPerServing,
    amount: amountResult,
  };
}

function gramsPerServingUnit(text: string) {
  const normalized = text.replace(/\s+/g, " ").trim().toLowerCase();
  const exact = normalized.match(/^([0-9]+(?:\.[0-9]+)?)\s*(?:g|gram|grams)$/i);
  if (exact?.[1]) return Number(exact[1]);
  const annotated = normalized.match(/[—-]\s*([0-9]+(?:\.[0-9]+)?)\s*(?:g|gram|grams)\b/i)
    ?? normalized.match(/\(\s*([0-9]+(?:\.[0-9]+)?)\s*(?:g|gram|grams)\s*\)/i)
    ?? normalized.match(/\b([0-9]+(?:\.[0-9]+)?)\s*(?:g|gram|grams)\b/i);
  if (annotated?.[1]) return Number(annotated[1]);
  return undefined;
}

async function waitForFoodSearchInput(page: Page, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const input = await firstVisibleLocator(page, [
      activeDialog(page).getByPlaceholder(/Search all foods/i),
      activeDialog(page).getByPlaceholder(/Search/i),
      activeDialog(page).locator("input.gwt-TextBox.search-field:visible").last(),
      activeDialog(page).locator('input[type="text"]:visible').last(),
    ]);
    if (input) return input;
    await page.waitForTimeout(150);
  }
  return undefined;
}

function parseDailySummary(rawText: string) {
  const extract = (name: string, unit: string) => {
    const regex = new RegExp(`${escapeRegExp(name)}\\s+([+\\-]?[0-9,.]+)(?:\\s*\\([^)]*\\))?\\s*/\\s*([+\\-]?[0-9,.]+)\\s*${escapeRegExp(unit)}`, "i");
    const match = rawText.match(regex);
    if (!match) return undefined;
    return {
      current: Number(match[1]?.replace(/,/g, "")),
      target: Number(match[2]?.replace(/,/g, "")),
      unit,
    };
  };

  return {
    energy: extract("Energy", "kcal"),
    protein: extract("Protein", "g"),
    netCarbs: extract("Net Carbs", "g"),
    fat: extract("Fat", "g"),
  };
}

function dailySummaryVerified(summary: ReturnType<typeof parseDailySummary>) {
  return [summary.energy, summary.protein, summary.netCarbs, summary.fat].every((item) =>
    item !== undefined
    && Number.isFinite(item.current)
    && Number.isFinite(item.target)
    && item.current >= 0
    && item.target >= 0
  );
}

export function parseFoodSearchResults(rawText: string, limit: number): SearchResult[] {
  const markerIndex = foodSearchResultMarkerIndex(rawText);
  if (markerIndex < 0) return [];

  const searchText = rawText.slice(markerIndex);
  const stopMarkers = ["Energy Summary", "Nutrient Targets", "DAILY TARGET EDITOR"];
  const stop = stopMarkers
    .map((markerText) => searchText.indexOf(markerText))
    .filter((index) => index > 0)
    .sort((a, b) => a - b)[0];
  const relevantText = stop === undefined ? searchText : searchText.slice(0, stop);
  const lines = relevantText
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line.length > 2)
    .filter((line) => !/^(SEARCH|All|Favorites|Common Foods|Beverages|Supplements|Brands|Restaurants|Custom|Foods|Recipes|Meals|Add Food to Diary)$/i.test(line))
    .filter((line) => !/^Can't find what you're looking for\?/i.test(line));

  const results: SearchResult[] = [];
  let pendingName: string | undefined;
  for (const line of lines) {
    const sourceMatch = line.match(foodSourcePattern());
    if (!sourceMatch) {
      pendingName = line;
      continue;
    }

    const name = sourceMatch.index === 0
      ? pendingName
      : line.slice(0, sourceMatch.index).trim();
    pendingName = undefined;
    const source = sourceMatch[1]?.trim();
    if (!name || !source) continue;
    results.push({ name, source, raw: `${name} ${source}` });
    if (results.length >= limit) break;
  }

  // Preserve duplicate visible rows. Without stable food IDs, collapsing two
  // identical name/source rows would make a later click inherently ambiguous.
  return results.slice(0, limit);
}

function foodSearchResultMarkerIndex(rawText: string) {
  const direct = rawText.match(/\bDescription\s+Source\b/i);
  if (direct?.index !== undefined) return direct.index + direct[0].length;

  const lineMatches = Array.from(rawText.matchAll(/^Description\s*$/gim));
  for (const match of lineMatches) {
    const after = rawText.slice((match.index ?? 0) + match[0].length, (match.index ?? 0) + match[0].length + 120);
    const source = after.match(/^\s*Source\s*$/im);
    if (source?.index !== undefined) return (match.index ?? 0) + match[0].length + source.index + source[0].length;
  }
  return -1;
}

async function extractFoodSearchResults(page: Page, limit: number): Promise<SearchResult[]> {
  const dialog = activeDialog(page);
  return dialog
    .locator(".results-container table.crono-table:visible tr:visible")
    .evaluateAll((rows, max) => {
      const results = [];
      for (const row of rows) {
        if (row.classList.contains("table-header")) continue;
        const cells = Array.from(row.querySelectorAll(":scope > td")).map((cell) => cell.textContent?.replace(/\s+/g, " ").trim() ?? "").filter(Boolean);
        const name = row.querySelector(".gwt-HTML")?.textContent?.replace(/\s+/g, " ").trim() || cells[0];
        const source = row.querySelector(".source")?.textContent?.replace(/\s+/g, " ").trim() || cells[1];
        if (!name || !source || /^Description$/i.test(name)) continue;
        results.push({
          name,
          source,
          raw: `${name} ${source}`,
        });
        if (results.length >= Number(max)) break;
      }
      return results;
    }, limit)
    .catch(() => []);
}

async function collectFoodSearchResults(page: Page, limit: number) {
  const tableResults = await extractFoodSearchResults(page, limit * 2);
  // Structured rows are the source of truth and preserve one item per visible
  // click target. Parsing the same dialog text as well would double every row.
  if (tableResults.length > 0) return tableResults.slice(0, limit);
  const dialogText = await activeDialog(page).innerText().catch(() => "");
  return parseFoodSearchResults(dialogText, limit * 2).slice(0, limit);
}

export async function __collectFoodSearchResultsForTests(page: Page, limit = 20) {
  return collectFoodSearchResults(page, limit);
}

function parseFoodRowText(rawText: string): SearchResult | undefined {
  const lines = rawText
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const compact = rawText.replace(/\s+/g, " ").trim();
  if (!compact || /^(Description Source|SEARCH)$/i.test(compact)) return undefined;

  if (lines.length >= 2 && !/Description/i.test(lines[0])) {
    return { name: lines[0], source: lines[1], raw: compact };
  }

  const sourceMatch = compact.match(foodSourcePattern());
  const name = sourceMatch ? compact.slice(0, sourceMatch.index).trim() : compact;
  if (!name || /^(Description|Source)$/i.test(name)) return undefined;
  return { name, source: sourceMatch?.[1], raw: compact };
}

export function foodSearchTabAttempts(scope: FoodLogInput["searchScope"], selectedSource?: string) {
  const source = normalizeSource(selectedSource);
  const attempts: Array<string | undefined> = [];
  const add = (tab: string | undefined) => {
    if (!attempts.some((candidate) => candidate === tab)) attempts.push(tab);
  };

  if (scope === "all") add("All");
  else if (scope === "custom") add("Custom");
  else if (scope === "favorites") add("Favorites");
  else if (source.includes("custom")) {
    add("Custom");
    add("All");
  } else if (source) {
    add("All");
    add(undefined);
  } else {
    add("All");
    add("Custom");
    add("Favorites");
    add(undefined);
  }

  return attempts.length ? attempts : [undefined, "Custom", "Favorites", "All"];
}

export function chooseFoodLogResult(input: FoodLogInput, results: SearchResult[]) {
  const requestedPolicy = (input as { matchPolicy?: string }).matchPolicy;
  const policy = requestedPolicy ?? "high_confidence";
  const ranked = rankFoodResults(input.query, results, input.selectedName, input.selectedSource);
  const candidates = ranked.slice(0, 5);
  const selectedName = input.selectedName?.trim();
  const selectedSource = normalizeSource(input.selectedSource);

  if (policy !== "high_confidence" && policy !== "selected_only") {
    return {
      status: "needs_manual_step" as const,
      policy,
      candidates,
      warning: `Unsupported matchPolicy=${policy}. Unsafe best-effort food selection is disabled.`,
      nextStep: "Use high_confidence, or call search_foods and retry with selected_only plus selectedName and selectedSource.",
    };
  }

  if (selectedName) {
    const normalizedSelected = normalizeFoodName(selectedName);
    const matches = ranked.filter((result) =>
      normalizeFoodName(result.name) === normalizedSelected &&
      (!selectedSource || normalizeSource(result.source) === selectedSource)
    );
    if (matches.length === 1) {
      return {
        status: "ok" as const,
        policy,
        result: matches[0],
        candidates,
        confidence: foodLogConfidence(input.query, matches[0], ranked.find((candidate) => candidate !== matches[0])),
      };
    }
    return {
      status: "needs_manual_step" as const,
      policy,
      candidates,
      warning: matches.length > 1 && (selectedSource || new Set(matches.map((match) => normalizeSource(match.source))).size <= 1)
        ? `Multiple visible Cronometer rows matched ${selectedName}${input.selectedSource ? ` from ${input.selectedSource}` : ""}; no stable food ID distinguished them.`
        : selectedSource
        ? `The selected food ${selectedName} from ${input.selectedSource} was not found in the visible Cronometer results.`
        : `Multiple or no visible Cronometer rows matched selectedName=${selectedName}. Pass selectedSource from search_foods to avoid logging the wrong row.`,
      nextStep: "Call search_foods for the query, then call log_food with the chosen selectedName and selectedSource.",
    };
  }

  if (policy === "selected_only") {
    return {
      status: "needs_manual_step" as const,
      policy,
      candidates,
      warning: "matchPolicy=selected_only requires selectedName from a prior search_foods result.",
      nextStep: "Call search_foods first, then pass selectedName and selectedSource to log_food.",
    };
  }

  if (ranked.length > 0 && isBarcodeQuery(input.query)) {
    // Cronometer matched the barcode itself; the digits never resemble a food
    // name, so name scoring says nothing about whether the match is right.
    if (ranked.length === 1) {
      return {
        status: "ok" as const,
        policy,
        result: ranked[0],
        candidates,
        confidence: { ...foodLogConfidence(input.query, ranked[0]), highConfidence: true, barcodeMatch: true },
      };
    }
    return {
      status: "needs_manual_step" as const,
      policy,
      candidates,
      confidence: { ...foodLogConfidence(input.query, ranked[0], ranked[1]), highConfidence: false },
      warning: "Cronometer returned several foods for this barcode, so cronogpt refused to log one automatically.",
      nextStep: "Call log_food with selectedName and selectedSource from search_foods to pin the exact candidate.",
    };
  }

  const canonical = chooseCanonicalFoodResult(input.query, ranked, selectedSource);
  if (canonical) {
    return {
      status: "ok" as const,
      policy,
      result: canonical,
      candidates,
      confidence: { ...foodLogConfidence(input.query, canonical), highConfidence: true, canonicalMatch: true },
    };
  }

  const top = ranked[0];
  if (!top) {
    return {
      status: "needs_manual_step" as const,
      policy,
      candidates,
      missingRequestedFood: true,
      warning: "No Cronometer food result was found.",
      nextStep: "Try a more specific food query or create a custom food first.",
    };
  }

  const duplicateTopIdentityCount = ranked.filter((candidate) =>
    normalizeFoodName(candidate.name) === normalizeFoodName(top.name)
    && normalizeSource(candidate.source) === normalizeSource(top.source)
  ).length;
  if (duplicateTopIdentityCount > 1) {
    return {
      status: "needs_manual_step" as const,
      policy,
      candidates,
      warning: `Cronometer showed ${duplicateTopIdentityCount} indistinguishable rows for ${top.name}${top.source ? ` from ${top.source}` : ""}; no stable food ID distinguished them.`,
      nextStep: "Choose a result with a unique visible name/source identity, or resolve the duplicate rows in Cronometer before writing.",
    };
  }

  const next = ranked[1];
  const confidence = foodLogConfidence(input.query, top, next);
  if (confidence.highConfidence) {
    return {
      status: "ok" as const,
      policy,
      result: top,
      candidates,
      confidence,
    };
  }

  const requestedTokens = foodIdentityTokens(input.query);
  const hasPlausibleIdentity = requestedTokens.length > 0 && ranked.some((candidate) => {
    const candidateTokens = new Set(foodIdentityTokens(candidate.name));
    return requestedTokens.filter((token) => candidateTokens.has(token)).length / requestedTokens.length >= 0.8;
  });
  if (!hasPlausibleIdentity) {
    return {
      status: "needs_manual_step" as const,
      policy,
      candidates,
      confidence,
      missingRequestedFood: true,
      warning: "The requested food identity was not found. Cronometer returned unrelated or different-product matches, so no food was written.",
      nextStep: "Use the user's product label or research the exact product's nutrition, then create_and_log_custom_food. Do not substitute a different brand or product from these search results.",
    };
  }

  return {
    status: "needs_manual_step" as const,
    policy,
    candidates,
    confidence,
    warning: "Cronometer returned multiple plausible food matches, so cronogpt refused to log one automatically.",
    nextStep: "Call log_food with selectedName and selectedSource from search_foods to pin the exact candidate. Unsafe best-effort writes are not exposed to ChatGPT.",
  };
}

function isBarcodeQuery(query: string) {
  return /^\d+$/.test(query.trim()) && validateBarcode(query).valid;
}

function foodIdentityTokens(value: string) {
  return normalizeFoodName(value)
    .replace(/\b\d+(?:\.\d+)?\s*(?:g|grams?|ml|kg|oz)\b/g, " ")
    .replace(/[^\p{L}\p{N}%]+/gu, " ")
    .split(/\s+/)
    .filter((token) => token && !/^(the|a|an|and|of|with|no|added|g|gram|grams|ml|kg|oz)$/.test(token));
}

function plainMilkKey(value: string) {
  const name = normalizeFoodName(value).replace(/\s*%/g, "%");
  const plain = name.replace(/\blow\s*fat\b|\bfat\b|\bfluid\b/g, " ").replace(/\s+/g, " ").trim();
  const parts = plain.split(" ").sort(compareStringsOrdinal);
  // Preserve the exact percentage. Enriched, lactose-free, ultra-filtered,
  // DHA and other variants retain extra words and cannot match plain milk.
  return parts.length === 2 && parts.includes("milk") && parts.some((part) => /^\d+(?:\.\d+)?%$/.test(part))
    ? parts.join(" ")
    : undefined;
}

function chooseCanonicalFoodResult(query: string, ranked: SearchResult[], selectedSource: string) {
  const key = normalizeFoodName(query);
  const milk = plainMilkKey(query);
  let matches = ranked.filter((result) => {
    if (selectedSource && normalizeSource(result.source) !== selectedSource) return false;
    if (normalizeFoodName(result.name) === key) return true;
    if (foodNameWordKey(result.name) === foodNameWordKey(query)) return true;
    if (!/^(crdb|nccdb|usda|cnf)$/.test(normalizeSource(result.source))) return false;
    if (milk && plainMilkKey(result.name) === milk) return true;
    // A sole brand prefix is allowed, but extra ingredients/flavours are not.
    const segments = result.name.split(",");
    return segments.length === 2 && normalizeFoodName(segments[1]) === key;
  });
  const wholeNameMatches = matches.filter((result) => foodNameWordKey(result.name) === foodNameWordKey(query));
  if (wholeNameMatches.length) matches = wholeNameMatches;
  if (!matches.length) return undefined;
  const identities = new Set(matches.map((result) => milk
    ? plainMilkKey(result.name)
    : normalizeFoodName(result.name)));
  if (identities.size !== 1) return undefined;
  // Never choose between visually indistinguishable rows. An equivalent food
  // in another official source can be used only when its own row is unique.
  return matches.find((result) => ranked.filter((candidate) =>
    normalizeFoodName(candidate.name) === normalizeFoodName(result.name)
    && normalizeSource(candidate.source) === normalizeSource(result.source)
  ).length === 1);
}

export function foodLogConfidence(query: string, top: SearchResult, next?: SearchResult) {
  const normalizedQuery = normalizeFoodName(query);
  const normalizedName = normalizeFoodName(top.name);
  const topScore = foodResultScore(top, normalizedQuery);
  const nextScore = next ? foodResultScore(next, normalizedQuery) : undefined;
  const scoreGap = nextScore === undefined ? Number.POSITIVE_INFINITY : topScore - nextScore;
  const exactName = normalizedName === normalizedQuery;
  const sameWords = foodNameWordKey(normalizedName) === foodNameWordKey(normalizedQuery);
  const plainName = normalizedName === `${normalizedQuery} plain`;
  // A single result is not evidence that it is the requested food. Cronometer
  // sometimes returns one unrelated fallback row, and accepting that row used
  // to turn queries such as "protein bar" into a Banana write. Require the
  // same lexical floor regardless of result count.
  const highConfidence = exactName || sameWords || plainName || (topScore >= 85 && scoreGap >= 30) || (topScore >= 70 && scoreGap >= 45);
  return {
    highConfidence,
    exactName,
    sameWords,
    plainName,
    topScore,
    nextScore,
    scoreGap: Number.isFinite(scoreGap) ? scoreGap : undefined,
  };
}

export function rankFoodResults(query: string, results: SearchResult[], selectedName?: string, selectedSource?: string) {
  const normalizedQuery = normalizeFoodName(query);
  const normalizedSelected = selectedName ? normalizeFoodName(selectedName) : undefined;
  const normalizedSelectedSource = normalizeSource(selectedSource);
  return [...results]
    .sort((a, b) => {
      const aScore = foodResultScore(a, normalizedQuery, normalizedSelected, normalizedSelectedSource);
      const bScore = foodResultScore(b, normalizedQuery, normalizedSelected, normalizedSelectedSource);
      return bScore - aScore
        || compareStringsOrdinal(normalizeFoodName(a.name), normalizeFoodName(b.name))
        || compareStringsOrdinal(normalizeSource(a.source), normalizeSource(b.source))
        || compareStringsOrdinal(a.raw, b.raw);
    });
}

export function foodResultScore(result: SearchResult, normalizedQuery: string, normalizedSelected?: string, normalizedSelectedSource?: string) {
  const normalizedName = normalizeFoodName(result.name);
  let score = sourcePriority(result.source);
  if (normalizedSelected) {
    if (normalizedName === normalizedSelected) score += 200;
    else if (normalizedName.startsWith(normalizedSelected) || normalizedSelected.startsWith(normalizedName)) score += 80;
    else if (normalizedName.includes(normalizedSelected) || normalizedSelected.includes(normalizedName)) score += 40;
  }
  if (normalizedSelectedSource && normalizeSource(result.source) === normalizedSelectedSource) score += 70;
  if (normalizedName === normalizedQuery) score += 100;
  else if (foodNameWordKey(normalizedName) === foodNameWordKey(normalizedQuery)) score += 90;
  else if (normalizedName === `${normalizedQuery} plain`) score += 65;
  else if (normalizedName.startsWith(normalizedQuery)) score += 45;
  else if (normalizedName.includes(normalizedQuery)) score += 25;
  if (/\bplain\b/i.test(result.name)) score += 5;
  return score;
}

function sourcePriority(source?: string) {
  const normalized = normalizeSource(source);
  if (!normalized) return 0;
  if (normalized === "crdb") return 60;
  if (normalized === "nccdb") return 55;
  if (normalized === "usda") return 50;
  if (normalized === "cnf") return 45;
  if (normalized.includes("custom")) return 35;
  if (normalized.includes("common")) return 25;
  if (normalized.includes("brand") || normalized.includes("restaurant")) return 10;
  return 5;
}

export function normalizeSource(source?: string) {
  return (source ?? "").toLowerCase().replace(/\s+/g, " ").trim();
}

function hasExactFoodResult(query: string, results: SearchResult[]) {
  const normalizedQuery = normalizeFoodName(query);
  return results.some((result) => normalizeFoodName(result.name) === normalizedQuery);
}

function foodSourcePattern() {
  return /\b(Custom Recipe|Custom Food|Custom Meal|Recipe|NCCDB|USDA|FDC UPC|CRDB|CNF|Nutritionix|CoFID|NEVO|NUTTAB|CFCD|Restaurant|Brand|Common Food|Survey|Label)$/i;
}

function pickFoodResult(query: string, results: SearchResult[], selectedName?: string) {
  if (selectedName) {
    const selected = results.find((result) => result.name.toLowerCase() === selectedName.toLowerCase());
    if (selected) return selected;
  }

  const ranked = rankFoodResults(query, results, selectedName);
  const normalizedQuery = normalizeFoodName(query);
  return (
    ranked.find((result) => normalizeFoodName(result.name) === normalizedQuery) ??
    ranked.find((result) => normalizeFoodName(result.name) === `${normalizedQuery} plain`) ??
    ranked.find((result) => /\bplain\b/i.test(result.name)) ??
    ranked[0]
  );
}

export function normalizeFoodName(value: string) {
  return value
    .toLowerCase()
    .replace(/[,()[\]{}]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function foodNameWordKey(value: string) {
  return normalizeFoodName(value)
    .split(" ")
    .filter(Boolean)
    .sort(compareStringsOrdinal)
    .join(" ");
}

function parseTime(value: string) {
  return parseFoodLogTimestamp(value);
}

function loginFailureReason(text: string) {
  if (/Too Many Attempts/i.test(text)) {
    return "Cronometer is rate-limiting login attempts: Too Many Attempts. Please try again later.";
  }
  if (/captcha|robot|verify|challenge|cloudflare/i.test(text)) {
    return "Cronometer is showing a bot/CAPTCHA verification challenge.";
  }
  if (/One-Time Code|two.factor|2fa|verification code/i.test(text)) {
    return "Cronometer is asking for a one-time code or two-factor verification.";
  }
  if (/invalid|incorrect/i.test(text)) {
    return "Cronometer rejected the configured email or password.";
  }
  return undefined;
}

function isLoginCooldownError(message: string) {
  return /login is paused|Too Many Attempts|rate-limiting login attempts/i.test(message);
}

function isProbeTimeoutError(message: string) {
  return /Timed out (running|opening)|Timeout .* exceeded|page\.goto: Timeout/i.test(message);
}

function isLoggedInText(text: string) {
  if (/\bWelcome Back\b|\bLog In\b|\bSign Up\b|Too Many Attempts|captcha|robot|verify|Science-backed nutrition tracking|Sign Up For Free/i.test(text)) return false;
  return (/\bDashboard\b/i.test(text) && /\b(Diary|Trends|Foods)\b/i.test(text))
    || /\bCustom Recipes\b/i.test(text) && /\b(CREATE RECIPE|IMPORT RECIPE|Sorted by|BACK TO RECIPES? LIST)\b/i.test(text)
    || /\bCustom Foods\b/i.test(text) && /\b(CREATE FOOD|Sorted by|BACK TO FOODS LIST)\b/i.test(text)
    || /\bEnergy Summary\b/i.test(text) && /\b(Nutrient Targets|Diary)\b/i.test(text);
}

function normalizeEmail(email?: string) {
  return email?.trim().toLowerCase();
}

function textHasEmail(text: string, expectedEmail: string) {
  return text.toLowerCase().includes(expectedEmail);
}

function extractEmails(text: string) {
  const matches = text.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi) ?? [];
  return Array.from(new Set(matches.map((email) => email.toLowerCase())));
}

function redactEmail(email?: string) {
  const normalized = normalizeEmail(email);
  if (!normalized) return undefined;
  const [local, domain = ""] = normalized.split("@");
  const localPrefix = local.slice(0, Math.min(2, local.length));
  const domainParts = domain.split(".");
  const domainName = domainParts[0] ?? "";
  const domainSuffix = domainParts.length > 1 ? `.${domainParts.at(-1)}` : "";
  return `${localPrefix}${local.length > 2 ? "***" : "*"}@${domainName.slice(0, 2)}***${domainSuffix}`;
}

function compactText(text: string, maxLength: number) {
  const normalized = text.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  return normalized.length > maxLength ? `${normalized.slice(0, maxLength)}...` : normalized;
}

async function firstVisibleLocator(page: Page, locators: ReturnType<Page["locator"]>[]) {
  for (const locator of locators) {
    if ((await locator.count().catch(() => 0)) === 0) continue;
    const candidate = locator.first();
    if (!(await candidate.isVisible().catch(() => false))) continue;
    return candidate;
  }
  return undefined;
}

async function waitForFirstVisibleLocator(page: Page, locators: ReturnType<Page["locator"]>[], timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const candidate = await firstVisibleLocator(page, locators);
    if (candidate) return candidate;
    await page.waitForTimeout(Math.min(500, Math.max(0, deadline - Date.now())));
  }
  return undefined;
}

function safeInput<T>(input: T): T {
  if (!input || typeof input !== "object") return input;
  const copy = { ...(input as Record<string, unknown>) };
  delete copy.password;
  delete copy.email;
  return copy as T;
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
