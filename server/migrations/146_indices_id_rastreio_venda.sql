-- ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
--  146 · Índices por `id_rastreio` (pedido da Késsia, 30/11/2026)
--
--  O MONIT-SPPL acha a venda de um pedido da fulfillment pelo número `WP-…` quando o identificador da fulfillment não é o da venda
--  (eventos_plataforma.id_rastreio e disparos_pos_venda.id_rastreio). Sem índice, cada pedido sem e-mail faria uma varredura da tabela inteira
--  a cada leitura (10 min). Tabelas pequenas (158 MB / 81 mil linhas e 48 MB / 71 mil linhas): a criação leva segundos.
--  Aditiva e idempotente. Desfazer: DROP INDEX public.idx_eventos_plataforma_id_rastreio; DROP INDEX public.idx_disparos_id_rastreio;
-- ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════════

CREATE INDEX IF NOT EXISTS idx_eventos_plataforma_id_rastreio ON public.eventos_plataforma (id_rastreio) WHERE id_rastreio IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_disparos_id_rastreio ON public.disparos_pos_venda (id_rastreio) WHERE id_rastreio IS NOT NULL;
