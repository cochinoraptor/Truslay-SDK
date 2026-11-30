/**
 * Cost Guard (Layer 13) — off-chain spend control for paid model calls.
 *
 * One question, answered before a token is billed:
 *
 *   Does this call fit in the agent's monthly budget, right now?
 *
 * If the answer is not a provable yes, the call does not happen. Nothing here
 * touches Sui, `sources/*.move` or `tests/*.move`: the audited Move package is
 * frozen and untouched, and this layer is entirely off-chain.
 *
 * Two ways in:
 *
 *   - `checkBudget(agentId, firewallUrl)` — fail-closed pre-flight against the
 *     Cost Guard gateway (one round trip, no local state).
 *   - `new CostGuard({ source })` — local-first: answers from a short-lived
 *     snapshot and denies when the snapshot cannot be refreshed.
 *
 * Fail-closed invariants:
 *   1. No budget row → deny (`unknown_agent`). Budgets are never implicit.
 *   2. Paused agent → deny (`paused`), regardless of remaining budget.
 *   3. Unpriced model → deny (`unknown_model`). A missing price is not $0.
 *   4. Gateway/ledger unreachable → deny (`storage_error`).
 *   5. Stale local snapshot → deny (`stale_snapshot`).
 *   6. Money is integer cents, rounded **up**, so rounding never grants spend.
 */

// ---------------------------------------------------------------------------
// Pricing — US cents per one million tokens
// ---------------------------------------------------------------------------

export interface ModelRate {
  readonly provider: string;
  readonly inputCentsPerMillionTokens: number;
  readonly outputCentsPerMillionTokens: number;
}

export interface TokenUsage {
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export class UnknownModelError extends Error {
  readonly model: string;

  constructor(model: string) {
    super(`no price is registered for model "${model}"`);
    this.name = "UnknownModelError";
    this.model = model;
  }
}

export class InvalidUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidUsageError";
  }
}

/** Illustrative list prices. Extend before launch; an unpriced model denies. */
export const MODEL_RATES: Readonly<Record<string, ModelRate>> = Object.freeze({
  "gpt-4o": { provider: "openai", inputCentsPerMillionTokens: 250, outputCentsPerMillionTokens: 1000 },
  "gpt-4o-mini": { provider: "openai", inputCentsPerMillionTokens: 15, outputCentsPerMillionTokens: 60 },
  "gpt-4.1": { provider: "openai", inputCentsPerMillionTokens: 200, outputCentsPerMillionTokens: 800 },
  "o3-mini": { provider: "openai", inputCentsPerMillionTokens: 110, outputCentsPerMillionTokens: 440 },
  "claude-3-5-sonnet": { provider: "anthropic", inputCentsPerMillionTokens: 300, outputCentsPerMillionTokens: 1500 },
  "claude-3-5-haiku": { provider: "anthropic", inputCentsPerMillionTokens: 80, outputCentsPerMillionTokens: 400 },
  "claude-sonnet-4": { provider: "anthropic", inputCentsPerMillionTokens: 300, outputCentsPerMillionTokens: 1500 },
});

export function findRate(model: string, rates: Readonly<Record<string, ModelRate>> = MODEL_RATES): ModelRate {
  const rate = rates[model];
  if (rate === undefined) throw new UnknownModelError(model);
  return rate;
}

function assertTokenCount(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new InvalidUsageError(`${field} must be a non-negative integer, received ${String(value)}`);
  }
}

/** Cost of one call, rounded **up** so rounding never grants free spend. */
export function estimateCostCents(
  usage: TokenUsage,
  rates: Readonly<Record<string, ModelRate>> = MODEL_RATES,
): number {
  const rate = findRate(usage.model, rates);
  assertTokenCount(usage.inputTokens, "inputTokens");
  assertTokenCount(usage.outputTokens, "outputTokens");

  const microCents =
    usage.inputTokens * rate.inputCentsPerMillionTokens +
    usage.outputTokens * rate.outputCentsPerMillionTokens;

  return Math.ceil(microCents / 1_000_000);
}

export function providerOf(model: string, rates: Readonly<Record<string, ModelRate>> = MODEL_RATES): string {
  return findRate(model, rates).provider;
}

// ---------------------------------------------------------------------------
// Budget rules — pure and deterministic
// ---------------------------------------------------------------------------

export const MIN_MONTH = 200_001;
export const MAX_MONTH = 999_912;

