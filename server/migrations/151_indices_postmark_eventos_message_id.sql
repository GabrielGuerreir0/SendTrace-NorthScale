-- ═══════════════════════════════════════════════════════════════════════════
--  151 · Índice por message_id em postmark_eventos (pesquisa de estorno estourava o tempo, 10/12/2026)
--
--  A rodada da pesquisa de estorno (pesquisaEstornoEnvio.js → sincronizarEventos) cruza os convites dos últimos 30 dias com `postmark_eventos`
--  por `message_id`. Sem índice nessa coluna cada rodada varria as ~330 mil linhas por convite, passava dos 20 s do statement_timeout e a rodada
--  inteira (criar, descartar, enviar convites e lembretes) caía a cada 10 minutos. Idempotente.
-- ═══════════════════════════════════════════════════════════════════════════

CREATE INDEX IF NOT EXISTS idx_postmark_eventos_message_id ON public.postmark_eventos (message_id);
