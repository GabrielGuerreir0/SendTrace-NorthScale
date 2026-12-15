/**
 * Info produtos (MindRenew, NewLung) — vendas lidas do Stripe (migração 155). Roda a cada 5 min (api/servidor.js). Nasce DESLIGADA
 * (`info_stripe_ativo` em config_disparos) e sem a chave STRIPE_API_KEY (restrita, só leitura) não faz nada. Nunca lança: erro vira log.
 *
 *   1. Cobranças: `GET /v1/charges` das últimas horas (na 1ª vez, `info_stripe_dias_retroativos` dias) → uma linha por charge em `info_vendas`
 *      (upsert por stripe_charge_id; reprocessar é seguro).
 *   2. Eventos: charge.refunded, charge.dispute.created e customer.subscription.deleted atualizam a linha da venda. O Stripe guarda os eventos
 *      30 dias; o marcador `info_stripe_eventos_desde` evita ler duas vezes.
 *
 * Como achar o produto (a Kashpay cria as cobranças assim):
 *   · venda avulsa: a descrição vem "<Nome do cliente> - <Nome do produto>" → casa com `info_produtos.palavra_chave`;
 *   · "Criação de assinatura" (e renovações): a cobrança não diz o produto → busca as assinaturas do cliente e usa a do mesmo valor.
 * Sem produto reconhecido a linha fica com produto_slug NULL (não some: dá para ver e corrigir).
 */
import { query } from '../../server/db.js';
import { achaProduto, escolheAssinatura, normalizaCobranca } from './normaliza.js';

const BASE = 'https://api.stripe.com/v1';
const HORAS_REPASSE = 48;      // cada rodada relê as cobranças das últimas 48 h (pega a mudança de status de uma cobrança recente)
let rodando = false;

