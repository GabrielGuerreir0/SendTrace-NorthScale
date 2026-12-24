/**
 * Pedido mais recente de um cliente, ligado ao pedido do dash (external_id) — usado pela retenção (P10) e pela ficha do Suporte Humano.
 * `chargeback_em` vem do dash (dash_vendas.cb_em) quando o pedido já virou chargeback; senão null.
 */

import { query } from '../server/db.js';

export async function pedidoDoCliente(email) {
  const { rows } = await query(
    `SELECT d.transacao_id, lower(btrim(d.plataforma)) AS plataforma, d.produto, d.criado_em,
            x.external_id AS externo_id, x.valor::float AS valor_usd, x.chargeback AS chargeback, x.cb_em AS chargeback_em
     FROM disparos_pos_venda d
     LEFT JOIN LATERAL (
       SELECT p.external_id, v.valor, v.chargeback, v.cb_em FROM dash_pedidos p
       JOIN dash_vendas v ON v.plataforma = p.plataforma AND v.external_id = p.external_id
       WHERE p.plataforma = lower(btrim(d.plataforma))
         AND ((p.plataforma = 'digistore24' AND p.session_id = d.transacao_id)
           OR (p.plataforma <> 'digistore24' AND p.external_id = d.transacao_id))
       ORDER BY p.funnel_step NULLS LAST LIMIT 1) x ON true
     WHERE lower(d.email) = lower($1) AND d.transacao_id IS NOT NULL AND btrim(d.plataforma) NOT IN ('', 'teste')
     ORDER BY d.criado_em DESC LIMIT 1`,
    [email],
  ).catch(() => ({ rows: [] }));
  return rows[0] ?? null;
}

/**
 * Plataforma da compra mais recente de CADA e-mail, em lote (uma consulta, pelo índice lower(email)) — a mesma regra da ficha (`pedidoDoCliente`), para a
 * lista do Suporte Humano e os cards do Kanban mostrarem a tag da plataforma antes de abrir o ticket (pedido do Lucas, 09/12/2026).
 * Devolve Map(email em minúsculas → plataforma em minúsculas); e-mail sem compra identificada fica de fora. Erro de banco vira Map vazio (a tela só fica sem a tag).
 */
export async function plataformasPorEmail(emails) {
  const lista = [...new Set((emails ?? []).filter(Boolean).map((e) => String(e).toLowerCase()))];
  if (!lista.length) return new Map();
  const { rows } = await query(
    `SELECT DISTINCT ON (lower(email)) lower(email) AS email, lower(btrim(plataforma)) AS plataforma
       FROM disparos_pos_venda
      WHERE lower(email) = ANY($1) AND transacao_id IS NOT NULL AND btrim(plataforma) NOT IN ('', 'teste')
      ORDER BY lower(email), criado_em DESC`,
    [lista],
  ).catch(() => ({ rows: [] }));
  return new Map(rows.map((r) => [r.email, r.plataforma]));
}

/**
 * Info produtos (MindRenew, NewLung — migração 155) que cada e-mail comprou ou tentou comprar, em lote (índice lower(email) de info_vendas).
 * Devolve Map(email em minúsculas → [{ slug, nome }]); quem nunca passou por um info produto fica de fora. Erro de banco (ex.: tabela ainda não criada) vira Map vazio.
 */
export async function infoProdutosPorEmail(emails, { db = { query } } = {}) {
  const lista = [...new Set((emails ?? []).filter(Boolean).map((e) => String(e).toLowerCase()))];
  if (!lista.length) return new Map();
  // 24/12: além de slug e nome, leva o que o agente precisa para orientar o login (link do app, situação do acesso). Regra do acesso = a do app
  // (api/rotas/acessoCompradores.js): venda aprovada; assinatura/renovação vale 31 dias da cobrança; reembolso total, disputa e recusa ficam fora.
  const { rows } = await db.query(
    `SELECT lower(v.email) AS email, p.slug, p.nome, p.acesso_url,
            bool_or(v.status IN ('pago', 'reembolso_parcial') AND (v.tipo = 'avulsa' OR v.pago_em > now() - interval '31 days')) AS acesso_ativo,
            (array_agg(v.status ORDER BY v.pago_em DESC))[1] AS ultimo_status,
            (array_agg(v.tipo ORDER BY v.pago_em DESC))[1] AS ultimo_tipo,
            ((array_agg(v.assinatura_cancelada_em ORDER BY v.pago_em DESC))[1] IS NOT NULL) AS cancelada
       FROM info_vendas v JOIN info_produtos p ON p.slug = v.produto_slug
      WHERE lower(v.email) = ANY($1)
      GROUP BY lower(v.email), p.slug, p.nome, p.acesso_url
      ORDER BY p.nome`,
    [lista],
  ).catch(() => ({ rows: [] }));
  const mapa = new Map();
  for (const r of rows) {
    if (!mapa.has(r.email)) mapa.set(r.email, []);
    mapa.get(r.email).push({
      slug: r.slug, nome: r.nome, acesso_url: r.acesso_url, email_compra: r.email,
      ...situacaoDoAcessoInfo(r),
    });
  }
  return mapa;
}

/** Situação do acesso de um info produto a partir da última cobrança: { acesso: 'ativo'|'sem_acesso', motivo, cancelada }. */
export function situacaoDoAcessoInfo({ acesso_ativo: ativo, ultimo_status: status, ultimo_tipo: tipo, cancelada }) {
  if (ativo) return { acesso: 'ativo', motivo: null, cancelada: !!cancelada };
  const motivo = status === 'reembolsado' ? 'reembolsado'
    : status === 'disputa' ? 'disputa'
      : status === 'falhou' ? 'recusado'
        : (status === 'pago' || status === 'reembolso_parcial') && tipo !== 'avulsa' ? 'vencido'
          : 'sem_compra_aprovada';
  return { acesso: 'sem_acesso', motivo, cancelada: !!cancelada };
}
