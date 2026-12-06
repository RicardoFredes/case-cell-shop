/** Produto como o ERP legado entrega: fonte de catálogo e preço. */
export type ErpProduct = {
  id: string;
  name: string;
  /** Tipo do produto, ex.: 'phone-case', 'screen-protector', 'charger'. */
  category: string;
  /**
   * Específicos da categoria, ex.: { deviceModel: 'iPhone 15', material: 'Silicone' }. Vender outro tipo
   * de produto muda só os dados, não o contrato.
   */
  attributes: Record<string, string>;
  /** Centavos inteiros: sem ponto flutuante em dinheiro. */
  priceCents: number;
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
