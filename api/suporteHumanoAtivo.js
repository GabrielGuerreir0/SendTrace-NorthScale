/**
 * Suporte Humano — respostas dos clientes aos e-mails do Suporte Ativo (migração 152).
 * Funções puras (testáveis sem banco): o texto que vai no card e a validação do pedido de distribuição.
 */
export const MAX_DISTRIBUIR = 200;

/** Resumo do card criado a partir da resposta do cliente (o agente lê isto antes de abrir o e-mail). */
export function resumoDaResposta({ assunto, trecho, enviados }) {
  const linhas = [
    `Cliente respondeu a e-mail do Suporte Ativo${enviados > 1 ? ` (${enviados} e-mails enviados a ele)` : ''}.`,
    assunto ? `Assunto da resposta: ${String(assunto).trim()}` : null,
    trecho ? `Trecho: ${String(trecho).replace(/\s+/g, ' ').trim().slice(0, 400)}` : null,
  ].filter(Boolean);
  return linhas.join(' ').slice(0, 1000);
}

/** Confere o corpo de POST …/distribuir. Devolve `{ ids, boardId }` ou `{ erro }`. */
export function validarDistribuicao(corpo) {
  const ids = [...new Set((Array.isArray(corpo?.ticket_ids) ? corpo.ticket_ids : []).map(Number).filter((x) => Number.isInteger(x) && x > 0))];
  const boardId = Number(corpo?.board_id);
  if (!ids.length) return { erro: 'Marque pelo menos uma resposta.' };
  if (ids.length > MAX_DISTRIBUIR) return { erro: `No máximo ${MAX_DISTRIBUIR} respostas por vez.` };
  if (!Number.isInteger(boardId) || boardId <= 0) return { erro: 'Escolha para qual agente distribuir.' };
  return { ids, boardId };
}
