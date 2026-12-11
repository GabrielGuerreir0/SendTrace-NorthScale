-- ═══════════════════════════════════════════════════════════════════════════
--  153 · Suporte Humano — depois de distribuída, a resposta do cliente segue o fluxo normal do agente (pedido do Lucas, 11/12/2026)
--
--  A 152 deixa a gestora distribuir a resposta do Suporte Ativo para um agente. Mas o isolamento (101) continuava barrando as respostas SEGUINTES do mesmo
--  cliente (45 dias desde o último envio do Ativo), então o card do agente nunca receberia a 2ª resposta. Agora o gatilho deixa passar quando o ticket do
--  Suporte Ativo já foi distribuído DEPOIS do último envio: a resposta cai no card do agente como qualquer outra (volta para a fila "2º e-mail", etc.).
--  Um envio NOVO do Suporte Ativo depois da distribuição volta a isolar. Idempotente.
-- ═══════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION email_ia.trg_isolar_resposta_sppl_ativo() RETURNS trigger LANGUAGE plpgsql AS $f$
BEGIN
  IF coalesce(current_setting('sendtrace.ativo_distribuir', true), '') = 'on' THEN RETURN NEW; END IF;   -- 152: card criado de propósito pela distribuição
  IF coalesce((SELECT valor FROM config_disparos WHERE chave = 'sppl_ativo_isolar_respostas'), 'true') <> 'true' THEN RETURN NEW; END IF;
  IF EXISTS (
       SELECT 1 FROM sppl_ativo_tickets t
         JOIN sppl_ativo_envios v ON v.ticket_id = t.id AND v.status = 'enviado' AND v.enviado_em > now() - interval '45 days'
        WHERE lower(t.email) = lower(NEW.remetente_email) AND t.status_ticket <> 'fechado'
          -- 153: já distribuído a um agente depois do último envio do Ativo → segue o fluxo normal do Suporte Humano
          AND NOT EXISTS (SELECT 1 FROM sppl_ativo_acoes a WHERE a.ticket_id = t.id AND a.tipo = 'distribuida'
                             AND a.em >= (SELECT max(enviado_em) FROM sppl_ativo_envios WHERE ticket_id = t.id AND status = 'enviado'))) THEN
    RETURN NULL;   -- a resposta fica só na fila do Suporte Ativo (o e-mail continua gravado em email_ia.emails)
  END IF;
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'trg_isolar_resposta_sppl_ativo: %', SQLERRM;
  RETURN NEW;      -- nunca bloqueia o escalonamento por causa de erro neste gatilho
END $f$;