async function stripeGet(caminho, chave) {
  const r = await fetch(`${BASE}/${caminho}`, { headers: { Authorization: `Bearer ${chave}`, 'User-Agent': 'sendtrace-info-produto/1.0' }, signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`Stripe ${r.status} em ${caminho.split('?')[0]}`);
  return r.json();
}

async function paginar(caminho, chave, maxPaginas = 40) {
  const todos = [];
  let depois = null;
  for (let i = 0; i < maxPaginas; i++) {
    const d = await stripeGet(`${caminho}${depois ? `&starting_after=${depois}` : ''}`, chave);
    todos.push(...d.data);
    if (!d.has_more || !d.data.length) break;
    depois = d.data[d.data.length - 1].id;
  }
  return todos;
}

async function cfg() {
  const { rows } = await query(`SELECT chave, valor FROM config_disparos WHERE chave IN ('info_stripe_ativo', 'info_stripe_dias_retroativos', 'info_stripe_eventos_desde')`);
  const c = Object.fromEntries(rows.map((r) => [r.chave, r.valor]));
  const dias = Number(c.info_stripe_dias_retroativos);
  return { ativo: c.info_stripe_ativo === 'true', dias: Number.isFinite(dias) && dias > 0 ? Math.min(dias, 90) : 30, eventosDesde: Number(c.info_stripe_eventos_desde) || 0 };
}

const UPSERT = `
  INSERT INTO info_vendas (stripe_charge_id, stripe_customer_id, stripe_payment_intent_id, stripe_subscription_id, email, nome, telefone, produto_slug,
                           produto_nome_stripe, tipo, valor_cents, moeda, status, erro, pago_em)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
  ON CONFLICT (stripe_charge_id) DO UPDATE SET
    status = CASE WHEN info_vendas.status IN ('reembolsado', 'disputa') AND EXCLUDED.status = 'pago' THEN info_vendas.status ELSE EXCLUDED.status END,
    erro = EXCLUDED.erro,
    produto_slug = coalesce(info_vendas.produto_slug, EXCLUDED.produto_slug),
    produto_nome_stripe = coalesce(info_vendas.produto_nome_stripe, EXCLUDED.produto_nome_stripe),
    stripe_subscription_id = coalesce(info_vendas.stripe_subscription_id, EXCLUDED.stripe_subscription_id),
    email = CASE WHEN info_vendas.email = '' THEN EXCLUDED.email ELSE info_vendas.email END,
    nome = coalesce(info_vendas.nome, EXCLUDED.nome), telefone = coalesce(info_vendas.telefone, EXCLUDED.telefone),
    atualizado_em = now()
  RETURNING (xmax = 0) AS nova`;

/** 1. Cobranças. Devolve { lidas, novas, sem_produto }. */
export async function sincronizarCobrancas(chave, c, log) {
  const { rows: produtos } = await query('SELECT slug, palavra_chave FROM info_produtos WHERE ativo');
  const nomes = Object.fromEntries((await paginar('products?limit=100', chave, 3)).map((p) => [p.id, p.name]));
  const { rows: [ult] } = await query('SELECT max(pago_em) AS ult FROM info_vendas');
  const desde = ult?.ult ? Math.floor(new Date(ult.ult).getTime() / 1000) - HORAS_REPASSE * 3600 : Math.floor(Date.now() / 1000) - c.dias * 86400;
  const charges = await paginar(`charges?limit=100&created[gte]=${desde}&expand[]=data.customer`, chave);
  const cacheAssin = new Map();
  let novas = 0, semProduto = 0;
  for (const ch of charges) {
    const cli = typeof ch.customer === 'object' && ch.customer ? ch.customer : null;
    let assin = null;
    const descr = String(ch.description || '');
    const resto = descr.includes(' - ') ? descr.split(' - ').slice(1).join(' - ') : '';
    if (cli?.id && !achaProduto(resto, produtos)) {
      if (!cacheAssin.has(cli.id)) cacheAssin.set(cli.id, (await stripeGet(`subscriptions?customer=${cli.id}&status=all&limit=20`, chave)).data);
      assin = escolheAssinatura(cacheAssin.get(cli.id), ch.amount, ch.created);
    }
    const v = normalizaCobranca(ch, { produtos, nomesProduto: nomes, assinaturaDoCliente: assin });
    if (!v.email) { log?.(`Stripe: cobrança ${ch.id} sem e-mail — ignorada`); continue; }
    const { rows: [r] } = await query(UPSERT, [v.stripe_charge_id, v.stripe_customer_id, v.stripe_payment_intent_id, v.stripe_subscription_id, v.email, v.nome, v.telefone,
      v.produto_slug, v.produto_nome_stripe, v.tipo, v.valor_cents, v.moeda, v.status, v.erro, v.pago_em]);
    if (r?.nova) novas++;
    if (!v.produto_slug) semProduto++;
  }
  return { lidas: charges.length, novas, sem_produto: semProduto };
}

/** 2. Reembolso, disputa e cancelamento de assinatura (eventos). Devolve { eventos }. */
export async function sincronizarEventos(chave, c) {
  const desde = c.eventosDesde || Math.floor(Date.now() / 1000) - 29 * 86400;
  const tipos = ['charge.refunded', 'charge.dispute.created', 'customer.subscription.deleted'].map((t) => `types[]=${t}`).join('&');
  const eventos = (await paginar(`events?limit=100&created[gte]=${desde}&${tipos}`, chave)).sort((a, b) => a.created - b.created);
  for (const e of eventos) {
    const o = e.data?.object || {};
    const quando = new Date(e.created * 1000).toISOString();
    if (e.type === 'charge.refunded') {
      await query(`UPDATE info_vendas SET status = CASE WHEN $2 >= valor_cents THEN 'reembolsado' ELSE 'reembolso_parcial' END,
                          reembolsado_em = coalesce(reembolsado_em, $3::timestamptz), atualizado_em = now()
                    WHERE stripe_charge_id = $1 AND status <> 'disputa'`, [o.id, o.amount_refunded || 0, quando]);
    } else if (e.type === 'charge.dispute.created') {
      await query(`UPDATE info_vendas SET status = 'disputa', chargeback_em = coalesce(chargeback_em, $2::timestamptz), atualizado_em = now() WHERE stripe_charge_id = $1`, [o.charge, quando]);
    } else if (e.type === 'customer.subscription.deleted') {
      await query(`UPDATE info_vendas SET assinatura_cancelada_em = coalesce(assinatura_cancelada_em, $2::timestamptz), atualizado_em = now()
                    WHERE stripe_customer_id = $1 AND tipo IN ('assinatura', 'renovacao') AND (stripe_subscription_id IS NULL OR stripe_subscription_id = $3)`, [o.customer, quando, o.id]);
    }
  }
  const ultimo = eventos.length ? eventos[eventos.length - 1].created : null;
  if (ultimo) await query(`INSERT INTO config_disparos (chave, valor) VALUES ('info_stripe_eventos_desde', $1) ON CONFLICT (chave) DO UPDATE SET valor = EXCLUDED.valor`, [String(ultimo + 1)]);
  return { eventos: eventos.length };
}

/** Uma rodada. Só roda ligada e com a chave; uma por vez. */
export async function rodarInfoStripe({ log = () => {} } = {}) {
  if (rodando) return { rodou: false, motivo: 'já em andamento' };
  const chave = process.env.STRIPE_API_KEY || '';
  if (!chave) return { rodou: false, motivo: 'sem STRIPE_API_KEY' };
  rodando = true;
  try {
    const c = await cfg();
    if (!c.ativo) return { rodou: false, motivo: 'desligada' };
    const cobrancas = await sincronizarCobrancas(chave, c, log);
    const eventos = await sincronizarEventos(chave, c);
    return { rodou: true, ...cobrancas, ...eventos };
  } catch (err) {
    log(`info_stripe: ${err.message}`);
    return { rodou: false, motivo: err.message };
  } finally { rodando = false; }
}
