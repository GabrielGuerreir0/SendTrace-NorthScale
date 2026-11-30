-- ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
--  149 · Produto do pedido vindo da fulfillment (30/11/2026, pedido da Késsia)
--
--  Pedido da FullStack/JetPack que o SendTrace não ligou a nenhuma venda não tem produto (nem em `disparos_pos_venda`), então o e-mail padrão saía com
--  "your order" no lugar de {produto}. A própria fulfillment informa o item do pedido (SKU → nome): o script de busca grava o nome aqui e o Monitoramento usa
--  como ÚLTIMA fonte do produto (depois da venda e do upsell). Aditiva e idempotente. Desfazer: ALTER TABLE public.rastreio_cliente_fulfillment DROP COLUMN produto;
-- ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
ALTER TABLE public.rastreio_cliente_fulfillment ADD COLUMN IF NOT EXISTS produto text;
