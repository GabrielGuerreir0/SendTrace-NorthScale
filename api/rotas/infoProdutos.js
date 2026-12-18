/**
 * Aba "Info produtos" (migrações 155/156) — MindRenew e NewLung. PAINEL (sessão; página 'infoprodutos'); editar o fluxo e mandar teste exige administrador OU a permissão 'infoprodutoseditar' (✎ Acessos); ligar/desligar o envio geral é só do administrador.
 *   GET  /api/info-produtos/resumo/   → chaves (Stripe, envio), vendas por produto, envios por status, o que está na fila por etapa
 *   GET  /api/info-produtos/vendas/   → últimas vendas lidas do Stripe (?produto=slug|sem_produto&limite=)
 *   GET  /api/info-produtos/etapas/   → etapas do pós-venda (inclusive desativadas) + variáveis permitidas
 *   POST /api/info-produtos/etapas/   → cria ou edita uma etapa (id no corpo = edita)
 *   POST /api/info-produtos/config/   → { stripe_ativo?, envio_ativo? } — ligar o envio grava `info_envio_desde` = agora (nada do passado sai)
 *   POST /api/info-produtos/teste/    → { etapa_id, para, produto_slug? } — manda a etapa de exemplo para um endereço
 *   GET  /api/info-produtos/painel/   → Visão geral: indicadores, vendas/receita/e-mails por dia (14 dias, fuso de São Paulo), insights e "precisa de atenção"
 *   GET  /api/info-produtos/envios/   → e-mails do pós-venda (?status=&etapa_id=&limite=)
 *   POST /api/info-produtos/previa/   → { assunto, corpo_texto, produto_slug? } — o e-mail como o cliente recebe (HTML), com dados de exemplo
 */
import { query } from '../../server/db.js';
import { ErroHttp } from '../comum.js';
import { podeEditarInfoProduto } from '../acessoPaginas.js';
import { enviarTeste } from '../infoProduto/envio.js';
import { GATILHOS, VARIAVEIS, montarEmail, validarEtapa } from '../infoProduto/modelo.js';
import { atencaoDoPainel, insightsDoPainel } from '../infoProduto/painel.js';

const RE_EMAIL = /^[^@\s,;]{1,120}@[^@\s,;]{1,120}\.[^@\s,;]{2,20}$/;
const CHAVES = ['info_stripe_ativo', 'info_envio_ativo', 'info_envio_desde', 'info_envio_inicio', 'info_envio_max_rodada', 'info_stripe_dias_retroativos'];
const lerCfg = async () => Object.fromEntries((await query('SELECT chave, valor FROM config_disparos WHERE chave = ANY($1)', [CHAVES])).rows.map((r) => [r.chave, r.valor]));
const gravaCfg = (chave, valor) => query('INSERT INTO config_disparos (chave, valor) VALUES ($1, $2) ON CONFLICT (chave) DO UPDATE SET valor = EXCLUDED.valor', [chave, valor]);