export type DenyReason =
  | "unknown_agent"
  | "paused"
  | "limit_exceeded"
  | "invalid_amount"
  | "unknown_model"
  | "storage_error"
  | "stale_snapshot";

export interface BudgetSnapshot {
  readonly agentId: string;
  readonly monthlyLimitCents: number;
  readonly currentSpendCents: number;
  readonly currentMonth: number;
  readonly isPaused: boolean;
  readonly updatedAt: Date;
}

export interface AllowDecision {
  readonly allowed: true;
  readonly agentId: string;
  readonly amountCents: number;
  readonly spendCents: number;
  readonly remainingCents: number;
  readonly month: number;
}

export interface DenyDecision {
  readonly allowed: false;
  readonly reason: DenyReason;
  readonly detail: string;
  readonly agentId: string | null;
  readonly amountCents: number | null;
}

export type BudgetDecision = AllowDecision | DenyDecision;

export function isValidMonth(month: number): boolean {
  return Number.isSafeInteger(month) && month >= MIN_MONTH && month <= MAX_MONTH;
}

/** `YYYYMM`, in UTC: budgets roll over at 00:00 UTC on the first of the month. */
export function monthKey(date: Date = new Date()): number {
  return date.getUTCFullYear() * 100 + (date.getUTCMonth() + 1);
}

export function isValidAmount(amountCents: number): boolean {
  return Number.isSafeInteger(amountCents) && amountCents >= 0;
}

/** Spend for `month`; a snapshot from another month has spent nothing yet. */
export function spendCentsFor(budget: BudgetSnapshot, month: number): number {
  return budget.currentMonth === month ? budget.currentSpendCents : 0;
}

export function remainingCentsFor(budget: BudgetSnapshot, month: number): number {
  return Math.max(0, budget.monthlyLimitCents - spendCentsFor(budget, month));
}

export function deny(
  reason: DenyReason,
  detail: string,
  agentId: string | null = null,
  amountCents: number | null = null,
): DenyDecision {
  return Object.freeze({ allowed: false, reason, detail, agentId, amountCents });
}

/**
 * Decide locally whether `amountCents` fits in the agent's remaining budget.
 * A missing budget, a paused agent, a non-positive limit or an unaffordable
 * amount are all denials — never a silent allow.
 */
export function evaluateBudget(
  budget: BudgetSnapshot | null,
  amountCents: number,
  month: number = monthKey(),
): BudgetDecision {
  if (!isValidMonth(month)) return deny("invalid_amount", `invalid billing month ${String(month)}`);
  if (!isValidAmount(amountCents)) {
    return deny("invalid_amount", `amount must be a non-negative integer, received ${String(amountCents)}`);
  }
  if (budget === null) {
    return deny("unknown_agent", "no budget is registered for this agent", null, amountCents);
  }
  if (budget.isPaused) {
    return deny("paused", "the agent is paused by the kill switch", budget.agentId, amountCents);
  }
  if (budget.monthlyLimitCents <= 0) {
    return deny("limit_exceeded", "the monthly limit is zero", budget.agentId, amountCents);
  }

  const spend = spendCentsFor(budget, month);
  const remaining = Math.max(0, budget.monthlyLimitCents - spend);

  if (amountCents > remaining) {
    return deny(
      "limit_exceeded",
      `needs ${amountCents} cents, ${remaining} of ${budget.monthlyLimitCents} remain`,
      budget.agentId,
      amountCents,
    );
  }

  return Object.freeze({
    allowed: true,
    agentId: budget.agentId,
    amountCents,
    spendCents: spend + amountCents,
    remainingCents: remaining - amountCents,
    month,
  });
}

// ---------------------------------------------------------------------------
// Error thrown at the call site
// ---------------------------------------------------------------------------

/**
 * Thrown instead of making a paid call. Catch it to stop the agent loop, and
 * never retry it as if it were a transient network error: every reason except
 * `storage_error` is final for the current budget state.
 */
export class TruslayBudgetExceededError extends Error {
  readonly reason: DenyReason;
  readonly agentId: string | null;
  readonly detail: string;

  constructor(reason: DenyReason, detail: string, agentId: string | null = null) {
    super(`Truslay Cost Guard denied the call (${reason}): ${detail}`);
    this.name = "TruslayBudgetExceededError";
    this.reason = reason;
    this.agentId = agentId;
    this.detail = detail;
  }
}

// ---------------------------------------------------------------------------
// Budget source + local-first guard
// ---------------------------------------------------------------------------

