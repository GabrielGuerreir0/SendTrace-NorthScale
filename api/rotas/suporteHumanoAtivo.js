/**
 * Suporte Humano — aba "Respostas do Suporte Ativo" (migração 152). Só admin e gestor (a Késsia).
 *
 *   GET  /api/suporte-escalado/ativo-respostas              → respostas de clientes a e-mails do Suporte Ativo que ainda ninguém tratou
 *   POST /api/suporte-escalado/ativo-respostas/distribuir   → { ticket_ids, board_id }: manda para a fila de um agente
 *
 * Distribuir = o cliente passa a ter um card no Suporte Humano com o agente escolhido, e a resposta entra nas filas normais (1º ou 2º e-mail, conforme o agente já
 * tenha respondido a ele). Se o cliente já tinha card, o card é transferido (mesma regra de /transferir) e aponta para o e-mail novo. Em seguida o ticket do Suporte Ativo é
 * marcado como atendido e some da aba. A fila "Respostas dos clientes" do Suporte Ativo (Rastreio) continua existindo e mostra o mesmo ticket como atendido.
 */
import { pool, query } from '../../server/db.js';
import { ErroHttp } from '../comum.js';
import { invalidar } from '../cacheCurto.js';
import { notaHistoricoEnviado, resumoDaResposta, validarDistribuicao } from '../suporteHumanoAtivo.js';

const quem = (req) => String(req.usuario?.nome || req.usuario?.email || 'desconhecido').slice(0, 120);
const ehGestor = (req) => !!req.usuario.admin || !!req.usuario.gestorHumano || !!req.usuario.gestorEscalado;

// Inclui os tickets criados pelo Monitoramento Logístico (criado_pelo_monit): também mandam e-mail e o cliente responde (11/12/2026, pedido do Lucas).
// Quem já tem ticket no Suporte Humano/Escalado não entra aqui: a resposta segue o card dele (migração 154) — pedido do Lucas, 11/12/2026.
// Depois de distribuída, as respostas seguintes seguem o fluxo normal do agente (migração 153) e não voltam para esta aba.
// "Pendente" é a mesma regra da fila do Suporte Ativo (api/rotas/spplAtivo.js): resposta depois do último envio e depois do último "atendida".
const PENDENTE = `rp.ultima_resposta_em IS NOT NULL AND rp.ultima_resposta_em > greatest(coalesce(t.atendida_em, '-infinity'), coalesce(ev.ultimo_envio_em, '-infinity'))
  AND NOT EXISTS (SELECT 1 FROM sppl_ativo_acoes a WHERE a.ticket_id = t.id AND a.tipo = 'distribuida' AND a.em >= coalesce(ev.ultimo_envio_em, '-infinity'))
  AND NOT EXISTS (SELECT 1 FROM email_ia.suporte_escalado c0 WHERE lower(c0.remetente_email) = lower(t.email))`;
const JOINS = `FROM sppl_ativo_tickets t
  LEFT JOIN LATERAL (SELECT max(enviado_em) AS ultimo_envio_em, count(*)::int AS enviados FROM sppl_ativo_envios WHERE ticket_id = t.id AND status = 'enviado') ev ON true
  LEFT JOIN LATERAL (SELECT max(data_email) AS ultima_resposta_em, count(*)::int AS respostas FROM sppl_ativo_respostas WHERE ticket_id = t.id) rp ON true
  LEFT JOIN LATERAL (SELECT r.email_id, r.assunto, left(r.corpo_texto, 600) AS trecho, r.data_email FROM sppl_ativo_respostas r WHERE r.ticket_id = t.id ORDER BY r.data_email DESC LIMIT 1) ult ON true`;

