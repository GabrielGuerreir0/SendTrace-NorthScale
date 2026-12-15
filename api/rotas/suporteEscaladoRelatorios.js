/**
 * Suporte Humano — relatório dos tickets e dashboards de Propriedades (PDF da Késsia de 07/10/2026, itens 21, 22 e 23).
 *
 *   GET /api/suporte-escalado/relatorio?board_id=<id|todos>&de=AAAA-MM-DD&ate=AAAA-MM-DD
 *     → { linhas[] } com TODAS as informações da tela do ticket (resumo, pedido, propriedades, logística, ajuda e SLA), exceto
 *       e-mails trocados e notas. O período é o da chegada do ticket (dia inteiro, horário de Brasília). Até 20.000 tickets.
 *   GET /api/suporte-escalado/dashboard-propriedades?dias=<0|7|30|90>   (só admin ou gestor, todos os boards)
 *     → { total, por_tag[], status[], propriedades{ motivo_contato, detalhamento_motivo, tipo_resolucao, status_ticket } } com quantidade
 *       e percentual. Tickets mesclados (filhos) não contam; ticket sem status na ficha conta como "Aberto".
 */

import { query } from '../../server/db.js';
import { ErroHttp } from '../comum.js';
import { memo } from '../cacheCurto.js';
import { lerPeriodo, descreverPeriodo } from '../periodo.js';
import { SITUACAO_FILA_SQL, MOTIVO_FORA_FILA_SQL, ORIGEM_TICKET_SQL } from './suporteEscaladoFila.js';
import { infoProdutosPorEmail } from '../pedidoDoCliente.js';

const HOJE = "(date_trunc('day', now() AT TIME ZONE 'America/Sao_Paulo') AT TIME ZONE 'America/Sao_Paulo')";
const LIMITE = 20000;
const STATUS_TICKET = ['Aberto', 'Pendente', 'Resolvido', 'Fechado'];

