/** Amount in cents as Brazilian currency, e.g. 4990 → "R$ 49,90" (with a non-breaking space). */
export function formatBrl(cents: number): string {
  return (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}
