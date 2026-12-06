import type { ErpProduct, ErpProductImage } from './erp.service.js';

const DEVICES = [
  { slug: 'iphone-15', code: 'IP15', model: 'iPhone 15', extraCents: 1000 },
  { slug: 'iphone-15-pro', code: 'IP15P', model: 'iPhone 15 Pro', extraCents: 2000 },
  { slug: 'iphone-14', code: 'IP14', model: 'iPhone 14', extraCents: 0 },
  { slug: 'galaxy-s24', code: 'S24', model: 'Galaxy S24', extraCents: 1000 },
  { slug: 'galaxy-a54', code: 'A54', model: 'Galaxy A54', extraCents: 0 },
  { slug: 'moto-g84', code: 'G84', model: 'Moto G84', extraCents: 0 },
] as const;

const STYLES = [
  {
    slug: 'silicone',
    code: 'SIL',
    name: 'Capinha de Silicone',
    brand: 'CaseCell',
    material: 'Silicone',
    color: 'Azul',
    baseCents: 4990,
    description: 'Silicone macio com toque aveludado e interior em microfibra que protege contra riscos.',
  },
  {
    slug: 'transparente',
    code: 'TRA',
    name: 'Capinha Transparente',
    brand: 'CaseCell',
    material: 'TPU',
    color: 'Transparente',
    baseCents: 3990,
    description: 'TPU flexível e transparente que mostra a cor original do aparelho.',
  },
  {
    slug: 'antichoque',
    code: 'ANT',
    name: 'Capinha Antichoque',
    brand: 'ShieldPro',
    material: 'Policarbonato',
    color: 'Preto',
    baseCents: 6990,
    description: 'Policarbonato com cantos reforçados que absorvem impactos de quedas.',
  },
  {
    slug: 'couro',
    code: 'COU',
    name: 'Capinha de Couro',
    brand: 'Urbano Couros',
    material: 'Couro',
    color: 'Marrom',
    baseCents: 8990,
    description: 'Couro legítimo com costura aparente e acabamento fosco.',
  },
  {
    slug: 'carteira',
    code: 'CAR',
    name: 'Capinha Carteira',
    brand: 'Urbano Couros',
    material: 'Couro sintético',
    color: 'Preto',
    baseCents: 7990,
    description: 'Couro sintético com tampa magnética e espaço para três cartões.',
  },
] as const;

const IMAGE_VIEWS = ['vista frontal', 'vista traseira', 'detalhe da lateral'] as const;

/** Domain reserved for examples (RFC 2606): no URL points to a real server. */
const IMAGE_BASE_URL = 'https://images.casecellshop.example/products';

/** Product with no photo: a storefront edge case (the frontend picks the placeholder). */
const WITHOUT_IMAGES_ID = 'case-galaxy-a54-couro';

const SEED_UPDATED_AT = '2026-12-01T00:00:00.000Z';

/** Most get 3 images, some get 1 and one gets none. */
function buildImages(id: string, name: string, index: number): ErpProductImage[] {
  if (id === WITHOUT_IMAGES_ID) return [];
  const count = index % 7 === 5 ? 1 : IMAGE_VIEWS.length;
  return IMAGE_VIEWS.slice(0, count).map((view, position) => ({
    url: `${IMAGE_BASE_URL}/${id}/${position + 1}.webp`,
    alt: `${name}, ${view}`,
  }));
}

/**
 * 30 cases (`category: 'phone-case'`, 6 devices x 5 styles). Ids must stay stable: the store stock mirrors
 * them. Some products are on sale (`compareAtPriceCents`).
 */
export const CATALOG_SEED: readonly ErpProduct[] = DEVICES.flatMap((device) =>
  STYLES.map((style) => ({ device, style })),
).map(({ device, style }, index) => {
  const id = `case-${device.slug}-${style.slug}`;
  const name = `${style.name} ${device.model}`;
  const priceCents = style.baseCents + device.extraCents;
  return {
    id,
    sku: `CCS-${device.code}-${style.code}`,
    name,
    description: `${style.description} Compatível com ${device.model}.`,
    brand: style.brand,
    category: 'phone-case',
    attributes: { deviceModel: device.model, material: style.material, color: style.color },
    images: buildImages(id, name, index),
    priceCents,
    compareAtPriceCents: index % 4 === 1 ? priceCents + 2000 : null,
    updatedAt: SEED_UPDATED_AT,
  };
});
