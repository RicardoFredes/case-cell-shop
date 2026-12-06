// API pública do módulo inventory, dono do estoque da loja. O schema é público porque o checkout reserva
// estoque na mesma transação do pedido (passo 09, exceção documentada no prompt 06).
export { productStock } from './database/stock.schema.js';
export { buildStockSeed, type StockSeedEntry, seedStock } from './database/stock.seed.js';
export { DrizzleStockRepository, type StockReader } from './repositories/stock.repository.js';