export default async function rotasSuporteHumanoAtivo(app) {
  const auth = { onRequest: [app.exigirSessao] };
  const seg = [{ bearerAuth: [] }];

  app.get('/api/suporte-escalado/ativo-respostas', { ...auth, schema: { tags: ['Central de E-mail IA'], summary: 'Suporte Humano — respostas dos clientes ao Suporte Ativo, pendentes de distribuição (só admin e gestor)', security: seg } }, async (req) => {
    if (!ehGestor(req)) throw new ErroHttp(403, 'Só administradores e gestores veem as respostas do Suporte Ativo.');
    const { rows } = await query(
      `SELECT t.id AS ticket_id, t.email, t.nome, t.produto, t.plataforma, t.numero_pedido, t.status_logistico, t.criado_pelo_monit AS monit, rp.respostas, ev.enviados, ev.ultimo_envio_em,
              ult.email_id, ult.assunto, ult.trecho, ult.data_email AS respondeu_em,
              c.id AS caso_id, c.status AS caso_status, b.id AS caso_board_id, b.nome AS agente
         ${JOINS}
         LEFT JOIN email_ia.suporte_escalado c ON lower(c.remetente_email) = lower(t.email)
         LEFT JOIN email_ia.suporte_escalado_boards b ON b.id = c.board_id
        WHERE t.status_ticket <> 'fechado' AND ${PENDENTE}
        ORDER BY rp.ultima_resposta_em ASC
        LIMIT 500`);
    return { total: rows.length, itens: rows };
  });

  app.post('/api/suporte-escalado/ativo-respostas/distribuir', {
    ...auth,
    schema: { tags: ['Central de E-mail IA'], summary: 'Suporte Humano — distribui respostas do Suporte Ativo para a fila de um agente (só admin e gestor)', security: seg,
      body: { type: 'object', required: ['ticket_ids', 'board_id'], additionalProperties: false, properties: { ticket_ids: { type: 'array', minItems: 1, maxItems: 200, items: { type: 'integer' } }, board_id: { type: 'integer' } } } },
  }, async (req) => {
    if (!ehGestor(req)) throw new ErroHttp(403, 'Só administradores e gestores distribuem as respostas do Suporte Ativo.');
    const v = validarDistribuicao(req.body);
    if (v.erro) throw new ErroHttp(400, v.erro);
    const { rows: [board] } = await query('SELECT id, nome FROM email_ia.suporte_escalado_boards WHERE id = $1', [v.boardId]);
    if (!board) throw new ErroHttp(404, 'Agente de destino não encontrado.');
    const por = quem(req);

    const resultado = { criados: 0, transferidos: 0, ignorados: [] };
    for (const ticketId of v.ids) {
      const cli = await pool.connect();
      let aberta = false;
      try {
        await cli.query('BEGIN'); aberta = true;
        await cli.query(`SELECT set_config('sendtrace.usuario', $1, true)`, [por]);        // o histórico do card mostra quem distribuiu
        await cli.query(`SELECT set_config('sendtrace.ativo_distribuir', 'on', true)`);    // só nesta transação: o gatilho do isolamento (152) deixa o card nascer
        // trava o ticket do Suporte Ativo e confere que a resposta ainda está pendente (outra pessoa pode ter distribuído antes)
        const { rows: [t] } = await cli.query(
          `SELECT t.id, t.email, t.nome, ev.enviados, ult.email_id, ult.assunto, ult.trecho
             ${JOINS}
            WHERE t.id = $1 AND t.status_ticket <> 'fechado' AND ${PENDENTE}
            FOR UPDATE OF t`, [ticketId]);
        if (!t || !t.email) { await cli.query('ROLLBACK'); aberta = false; resultado.ignorados.push({ ticket_id: ticketId, motivo: 'Sem resposta pendente (alguém já tratou).' }); continue; }
        const email = String(t.email).trim().toLowerCase();
        const { rows: [existente] } = await cli.query('SELECT id FROM email_ia.suporte_escalado WHERE lower(remetente_email) = $1 FOR UPDATE', [email]);
        let casoId;
        if (existente) {
          // mesma regra de /transferir: o caso reinicia como Pendente no board de destino; o e-mail novo da cliente vira o último (o gatilho 106 atualiza ultimo_email_cliente_em)
          await cli.query(
            `UPDATE email_ia.suporte_escalado
                SET board_id = $2, status = 'pendente', iniciado_em = NULL, finalizado_em = NULL, email_id = coalesce($3, email_id),
                    primeiro_toque_humano_em = coalesce(primeiro_toque_humano_em, now()), atualizado_em = now()
              WHERE id = $1`, [existente.id, board.id, t.email_id]);
          casoId = existente.id; resultado.transferidos += 1;
        } else {
          const { rows: [novo] } = await cli.query(
            `INSERT INTO email_ia.suporte_escalado (remetente_email, nome, resumo_conversa, motivo_escalonamento, email_id, status, board_id, primeiro_toque_humano_em)
             VALUES ($1, $2, $3, 'Resposta do cliente ao Suporte Ativo', $4, 'pendente', $5, now()) RETURNING id`,
            [email, t.nome, resumoDaResposta({ assunto: t.assunto, trecho: t.trecho, enviados: t.enviados }), t.email_id, board.id]);
          if (!novo) throw new Error('O card não pôde ser criado.');   // BEFORE INSERT devolveu NULL: não deveria acontecer com o bypass ligado
          casoId = novo.id; resultado.criados += 1;
        }
        await cli.query('INSERT INTO email_ia.suporte_escalado_notas (suporte_escalado_id, autor, nota) VALUES ($1, $2, $3)',
          [casoId, por, `Distribuído a partir das respostas do Suporte Ativo para ${board.nome}.`]);
        // o agente não vê o que foi enviado (saiu pelo Postmark, não está na caixa): anexa o histórico ao card
        const { rows: enviados } = await cli.query(
          `SELECT assunto, texto, enviado_em FROM (SELECT assunto, texto, enviado_em FROM sppl_ativo_envios WHERE ticket_id = $1 AND status = 'enviado' ORDER BY enviado_em DESC LIMIT 3) x ORDER BY enviado_em`, [ticketId]);
        const historico = notaHistoricoEnviado(enviados);
        if (historico) await cli.query('INSERT INTO email_ia.suporte_escalado_notas (suporte_escalado_id, autor, nota) VALUES ($1, $2, $3)', [casoId, 'Suporte Ativo', historico]);
        await cli.query('UPDATE sppl_ativo_tickets SET atendida_em = now(), atualizado_em = now() WHERE id = $1', [ticketId]);
        await cli.query(`INSERT INTO sppl_ativo_acoes (ticket_id, tipo, detalhe, por) VALUES ($1, 'distribuida', $2, $3)`,
          [ticketId, JSON.stringify({ board_id: board.id, agente: board.nome, caso_id: casoId, card_novo: !existente }), por]);
        await cli.query('COMMIT'); aberta = false;
      } catch (e) {
        if (aberta) await cli.query('ROLLBACK').catch(() => {});
        resultado.ignorados.push({ ticket_id: ticketId, motivo: 'Não consegui distribuir esta resposta.' });
        req.log?.error({ err: e, ticketId }, 'distribuir resposta do Suporte Ativo');
      } finally {
        cli.release();
      }
    }
    invalidar();
    return resultado;
  });
}