export default async function rotasSuporteEscaladoRelatorios(app) {
  app.get('/api/suporte-escalado/relatorio', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Central de E-mail IA'],
      summary: 'Relatório dos tickets do Suporte Humano (todas as informações da tela do ticket, exceto e-mails e notas) em um período',
      security: [{ bearerAuth: [] }],
      querystring: {
        type: 'object', required: ['board_id', 'de', 'ate'],
        properties: {
          board_id: { type: 'string' },
          de: { type: 'string', format: 'date' },
          ate: { type: 'string', format: 'date' },
        },
      },
    },
  }, async (req) => {
    const { de, ate } = req.query;
    if (de > ate) throw new ErroHttp(400, 'A data inicial é depois da final.');
    const gestor = !!req.usuario.admin || !!req.usuario.gestorHumano;
    const todos = req.query.board_id === 'todos';
    const valores = [de, ate];
    let escopo = 'TRUE';
    if (todos) {
      if (!gestor) throw new ErroHttp(403, 'Só administradores e gestores baixam o relatório de todos os boards.');
    } else {
      const boardId = Number(req.query.board_id);
      if (!Number.isInteger(boardId)) throw new ErroHttp(400, 'board_id inválido.');
      const { rows } = await query('SELECT id, usuario_id FROM email_ia.suporte_escalado_boards WHERE id = $1', [boardId]);
      if (!rows[0]) throw new ErroHttp(404, 'Board não encontrado.');
      if (!gestor && rows[0].usuario_id !== req.usuario.user_id) throw new ErroHttp(403, 'Este board não é seu.');
      valores.push(boardId);
      escopo = 's.board_id = $3';
    }
    const { rows } = await query(
      `SELECT s.id AS numero, s.remetente_email, s.nome, e.assunto, s.status AS status_kanban, s.criado_em, s.iniciado_em, s.finalizado_em,
              s.data_entrega, s.resumo_conversa, s.motivo_escalonamento,
              s.tag_motivo, s.prioridade_nivel, s.alerta_ameaca, s.ticket_mae_id, s.tier, s.valor_pedido_usd, b.nome AS agente,
              mv.movido_por, mv.mudou_em AS movido_em, mv.status_anterior AS movido_de,
              ped.produto, ped.plataforma, ped.status_pedido, ped.pedido_em, ped.valor AS valor_pedido, ped.rastreio_status, ped.carrier_code,
              ped.tracking_number, t.primeiro_email_em,
              fi.motivo_contato, fi.detalhamento_motivo, fi.tipo_resolucao, fi.percentual_reembolso, fi.valor_compra_usd, fi.deducao_frascos_usd,
              fi.valor_a_reembolsar_usd, coalesce(fi.status_ticket, 'Aberto') AS status_ticket, fi.chargeback_em, fi.ticket_reaberto_em,
              fi.propriedades_atualizado_por, fi.propriedades_atualizado_em, fi.comissao, fi.comissao_atualizado_por, fi.comissao_atualizado_em,
              fi.reembolso_apos_1o_email, fi.data_reembolso_total, fi.chargeback_apos_1o_email, fi.data_chargeback,
              fi.status_logistica, fi.motivo_reenvio, fi.quantidade_reenvio, fi.produto_reenvio, fi.observacao_reenvio, fi.endereco_divergencia,
              fi.novo_rastreio, rb.nome AS responsavel_logistica, fi.logistica_atualizado_por, fi.logistica_atualizado_em,
              fi.status_ajuda, fi.ajuda_atualizado_por, fi.ajuda_atualizado_em,
              (SELECT count(*) FROM email_ia.suporte_escalado_ajuda a WHERE a.suporte_escalado_id = s.id)::int AS pedidos_ajuda,
              s.primeira_resposta_agente_em, s.ultima_resposta_agente_em, s.ultimo_email_cliente_em, v.meta_min,
              ${ORIGEM_TICKET_SQL} AS origem_ticket, s.iniciado_por,   -- 143: o 1º e-mail do ticket iniciado pela equipe não é resposta ao cliente: sem tempo de 1ª resposta
              CASE WHEN s.origem = 'equipe' THEN NULL ELSE v.primeira_resposta_min END AS primeira_resposta_min,
              CASE WHEN s.origem = 'equipe' THEN NULL ELSE v.primeira_resposta_sla END AS primeira_resposta_sla, v.pausado,
              ${SITUACAO_FILA_SQL} AS situacao_fila, ${MOTIVO_FORA_FILA_SQL} AS motivo_fora_fila
         FROM email_ia.suporte_escalado s
         LEFT JOIN email_ia.emails e ON e.id = s.email_id
         LEFT JOIN email_ia.suporte_escalado_boards b ON b.id = s.board_id
         LEFT JOIN email_ia.suporte_escalado_ficha fi ON fi.suporte_escalado_id = s.id
         LEFT JOIN email_ia.suporte_escalado_boards rb ON rb.id = fi.responsavel_board_id
         LEFT JOIN email_ia.v_sla_suporte_escalado v ON v.caso_id = s.id
         LEFT JOIN email_ia.tickets t ON lower(t.remetente_email) = lower(s.remetente_email)
         LEFT JOIN LATERAL (
           SELECT h.movido_por, h.mudou_em, h.status_anterior FROM email_ia.suporte_escalado_historico h
            WHERE h.suporte_escalado_id = s.id ORDER BY h.mudou_em DESC, h.id DESC LIMIT 1
         ) mv ON true
         LEFT JOIN LATERAL (
           SELECT d.produto, d.plataforma, d.status AS status_pedido, d.criado_em AS pedido_em,
                  coalesce((SELECT abs(ev.valor) FROM eventos_plataforma ev
                             WHERE ev.transacao_id = d.transacao_id AND btrim(ev.plataforma) = d.plataforma
                               AND ev.evento IN ('SALE', 'payment', 'neworder') AND ev.valor IS NOT NULL
                             ORDER BY ev.recebido_em ASC LIMIT 1), r.total) AS valor,
                  r.status_interno AS rastreio_status, r.carrier_code, r.tracking_number
             FROM disparos_pos_venda d LEFT JOIN rastreio_pedidos r ON r.transacao_id = d.transacao_id
            WHERE lower(d.email) = lower(s.remetente_email) ORDER BY d.criado_em DESC LIMIT 1
         ) ped ON true
        WHERE ${escopo}
          AND s.criado_em >= ($1::date::timestamp AT TIME ZONE 'America/Sao_Paulo')
          AND s.criado_em <  (($2::date + 1)::timestamp AT TIME ZONE 'America/Sao_Paulo')
        ORDER BY s.criado_em DESC
        LIMIT ${LIMITE + 1}`,
      valores,
    );
    const linhas = rows.slice(0, LIMITE);
    const infos = await infoProdutosPorEmail(linhas.map((r) => r.remetente_email));   // 155: coluna "Info produto" do relatório
    for (const r of linhas) r.info_produto = infos.get(String(r.remetente_email ?? '').toLowerCase()) ?? null;
    return { truncado: rows.length > LIMITE, linhas };
  });

  app.get('/api/suporte-escalado/dashboard-propriedades', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Central de E-mail IA'],
      summary: 'Dashboards do painel da equipe: tickets por tag de motivo × status e por campos de Propriedades (quantidade e %)',
      security: [{ bearerAuth: [] }],
      querystring: { type: 'object', properties: { dias: { type: 'integer', enum: [0, 7, 30, 90] }, de: { type: 'string' }, ate: { type: 'string' }, board_id: { type: 'integer' } } },
    },
  }, async (req) => {
    if (!req.usuario.admin && !req.usuario.gestorHumano) throw new ErroHttp(403, 'Só administradores e gestores veem o painel da equipe.');
    const periodo = lerPeriodo(req.query, 30);
    const boardId = req.query.board_id ?? null;   // 3º momento, item 7: as mesmas contagens, de um agente só (sem board = equipe toda)
    const { rows } = await memo(`dash-prop:${periodo.chave}:${boardId ?? 'geral'}`, 60_000, () => query(
      `SELECT s.tag_motivo, coalesce(fi.status_ticket, 'Aberto') AS status_ticket, fi.motivo_contato, fi.detalhamento_motivo, fi.tipo_resolucao,
              count(*)::int AS n
         FROM email_ia.suporte_escalado s
         LEFT JOIN email_ia.suporte_escalado_ficha fi ON fi.suporte_escalado_id = s.id
        WHERE s.ticket_mae_id IS NULL AND s.criado_em >= ${periodo.ini} AND s.criado_em < ${periodo.fim}
          AND s.origem IS DISTINCT FROM 'equipe'   -- 143: ticket iniciado pela equipe (Novo ticket) não entra nos painéis de tickets que o cliente abriu
          AND ($1::bigint IS NULL OR s.board_id = $1)
        GROUP BY 1, 2, 3, 4, 5`,
      [boardId],
    ));
    const total = rows.reduce((a, r) => a + r.n, 0);
    const soma = (chave, rotuloVazio) => {
      const m = new Map();
      for (const r of rows) {
        const k = r[chave] ?? rotuloVazio;
        m.set(k, (m.get(k) ?? 0) + r.n);
      }
      return [...m.entries()].map(([valor, n]) => ({ valor, n, pct: total ? Math.round((n / total) * 1000) / 10 : 0 })).sort((a, b) => b.n - a.n);
    };
    // tag × status do ticket
    const matriz = new Map();
    for (const r of rows) {
      const tag = r.tag_motivo ?? 'sem_tag';
      const l = matriz.get(tag) ?? { tag, total: 0, status: Object.fromEntries(STATUS_TICKET.map((s) => [s, 0])) };
      l.total += r.n;
      l.status[r.status_ticket] = (l.status[r.status_ticket] ?? 0) + r.n;
      matriz.set(tag, l);
    }
    return {
      dias: periodo.dias ?? null, periodo: descreverPeriodo(periodo), board_id: boardId, total,
      por_tag: [...matriz.values()].sort((a, b) => b.total - a.total).map((l) => ({ ...l, pct: total ? Math.round((l.total / total) * 1000) / 10 : 0 })),
      status_ordem: STATUS_TICKET,
      propriedades: {
        motivo_contato: soma('motivo_contato', 'Não preenchido'),
        detalhamento_motivo: soma('detalhamento_motivo', 'Não preenchido'),
        tipo_resolucao: soma('tipo_resolucao', 'Não preenchido'),
        status_ticket: soma('status_ticket', 'Aberto'),
      },
    };
  });

  /**
   * GET /api/suporte-escalado/efetividade?dias|de&ate   (só admin ou gestor) — 3º momento da Késsia, item 12.
   * Efetividade dos agentes na reversão: só tickets que entraram como Reembolso ou Chargeback (tag automática OU motivo do contato da ficha),
   * sem os filhos de mesclagem, criados no período. O resultado vem do "Tipo de resolução" da ficha. Percentuais sobre o total de
   * reembolso/chargeback do agente no período; o que não tem desfecho definitivo vai para "Sem classificação definitiva" (com o detalhe).
   * Ordem: maior % de reversão total primeiro (desempate: mais reembolso parcial, depois menos chargeback, depois mais tickets).
   */
  const DESFECHOS = [
    ['reversao_total', 'Reversão total', ['Reversão total do reembolso']],
    ['nao_revertido', 'Não revertido', ['Não revertido']],
    ['parcial', 'Reembolso parcial', ['Reembolso parcial']],
    ['chargeback', 'Virou chargeback', ['Virou chargeback']],
    ['plataforma', 'Reembolsado pela plataforma', ['Reembolsado pela plataforma', 'Reembolsado pela plataforma - Sem atendimento', 'Reembolsado pela plataforma - Evasão provável', 'Reembolsado pela plataforma - Outros']],   // 118: a classificação automática não muda o painel
  ];
  const SEM_DEFINITIVO = ['Verificando - Ag. Cliente', 'Cliente não retornou', 'Não respondido - Autorizado pelo líder'];
  app.get('/api/suporte-escalado/efetividade', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Central de E-mail IA'],
      summary: 'Painel de efetividade dos agentes na reversão de reembolso/chargeback (só admin ou gestor)',
      security: [{ bearerAuth: [] }],
      querystring: { type: 'object', properties: { dias: { type: 'integer', enum: [0, 7, 30, 90] }, de: { type: 'string' }, ate: { type: 'string' } } },
    },
  }, async (req) => {
    if (!req.usuario.admin && !req.usuario.gestorHumano) throw new ErroHttp(403, 'Só administradores e gestores veem o painel da equipe.');
    const periodo = lerPeriodo(req.query, 30);
    const { rows } = await memo(`efetividade:${periodo.chave}`, 60_000, () => query(
      `SELECT s.board_id, b.nome AS agente, coalesce(fi.tipo_resolucao, 'Não preenchido') AS tipo, count(*)::int AS n
         FROM email_ia.suporte_escalado s
         LEFT JOIN email_ia.suporte_escalado_ficha fi ON fi.suporte_escalado_id = s.id
         LEFT JOIN email_ia.suporte_escalado_boards b ON b.id = s.board_id
        WHERE s.ticket_mae_id IS NULL AND s.criado_em >= ${periodo.ini} AND s.criado_em < ${periodo.fim}
          AND s.origem IS DISTINCT FROM 'equipe'   -- 143: idem
          AND (s.tag_motivo IN ('reembolso', 'chargeback') OR fi.motivo_contato IN ('Reembolso', 'Chargeback'))
          AND coalesce(fi.tipo_resolucao, '') NOT IN ('Não envolve reembolso', 'Não reembolsado - Fora da garantia')   -- fora do painel: 'Não envolve reembolso' (4º momento, decisão do Lucas, 13/10) e 'Fora da garantia' (5º momento, 19/10: a negativa é regra da empresa, não efetividade do agente)
        GROUP BY 1, 2, 3`,
    ));
    const pct = (v, t) => (t ? Math.round((v / t) * 1000) / 10 : 0);
    const montar = (nome, board_id, linhas) => {
      const total = linhas.reduce((a, l) => a + l.n, 0);
      const cont = (tipos) => linhas.filter((l) => tipos.includes(l.tipo)).reduce((a, l) => a + l.n, 0);
      const itens = DESFECHOS.map(([chave, rotulo, tipos]) => { const n = cont(tipos); return { chave, rotulo, n, pct: pct(n, total) }; });
      const detalhe = ['Não preenchido', ...SEM_DEFINITIVO].map((rotulo) => { const n = cont([rotulo]); return { rotulo, n, pct: pct(n, total) }; });
      const semN = detalhe.reduce((a, d) => a + d.n, 0);
      return { board_id, agente: nome, total, itens, sem_classificacao: { n: semN, pct: pct(semN, total), detalhe } };
    };
    const porAgente = new Map();
    for (const r of rows) {
      const k = r.board_id ?? 0;
      if (!porAgente.has(k)) porAgente.set(k, { nome: r.agente ?? 'Sem agente', linhas: [] });
      porAgente.get(k).linhas.push(r);
    }
    const valor = (a, chave) => a.itens.find((i) => i.chave === chave).pct;
    const agentes = [...porAgente.entries()].map(([id, v]) => montar(v.nome, id || null, v.linhas))
      .sort((a, b) => valor(b, 'reversao_total') - valor(a, 'reversao_total') || valor(b, 'parcial') - valor(a, 'parcial')
        || valor(a, 'chargeback') - valor(b, 'chargeback') || b.total - a.total)
      .map((a, i) => ({ posicao: i + 1, ...a }));
    return { dias: periodo.dias ?? null, periodo: descreverPeriodo(periodo), equipe: montar('Equipe toda', null, rows), agentes };
  });
}
