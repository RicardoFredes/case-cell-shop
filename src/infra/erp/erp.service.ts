/** Imagem do produto, hospedada fora da loja (o ERP só guarda a URL). */
export type ErpProductImage = {
  /** URL absoluta https. */
  url: string;
  /** Texto alternativo (acessibilidade), em português. */
  alt: string;
};

/** Produto como o ERP legado entrega: fonte de catálogo e preço. */
export type ErpProduct = {
  /** Chave técnica estável: o estoque da loja a espelha. */
  id: string;
  /** Código comercial do ERP, ex.: 'CCS-IP15-SIL'. */
  sku: string;
  name: string;
  description: string;
  brand: string;
  /** Tipo do produto, ex.: 'phone-case', 'screen-protector', 'charger'. */
  category: string;
  /**
   * Específicos da categoria, ex.: { deviceModel: 'iPhone 15', material: 'Silicone' }. Vender outro tipo
   * de produto muda só os dados, não o contrato.
   */
  attributes: Record<string, string>;
  /** Ordenadas: a primeira é a principal. Pode vir vazia. */
  images: ErpProductImage[];
  /** Preço de venda em centavos inteiros (sem ponto flutuante em dinheiro): o único que o checkout cobra. */
  priceCents: number;
  /** Preço "de" (promoção), em centavos; `null` quando não há promoção. */
  compareAtPriceCents: number | null;
  /** ISO 8601. */
  updatedAt: string;
};

export type ErpCallOptions = {
  /** Cancela a chamada (ex.: timeout de quem chama). */
  signal?: AbortSignal;
};

/**
 * Contrato do ERP. Casos de uso dependem só deste tipo; o composition root decide qual implementação
 * injetar (hoje o `FakeErpService`). Operações novas (faturamento) entram no passo que as usa.
 */
export interface ErpService {
  listProducts(
    page: { page: number; limit: number },
    options?: ErpCallOptions,
  ): Promise<{ items: ErpProduct[]; totalItems: number }>;

  /** Devolve só os encontrados, na ordem pedida; quem chama decide o que fazer com o que faltou. */
  getProductsByIds(ids: string[], options?: ErpCallOptions): Promise<ErpProduct[]>;
}
