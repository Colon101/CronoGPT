import type { Page, Request, Response, Route } from "playwright-core";

/**
 * Cronometer's own web app reads one diary day with `getDayInfo` and commits a
 * food with `updateDiary`. Both name the exact calendar date and account, so
 * observing them is stronger evidence than a date label, and far cheaper than
 * reloading the whole app document. These parsers are deliberately strict: an
 * unrecognized shape returns undefined and callers use the reload-based path.
 */
export const DIARY_MEAL_CODES = ["Breakfast", "Lunch", "Dinner", "Snacks", "Supplements"] as const;

export interface ServerServing {
  id: string;
  meal: string;
  grams: number;
  foodId: number;
  measureId: number;
}

export interface ServerDay {
  date: string;
  userId: string;
  servings: ServerServing[];
}

export interface AddServingRequest extends Omit<ServerServing, "id"> {
  date: string;
  userId: string;
}

export interface ExpectedAdd {
  date: string;
  meal: string;
  userId: string;
  /** Present only when the caller asked for grams, the unit Cronometer stores. */
  grams?: number;
}

const DAY_TYPE = "com.cronometer.shared.entries.models.Day/";
const SERVING_TYPE = "com.cronometer.shared.entries.models.Serving/";
const ADD_CHANGE_TYPE = "com.cronometer.shared.entries.changes.AddEntryChange/";
const SINGLETON_LIST_TYPE = "java.util.Collections$SingletonList/";

export function rpcMethod(postData: string | null | undefined): string | undefined {
  return decodeRequest(postData)?.strings[3];
}

function decodeRequest(postData: string | null | undefined) {
  const parts = (postData ?? "").split("|");
  const count = Number(parts[2]);
  if (parts[0] !== "7" || !Number.isInteger(count) || count < 4 || parts.length < 3 + count) return undefined;
  return { strings: parts.slice(3, 3 + count), payload: parts.slice(3 + count, -1) };
}

