/**
 * Pós-venda dos info produtos (migração 156) — rotina de envio, a cada 5 min (api/servidor.js). Nasce DESLIGADA (`info_envio_ativo`).
 *
 *   1. Agenda: para cada venda paga (gatilho 'compra') ou cobrança recusada ('pagamento_recusado') feita DEPOIS de `info_envio_desde`, cria uma linha em
 *      `info_envios` por etapa ativa, com `enviar_em = pago_em + espera_h`. Idempotente (UNIQUE venda_id+etapa_id): nada do passado sai.
 *      Renovação paga de quem nunca teve a 1ª etapa (comprou antes do SendTrace) agenda só essa etapa, o e-mail de acesso (desde 28/12/2026).
 *   2. Envia o que venceu (até `info_envio_max_rodada` por rodada), pela API do Postmark como `info_produtos.email_remetente`. Antes de cada envio confere:
 *      reembolso · disputa · descadastro · pagou depois (para o aviso de pagamento recusado) · já recebeu esta etapa · assinatura cancelada (etapas depois da 1ª).
 *      Quem não passa vira 'ignorado' com o motivo. Cada envio entra em email_envios_log (conta no teto do Postmark).
 *   3. Teste: `enviarTeste` manda uma etapa, com dados de exemplo, para um endereço escolhido (não grava em info_envios).
 * Nunca lança: erro vira log.
 */
import { query } from '../../server/db.js';
import { montarEmail } from './modelo.js';

let rodando = false;
const token = () => process.env.POSTMARK_SERVER_TOKEN || '';

export async function configEnvio() {
  const { rows } = await query(`SELECT chave, valor FROM config_disparos WHERE chave IN ('info_envio_ativo', 'info_envio_desde', 'info_envio_inicio', 'info_envio_max_rodada')`);
  const c = Object.fromEntries(rows.map((r) => [r.chave, r.valor]));
  const max = Number(c.info_envio_max_rodada);
  const desde = c.info_envio_desde ? new Date(c.info_envio_desde) : null;
  const inicio = c.info_envio_inicio ? new Date(c.info_envio_inicio) : null;
  return { ativo: c.info_envio_ativo === 'true', desde: desde && !Number.isNaN(desde.getTime()) ? desde : null, inicio: inicio && !Number.isNaN(inicio.getTime()) ? inicio : null, max: Number.isFinite(max) && max > 0 ? Math.min(max, 200) : 30 };
}

/** 1. Agenda. Devolve quantas linhas novas entraram na fila.
 *  `inicio` (base atual): a espera de cada etapa conta a partir do mais recente entre a compra e o início, então quem comprou antes recebe a etapa 0 agora e o resto no ritmo normal (nada vencido sai de uma vez). */
export async function agendar(cfg) {
  if (!cfg.desde) return 0;
  const { rowCount } = await query(
    `INSERT INTO info_envios (venda_id, etapa_id, produto_slug, email, enviar_em)
     SELECT v.id, e.id, v.produto_slug, lower(v.email), GREATEST(v.pago_em, COALESCE($2::timestamptz, v.pago_em)) + (e.espera_h * interval '1 hour')
       FROM info_vendas v
       JOIN info_etapas e ON e.ativo AND (e.produto_slug IS NULL OR e.produto_slug = v.produto_slug)
        AND ((e.gatilho = 'compra' AND v.status = 'pago' AND v.tipo IN ('avulsa', 'assinatura'))
          OR (e.gatilho = 'pagamento_recusado' AND v.status = 'falhou'))
      WHERE v.produto_slug IS NOT NULL AND v.email <> '' AND v.pago_em >= $1::timestamptz
     ON CONFLICT (venda_id, etapa_id) DO NOTHING`, [cfg.desde.toISOString(), cfg.inicio ? cfg.inicio.toISOString() : null]);
  return (rowCount ?? 0) + await agendarAcessoRenovacao(cfg);
}

/** Quem só aparece por renovação (comprou antes do SendTrace) nunca recebeu o e-mail de acesso: a renovação paga agenda SÓ a 1ª etapa de compra (ordem 0),
 *  uma vez por e-mail e produto (qualquer linha anterior dessa etapa, enviada ou ignorada, já basta). A régua inteira continua só para compra nova. */
