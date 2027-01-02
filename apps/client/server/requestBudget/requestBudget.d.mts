export function getRemainingRequestTimeMs(): number | undefined;
export function withRequestBudget<T>(context: unknown, callback: () => T | Promise<T>): Promise<T>;