/** Where a budget snapshot comes from: the gateway, a cache, a test double. */
export interface BudgetSource {
  get(agentId: string): Promise<BudgetSnapshot | null>;
}

function environmentToken(): string {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  return env?.["TRUSLAY_COST_GUARD_TOKEN"]?.trim() ?? "";
}

function parseSnapshot(payload: unknown): BudgetSnapshot | null {
  if (payload === null || typeof payload !== "object") return null;
  const row = payload as Record<string, unknown>;
  const agentId = row["agentId"];
  const limit = row["monthlyLimitCents"];
  const spend = row["currentSpendCents"];
  const month = row["currentMonth"];
  const paused = row["isPaused"];
  const updatedAt = row["updatedAt"];

  if (typeof agentId !== "string" || agentId.trim() === "") return null;
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 0) return null;
  if (typeof spend !== "number" || !Number.isSafeInteger(spend) || spend < 0) return null;
  if (typeof month !== "number" || !isValidMonth(month)) return null;
  if (typeof paused !== "boolean") return null;

  const updated = typeof updatedAt === "string" || updatedAt instanceof Date ? new Date(updatedAt) : new Date();
  if (Number.isNaN(updated.getTime())) return null;

  return Object.freeze({
    agentId: agentId.trim(),
    monthlyLimitCents: limit,
    currentSpendCents: spend,
    currentMonth: month,
    isPaused: paused,
    updatedAt: updated,
  });
}

export interface CostGuardHttpOptions {
  /** Bearer token for the gateway. Defaults to `TRUSLAY_COST_GUARD_TOKEN`. */
  readonly token?: string;
  /** Hard timeout for the pre-flight, in ms. Default 2 000. */
  readonly timeoutMs?: number;
  /** Alternative fetch (tests, proxies). Defaults to the global `fetch`. */
  readonly fetchImpl?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 2_000;

/**
 * Read one budget row from the gateway.
 *
 * Returns `null` only for a real 404. Every other failure — timeout, 401, 5xx,
 * malformed body — throws, so a caller cannot mistake an unreachable ledger for
 * an affordable call.
 */
export async function fetchBudget(
  agentId: string,
  firewallUrl: string,
  options: CostGuardHttpOptions = {},
): Promise<BudgetSnapshot | null> {
  const base = firewallUrl.replace(/\/+$/, "");
  if (base === "") {
    throw new TruslayBudgetExceededError("storage_error", "the Cost Guard URL is empty", agentId);
  }

  const doFetch = options.fetchImpl ?? fetch;
  const token = (options.token ?? environmentToken()).trim();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer: ReturnType<typeof setTimeout> = setTimeout(() => controller.abort(), timeoutMs);

  let res: Response;
  try {
    res = await doFetch(`${base}/v1/budgets/${encodeURIComponent(agentId)}`, {
      method: "GET",
      headers: token === "" ? { accept: "application/json" } : { accept: "application/json", authorization: `Bearer ${token}` },
      signal: controller.signal,
      cache: "no-store",
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : "the gateway did not answer";
    throw new TruslayBudgetExceededError("storage_error", `the Cost Guard gateway is unreachable (${detail})`, agentId);
  } finally {
    clearTimeout(timer);
  }

  if (res.status === 404) return null;

  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string; detail?: string; reason?: string } | null;
    const detail = body?.detail ?? body?.error ?? body?.reason ?? `HTTP ${res.status}`;
    throw new TruslayBudgetExceededError("storage_error", `the budget could not be read (${detail})`, agentId);
  }

  const payload: unknown = await res.json().catch(() => null);
  const snapshot = parseSnapshot(payload);
  if (snapshot === null) {
    throw new TruslayBudgetExceededError("storage_error", "the gateway returned an unreadable budget", agentId);
  }
  return snapshot;
}

/**
 * Fail-closed pre-flight for a paid call.
 *
 * ```ts
 * import { checkBudget, TruslayBudgetExceededError } from "truslay-sdk";
 *
 * try {
 *   await checkBudget(agentId, firewallUrl);
 * } catch (error) {
 *   if (error instanceof TruslayBudgetExceededError) return { blocked: error.reason };
 *   throw error;
 * }
 * ```
 *
 * Pass `estimatedCents` when the price is known, so the remaining budget is
 * checked against this call instead of against zero.
 */
export async function checkBudget(
  agentId: string,
  firewallUrl: string,
  options: CostGuardHttpOptions & { readonly estimatedCents?: number; readonly now?: () => Date } = {},
): Promise<BudgetSnapshot> {
  const trimmed = typeof agentId === "string" ? agentId.trim() : "";
  if (trimmed === "") throw new TruslayBudgetExceededError("unknown_agent", "agentId is empty", null);

  const snapshot = await fetchBudget(trimmed, firewallUrl, options);
  if (snapshot === null) {
    throw new TruslayBudgetExceededError("unknown_agent", "no budget is registered for this agent", trimmed);
  }

  const now = options.now ?? (() => new Date());
  const decision = evaluateBudget(snapshot, options.estimatedCents ?? 0, monthKey(now()));
  if (!decision.allowed) {
    throw new TruslayBudgetExceededError(decision.reason, decision.detail, decision.agentId ?? trimmed);
  }
  return snapshot;
}

export interface CostGuardOptions {
  readonly source: BudgetSource;
  /** Clock injection keeps month-rollover tests deterministic. */
  readonly now?: () => Date;
  /** How long a cached snapshot may be trusted, in ms. Default 30 s. */
  readonly snapshotTtlMs?: number;
}

interface CachedSnapshot {
  readonly budget: BudgetSnapshot;
  readonly fetchedAt: number;
}

export interface AuthorizeResult {
  readonly decision: BudgetDecision;
  readonly costCents: number | null;
}

/**
 * Local-first half of Layer 13.
 *
 * The agent asks the guard before paying for a model call. The guard answers
 * from a short-lived snapshot, so the common case costs no network hop; when
 * the snapshot cannot be refreshed it denies instead of allowing spend it
 * cannot account for. It does **not** move money — the gateway's atomic
 * `reserve` is still the source of truth, and a call the guard allowed can
 * still be denied there.
 */
export class CostGuard {
  readonly #source: BudgetSource;
  readonly #now: () => Date;
  readonly #ttlMs: number;
  readonly #cache = new Map<string, CachedSnapshot>();

