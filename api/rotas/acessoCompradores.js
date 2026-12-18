/**
 * Lista de compradores de um produto para o app de membros (my.getneurorecall.com) — 23/11/2026, pedido do Gustavo.
 *
 * O app consulta de tempos em tempos quem tem acesso: um item por e-mail, com `ativo` = tem ao menos um pedido do
 * produto sem reembolso e sem chargeback. Só e-mail e situação: nada de nome, telefone, endereço ou valor.
 *
 * Auth: `Authorization: Bearer <chave>`. A chave é exclusiva desta rota (não abre o resto do SendTrace) e só o HASH
 * (SHA-256) fica no código; revogar é trocar o hash (ou a env `ACESSO_COMPRADORES_API_KEY_SHA256`). Mesmo molde da Recoverly.
 * O log registra produto e página, nunca e-mail.
 *
 * 18/12/2026: segunda chave, de escopo `info`, para os info produtos (MindRenew, NewLung). Mesma rota e mesmo formato, mas lê
 * `info_vendas` (Stripe) em vez de `disparos_pos_venda`; hash em `ACESSO_INFO_COMPRADORES_API_KEY_SHA256` (ou o do código).
 * Cada chave só enxerga os produtos do seu escopo.
 */
import crypto from 'node:crypto';
import { query } from '../../server/db.js';
import { ErroHttp } from '../comum.js';

// Uma chave por escopo: `nutras` lê os produtos físicos (disparos_pos_venda) e `info` lê os info produtos (info_vendas, do Stripe).
// Uma chave nunca abre o escopo da outra.
const HASHES = {
  nutras: (process.env.ACESSO_COMPRADORES_API_KEY_SHA256
    || '2456b08fc843ed5c6f54317a9ae61b505fadf2c4ee31241189d0afedc41471be').trim(),
  info: (process.env.ACESSO_INFO_COMPRADORES_API_KEY_SHA256
    || '711c0f2cc7cc166a2b47e1d21e077f5bf01989277f42dd7e16bc06a8e0cc9c7b').trim(),
};

/** Devolve o escopo da chave ('nutras' | 'info') ou null se não bate com nenhuma. */
function escopoDoToken(cabecalho) {
  const bruto = String(cabecalho ?? '').replace(/^Bearer\s+/i, '').trim();
  if (!bruto) return null;
  const a = crypto.createHash('sha256').update(bruto).digest();
  for (const [escopo, hash] of Object.entries(HASHES)) {
    const b = Buffer.from(hash, 'hex');
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return escopo;
  }
  return null;
}

const POR_PAGINA_PADRAO = 10000;
const POR_PAGINA_MAXIMO = 10000;
const RE_SLUG = /^[a-z0-9_-]{1,60}$/;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;

