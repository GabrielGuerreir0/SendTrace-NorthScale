-- ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
--  145 · E-mail e nome do cliente vindos da FULFILLMENT (pedido da Késsia, 30/11/2026)
--
--  Pedido: "58 tickets não consegui tratar porque não veio o e-mail do cliente: dá um confere pro sistema buscar essa informação".
--  O e-mail do cliente do Monitoramento Logístico vem da venda (`disparos_pos_venda`) ou da compra de upsell/downsell. Pedidos da FullStack/JetPack
--  que o SendTrace não ligou a nenhuma venda ficavam sem e-mail (57 no grupo "Precisa do cliente"). A própria fulfillment devolve o cliente:
--      FullStack  GET /orders/{id}?detail=All  → shipTo.emailAddress / shipTo.name
--      JetStream  GET /orders?sourceOrderIds=… → shipTo.email / shipTo.name
--      Red Rock   GET /orders/{id}             → customer.email / customer.name
--  Esta tabela guarda o que a fulfillment respondeu (uma linha por pedido). O job `buscar_email_fulfillment.py` (servidor) a preenche para os pedidos em aberto
--  sem e-mail; a classificação do MONIT-SPPL (`monit_pedidos`) usa como ÚLTIMA fonte, depois da venda e da compra de upsell. Nada existente é alterado.
--
--  Aditiva e idempotente. Desfazer: DROP TABLE public.rastreio_cliente_fulfillment; (a classificação volta a ignorar a fonte na próxima leitura, se o SQL for revertido).
-- ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.rastreio_cliente_fulfillment (
  transacao_id text PRIMARY KEY,                        -- = rastreio_pedidos.transacao_id
  email        text,                                    -- NULL quando a fulfillment não devolveu e-mail válido
  nome         text,
  provedor     text,                                    -- fullstack | jetstream | redrock
  buscado_em   timestamptz NOT NULL DEFAULT now(),      -- última consulta à API
  tentativas   integer NOT NULL DEFAULT 0,              -- consultas já feitas (para não insistir em pedido que a API não acha)
  erro         text                                     -- motivo da última falha (sem dado pessoal)
);
COMMENT ON TABLE public.rastreio_cliente_fulfillment IS 'E-mail e nome do cliente como a fulfillment devolveu (145). Última fonte de e-mail do MONIT-SPPL; preenchida por buscar_email_fulfillment.py.';
CREATE INDEX IF NOT EXISTS rastreio_cliente_fulfillment_sem_email_idx ON public.rastreio_cliente_fulfillment (buscado_em) WHERE email IS NULL;
