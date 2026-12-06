/** Ids with no stock row are left out of the map. */
export interface StockReader {
  findAvailability(productIds: string[]): Promise<Map<string, number>>;
}
