-- ═══════════════════════════════════════════════════════════════════════════
--  150 · Agendar o envio da resposta do Suporte Humano (pedido da Késsia, 09/12/2026)
--
--  Além de "Responder" na hora, o agente pode agendar a mesma resposta para daqui a 30 min, 1 h, 1 h 30 ou 2 h. A resposta fica na própria
--  `respostas_fila` com status 'agendado' e `agendado_para`; o envio em segundo plano (respostasFila.js) a promove para 'fila' quando chega a hora
--  e dali segue o caminho de sempre (fila → enviando → enviado). Enquanto estiver 'agendado' ela pode ser editada ou cancelada ('cancelado').
--  Só amplia a trava de status e acrescenta uma coluna e um índice. Idempotente.
-- ═══════════════════════════════════════════════════════════════════════════

ALTER TABLE email_ia.respostas_fila ADD COLUMN IF NOT EXISTS agendado_para timestamptz;

ALTER TABLE email_ia.respostas_fila DROP CONSTRAINT IF EXISTS respostas_fila_status_check;
ALTER TABLE email_ia.respostas_fila
  ADD CONSTRAINT respostas_fila_status_check CHECK (status IN ('fila', 'enviando', 'enviado', 'falhou', 'agendado', 'cancelado'));

CREATE INDEX IF NOT EXISTS respostas_fila_agendadas_idx ON email_ia.respostas_fila (agendado_para) WHERE status = 'agendado';
COMMENT ON COLUMN email_ia.respostas_fila.agendado_para IS 'Hora marcada pelo agente (150). Só vale com status = agendado; ao chegar a hora a resposta vira fila e sai.';
