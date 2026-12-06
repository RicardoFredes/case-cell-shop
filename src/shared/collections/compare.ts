/**
 * Code-unit order, the same on every machine (unlike `localeCompare`): suitable where a total and stable
 * order matters, such as the lock order of rows.
 */
export function compareStrings(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}