export default async function rotasInfoProdutos(app) {
  const sessao = { onRequest: [app.exigirSessao] };
  const admin = { onRequest: [app.exigirAdmin] };
  const tag = ['Info produtos'];

  app.get('/api/info-produtos/resumo/', { ...sessao, schema: { tags: tag, summary: 'Info produtos — chaves, vendas, envios e fila' } }, async () => {
    const [cfg, produtos, vendas, envios, fila, semProduto] = await Promise.all([
      lerCfg(),
      query('SELECT slug, nome, acesso_url, email_remetente, garantia_dias, ativo FROM info_produtos ORDER BY nome'),
      query(`SELECT produto_slug, count(*) FILTER (WHERE status = 'pago')::int AS pagas, count(*) FILTER (WHERE status = 'falhou')::int AS falhas,
                    count(*) FILTER (WHERE status IN ('reembolsado', 'reembolso_parcial'))::int AS reembolsos, count(*) FILTER (WHERE status = 'disputa')::int AS disputas,
                    count(*) FILTER (WHERE status = 'pago' AND pago_em >= now() - interval '7 days')::int AS pagas_7d,
                    coalesce(sum(valor_cents) FILTER (WHERE status = 'pago'), 0)::bigint AS pago_cents, max(pago_em) AS ultima
               FROM info_vendas WHERE produto_slug IS NOT NULL GROUP BY 1`),
      query(`SELECT status, count(*)::int AS n FROM info_envios GROUP BY 1 ORDER BY 2 DESC`),
      query(`SELECT e.id AS etapa_id, e.nome, e.ativo, count(*)::int AS n, min(n.enviar_em) AS primeiro, max(n.enviar_em) AS ultimo
               FROM info_envios n JOIN info_etapas e ON e.id = n.etapa_id WHERE n.status = 'fila' GROUP BY 1, 2, 3 ORDER BY 1`),
      query(`SELECT count(*)::int AS n FROM info_vendas WHERE produto_slug IS NULL`),
    ]);
    return { config: cfg, produtos: produtos.rows, vendas: vendas.rows, envios: envios.rows, fila: fila.rows, vendas_sem_produto: semProduto.rows[0].n,
      stripe_configurado: Boolean(process.env.STRIPE_API_KEY), postmark_configurado: Boolean(process.env.POSTMARK_SERVER_TOKEN) };
  });

  app.get('/api/info-produtos/vendas/', { ...sessao, schema: { tags: tag, summary: 'Info produtos — últimas vendas lidas do Stripe' } }, async (req) => {
    const limite = Math.min(Math.max(Number(req.query?.limite) || 100, 1), 500);
    const produto = String(req.query?.produto ?? '');
    const valores = [limite];
    let filtro = '';
    if (produto === 'sem_produto') filtro = 'WHERE v.produto_slug IS NULL';
    else if (produto) { valores.push(produto); filtro = 'WHERE v.produto_slug = $2'; }
    const { rows } = await query(
      `SELECT v.id, v.email, v.nome, v.produto_slug, p.nome AS produto, v.tipo, v.valor_cents, v.moeda, v.status, v.erro, v.pago_em, v.reembolsado_em, v.chargeback_em, v.assinatura_cancelada_em,
              (SELECT count(*)::int FROM info_envios n WHERE n.venda_id = v.id AND n.status = 'enviado') AS emails_enviados
         FROM info_vendas v LEFT JOIN info_produtos p ON p.slug = v.produto_slug ${filtro} ORDER BY v.pago_em DESC LIMIT $1`, valores);
    return { itens: rows };
  });

  app.get('/api/info-produtos/etapas/', { ...sessao, schema: { tags: tag, summary: 'Info produtos — etapas do pós-venda' } }, async () => {
    const [etapas, enviados] = await Promise.all([
      query(`SELECT * FROM info_etapas ORDER BY gatilho, ordem, id`),
      query(`SELECT etapa_id, count(*) FILTER (WHERE status = 'enviado')::int AS enviados, count(*) FILTER (WHERE status = 'fila')::int AS na_fila, count(*) FILTER (WHERE status = 'ignorado')::int AS ignorados FROM info_envios GROUP BY 1`),
    ]);
    const cont = new Map(enviados.rows.map((r) => [r.etapa_id, r]));
    return { etapas: etapas.rows.map((e) => ({ ...e, ...(cont.get(e.id) ?? { enviados: 0, na_fila: 0, ignorados: 0 }) })), gatilhos: GATILHOS, variaveis: VARIAVEIS };
  });

  app.post('/api/info-produtos/etapas/', { ...sessao, schema: { tags: tag, summary: 'Info produtos — cria ou edita uma etapa' } }, async (req) => {
    if (req.usuario?.leitura) throw new ErroHttp(403, 'Esta chave é somente de leitura.');
    if (!podeEditarInfoProduto(req.usuario)) throw new ErroHttp(403, 'Você não tem permissão para editar o fluxo de Info produtos. Peça ao administrador o acesso "Info produtos: editar o fluxo".');
    const { rows: slugs } = await query('SELECT slug FROM info_produtos');
    const v = validarEtapa(req.body ?? {}, slugs.map((s) => s.slug));
    if (v.erro) throw new ErroHttp(422, v.erro);
    const e = v.etapa;
    const por = req.usuario?.email ?? null;
    if (e.id) {
      const { rows: [r] } = await query(
        `UPDATE info_etapas SET produto_slug = $2, gatilho = $3, ordem = $4, nome = $5, espera_h = $6, assunto = $7, corpo_texto = $8, ativo = $9, atualizado_em = now(), atualizado_por = $10
          WHERE id = $1 RETURNING *`, [e.id, e.produto_slug, e.gatilho, e.ordem, e.nome, e.espera_h, e.assunto, e.corpo_texto, e.ativo, por]);
      if (!r) throw new ErroHttp(404, 'Etapa não encontrada.');
      req.log.info({ por, etapa: r.id, ativo: r.ativo }, 'info produtos: etapa editada');
      return { etapa: r };
    }
    const { rows: [r] } = await query(
      `INSERT INTO info_etapas (produto_slug, gatilho, ordem, nome, espera_h, assunto, corpo_texto, ativo, atualizado_por) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [e.produto_slug, e.gatilho, e.ordem, e.nome, e.espera_h, e.assunto, e.corpo_texto, e.ativo, por]);
    req.log.info({ por, etapa: r.id }, 'info produtos: etapa criada');
    return { etapa: r };
  });

  app.post('/api/info-produtos/config/', { ...admin, schema: { tags: tag, summary: 'Info produtos — liga/desliga a leitura do Stripe e o envio' } }, async (req) => {
    if (req.usuario?.leitura) throw new ErroHttp(403, 'Esta chave é somente de leitura.');
    const b = req.body ?? {};
    const bool = (v) => (v === true || v === 'true' ? 'true' : 'false');
    const antes = await lerCfg();
    if (b.stripe_ativo !== undefined) await gravaCfg('info_stripe_ativo', bool(b.stripe_ativo));
    if (b.envio_ativo !== undefined) {
      const liga = bool(b.envio_ativo) === 'true';
      // ao ligar (estava desligado): só entram vendas pagas daqui para a frente; o passado não recebe nada
      if (liga && antes.info_envio_ativo !== 'true') {
        const agora = new Date().toISOString();
        if (b.incluir_base_atual === true) {
          // base atual: entram as vendas pagas já existentes; a espera de cada etapa passa a contar de agora (a etapa 0 sai para todos, o resto no ritmo normal)
          const { rows: [m] } = await query(`SELECT min(pago_em) AS primeira FROM info_vendas WHERE status = 'pago' AND pago_em IS NOT NULL`);
          await gravaCfg('info_envio_desde', m?.primeira ? new Date(m.primeira).toISOString() : agora);
          await gravaCfg('info_envio_inicio', agora);
        } else {
          await gravaCfg('info_envio_desde', agora);
          await gravaCfg('info_envio_inicio', '');
        }
      }
      await gravaCfg('info_envio_ativo', liga ? 'true' : 'false');
    }
    req.log.info({ por: req.usuario?.email, b }, 'info produtos: configuração alterada');
    return { config: await lerCfg() };
  });

  /* ── Visão geral (gráficos no estilo da régua dos produtos físicos) ── */
  app.get('/api/info-produtos/painel/', { ...sessao, schema: { tags: tag, summary: 'Info produtos — Visão geral: indicadores, séries diárias, insights e atenção' } }, async () => {
    const BRT = `'America/Sao_Paulo'`;
    const dias = `generate_series((now() AT TIME ZONE ${BRT})::date - 13, (now() AT TIME ZONE ${BRT})::date, interval '1 day')::date`;
    const [kpi, vendasDia, enviosDia, semProduto, envios, etapas, recusadas, cfg, porProduto] = await Promise.all([
      query(`SELECT
          count(*) FILTER (WHERE status <> 'falhou' AND pago_em >= now() - interval '24 hours')::int AS pagas_24h,
          count(*) FILTER (WHERE status <> 'falhou' AND pago_em >= now() - interval '48 hours' AND pago_em < now() - interval '24 hours')::int AS pagas_24h_ant,
          count(*) FILTER (WHERE status <> 'falhou' AND pago_em >= now() - interval '7 days')::int AS pagas_7d,
          count(*) FILTER (WHERE status <> 'falhou' AND pago_em >= now() - interval '30 days')::int AS pagas_30d,
          coalesce(sum(valor_cents) FILTER (WHERE status NOT IN ('falhou', 'reembolsado', 'disputa') AND pago_em >= now() - interval '30 days'), 0)::bigint AS receita_30d,
          coalesce(sum(valor_cents) FILTER (WHERE status NOT IN ('falhou', 'reembolsado', 'disputa') AND pago_em >= now() - interval '7 days'), 0)::bigint AS receita_7d,
          count(*) FILTER (WHERE status = 'falhou' AND pago_em >= now() - interval '7 days')::int AS recusadas_7d,
          count(*) FILTER (WHERE reembolsado_em >= now() - interval '30 days')::int AS reembolsos_30d,
          count(*) FILTER (WHERE chargeback_em >= now() - interval '30 days')::int AS disputas_30d,
          count(DISTINCT stripe_subscription_id) FILTER (WHERE stripe_subscription_id IS NOT NULL AND assinatura_cancelada_em IS NULL AND status = 'pago')::int AS assinaturas_ativas,
          count(*) FILTER (WHERE assinatura_cancelada_em >= now() - interval '30 days')::int AS cancelamentos_30d
        FROM info_vendas WHERE produto_slug IS NOT NULL`),
      query(`WITH d AS (SELECT ${dias} AS dia)
             SELECT to_char(d.dia, 'YYYY-MM-DD') AS dia,
                    count(v.id) FILTER (WHERE v.status <> 'falhou')::int AS vendas,
                    count(v.id) FILTER (WHERE v.status = 'falhou')::int AS recusadas,
                    coalesce(sum(v.valor_cents) FILTER (WHERE v.status NOT IN ('falhou', 'reembolsado', 'disputa')), 0)::bigint AS receita_cents
               FROM d LEFT JOIN info_vendas v ON (v.pago_em AT TIME ZONE ${BRT})::date = d.dia AND v.produto_slug IS NOT NULL
              GROUP BY d.dia ORDER BY d.dia`),
      query(`WITH d AS (SELECT ${dias} AS dia)
             SELECT to_char(d.dia, 'YYYY-MM-DD') AS dia, count(n.id) FILTER (WHERE n.status = 'enviado')::int AS enviados,
                    count(n.id) FILTER (WHERE n.status IN ('falha_envio', 'inativo_postmark'))::int AS falhas
               FROM d LEFT JOIN info_envios n ON (coalesce(n.enviado_em, n.criado_em) AT TIME ZONE ${BRT})::date = d.dia
              GROUP BY d.dia ORDER BY d.dia`),
      query('SELECT count(*)::int AS n FROM info_vendas WHERE produto_slug IS NULL'),
      query(`SELECT status, coalesce(motivo, '') AS motivo, count(*)::int AS n FROM info_envios GROUP BY 1, 2 ORDER BY 3 DESC`),
      query(`SELECT count(*) FILTER (WHERE ativo)::int AS ativas,
                    (SELECT count(*)::int FROM info_envios n JOIN info_etapas e ON e.id = n.etapa_id WHERE n.status = 'fila' AND NOT e.ativo) AS fila_desativada FROM info_etapas`),
      query(`SELECT v.nome, v.email, v.erro, v.pago_em, p.nome AS produto
               FROM info_vendas v LEFT JOIN info_produtos p ON p.slug = v.produto_slug
              WHERE v.status = 'falhou' AND v.pago_em >= now() - interval '7 days' ORDER BY v.pago_em DESC LIMIT 5`),
      lerCfg(),
      query(`SELECT p.slug, p.nome, p.acesso_url, p.garantia_dias,
                    count(v.id) FILTER (WHERE v.status <> 'falhou' AND v.pago_em >= now() - interval '30 days')::int AS vendas_30d,
                    coalesce(sum(v.valor_cents) FILTER (WHERE v.status NOT IN ('falhou', 'reembolsado', 'disputa') AND v.pago_em >= now() - interval '30 days'), 0)::bigint AS receita_30d,
                    count(v.id) FILTER (WHERE v.status = 'falhou' AND v.pago_em >= now() - interval '7 days')::int AS recusadas_7d,
                    count(DISTINCT v.stripe_subscription_id) FILTER (WHERE v.stripe_subscription_id IS NOT NULL AND v.assinatura_cancelada_em IS NULL AND v.status = 'pago')::int AS assinaturas_ativas,
                    (SELECT count(*)::int FROM info_etapas e WHERE e.ativo AND (e.produto_slug IS NULL OR e.produto_slug = p.slug)) AS etapas_ativas,
                    max(v.pago_em) FILTER (WHERE v.status <> 'falhou') AS ultima_venda
               FROM info_produtos p LEFT JOIN info_vendas v ON v.produto_slug = p.slug GROUP BY p.slug, p.nome, p.acesso_url, p.garantia_dias ORDER BY p.nome`),
    ]);
    const k = kpi.rows[0];
    const falhasEnvio = envios.rows.filter((e) => ['falha_envio', 'inativo_postmark'].includes(e.status)).reduce((a, e) => a + e.n, 0);
    const naFila = envios.rows.filter((e) => e.status === 'fila').reduce((a, e) => a + e.n, 0);
    const enviadosTotal = envios.rows.filter((e) => e.status === 'enviado').reduce((a, e) => a + e.n, 0);
    const base = { k, semProduto: semProduto.rows[0].n, falhasEnvio, recusadas: recusadas.rows };
    return {
      k, config: cfg, produtos: porProduto.rows, vendas_por_dia: vendasDia.rows, envios_por_dia: enviosDia.rows,
      funil_emails: { enviados: enviadosTotal, na_fila: naFila, falhas: falhasEnvio, ignorados: envios.rows.filter((e) => e.status === 'ignorado').map((e) => ({ motivo: e.motivo, n: e.n })) },
      insights: insightsDoPainel({ ...base, cfg, etapasAtivas: etapas.rows[0].ativas, filaEmEtapaDesativada: etapas.rows[0].fila_desativada }),
      atencao: atencaoDoPainel(base),
    };
  });

  app.get('/api/info-produtos/envios/', { ...sessao, schema: { tags: tag, summary: 'Info produtos — e-mails do pós-venda' } }, async (req) => {
    const limite = Math.min(Math.max(Number(req.query?.limite) || 100, 1), 500);
    const valores = [limite];
    const cond = [];
    const status = String(req.query?.status ?? '');
    if (status) { valores.push(status); cond.push(`n.status = $${valores.length}`); }
    const etapaId = Number(req.query?.etapa_id);
    if (Number.isInteger(etapaId) && etapaId > 0) { valores.push(etapaId); cond.push(`n.etapa_id = $${valores.length}`); }
    const { rows } = await query(
      `SELECT n.id, n.email, n.status, n.motivo, n.enviar_em, n.enviado_em, n.tentativas, n.assunto, e.nome AS etapa, e.gatilho, p.nome AS produto
         FROM info_envios n JOIN info_etapas e ON e.id = n.etapa_id LEFT JOIN info_produtos p ON p.slug = n.produto_slug
        ${cond.length ? `WHERE ${cond.join(' AND ')}` : ''} ORDER BY coalesce(n.enviado_em, n.enviar_em) DESC LIMIT $1`, valores);
    return { itens: rows };
  });

  app.post('/api/info-produtos/previa/', { ...sessao, schema: { tags: tag, summary: 'Info produtos — o e-mail como o cliente recebe (dados de exemplo)' } }, async (req) => {
    const b = req.body ?? {};
    const { rows: slugs } = await query('SELECT slug FROM info_produtos');
    const v = validarEtapa({ gatilho: 'compra', nome: 'previa', espera_h: 0, ...b }, slugs.map((x) => x.slug));
    if (v.erro) throw new ErroHttp(422, v.erro);
    const { rows: [p] } = await query('SELECT * FROM info_produtos WHERE slug = $1', [v.etapa.produto_slug || 'mindrenew']);
    if (!p) throw new ErroHttp(404, 'Produto não encontrado.');
    const m = montarEmail({ etapa: v.etapa, venda: { nome: 'Alex Example', email: 'alex@example.com', valor_cents: 4400, moeda: 'usd' }, produto: p, descadastro: 'https://sendtrace.thenorthscales.com/descadastrar' });
    return { assunto: m.assunto, html: m.html, de: p.email_remetente };
  });

  app.post('/api/info-produtos/teste/', { ...sessao, schema: { tags: tag, summary: 'Info produtos — manda uma etapa de exemplo para um endereço' } }, async (req) => {
    if (req.usuario?.leitura) throw new ErroHttp(403, 'Esta chave é somente de leitura.');
    if (!podeEditarInfoProduto(req.usuario)) throw new ErroHttp(403, 'Você não tem permissão para editar o fluxo de Info produtos. Peça ao administrador o acesso "Info produtos: editar o fluxo".');
    const b = req.body ?? {};
    const para = String(b.para ?? '').trim().toLowerCase();
    if (!RE_EMAIL.test(para)) throw new ErroHttp(422, 'Digite um e-mail válido para receber o teste.');
    const etapaId = Number(b.etapa_id);
    if (!Number.isInteger(etapaId) || etapaId <= 0) throw new ErroHttp(422, 'Escolha a etapa.');
    try {
      return await enviarTeste({ etapaId, produtoSlug: b.produto_slug ? String(b.produto_slug) : null, para });
    } catch (e) { throw new ErroHttp(502, `Não consegui enviar o teste: ${e.message}`); }
  });
}
