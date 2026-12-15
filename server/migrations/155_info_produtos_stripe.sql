-- ═══════════════════════════════════════════════════════════════════════════
--  155 · Info produtos (MindRenew e NewLung) — vendas lidas do Stripe
--
--  Os dois info produtos vendem pela Kashpay (checkout em cima do Stripe, conta Northscale Partners LLC). O SendTrace lê o Stripe a cada
--  5 min (api/infoProduto/stripe.js) e grava cada cobrança em `info_vendas`. Nada aqui mexe na régua dos produtos físicos
--  (`disparos_pos_venda`, `etapas_regua`, `mensagens_regua`).
--
--  A rotina nasce DESLIGADA (`info_stripe_ativo = 'false'`). Garantia de 60 dias e e-mails em inglês (Lucas, 15/12/2026).
--  Idempotente.
-- ═══════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS info_produtos (
  slug            text PRIMARY KEY,
  nome            text NOT NULL,
  palavra_chave   text NOT NULL,                    -- regex (sem maiúscula) que acha o produto no nome que vem do Stripe
  acesso_url      text NOT NULL,                    -- o link de acesso que vai no e-mail de confirmação
  email_remetente text NOT NULL DEFAULT 'support@mydigitalaccess.site',
  garantia_dias   integer NOT NULL DEFAULT 60,
  ativo           boolean NOT NULL DEFAULT true,
  atualizado_em   timestamptz NOT NULL DEFAULT now()
);

INSERT INTO info_produtos (slug, nome, palavra_chave, acesso_url) VALUES
  ('mindrenew', 'MindRenew', 'mindrenew',        'https://access.appmindrenew.com/'),
  ('lungnew',   'NewLung',   'newlung|lungnew',  'https://access.appnewlung.com/')
ON CONFLICT (slug) DO NOTHING;

CREATE TABLE IF NOT EXISTS info_vendas (
  id                        bigserial PRIMARY KEY,
  stripe_charge_id          text NOT NULL UNIQUE,
  stripe_customer_id        text,
  stripe_payment_intent_id  text,
  stripe_subscription_id    text,
  email                     text NOT NULL,
  nome                      text,
  telefone                  text,
  produto_slug              text REFERENCES info_produtos(slug),   -- NULL = não deu para saber o produto (aparece em "sem produto")
  produto_nome_stripe       text,
  tipo                      text NOT NULL CHECK (tipo IN ('avulsa', 'assinatura', 'renovacao')),
  valor_cents               integer NOT NULL,
  moeda                     text NOT NULL DEFAULT 'usd',
  status                    text NOT NULL CHECK (status IN ('pago', 'falhou', 'reembolsado', 'reembolso_parcial', 'disputa')),
  erro                      text,
  pago_em                   timestamptz NOT NULL,                  -- hora da cobrança no Stripe
  reembolsado_em            timestamptz,
  chargeback_em             timestamptz,
  assinatura_cancelada_em   timestamptz,
  criado_em                 timestamptz NOT NULL DEFAULT now(),
  atualizado_em             timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS info_vendas_email_idx   ON info_vendas (lower(email));
CREATE INDEX IF NOT EXISTS info_vendas_produto_idx ON info_vendas (produto_slug, pago_em DESC);
CREATE INDEX IF NOT EXISTS info_vendas_pago_idx    ON info_vendas (pago_em DESC);
COMMENT ON TABLE info_vendas IS 'Cobranças dos info produtos (MindRenew, NewLung) lidas do Stripe (155). Uma linha por charge; reembolso, disputa e cancelamento atualizam a mesma linha.';

-- Chaves da rotina. `info_stripe_eventos_desde` = marcador (epoch, segundos) do último evento de reembolso/disputa/cancelamento lido.
INSERT INTO config_disparos (chave, valor) VALUES
  ('info_stripe_ativo', 'false'),
  ('info_stripe_dias_retroativos', '30')
ON CONFLICT (chave) DO NOTHING;

-- Garantia do Stripe (60 dias) no mapa plataforma→dias; as demais plataformas ficam como estão.
UPDATE config_disparos
   SET valor = (valor::jsonb || '{"Stripe":60}'::jsonb)::text
 WHERE chave = 'garantia_dias_por_plataforma' AND valor::jsonb -> 'Stripe' IS NULL;
