import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import test from "node:test";
import {
  CostGuard,
  TruslayBudgetExceededError,
  checkBudget,
  estimateCostCents,
  evaluateBudget,
  monthKey,
  type BudgetSnapshot,
  type BudgetSource,
} from "./cost-guard.ts";

const AGENT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const MONTH = 202_611;

function snapshot(overrides: Partial<BudgetSnapshot> = {}): BudgetSnapshot {
  return Object.freeze({
    agentId: AGENT,
    monthlyLimitCents: 1_000,
    currentSpendCents: 0,
    currentMonth: MONTH,
    isPaused: false,
    updatedAt: new Date("2026-11-10T00:00:00Z"),
    ...overrides,
  });
}

class FlakySource implements BudgetSource {
  calls = 0;
  failing = false;
  #budget: BudgetSnapshot;

  constructor(budget: BudgetSnapshot) {
    this.#budget = budget;
  }

  set(budget: BudgetSnapshot): void {
    this.#budget = budget;
  }

  async get(): Promise<BudgetSnapshot | null> {
    this.calls += 1;
    if (this.failing) throw new Error("database unreachable");
    return this.#budget;
  }
}

async function withServer(
  handler: (url: string) => { status: number; body: unknown },
  run: (base: string) => Promise<void>,
): Promise<void> {
  const server: Server = createServer((req, res) => {
    const { status, body } = handler(req.url ?? "");
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("server did not bind");
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("prices a call in integer cents, rounding up", () => {
  assert.equal(estimateCostCents({ model: "gpt-4o", inputTokens: 1_000_000, outputTokens: 0 }), 250);
  assert.equal(estimateCostCents({ model: "gpt-4o", inputTokens: 1, outputTokens: 0 }), 1);
  assert.throws(() => estimateCostCents({ model: "not-a-model", inputTokens: 1, outputTokens: 0 }), /no price is registered/);
});

test("a paused agent or a spent budget is denied, and a new month resets", () => {
  const paused = evaluateBudget(snapshot({ isPaused: true }), 10, MONTH);
  assert.equal(paused.allowed, false);
  if (!paused.allowed) assert.equal(paused.reason, "paused");

  const exhausted = evaluateBudget(snapshot({ currentSpendCents: 1_000 }), 1, MONTH);
  assert.equal(exhausted.allowed, false);
  if (!exhausted.allowed) assert.equal(exhausted.reason, "limit_exceeded");

  const rolled = evaluateBudget(snapshot({ currentSpendCents: 1_000, currentMonth: 202_610 }), 500, MONTH);
  assert.equal(rolled.allowed, true);
});

test("monthKey is UTC YYYYMM", () => {
  assert.equal(monthKey(new Date("2026-01-01T00:00:00Z")), 202_601);
  assert.equal(monthKey(new Date("2026-12-31T23:59:59Z")), 202_612);
});

test("the guard answers from its cached snapshot", async () => {
  const source = new FlakySource(snapshot());
  const guard = new CostGuard({ source, now: () => new Date("2026-11-10T00:00:00Z") });

  assert.equal((await guard.check(AGENT, 400)).allowed, true);
  source.set(snapshot({ currentSpendCents: 900 }));
  assert.equal((await guard.check(AGENT, 400)).allowed, true, "reads the cache, not the ledger");
  assert.equal(source.calls, 1);
});

test("an expired snapshot that cannot be refreshed is denied", async () => {
  const source = new FlakySource(snapshot());
  let now = new Date("2026-11-10T00:00:00Z");
  const guard = new CostGuard({ source, now: () => now, snapshotTtlMs: 1_000 });

  assert.equal((await guard.check(AGENT, 10)).allowed, true);
  source.failing = true;
  now = new Date("2026-11-10T00:10:00Z");

  const decision = await guard.check(AGENT, 10);
  assert.equal(decision.allowed, false);
  if (!decision.allowed) assert.equal(decision.reason, "stale_snapshot");
});

test("an unreadable budget with no snapshot is a storage error, not an allow", async () => {
  const source = new FlakySource(snapshot());
  source.failing = true;
  const guard = new CostGuard({ source, now: () => new Date("2026-11-10T00:00:00Z") });

  const decision = await guard.check(AGENT, 10);
  assert.equal(decision.allowed, false);
  if (!decision.allowed) assert.equal(decision.reason, "storage_error");
});

test("authorize prices first and denies unlisted models", async () => {
  const guard = new CostGuard({ source: new FlakySource(snapshot()), now: () => new Date("2026-11-10T00:00:00Z") });

  const priced = await guard.authorize(AGENT, { model: "gpt-4o", inputTokens: 1_000_000, outputTokens: 0 });
  assert.equal(priced.decision.allowed, true);
  assert.equal(priced.costCents, 250);

  const unpriced = await guard.authorize(AGENT, { model: "not-a-model", inputTokens: 1, outputTokens: 1 });
  assert.equal(unpriced.decision.allowed, false);
  assert.equal(unpriced.costCents, null);
});

test("checkBudget allows a budget with room and denies one that is spent", async () => {
  await withServer(
    (url) => {
      const spent = url.includes("spent") ? 1_000 : 0;
      return { status: 200, body: snapshot({ currentSpendCents: spent }) };
    },
    async (base) => {
      const ok = await checkBudget(AGENT, base, { token: "t" });
      assert.equal(ok.agentId, AGENT);

      await assert.rejects(
        () => checkBudget(AGENT, `${base}/spent`, { token: "t", estimatedCents: 5 }),
        (error: unknown) => error instanceof TruslayBudgetExceededError && error.reason === "limit_exceeded",
      );
    },
  );
});

test("checkBudget fails closed on 404, 401, 5xx and a refused connection", async () => {
  const reasons: string[] = [];
  await withServer(
    (url) => {
      if (url.includes("missing")) return { status: 404, body: { error: "not found" } };
      if (url.includes("unauth")) return { status: 401, body: { error: "unauthorized" } };
      return { status: 503, body: { error: "ledger down" } };
    },
    async (base) => {
      for (const path of ["/missing", "/unauth", "/broken"]) {
        await assert.rejects(
          () => checkBudget(AGENT, `${base}${path}`, { token: "t", timeoutMs: 500 }),
          (error: unknown) => {
            assert.ok(error instanceof TruslayBudgetExceededError);
            reasons.push(error.reason);
            return true;
          },
        );
      }
    },
  );
  assert.deepEqual(reasons, ["unknown_agent", "storage_error", "storage_error"]);

  await assert.rejects(
    () => checkBudget(AGENT, "http://127.0.0.1:9", { token: "t", timeoutMs: 300 }),
    (error: unknown) => error instanceof TruslayBudgetExceededError && error.reason === "storage_error",
  );
});
