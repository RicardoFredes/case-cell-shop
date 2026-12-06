// Reexporta os schemas Drizzle dos módulos. Lido pelo drizzle-kit para gerar migrations e pelo client
// para queries tipadas.
export * from '../../modules/inventory/database/stock.schema.js';
export * from '../../modules/orders/database/orders.schema.js';
