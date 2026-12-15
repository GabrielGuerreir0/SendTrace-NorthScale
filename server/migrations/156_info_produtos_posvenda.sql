-- ═══════════════════════════════════════════════════════════════════════════
--  156 · Pós-venda dos info produtos (MindRenew e NewLung)
--
--  Fluxo próprio, separado da régua dos produtos físicos (`etapas_regua` / `disparos_pos_venda` não são tocados). Cada etapa tem um GATILHO:
--    · 'compra'             → depois de uma compra paga (espera_h horas depois da cobrança);
--    · 'pagamento_recusado' → depois de uma cobrança que falhou (some se o cliente pagar logo em seguida).
--  O envio (api/infoProduto/envio.js) sai pelo Postmark como support@mydigitalaccess.site e nasce DESLIGADO (`info_envio_ativo = 'false'`).
--  Só entram vendas pagas DEPOIS de `info_envio_desde`, que o botão "Ligar envio" do painel grava junto com a chave — nada do passado sai.
--
--  Texto das etapas: RASCUNHO em inglês, todas desativadas. A copy é do CS (Késsia/Rodrigo): só liga depois do aval (Lucas, 15/12/2026).
--  Variáveis: {{first_name}} {{product}} {{access_url}} {{amount}} {{email}} {{guarantee_days}} {{support_email}}.
--  Linha `[[Texto do botão|{{access_url}}]]` vira botão no e-mail. Idempotente.
-- ═══════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS info_etapas (
  id            serial PRIMARY KEY,
  produto_slug  text REFERENCES info_produtos(slug),   -- NULL = vale para todos os info produtos
  gatilho       text NOT NULL CHECK (gatilho IN ('compra', 'pagamento_recusado')),
  ordem         smallint NOT NULL DEFAULT 0,
  nome          text NOT NULL,                          -- nome interno (o cliente não vê)
  espera_h      numeric NOT NULL DEFAULT 0 CHECK (espera_h >= 0 AND espera_h <= 24 * 90),
  assunto       text NOT NULL,
  corpo_texto   text NOT NULL,
  ativo         boolean NOT NULL DEFAULT false,
  atualizado_em timestamptz NOT NULL DEFAULT now(),
  atualizado_por text
);

CREATE TABLE IF NOT EXISTS info_envios (
  id                  bigserial PRIMARY KEY,
  venda_id            bigint NOT NULL REFERENCES info_vendas(id) ON DELETE CASCADE,
  etapa_id            integer NOT NULL REFERENCES info_etapas(id),
  produto_slug        text,
  email               text NOT NULL,
  assunto             text,                              -- o que de fato foi enviado (já preenchido)
  status              text NOT NULL DEFAULT 'fila' CHECK (status IN ('fila', 'enviando', 'enviado', 'ignorado', 'falha_envio', 'inativo_postmark')),
  motivo              text,                              -- por que foi ignorado / o erro
  postmark_message_id text,
  tentativas          smallint NOT NULL DEFAULT 0,
  enviar_em           timestamptz NOT NULL,
  enviado_em          timestamptz,
  criado_em           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (venda_id, etapa_id)
);
CREATE INDEX IF NOT EXISTS info_envios_fila_idx  ON info_envios (status, enviar_em);
CREATE INDEX IF NOT EXISTS info_envios_email_idx ON info_envios (lower(email), etapa_id);
COMMENT ON TABLE info_envios IS 'Pós-venda dos info produtos (156): um e-mail agendado/enviado por venda e etapa. status ignorado = não saiu (motivo diz por quê: reembolso, descadastro, já recebeu…).';

INSERT INTO config_disparos (chave, valor) VALUES
  ('info_envio_ativo', 'false'),
  ('info_envio_desde', ''),
  ('info_envio_max_rodada', '30')
ON CONFLICT (chave) DO NOTHING;

-- Rascunhos (EN), todos desativados. Só semeia quando a tabela está vazia (não recria etapa que alguém apagou ou editou).
INSERT INTO info_etapas (gatilho, ordem, nome, espera_h, assunto, corpo_texto)
SELECT * FROM (VALUES
  ('compra', 0, 'E0 · Purchase confirmation + access link', 0::numeric, 'Your {{product}} access is ready',
$t$Hi {{first_name}},

Thank you for your purchase of {{product}}. We received your payment of {{amount}}.

Your access is ready. Use the button below to get started:

[[Open {{product}}|{{access_url}}]]

Use the same email address you used at checkout ({{email}}).

Your purchase is covered by our {{guarantee_days}}-day money-back guarantee. If you need anything, just reply to this email and our team will help.

Thank you,
The {{product}} Team$t$),
  ('compra', 1, 'E1 · Getting started', 24::numeric, 'Getting started with {{product}}',
$t$Hi {{first_name}},

Just checking that you were able to get into {{product}}. Your access link is below if you need it again:

[[Open {{product}}|{{access_url}}]]

If anything is not working, reply to this email and we will sort it out.

Thank you,
The {{product}} Team$t$),
  ('compra', 2, 'E2 · Day 3 tip', 72::numeric, 'A quick tip for your first week with {{product}}',
$t$Hi {{first_name}},

A short, simple routine works better than a long one. Pick a time of day that suits you and come back to {{product}} at that same time for the next few days.

[[Open {{product}}|{{access_url}}]]

Questions? Just reply to this email.

Thank you,
The {{product}} Team$t$),
  ('compra', 3, 'E3 · Week one check-in', 168::numeric, 'How is {{product}} going?',
$t$Hi {{first_name}},

It has been a week since you joined {{product}}. We would love to know how it is going for you. Just reply to this email and tell us.

[[Open {{product}}|{{access_url}}]]

Remember that you are covered by our {{guarantee_days}}-day money-back guarantee. If you need help with anything, we are here.

Thank you,
The {{product}} Team$t$),
  ('pagamento_recusado', 0, 'P1 · Payment was declined', 1::numeric, 'We could not process your payment for {{product}}',
$t$Hi {{first_name}},

Your bank declined the payment for {{product}} ({{amount}}), so your access has not been activated yet.

Please try again with another card or payment method from the checkout page, or just reply to this email and we will help you finish your order.

Thank you,
The {{product}} Team$t$)
) AS v(gatilho, ordem, nome, espera_h, assunto, corpo_texto)
WHERE NOT EXISTS (SELECT 1 FROM info_etapas);
