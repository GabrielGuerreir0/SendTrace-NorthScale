-- ═══════════════════════════════════════════════════════════════════════════
--  152 · Suporte Humano — distribuir as respostas do Suporte Ativo entre os agentes (pedido do Lucas para a Késsia, 11/12/2026)
--
--  Hoje a resposta de um cliente a um e-mail do Suporte Ativo fica isolada (101): o gatilho abaixo impede que ela abra card no Suporte Escalado e ela só aparece em
--  Suporte Ativo › Respostas dos clientes. A aba nova "Respostas do Suporte Ativo" do Suporte Humano lista essas respostas para a gestora e deixa distribuí-las
--  para um agente: a distribuição cria o card (ou transfere o que já existe) e precisa passar pelo gatilho.
--
--  A única mudança: o gatilho deixa passar quando a transação define `sendtrace.ativo_distribuir = on` (só a rota de distribuição faz isso, com set_config local).
--  O resto da função é igual ao da 101, inclusive "erro neste gatilho nunca bloqueia o escalonamento". Idempotente.
-- ═══════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION email_ia.trg_isolar_resposta_sppl_ativo() RETURNS trigger LANGUAGE plpgsql AS $f$
BEGIN
  IF coalesce(current_setting('sendtrace.ativo_distribuir', true), '') = 'on' THEN RETURN NEW; END IF;   -- 152: card criado de propósito pela distribuição
  IF coalesce((SELECT valor FROM config_disparos WHERE chave = 'sppl_ativo_isolar_respostas'), 'true') <> 'true' THEN RETURN NEW; END IF;
  IF EXISTS (
       SELECT 1 FROM sppl_ativo_tickets t
         JOIN sppl_ativo_envios v ON v.ticket_id = t.id AND v.status = 'enviado' AND v.enviado_em > now() - interval '45 days'
        WHERE lower(t.email) = lower(NEW.remetente_email) AND t.status_ticket <> 'fechado') THEN
    RETURN NULL;   -- a resposta fica só na fila do Suporte Ativo (o e-mail continua gravado em email_ia.emails)
  END IF;
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'trg_isolar_resposta_sppl_ativo: %', SQLERRM;
  RETURN NEW;      -- nunca bloqueia o escalonamento por causa de erro neste gatilho
END $f$;