export async function agendarAcessoRenovacao(cfg) {
  if (!cfg.desde) return 0;
  const { rowCount } = await query(
    `INSERT INTO info_envios (venda_id, etapa_id, produto_slug, email, enviar_em)
     SELECT DISTINCT ON (lower(v.email), v.produto_slug) v.id, e.id, v.produto_slug, lower(v.email), GREATEST(v.pago_em, COALESCE($2::timestamptz, v.pago_em))
       FROM info_vendas v
       JOIN info_etapas e ON e.ativo AND e.gatilho = 'compra' AND e.ordem = 0 AND (e.produto_slug IS NULL OR e.produto_slug = v.produto_slug)
      WHERE v.tipo = 'renovacao' AND v.status = 'pago' AND v.produto_slug IS NOT NULL AND v.email <> '' AND v.pago_em >= $1::timestamptz
        AND NOT EXISTS (SELECT 1 FROM info_envios o WHERE lower(o.email) = lower(v.email) AND o.produto_slug = v.produto_slug AND o.etapa_id = e.id)
      ORDER BY lower(v.email), v.produto_slug, v.pago_em DESC
     ON CONFLICT (venda_id, etapa_id) DO NOTHING`, [cfg.desde.toISOString(), cfg.inicio ? cfg.inicio.toISOString() : null]);
  return rowCount ?? 0;
}

async function postmark({ de, para, assunto, html, texto, tag, descadastro }) {
  const r = await fetch('https://api.postmarkapp.com/email', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-Postmark-Server-Token': token() },
    body: JSON.stringify({
      From: de, To: para, ReplyTo: de, Subject: assunto, HtmlBody: html, TextBody: texto, MessageStream: 'outbound', Tag: tag,
      Headers: descadastro ? [{ Name: 'List-Unsubscribe', Value: `<${descadastro}>` }, { Name: 'List-Unsubscribe-Post', Value: 'List-Unsubscribe=One-Click' }] : [],
    }),
    signal: AbortSignal.timeout(30_000),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.ErrorCode) { const e = new Error(`Postmark ${r.status} ${d.ErrorCode ?? ''}: ${d.Message ?? ''}`.trim()); e.codigo = d.ErrorCode; throw e; }
  return d.MessageID;
}

/** Motivo para NÃO enviar (ou null). Puro: recebe a linha já carregada por CARREGA. */
export function motivoDeNaoEnviar(x) {
  if (x.descadastrado) return 'descadastrado';
  if (x.venda_status === 'disputa') return 'disputa';
  if (x.venda_status === 'reembolsado' || x.venda_status === 'reembolso_parcial') return 'reembolso';
  if (x.gatilho === 'pagamento_recusado' && x.pagou_depois) return 'pagou_depois';
  if (x.ja_recebeu) return 'ja_recebeu';
  if (x.gatilho === 'compra' && x.ordem > 0 && x.assinatura_cancelada_em) return 'assinatura_cancelada';
  return null;
}

const CARREGA = `
  SELECT n.id AS envio_id, n.tentativas, e.id AS etapa_id, e.gatilho, e.ordem, e.assunto, e.corpo_texto, v.id AS venda_id, v.nome, v.email, v.valor_cents, v.moeda,
         v.status AS venda_status, v.assinatura_cancelada_em, p.slug, p.nome AS produto_nome, p.acesso_url, p.email_remetente, p.garantia_dias,
         public.descadastro_url(v.email) AS url_descadastro,
         EXISTS (SELECT 1 FROM email_descadastros d WHERE d.email = lower(v.email)) AS descadastrado,
         EXISTS (SELECT 1 FROM info_vendas x WHERE lower(x.email) = lower(v.email) AND x.produto_slug = v.produto_slug AND x.status = 'pago' AND x.pago_em > v.pago_em) AS pagou_depois,
         EXISTS (SELECT 1 FROM info_envios o WHERE o.id <> n.id AND o.email = n.email AND o.etapa_id = n.etapa_id AND o.produto_slug IS NOT DISTINCT FROM n.produto_slug
                    AND o.status = 'enviado' AND (e.gatilho = 'compra' OR o.enviado_em > now() - interval '24 hours')) AS ja_recebeu
    FROM info_envios n
    JOIN info_etapas e ON e.id = n.etapa_id
    JOIN info_vendas v ON v.id = n.venda_id
    JOIN info_produtos p ON p.slug = n.produto_slug
   WHERE n.id = $1`;

