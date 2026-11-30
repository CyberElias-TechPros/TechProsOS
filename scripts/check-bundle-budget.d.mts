/** Types for the plain-JS budget gate, so the test can import it under strict TS. */
export const BUDGET_BYTES: number;
export function initialJsFiles(html: string): string[];
export interface MeasuredChunk { file: string; gzipBytes: number }
export interface BudgetResult {
  pass: boolean;
  totalBytes: number;
  budgetBytes: number;
  largest: MeasuredChunk[];
}
export function evaluateBudget(measured: MeasuredChunk[], budgetBytes?: number): BudgetResult;