export default async function rotasAcessoCompradores(app) {
  app.get('/api/acesso/compradores', {
    schema: {
      tags: ['Acesso'],
      summary: 'Compradores de um produto (e-mail e situação) para o app de membros',
      description: 'Auth por `Authorization: Bearer` com a chave exclusiva desta rota. Informe `produto` (slug). Devolve um item por e-mail, '
        + 'em minúsculas, ordenado por e-mail, paginado (`pagina`, `por_pagina`); `ativo` é falso quando todos os pedidos do e-mail no produto '
        + 'foram reembolsados ou tiveram chargeback. Opcionais: `desde` (data/hora ISO) devolve só quem teve pedido, reembolso ou chargeback '
        + 'depois desse momento; `email` consulta uma pessoa só. Só e-mail e situação.',
      querystring: {
        type: 'object',
        properties: {
          produto: { type: 'string', maxLength: 80 },
          pagina: { type: 'integer', minimum: 1, maximum: 100000, default: 1 },
          por_pagina: { type: 'integer', minimum: 1, maximum: POR_PAGINA_MAXIMO, default: POR_PAGINA_PADRAO },
          desde: { type: 'string', maxLength: 40 },
          email: { type: 'string', maxLength: 320 },
        },
      },
      security: [],
    },
  }, async (req, resposta) => {
    resposta.header('Cache-Control', 'no-store');
    const escopo = escopoDoToken(req.headers.authorization);
    if (!escopo) throw new ErroHttp(401, 'Chave ausente ou inválida.');

    const produto = String(req.query.produto ?? '').trim().toLowerCase();
    if (!RE_SLUG.test(produto)) {
      throw new ErroHttp(400, `Informe o produto (slug), ex.: ?produto=${escopo === 'info' ? 'mindrenew' : 'neurorecallpro'}.`);
    }
    // Produto de outro escopo responde igual a produto que não existe: a chave não revela o que não é dela.
    const { rowCount } = escopo === 'info'
      ? await query('SELECT 1 FROM info_produtos WHERE slug = $1 AND ativo', [produto])
      : await query("SELECT 1 FROM produtos WHERE slug = $1 AND slug <> '*'", [produto]);
    if (!rowCount) throw new ErroHttp(400, 'Produto desconhecido.');

    const emailUnico = req.query.email ? String(req.query.email).trim().toLowerCase() : null;
    if (emailUnico && !EMAIL_RE.test(emailUnico)) throw new ErroHttp(400, 'E-mail inválido.');

    let desde = null;
    if (req.query.desde && escopo === 'info') {
      throw new ErroHttp(400, 'Os info produtos não aceitam "desde": a lista traz só quem tem acesso agora, então peça a lista inteira.');
    }
    if (req.query.desde) {
      const d = new Date(req.query.desde);
      if (Number.isNaN(d.getTime())) throw new ErroHttp(400, '"desde" inválido: use data e hora ISO, ex.: 2026-11-23T10:00:00Z.');
      desde = d.toISOString();
    }

    const pagina = req.query.pagina ?? 1;
    const porPagina = req.query.por_pagina ?? POR_PAGINA_PADRAO;
    console.log(`[acesso-compradores] produto=${produto} pagina=${pagina} por_pagina=${porPagina}${desde ? ' desde' : ''}${emailUnico ? ' email' : ''}`);

    // Pede uma linha a mais só para saber se há próxima página.
    const params = [produto, emailUnico, desde, porPagina + 1, (pagina - 1) * porPagina];
    const { rows } = escopo === 'info'
      // Info produtos (Stripe): só entra quem tem acesso VÁLIDO agora = cobrança aprovada (paga ou só parcialmente reembolsada).
      // Reembolso total, disputa e cobrança recusada ficam de fora. Assinatura e renovação valem 31 dias a partir da cobrança:
      // passou disso, o e-mail some da lista e só volta com uma nova cobrança (renovação). Compra avulsa não vence.
      ? await query(
        `SELECT lower(trim(email)) AS email
           FROM info_vendas
          WHERE produto_slug = $1
            AND status IN ('pago', 'reembolso_parcial')
            AND (tipo = 'avulsa' OR pago_em + interval '31 days' > now())
            AND email IS NOT NULL AND trim(email) <> ''
            AND ($2::text IS NULL OR lower(trim(email)) = $2)
          GROUP BY 1
          ORDER BY 1
          LIMIT $3 OFFSET $4`,
        [produto, emailUnico, porPagina + 1, (pagina - 1) * porPagina],
      )
      : await query(
        `SELECT lower(trim(email)) AS email,
                bool_or(reembolsado_em IS NULL AND chargeback_em IS NULL) AS ativo
           FROM disparos_pos_venda
          WHERE produto_slug = $1
            AND email IS NOT NULL AND trim(email) <> ''
            AND ($2::text IS NULL OR lower(trim(email)) = $2)
          GROUP BY 1
         HAVING ($3::timestamptz IS NULL OR greatest(max(criado_em), max(reembolsado_em), max(chargeback_em)) > $3)
          ORDER BY 1
          LIMIT $4 OFFSET $5`,
        params,
      );

    const temMais = rows.length > porPagina;
    return {
      produto,
      pagina,
      por_pagina: porPagina,
      tem_mais: temMais,
      // Nos info produtos todo e-mail da lista tem acesso válido (`ativo` sempre true, só para manter o mesmo formato).
      compradores: rows.slice(0, porPagina).map((r) => ({ email: r.email, ativo: escopo === 'info' ? true : r.ativo })),
    };
  });
}