/** 2. Envia o que venceu. Devolve { enviados, ignorados, falhas }. */
export async function enviar(cfg, log) {
  const out = { enviados: 0, ignorados: 0, falhas: 0 };
  if (!token()) { log?.('info_envio: sem POSTMARK_SERVER_TOKEN; envio parado.'); return out; }
  const { rows: reivindicados } = await query(
    `UPDATE info_envios SET status = 'enviando'
      WHERE id IN (SELECT n.id FROM info_envios n JOIN info_etapas e ON e.id = n.etapa_id AND e.ativo
                    WHERE n.status = 'fila' AND n.enviar_em <= now() ORDER BY n.enviar_em LIMIT $1 FOR UPDATE OF n SKIP LOCKED)
      RETURNING id`, [cfg.max]);
  for (const { id } of reivindicados) {
    const { rows: [x] } = await query(CARREGA, [id]);
    if (!x) { await query(`UPDATE info_envios SET status = 'ignorado', motivo = 'dados_ausentes' WHERE id = $1`, [id]); out.ignorados += 1; continue; }
    const motivo = motivoDeNaoEnviar(x);
    if (motivo) { await query(`UPDATE info_envios SET status = 'ignorado', motivo = $2 WHERE id = $1`, [id, motivo]); out.ignorados += 1; continue; }
    const produto = { nome: x.produto_nome, acesso_url: x.acesso_url, email_remetente: x.email_remetente, garantia_dias: x.garantia_dias };
    const { assunto, html, texto } = montarEmail({ etapa: x, venda: x, produto, descadastro: x.url_descadastro || '' });
    try {
      const msg = await postmark({ de: x.email_remetente, para: x.email, assunto, html, texto, tag: `info-${x.gatilho}-${x.ordem}`, descadastro: x.url_descadastro });
      await query(`UPDATE info_envios SET status = 'enviado', enviado_em = now(), postmark_message_id = $2, assunto = $3, motivo = NULL, tentativas = tentativas + 1 WHERE id = $1`, [id, msg, assunto]);
      await query(`INSERT INTO email_envios_log (origem) VALUES ('info_posvenda')`);
      out.enviados += 1;
    } catch (e) {
      out.falhas += 1;
      const definitivo = e.codigo === 406 || x.tentativas + 1 >= 3;
      await query(`UPDATE info_envios SET tentativas = tentativas + 1, motivo = $2,
                          status = CASE WHEN $3 THEN $4 ELSE 'fila' END, enviar_em = CASE WHEN $3 THEN enviar_em ELSE now() + interval '15 minutes' END WHERE id = $1`,
        [id, String(e.message).slice(0, 400), definitivo, e.codigo === 406 ? 'inativo_postmark' : 'falha_envio']);
      log?.(`info_envio: envio ${id} falhou: ${e.message}`);
      if (out.falhas >= 3 && out.enviados === 0) { log?.('info_envio: 3 falhas seguidas, rodada interrompida.'); break; }
    }
  }
  return out;
}

/** Uma rodada. Só roda ligada; uma por vez. */
export async function rodarInfoEnvio({ log = () => {} } = {}) {
  if (rodando) return { rodou: false, motivo: 'já em andamento' };
  rodando = true;
  try {
    const cfg = await configEnvio();
    if (!cfg.ativo) return { rodou: false, motivo: 'desligada' };
    const agendadas = await agendar(cfg);
    const r = await enviar(cfg, log);
    return { rodou: true, agendadas, ...r };
  } catch (err) {
    log(`info_envio: ${err.message}`);
    return { rodou: false, motivo: err.message };
  } finally { rodando = false; }
}

/** 3. Teste: manda a etapa (com dados de exemplo) para `para`. Não grava em info_envios. Lança erro legível se não der. */
export async function enviarTeste({ etapaId, produtoSlug, para }) {
  if (!token()) throw new Error('O servidor está sem POSTMARK_SERVER_TOKEN.');
  const { rows: [e] } = await query('SELECT * FROM info_etapas WHERE id = $1', [etapaId]);
  if (!e) throw new Error('Etapa não encontrada.');
  const slug = produtoSlug || e.produto_slug || 'mindrenew';
  const { rows: [p] } = await query('SELECT * FROM info_produtos WHERE slug = $1', [slug]);
  if (!p) throw new Error('Produto não encontrado.');
  const venda = { nome: 'Alex Example', email: para, valor_cents: 4400, moeda: 'usd' };
  const m = montarEmail({ etapa: e, venda, produto: p, descadastro: '' });
  await postmark({ de: p.email_remetente, para, assunto: `[TEST] ${m.assunto}`, html: m.html, texto: m.texto, tag: 'info-teste', descadastro: '' });
  await query(`INSERT INTO email_envios_log (origem) VALUES ('info_posvenda_teste')`);
  return { para, assunto: `[TEST] ${m.assunto}`, de: p.email_remetente };
}
