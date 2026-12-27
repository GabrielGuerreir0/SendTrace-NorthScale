-- ════════════════════════════════════════════════════════════════════════════
--  159 · "Resposta sugerida pela IA" no card do Suporte Humano (modo sombra)
--
--  A IA de resposta (os fluxos do n8n que o escalonamento total desligou em 05/10) passa a ANALISAR o e-mail como antes, com o mesmo prompt, a mesma
--  biblioteca de casos (Manual E01–E22) e o mesmo contexto do pedido — mas, em vez de enviar, GRAVA a resposta aqui. O card mostra o texto na seção
--  "Resposta sugerida pela IA". Nenhum e-mail sai por este caminho: quem responde o cliente é sempre o agente.
--
--  Objetivo: medir se a IA já está pronta para responder sozinha. Cada agente avalia a sugestão (boa / boa com ajuste / errada) e o painel compara
--  com o que o agente de fato enviou.
--
--  · email_ia.ia_sugestoes             1 linha por e-mail do cliente analisado (UNIQUE email_id + agente)
--  · email_ia.ia_sugestoes_avaliacoes  a nota de cada agente para cada sugestão (UNIQUE sugestao + usuário)
--  · email_ia.config                   ia_sugestoes_ativo / ia_sugestoes_desde / ia_sugestoes_lote (a rodada do n8n lê daqui)
--  Idempotente.
-- ════════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS email_ia.ia_sugestoes (
  id                    bigserial PRIMARY KEY,
  email_id              bigint      NOT NULL,
  remetente_email       text        NOT NULL,
  agente                text        NOT NULL DEFAULT 'pendentes',      -- qual fluxo da IA analisou (pendentes, lead_digistore…)
  codigo                text,                                         -- caso do Manual escolhido (E01…E22), quando houver
  assunto               text,
  texto                 text,                                         -- a resposta que a IA enviaria
  destino               text,                                         -- 'ia' = a IA resolveria sozinha; 'humano' = ela responderia E passaria o caso a um agente (como no fluxo antigo)
  motivo_escalonamento  text,
  resumo_conversa       text,
  elegivel_antigo       boolean     NOT NULL DEFAULT true,            -- a regra antiga a deixaria responder? (só quem nunca tinha tido card)
  modelo                text,
  versao_config         integer,
  erro                  text,                                         -- a IA não gerou resposta válida
  tentativas            integer     NOT NULL DEFAULT 1,               -- o n8n tenta de novo (até 3x) quando a geração falha
  criado_em             timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ia_sugestoes_email_agente_uq UNIQUE (email_id, agente),
  CONSTRAINT ia_sugestoes_destino_ck CHECK (destino IS NULL OR destino IN ('ia', 'humano'))
);
CREATE INDEX IF NOT EXISTS ia_sugestoes_remetente_idx ON email_ia.ia_sugestoes (lower(remetente_email), criado_em DESC);
CREATE INDEX IF NOT EXISTS ia_sugestoes_criado_idx    ON email_ia.ia_sugestoes (criado_em DESC);

CREATE TABLE IF NOT EXISTS email_ia.ia_sugestoes_avaliacoes (
  id           bigserial PRIMARY KEY,
  sugestao_id  bigint      NOT NULL REFERENCES email_ia.ia_sugestoes (id) ON DELETE CASCADE,
  usuario      text        NOT NULL,
  nota         text        NOT NULL,
  comentario   text,
  criado_em    timestamptz NOT NULL DEFAULT now(),
  atualizado_em timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ia_sugestoes_aval_uq UNIQUE (sugestao_id, usuario),
  CONSTRAINT ia_sugestoes_aval_nota_ck CHECK (nota IN ('boa', 'ajuste', 'errada'))
);

-- Liga a rodada e começa pelos últimos 7 dias (pedido do Lucas, 27/12/2026). Não sobrescreve se alguém já mexeu.
INSERT INTO email_ia.config (chave, valor)
VALUES ('ia_sugestoes_ativo', 'true'), ('ia_sugestoes_lote', '20'), ('ia_sugestoes_desde', (now() - interval '7 days')::text)
ON CONFLICT (chave) DO NOTHING;