function isoDate(day: unknown, month: unknown, year: unknown): string | undefined {
  const [d, m, y] = [Number(day), Number(month), Number(year)];
  if (![d, m, y].every(Number.isInteger) || d < 1 || d > 31 || m < 1 || m > 12 || y < 2000 || y > 2200) return undefined;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function mealFromOrder(order: number): string | undefined {
  return Number.isInteger(order) ? DIARY_MEAL_CODES[(order >> 16) - 1] : undefined;
}

export function parseDayInfoRequest(postData: string | null | undefined): { date: string; userId: string } | undefined {
  const request = decodeRequest(postData);
  if (!request || request.strings[3] !== "getDayInfo") return undefined;
  const { strings, payload } = request;
  const [dayType, day, month, year, userId] = payload.slice(-5);
  const date = isoDate(day, month, year);
  if (!strings[Number(dayType) - 1]?.startsWith(DAY_TYPE) || !date || !/^\d+$/.test(userId ?? "")) return undefined;
  return { date, userId };
}

export function parseDayInfoResponse(body: string, request: { date: string; userId: string }): ServerDay | undefined {
  if (!body.startsWith("//OK[")) return undefined;
  let stream: unknown[];
  try {
    stream = JSON.parse(body.slice(4)) as unknown[];
  } catch {
    return undefined;
  }
  const strings = stream.at(-3);
  if (stream.at(-1) !== 7 || !Array.isArray(strings)) return undefined;
  if (!strings.some((value) => typeof value === "string" && value.startsWith("com.cronometer.shared.entries.models.DayInfo/"))) return undefined;
  const typeIndex = (prefix: string) => strings.findIndex((value) => typeof value === "string" && value.startsWith(prefix)) + 1;
  const dayType = typeIndex(DAY_TYPE);
  const servingType = typeIndex(SERVING_TYPE);
  if (!dayType) return undefined;
  const servings: ServerServing[] = [];
  if (servingType) {
    // GWT serializes responses back to front.
    const fields = stream.slice(0, -3).reverse();
    for (let index = 0; index < fields.length - 1; index += 1) {
      if (fields[index] !== servingType || fields[index + 1] !== dayType) continue;
      const [, , day, month, year, , , , order, , , grams, foodId, id, measureId] = fields.slice(index, index + 15);
      const date = isoDate(day, month, year);
      if (!date) continue; // Two small integers that merely resemble type markers.
      const meal = mealFromOrder(Number(order));
      if (date !== request.date || !meal || typeof grams !== "number" || typeof foodId !== "number"
        || typeof measureId !== "number" || typeof id !== "string" || !id) return undefined;
      servings.push({ id, meal, grams, foodId, measureId });
    }
    if (servings.length === 0) return undefined;
  }
  if (new Set(servings.map((serving) => serving.id)).size !== servings.length) return undefined;
  return { ...request, servings };
}

export function parseAddServingRequest(postData: string | null | undefined): AddServingRequest | undefined {
  const request = decodeRequest(postData);
  if (!request || request.strings[3] !== "updateDiary") return undefined;
  const { strings, payload } = request;
  const typeAt = (index: number) => strings[Number(payload[index]) - 1] ?? "";
  // [service, method, nonce headers..., userId, SingletonList, AddEntryChange, 1, 1, Serving, Day, d, m, y, ...]
  const list = payload.findIndex((_, index) => typeAt(index).startsWith(SINGLETON_LIST_TYPE) && typeAt(index + 1).startsWith(ADD_CHANGE_TYPE));
  if (list < 1) return undefined;
  const serving = list + 4;
  if (!typeAt(serving).startsWith(SERVING_TYPE) || !typeAt(serving + 1).startsWith(DAY_TYPE)) return undefined;
  const fields = payload.slice(serving);
  if (fields.length !== 16) return undefined;
  const date = isoDate(fields[2], fields[3], fields[4]);
  const meal = mealFromOrder(Number(fields[8]));
  const grams = Number(fields[11]);
  const foodId = Number(fields[12]);
  const measureId = Number(fields[14]);
  const userId = payload[list - 1];
  if (!date || !meal || !/^\d+$/.test(userId) || !Number.isFinite(grams) || !Number.isInteger(foodId) || !Number.isInteger(measureId)) return undefined;
  return { date, meal, userId, grams, foodId, measureId };
}

const sameGrams = (left: number, right: number) => Math.abs(left - right) <= Math.max(0.001, Math.abs(right) * 1e-5);

/** Differences that prove the outgoing write is not the requested one. */
export function addServingMismatch(actual: AddServingRequest, expected: ExpectedAdd): string | undefined {
  if (actual.date !== expected.date) return `date ${actual.date} instead of ${expected.date}`;
  if (actual.userId !== expected.userId) return "a different Cronometer account";
  if (actual.meal !== expected.meal) return `meal ${actual.meal} instead of ${expected.meal}`;
  if (expected.grams !== undefined && !sameGrams(actual.grams, expected.grams)) return `${actual.grams} g instead of ${expected.grams} g`;
  return undefined;
}

/** True only when the day gained exactly the committed serving and lost nothing. */
export function dayGainedExactly(before: ServerDay, after: ServerDay, added: AddServingRequest): boolean {
  if (before.date !== added.date || after.date !== added.date) return false;
  if (before.userId !== added.userId || after.userId !== added.userId) return false;
  const beforeIds = new Set(before.servings.map((serving) => serving.id));
  const afterIds = new Set(after.servings.map((serving) => serving.id));
  const created = after.servings.filter((serving) => !beforeIds.has(serving.id));
  return created.length === 1
    && [...beforeIds].every((id) => afterIds.has(id))
    && created[0].foodId === added.foodId
    && created[0].measureId === added.measureId
    && created[0].meal === added.meal
    && sameGrams(created[0].grams, added.grams);
}

/** Resolves with the next day Cronometer reads, or undefined if it is not this date. */
export function observeServerDay(page: Page, date: string, timeoutMs: number): Promise<ServerDay | undefined> {
  return new Promise((resolve) => {
    let wanted: Request | undefined;
    const finish = (day: ServerDay | undefined) => {
      clearTimeout(timer);
      page.off("request", onRequest);
      page.off("response", onResponse);
      resolve(day);
    };
    const onRequest = (request: Request) => {
      const asked = wanted ? undefined : parseDayInfoRequest(request.postData());
      if (asked?.date === date) wanted = request;
      // A page left open past midnight steps from the wrong day. Say so at once.
      else if (asked) finish(undefined);
    };
    const onResponse = (response: Response) => {
      if (response.request() !== wanted) return;
      const request = parseDayInfoRequest(wanted.postData())!;
      response.text().then((body) => finish(parseDayInfoResponse(body, request)), () => finish(undefined));
    };
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    page.on("request", onRequest);
    page.on("response", onResponse);
  });
}

export interface CommitWatch {
  /** Parsed outgoing write, once one was seen and understood. */
  added(): AddServingRequest | undefined;
  /** Set when a write was stopped before it left the browser. */
  blocked(): string | undefined;
  /** True once Cronometer acknowledged exactly one write. */
  acknowledged(timeoutMs: number): Promise<boolean>;
  stop(): Promise<void>;
}

/** Inspect the real write as it leaves; stop it if it is provably the wrong one. */
export async function watchCommit(page: Page, expected: ExpectedAdd): Promise<CommitWatch> {
  let added: AddServingRequest | undefined;
  let blocked: string | undefined;
  let writes = 0;
  let settle: (ok: boolean) => void = () => undefined;
  const outcome = new Promise<boolean>((resolve) => { settle = resolve; });
  const handler = async (route: Route) => {
    const request = route.request();
    if (rpcMethod(request.postData()) !== "updateDiary") return route.fallback();
    writes += 1;
    const parsed = parseAddServingRequest(request.postData());
    const mismatch = blocked ?? (parsed && addServingMismatch(parsed, expected));
    if (mismatch) {
      blocked = mismatch;
      settle(false);
      return route.abort();
    }
    added = writes === 1 ? parsed : undefined;
    return route.fallback();
  };
  const onResponse = (response: Response) => {
    if (rpcMethod(response.request().postData()) !== "updateDiary") return;
    response.text().then((body) => settle(response.ok() && body.startsWith("//OK")), () => settle(false));
  };
  const onFailed = (request: Request) => {
    if (rpcMethod(request.postData()) === "updateDiary") settle(false);
  };
  await page.route("**/cronometer/app", handler);
  page.on("response", onResponse);
  page.on("requestfailed", onFailed);
  return {
    added: () => (writes === 1 ? added : undefined),
    blocked: () => blocked,
    acknowledged: async (timeoutMs) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); });
      const ok = await Promise.race([outcome, timeout]);
      clearTimeout(timer);
      return ok && writes === 1;
    },
    stop: async () => {
      page.off("response", onResponse);
      page.off("requestfailed", onFailed);
      // A blocked page keeps refusing writes until its session is retired.
      if (!blocked) await page.unroute("**/cronometer/app", handler).catch(() => undefined);
    },
  };
}