  constructor(options: CostGuardOptions) {
    this.#source = options.source;
    this.#now = options.now ?? (() => new Date());
    this.#ttlMs = options.snapshotTtlMs ?? 30_000;
  }

  /** Drop a cached snapshot after a local pause or a known spend. */
  invalidate(agentId: string): void {
    this.#cache.delete(agentId);
  }

  async #snapshot(agentId: string): Promise<{ budget: BudgetSnapshot | null; stale: boolean }> {
    const cached = this.#cache.get(agentId);
    const age = cached === undefined ? Number.POSITIVE_INFINITY : this.#now().getTime() - cached.fetchedAt;
    if (cached !== undefined && age <= this.#ttlMs) return { budget: cached.budget, stale: false };

    try {
      const budget = await this.#source.get(agentId);
      if (budget === null) {
        this.#cache.delete(agentId);
        return { budget: null, stale: false };
      }
      this.#cache.set(agentId, { budget, fetchedAt: this.#now().getTime() });
      return { budget, stale: false };
    } catch {
      // Cannot refresh. A snapshot past its TTL is not a licence to spend.
      return { budget: null, stale: cached !== undefined };
    }
  }

  async check(agentId: string, amountCents: number): Promise<BudgetDecision> {
    const month = monthKey(this.#now());
    const { budget, stale } = await this.#snapshot(agentId);

    if (stale) {
      return deny(
        "stale_snapshot",
        `the budget snapshot is older than ${this.#ttlMs} ms and cannot be refreshed`,
        agentId,
        amountCents,
      );
    }
    if (budget === null) {
      return deny("storage_error", "the budget could not be read", agentId, amountCents);
    }
    return evaluateBudget(budget, amountCents, month);
  }

  /** Estimate the call's cost first; an unpriced model is a denial, not a zero. */
  async authorize(agentId: string, usage: TokenUsage): Promise<AuthorizeResult> {
    let costCents: number;
    try {
      costCents = estimateCostCents(usage);
    } catch {
      return {
        decision: deny("unknown_model", `no price is registered for model "${usage.model}"`, agentId, null),
        costCents: null,
      };
    }
    return { decision: await this.check(agentId, costCents), costCents };
  }

  async remainingCents(agentId: string): Promise<number | null> {
    const { budget } = await this.#snapshot(agentId);
    return budget === null ? null : remainingCentsFor(budget, monthKey(this.#now()));
  }
}
