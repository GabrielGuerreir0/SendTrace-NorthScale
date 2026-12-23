/**
 * Suporte IA › IA em conversa (pedido do Lucas, 23/12/2026) — só leitura.
 *
 * Mostra, por cliente, a conversa que a IA de respostas está tendo ANTES de virar card no Suporte Humano: quem a IA já respondeu, quem está esperando
 * a IA, quem está esperando o cliente e quem já foi escalado. Fonte: email_ia.emails (a resposta da IA fica na própria linha do e-mail do cliente:
 * resposta_automatica / resposta_sugerida / resposta_enviada_em), email_ia.tickets, email_ia.suporte_escalado (o card) e
 * email_ia.execucoes_resposta_automatica (a etapa em que a IA está agora).
 */
import { query as consultaReal } from '../server/db.js';

export const bancoReal = { query: consultaReal };

export const ESTADOS = ['aguardando_ia', 'aguardando_cliente', 'escalada', 'resolvida'];
export const ROTULOS = {
  aguardando_ia: 'Cliente respondeu — a IA vai responder',
  aguardando_cliente: 'IA respondeu — esperando o cliente',
  escalada: 'Escalada — virou card no Suporte Humano',
  resolvida: 'Resolvida',
};

const SQL_LISTA = `
WITH base AS (
  SELECT lower(e.remetente_email) AS email,
         max(e.remetente_nome) AS nome,
         count(*)::int AS emails,
         count(*) FILTER (WHERE e.resposta_automatica AND e.resposta_enviada_em IS NOT NULL)::int AS respostas_ia,
         min(e.resposta_enviada_em) FILTER (WHERE e.resposta_automatica) AS primeira_ia_em,
         max(e.resposta_enviada_em) FILTER (WHERE e.resposta_automatica) AS ultima_ia_em,
         max(e.data_email) FILTER (WHERE e.pede_resposta) AS ultimo_pedido_cliente_em,
         max(e.data_email) AS ultimo_email_em
    FROM email_ia.emails e
   WHERE e.plataforma_origem IS NULL AND e.remetente_email IS NOT NULL
   GROUP BY 1
  HAVING max(e.resposta_enviada_em) FILTER (WHERE e.resposta_automatica) >= now() - make_interval(days => $1::int)
)
SELECT b.*, t.status AS ticket_status, t.resolvido_em, t.resolvido_por,
       c.id AS card_id, c.status AS card_status, c.criado_em AS card_criado_em, c.finalizado_em AS card_finalizado_em, c.board_nome,
       x.etapa, x.detalhe AS etapa_detalhe, x.atualizado_em AS etapa_em
  FROM base b
  LEFT JOIN email_ia.tickets t ON t.remetente_email = b.email
  LEFT JOIN LATERAL (
    SELECT s.id, s.status, s.criado_em, s.finalizado_em, bo.nome AS board_nome
      FROM email_ia.suporte_escalado s
      LEFT JOIN email_ia.suporte_escalado_boards bo ON bo.id = s.board_id
     WHERE lower(s.remetente_email) = b.email
     ORDER BY s.criado_em DESC LIMIT 1) c ON true
  LEFT JOIN LATERAL (
    SELECT r.etapa, r.detalhe, r.atualizado_em
      FROM email_ia.execucoes_resposta_automatica r
     WHERE lower(r.remetente_email) = b.email
     ORDER BY r.atualizado_em DESC LIMIT 1) x ON true
 ORDER BY b.ultima_ia_em DESC
 LIMIT 3000`;

/** Em que pé está a conversa. A ordem importa: card depois da 1ª resposta da IA = escalada; resolvido depois da última resposta = resolvida. */
export function estadoDaConversa(l) {
  const t = (v) => (v ? new Date(v).getTime() : null);
  const primeiraIA = t(l.primeira_ia_em), ultimaIA = t(l.ultima_ia_em), pedido = t(l.ultimo_pedido_cliente_em);
  if (l.card_id && primeiraIA !== null && t(l.card_criado_em) >= primeiraIA) return 'escalada';
  if (l.ticket_status === 'resolvido' && t(l.resolvido_em) !== null && t(l.resolvido_em) >= ultimaIA) return 'resolvida';
  if (pedido !== null && ultimaIA !== null && pedido > ultimaIA) return 'aguardando_ia';
  return 'aguardando_cliente';
}

/** O que a IA está fazendo agora, em português, só quando o cliente espera por ela. */
function textoEtapa(l, estado) {
  if (estado !== 'aguardando_ia' || !l.etapa) return null;
  return String(l.etapa_detalhe || l.etapa).slice(0, 160);
}

function itemLista(l) {
  const estado = estadoDaConversa(l);
  return {
    email: l.email,
    nome: l.nome || null,
    estado,
    emails: l.emails,
    respostas_ia: l.respostas_ia,
    primeira_ia_em: l.primeira_ia_em,
    ultima_ia_em: l.ultima_ia_em,
    ultimo_email_cliente_em: l.ultimo_email_em,
    etapa: textoEtapa(l, estado),
    card: l.card_id && estado === 'escalada'
      ? { id: l.card_id, board: l.board_nome || null, status: l.card_status, criado_em: l.card_criado_em, finalizado: Boolean(l.card_finalizado_em) }
      : null,
  };
}

