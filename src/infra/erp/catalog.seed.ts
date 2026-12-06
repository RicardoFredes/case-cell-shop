import type { ErpProduct } from './erp.service.js';

const DEVICES = [
  { slug: 'iphone-15', model: 'iPhone 15', extraCents: 1000 },
  { slug: 'iphone-15-pro', model: 'iPhone 15 Pro', extraCents: 2000 },
  { slug: 'iphone-14', model: 'iPhone 14', extraCents: 0 },
  { slug: 'galaxy-s24', model: 'Galaxy S24', extraCents: 1000 },
  { slug: 'galaxy-a54', model: 'Galaxy A54', extraCents: 0 },
  { slug: 'moto-g84', model: 'Moto G84', extraCents: 0 },
] as const;

const STYLES = [
  { slug: 'silicone', name: 'Capinha de Silicone', material: 'Silicone', baseCents: 4990 },
  { slug: 'transparente', name: 'Capinha Transparente', material: 'TPU', baseCents: 3990 },
  { slug: 'antichoque', name: 'Capinha Antichoque', material: 'Policarbonato', baseCents: 6990 },
  { slug: 'couro', name: 'Capinha de Couro', material: 'Couro', baseCents: 8990 },
  { slug: 'carteira', name: 'Capinha Carteira', material: 'Couro sintético', baseCents: 7990 },
] as const;

const SEED_UPDATED_AT = '2026-12-01T00:00:00.000Z';

/**
 * Catálogo inicial do ERP fake: 30 capinhas (`category: 'phone-case'`) (6 aparelhos x 5 estilos) com ids estáveis, que o estoque
 * da loja espelha.
 */
export const CATALOG_SEED: readonly ErpProduct[] = DEVICES.flatMap((device) =>
  STYLES.map((style) => ({
    id: `case-${device.slug}-${style.slug}`,
    name: `${style.name} ${device.model}`,
    category: 'phone-case',
    attributes: { deviceModel: device.model, material: style.material },
    priceCents: style.baseCents + device.extraCents,
    updatedAt: SEED_UPDATED_AT,
  })),
);
