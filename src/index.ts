/**
 * Truslay SDK — core entry point.
 *
 * Cost Guard (Layer 13) is the off-chain half of a Truslay decision: it runs
 * before a paid model call, next to the firewall's policy evaluation, and
 * throws instead of letting an agent exceed its monthly LLM budget.
 *
 * Integration in an evaluation flow:
 *
 * ```ts
 * import { checkBudget, TruslayBudgetExceededError } from "truslay-sdk";
 *
 * async function evaluateAction(agentId: string, firewallUrl: string) {
 *   try {
 *     await checkBudget(agentId, firewallUrl);
 *   } catch (error) {
 *     if (error instanceof TruslayBudgetExceededError) {
 *       return { verdict: "block", layer: "cost-guard", reason: error.reason };
 *     }
 *     throw error;
 *   }
 *   // …continue with the firewall's policy evaluation.
 * }
 * ```
 */

export * from "./cost-guard.ts";