/**
 * Lista as conversas em que a IA já respondeu nos últimos `dias`. `contagens` vale para o período todo (antes do filtro de estado e da busca),
 * para os chips mostrarem o tamanho de cada grupo.
 */
export async function listarConversas(db, { dias = 30, estado = null, q = '', limite = 100 } = {}) {
  const d = Math.min(Math.max(Number.parseInt(dias, 10) || 30, 1), 365);
  const lim = Math.min(Math.max(Number.parseInt(limite, 10) || 100, 1), 500);
  const { rows } = await db.query(SQL_LISTA, [d]);
  const todas = rows.map(itemLista);
  const contagens = { total: todas.length };
  for (const e of ESTADOS) contagens[e] = todas.filter((i) => i.estado === e).length;
  const busca = String(q ?? '').trim().toLowerCase();
  let itens = todas;
  if (ESTADOS.includes(estado)) itens = itens.filter((i) => i.estado === estado);
  if (busca) itens = itens.filter((i) => i.email.includes(busca) || (i.nome ?? '').toLowerCase().includes(busca));
  // Quem espera a IA primeiro, depois quem espera o cliente, depois os encerrados; dentro de cada grupo, o mais recente.
  const peso = { aguardando_ia: 0, aguardando_cliente: 1, escalada: 2, resolvida: 3 };
  itens = [...itens].sort((a, b) => peso[a.estado] - peso[b.estado] || new Date(b.ultima_ia_em) - new Date(a.ultima_ia_em));
  return { dias: d, contagens, itens: itens.slice(0, lim), cortado: itens.length > lim };
}

/** A IA de respostas está ligada? Só lê: escalonamento total (V2 no ar) e a chave da página Configurações da IA, quando a migração 157 existe. */
export async function situacaoDaIA(db) {
  let escalonamentoTotal = null;
  try {
    const { rows } = await db.query("SELECT valor FROM email_ia.config WHERE chave = 'escalonamento_total_ativo'");
    escalonamentoTotal = rows[0] ? String(rows[0].valor).toLowerCase() === 'true' : false;
  } catch { /* sem a chave: segue sem a informação */ }
  let chavePagina = null;
  try {
    const { rows } = await db.query("SELECT ativo FROM email_ia.ia_agentes WHERE chave = 'resposta_pendentes'");
    chavePagina = rows[0] ? Boolean(rows[0].ativo) : null;
  } catch { /* migração 157 ainda não rodou */ }
  let ultima = null;
  try {
    const { rows } = await db.query('SELECT max(resposta_enviada_em) AS ultima FROM email_ia.emails WHERE resposta_automatica');
    ultima = rows[0]?.ultima ?? null;
  } catch { /* idem */ }
  return { escalonamento_total: escalonamentoTotal, chave_da_pagina: chavePagina, ultima_resposta_automatica_em: ultima, respondendo: escalonamentoTotal === false && chavePagina === true };
}

/** A conversa de um cliente: os e-mails dele e, em cada um, a resposta da IA (se houve), mais o card e a etapa atual. Sem anexos nem dados de pedido. */
export async function conversaDoCliente(db, emailBruto) {
  const email = String(emailBruto ?? '').trim().toLowerCase();
  if (!email || email.length > 254 || !email.includes('@')) return null;
  const { rows: emails } = await db.query(
    `SELECT id, data_email, remetente_nome, remetente_email, left(corpo_texto, 6000) AS corpo_texto, pede_resposta,
            resposta_automatica, resposta_sugerida, resposta_enviada_em, erro_resposta_automatica
       FROM email_ia.emails
      WHERE lower(remetente_email) = $1 AND plataforma_origem IS NULL
      ORDER BY data_email ASC LIMIT 200`, [email]);
  if (!emails.length) return null;
  const { rows: [ticket] } = await db.query('SELECT status, resumo_conversa, resolvido_em, resolvido_por, boas_vindas_enviada_em FROM email_ia.tickets WHERE remetente_email = $1', [email]);
  const { rows: [card] } = await db.query(
    `SELECT s.id, s.status, s.criado_em, s.finalizado_em, s.motivo_escalonamento, s.resumo_conversa, bo.nome AS board
       FROM email_ia.suporte_escalado s LEFT JOIN email_ia.suporte_escalado_boards bo ON bo.id = s.board_id
      WHERE lower(s.remetente_email) = $1 ORDER BY s.criado_em DESC LIMIT 1`, [email]);
  const { rows: [execucao] } = await db.query(
    `SELECT etapa, detalhe, atualizado_em FROM email_ia.execucoes_resposta_automatica WHERE lower(remetente_email) = $1 ORDER BY atualizado_em DESC LIMIT 1`, [email]);
  return { email, nome: emails.find((e) => e.remetente_nome)?.remetente_nome ?? null, emails, ticket: ticket ?? null, card: card ?? null, execucao: execucao ?? null };
}
