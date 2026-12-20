/**
 * Vendas dos info produtos (Stripe) para o Pulso, o painel do time de info produto — 20/12/2026.
 *
 * Uma linha por cobrança: e-mail, tipo (avulsa, assinatura, renovação), valor, moeda, situação e datas. Nada de nome, telefone,
 * cliente ou mensagem de erro do Stripe. Só leitura.
 *
 * Auth: `Authorization: Bearer <chave>`. A chave é exclusiva do Pulso (não abre mais nada) e só o HASH (SHA-256) fica no código;
 * revogar é trocar o hash (ou a env `PULSO_API_KEY_SHA256`). Mesmo molde de acessoCompradores.js.
 */
import crypto from 'node:crypto';
import { query } from '../../server/db.js';
import { ErroHttp } from '../comum.js';

const HASH_TOKEN = (process.env.PULSO_API_KEY_SHA256 || 'd2c7172f48b93ed326f5c75939fe8e3fc2221d90d2c5a5d644bb8c34ee1ecf9f').trim();

function tokenValido(cabecalho) {
  const bruto = String(cabecalho ?? '').replace(/^Bearer\s+/i, '').trim();
  if (!bruto) return false;
  const a = crypto.createHash('sha256').update(bruto).digest();
  const b = Buffer.from(HASH_TOKEN, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const POR_PAGINA_PADRAO = 5000;
const POR_PAGINA_MAXIMO = 10000;
const RE_SLUG = /^[a-z0-9_-]{1,60}$/;

export default async function rotasPulsoVendas(app) {
  app.get('/api/pulso/info-vendas', {
    schema: {
      tags: ['Acesso'],
      summary: 'Vendas dos info produtos (Stripe) para o Pulso',
      description: 'Auth por `Authorization: Bearer` com a chave exclusiva do Pulso. Informe `produto` (slug de info_produtos, ex.: mindrenew, lungnew). '
        + 'Devolve uma cobrança por item, ordenada pela data do pagamento, paginada (`pagina`, `por_pagina`). Opcional: `desde` (data/hora ISO) devolve só '
        + 'o que mudou depois desse momento (venda nova, reembolso, disputa ou cancelamento).',
      querystring: {
        type: 'object',
        properties: {
          produto: { type: 'string', maxLength: 80 },
          pagina: { type: 'integer', minimum: 1, maximum: 100000, default: 1 },
          por_pagina: { type: 'integer', minimum: 1, maximum: POR_PAGINA_MAXIMO, default: POR_PAGINA_PADRAO },
          desde: { type: 'string', maxLength: 40 },
        },
      },
      security: [],
    },
  }, async (req, resposta) => {
    resposta.header('Cache-Control', 'no-store');
    if (!tokenValido(req.headers.authorization)) throw new ErroHttp(401, 'Chave ausente ou inválida.');

    const produto = String(req.query.produto ?? '').trim().toLowerCase();
    if (!RE_SLUG.test(produto)) throw new ErroHttp(400, 'Informe o produto (slug), ex.: ?produto=mindrenew.');
    const { rowCount } = await query('SELECT 1 FROM info_produtos WHERE slug = $1', [produto]);
    if (!rowCount) throw new ErroHttp(400, 'Produto desconhecido.');

    let desde = null;
    if (req.query.desde) {
      const d = new Date(req.query.desde);
      if (Number.isNaN(d.getTime())) throw new ErroHttp(400, '"desde" inválido: use data e hora ISO, ex.: 2026-12-20T10:00:00Z.');
      desde = d.toISOString();
    }
    const pagina = req.query.pagina ?? 1;
    const porPagina = req.query.por_pagina ?? POR_PAGINA_PADRAO;
    console.log(`[pulso-vendas] produto=${produto} pagina=${pagina} por_pagina=${porPagina}${desde ? ' desde' : ''}`);

    // Pede uma linha a mais só para saber se há próxima página.
    const { rows } = await query(
      `SELECT stripe_charge_id AS id, lower(trim(email)) AS email, tipo, valor_cents, moeda, status,
              pago_em, reembolsado_em, chargeback_em, assinatura_cancelada_em, atualizado_em
         FROM info_vendas
        WHERE produto_slug = $1 AND email IS NOT NULL AND trim(email) <> ''
          AND ($2::timestamptz IS NULL OR atualizado_em > $2)
        ORDER BY pago_em, id
        LIMIT $3 OFFSET $4`,
      [produto, desde, porPagina + 1, (pagina - 1) * porPagina],
    );
    return { produto, pagina, por_pagina: porPagina, tem_mais: rows.length > porPagina, vendas: rows.slice(0, porPagina) };
  });
}

/**
 * E-mails do pós-venda dos info produtos (os que levam o link de acesso do app) para o Pulso — 20/12/2026.
 *
 * Um item por e-mail da régua (venda × etapa): situação do envio (agendado, enviado, não enviado e o motivo) e, para o que saiu, o
 * que o Postmark confirmou (entregue, aberto, clicado, devolvido). Sem texto do e-mail, sem nome, sem telefone. Só leitura, mesma chave das vendas.
 */
export async function rotasPulsoEnvios(app) {
  app.get('/api/pulso/info-envios', {
    schema: {
      tags: ['Acesso'],
      summary: 'E-mails do pós-venda dos info produtos (com entrega confirmada pelo Postmark) para o Pulso',
      description: 'Auth por `Authorization: Bearer` com a chave exclusiva do Pulso. Informe `produto` (slug de info_produtos). Devolve um item por e-mail da régua, paginado.',
      querystring: {
        type: 'object',
        properties: {
          produto: { type: 'string', maxLength: 80 },
          pagina: { type: 'integer', minimum: 1, maximum: 100000, default: 1 },
          por_pagina: { type: 'integer', minimum: 1, maximum: POR_PAGINA_MAXIMO, default: POR_PAGINA_PADRAO },
        },
      },
      security: [],
    },
  }, async (req, resposta) => {
    resposta.header('Cache-Control', 'no-store');
    if (!tokenValido(req.headers.authorization)) throw new ErroHttp(401, 'Chave ausente ou inválida.');
    const produto = String(req.query.produto ?? '').trim().toLowerCase();
    if (!RE_SLUG.test(produto)) throw new ErroHttp(400, 'Informe o produto (slug), ex.: ?produto=mindrenew.');
    const { rowCount } = await query('SELECT 1 FROM info_produtos WHERE slug = $1', [produto]);
    if (!rowCount) throw new ErroHttp(400, 'Produto desconhecido.');
    const pagina = req.query.pagina ?? 1;
    const porPagina = req.query.por_pagina ?? POR_PAGINA_PADRAO;
    console.log(`[pulso-envios] produto=${produto} pagina=${pagina} por_pagina=${porPagina}`);

    const { rows } = await query(
      `SELECT n.id, lower(trim(n.email)) AS email, t.gatilho, t.ordem, n.status, n.motivo, n.enviar_em, n.enviado_em,
              ev.entregue_em, ev.aberto_em, ev.clicou_em, ev.devolvido_em, ev.devolvido_tipo
         FROM info_envios n
         JOIN info_etapas t ON t.id = n.etapa_id
         LEFT JOIN LATERAL (
              SELECT min(COALESCE(p.ocorreu_em, p.recebido_em)) FILTER (WHERE p.tipo = 'Delivery') AS entregue_em,
                     min(COALESCE(p.ocorreu_em, p.recebido_em)) FILTER (WHERE p.tipo = 'Open')     AS aberto_em,
                     min(COALESCE(p.ocorreu_em, p.recebido_em)) FILTER (WHERE p.tipo = 'Click')    AS clicou_em,
                     min(COALESCE(p.ocorreu_em, p.recebido_em)) FILTER (WHERE p.tipo = 'Bounce')   AS devolvido_em,
                     max(p.subtipo) FILTER (WHERE p.tipo = 'Bounce')                               AS devolvido_tipo
                FROM postmark_eventos p WHERE n.postmark_message_id IS NOT NULL AND p.message_id = n.postmark_message_id) ev ON true
        WHERE n.produto_slug = $1 AND n.email <> ''
        ORDER BY n.id
        LIMIT $2 OFFSET $3`,
      [produto, porPagina + 1, (pagina - 1) * porPagina],
    );
    return { produto, pagina, por_pagina: porPagina, tem_mais: rows.length > porPagina, envios: rows.slice(0, porPagina) };
  });
}
