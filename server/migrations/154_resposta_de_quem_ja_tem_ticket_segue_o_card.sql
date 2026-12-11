-- ═══════════════════════════════════════════════════════════════════════════
--  154 · Suporte Humano — quem já tem ticket não entra na aba "Respostas do Suporte Ativo" (pedido do Lucas, 11/12/2026)
--
--  Se o cliente que respondeu ao e-mail do Suporte Ativo/Monitoramento já tem card no Suporte Escalado/Humano, a resposta deve ir para esse card
--  (fluxo normal), não para a aba. O isolamento (101/153) barrava a gravação; agora o gatilho deixa passar quando já existe card para o e-mail.
--  Sem card (e sem distribuição) continua isolado e aparece na aba. Idempotente.
-- ═══════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION email_ia.trg_isolar_resposta_sppl_ativo() RETURNS trigger LANGUAGE plpgsql AS $f$
BEGIN
  IF coalesce(current_setting('sendtrace.ativo_distribuir', true), '') = 'on' THEN RETURN NEW; END IF;   -- 152: card criado de propósito pela distribuição
  IF coalesce((SELECT valor FROM config_disparos WHERE chave = 'sppl_ativo_isolar_respostas'), 'true') <> 'true' THEN RETURN NEW; END IF;
  -- 154: já existe card para este e-mail → a resposta segue o card, como qualquer outra
  IF EXISTS (SELECT 1 FROM email_ia.suporte_escalado c WHERE lower(c.remetente_email) = lower(NEW.remetente_email)) THEN RETURN NEW; END IF;
  IF EXISTS (
       SELECT 1 FROM sppl_ativo_tickets t
         JOIN sppl_ativo_envios v ON v.ticket_id = t.id AND v.status = 'enviado' AND v.enviado_em > now() - interval '45 days'
        WHERE lower(t.email) = lower(NEW.remetente_email) AND t.status_ticket <> 'fechado'
          AND NOT EXISTS (SELECT 1 FROM sppl_ativo_acoes a WHERE a.ticket_id = t.id AND a.tipo = 'distribuida'
                             AND a.em >= (SELECT max(enviado_em) FROM sppl_ativo_envios WHERE ticket_id = t.id AND status = 'enviado'))) THEN
    RETURN NULL;   -- a resposta fica só na fila do Suporte Ativo (o e-mail continua gravado em email_ia.emails)
  END IF;
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'trg_isolar_resposta_sppl_ativo: %', SQLERRM;
  RETURN NEW;      -- nunca bloqueia o escalonamento por causa de erro neste gatilho
END $f$;
