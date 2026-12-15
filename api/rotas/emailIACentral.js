/**
 * Central de E-mail IA — tudo que é LEITURA pura do schema email_ia (+ as
 * escritas que não chamam IA: mudar status de ticket, mover/reativar um
 * caso do kanban de suporte escalado).
 *
 *   GET  /api/dados                     → o dataset único das telas Tickets e Detalhes
 *   GET  /api/emails                    → só a lista de e-mails, mesmos filtros de /api/dados
 *   GET  /api/automacao                 → execuções do fluxo n8n de resposta automática (ao vivo)
 *   POST /api/ticket                    → muda o status de um ticket
 *   GET  /api/galeria                   → grade paginada de anexos analisados por IA
 *   GET  /api/anexo/:id                 → ficha de um anexo: e-mail vinculado, pedido vinculado
 *                                          e os OUTROS anexos do mesmo e-mail (usado pelo modal
 *                                          de detalhe da galeria)
 *   GET  /api/imagem/:id                → serve o binário de uma imagem (bytea → bytes)
 *   GET  /api/emails/:id/webmail        → acha o e-mail na caixa real (IMAP) e devolve a URL do webmail
 *   GET  /api/suporte-escalado                → kanban de suporte escalado (colunas + lista + KPIs) de UM board
 *   POST /api/suporte-escalado/status         → move um caso entre colunas do kanban
 *   POST /api/suporte-escalado/reativar       → tira o caso do kanban (a IA volta a responder)
 *   GET  /api/suporte-escalado/:id/notas      → notas internas de um caso escalado
 *   POST /api/suporte-escalado/:id/notas      → adiciona uma nota nova
 *   PUT  /api/suporte-escalado/notas/:notaId  → edita o texto de uma nota já salva
 *   POST /api/suporte-escalado/colunas        → cria uma coluna nova no kanban
 *   PUT  /api/suporte-escalado/colunas/:id    → renomeia uma coluna (a chave interna não muda)
 *   DELETE /api/suporte-escalado/colunas/:id  → apaga uma coluna (só se estiver vazia)
 *   GET  /api/suporte-escalado/boards         → lista boards (admin vê todos; não-admin só o próprio)
 *   POST /api/suporte-escalado/boards         → cria um board novo e vincula a um usuário (só admin)
 *   PATCH /api/suporte-escalado/boards/:id    → renomeia/revincula/ativa-desativa um board (só admin)
 *
 * As duas rotas que CHAMAM Claude (POST /api/chat e POST /api/resposta)
 * moram em emailIA.js — este arquivo é 100% leitura do banco, exceto
 * POST /api/ticket e as de suporte-escalado (status/reativar/notas/boards) abaixo.
 *
 * BOARDS (02/09/2026): cada responsável tem seu próprio kanban — colunas e
 * casos são isolados por `board_id`. Um caso novo escalado pelo fluxo n8n
 * entra sem board_id; um trigger no Postgres (email_ia.trg_suporte_escalado_rotear,
 * ver schema-email-ia.sql) escolhe o board automaticamente por sorteio
 * ponderado (mais rápido + menos casos hoje pesa mais). Aqui na API, toda
 * rota que lê/escreve um caso ou uma coluna precisa saber de QUAL board —
 * `board_id` na querystring/body para leitura, resolvido a partir do caso
 * para escrita — e aplicar a mesma regra de dono: só o usuário vinculado ao
 * board (usuario_id) ou um admin pode mexer nos cards/colunas dele.
 */
import { pool, query } from '../../server/db.js';

import { ErroHttp } from '../comum.js';
import sharp from 'sharp';
import { memo, invalidar } from '../cacheCurto.js';
import { infoProdutosPorEmail, pedidoDoCliente, plataformasPorEmail } from '../pedidoDoCliente.js';

/** 09/12: card do Kanban sem pedido ligado pelo e-mail original ainda mostra a plataforma da compra do cliente (busca em lote pelo e-mail do ticket). */
async function comPlataformaDaVenda(itens) {
  // 155: selo "Info produto" (MindRenew, NewLung) em todos os cards, mesmo nos que já têm pedido ligado.
  const infos = await infoProdutosPorEmail(itens.map((i) => i.remetente_email));
  for (const i of itens) i.info_produto = infos.get(String(i.remetente_email ?? '').toLowerCase()) ?? null;
  const semPlataforma = itens.filter((i) => !i.plataforma_pedido && i.remetente_email);
  if (!semPlataforma.length) return itens;
  const mapa = await plataformasPorEmail(semPlataforma.map((i) => i.remetente_email));
  for (const i of semPlataforma) i.plataforma_pedido = mapa.get(String(i.remetente_email).toLowerCase()) ?? null;
  return itens;
}
import {
  filtroEmails, filtroTickets, condicaoProdutoLoja, condicaoPeriodo, resolverEmailsProdutoLoja,
} from '../filtrosEmailIA.js';
import { acharNoWebmail, urlWebmail, webmailConfigurado, listarAnexosNaCaixa, baixarAnexoDaCaixa } from '../webmail.js';
import { LABEL_CATEGORIA } from './relatorio.js';

const rotuloCategoria = (c) => LABEL_CATEGORIA[c]
  ?? String(c ?? '').replace(/_/g, ' ').replace(/^./, (ch) => ch.toUpperCase());

/**
 * WHERE de `/api/galeria` — extraído pra ser reaproveitado por
 * `/api/galeria/exportar/pdf` (galeriaExportar.js): o PDF exporta exatamente
 * o que a tela está filtrando, então as duas rotas precisam construir a
 * MESMA condição a partir da MESMA querystring, nunca duas cópias que podem
 * desalinhar. `i` sempre recomeça em 1 — quem chama monta a query final com
 * `${onde}` e `[...valores, ...]`.
 *
 * `defeito` é um filtro À PARTE de `tipo` (não um valor de `tipo_conteudo`):
 * a IA marca `defeito_visivel` numa foto mesmo quando ela classificou o
 * anexo como `foto_produto` (ou outra categoria) — sem este filtro, boa
 * parte das fotos de produto danificado nunca aparecia clicando no chip
 * "Defeito" (achado real: 51 de 69 anexos com `defeito_visivel=true` tinham
 * `tipo_conteudo` diferente de 'defeito').
 */
export async function montarFiltroGaleria(reqQuery) {
  const qs = await resolverEmailsProdutoLoja(reqQuery, query);
  const condicoes = [];
  const valores = [];
  let i = 1;

  if (qs.tipo === 'sem_analise') {
    condicoes.push('a.tipo_conteudo IS NULL');
  } else if (qs.tipo) {
    condicoes.push(`a.tipo_conteudo = $${i}`);
    valores.push(qs.tipo);
    i += 1;
  }
  if (qs.defeito === true) {
    condicoes.push('a.defeito_visivel');
  }
  if (qs.q) {
    condicoes.push(`(a.nome_arquivo ILIKE $${i} OR a.descricao_ia ILIKE $${i}
      OR array_to_string(a.tags, ' ') ILIKE $${i} OR e.remetente_nome ILIKE $${i}
      OR e.remetente_email ILIKE $${i} OR e.assunto ILIKE $${i})`);
    valores.push(`%${qs.q}%`);
    i += 1;
  }
  // Anexo sem e-mail vinculado (e IS NULL, do LEFT JOIN abaixo) fica de fora
  // sempre que um destes três estiver ativo — não tem como saber a data, o
  // produto ou a loja de um anexo sem remetente.
  i = condicaoPeriodo(qs, 'e.data_email', condicoes, valores, i);
  i = condicaoProdutoLoja(qs, 'e.remetente_email', condicoes, valores, i);
  return { onde: condicoes.length ? condicoes.join(' AND ') : 'true', valores, proximoIndice: i };
}

/**
 * E-mails de antes do sistema de resposta automática entrar no ar (import
 * histórico de caixa antiga, feito em 06/08/2026) nunca tiveram chance real
 * de receber resposta da IA — taxa de resposta automática era 0% até
 * 04/08/2026, só passa a existir de verdade a partir de 05/08. Contá-los nos
 * KPIs/listas gerais (Tickets, Suporte IA) infla os números sem refletir a
 * operação atual. Decisão do usuário (16/09/2026): aplicar um piso de data
 * por padrão nesses agregados, mas só quando NINGUÉM escolheu um período
 * (`dias`/`data_de`/`data_ate`) e não é uma busca pelo histórico de UM
 * cliente específico (`email` exato) — abrir a timeline completa de alguém
 * precisa continuar mostrando tudo, senão o contato mais antigo dele some.
 */
const DATA_LANCAMENTO_IA = '2026-08-05';
function comPisoLancamento(qs) {
  if (qs.dias || qs.data_de || qs.data_ate || qs.email) return qs;
  return { ...qs, data_de: DATA_LANCAMENTO_IA };
}

/* ═══════════════════════════════  GET /api/dados  ═══════════════════════════ */

async function ticketsKpis(qs) {
  const f = filtroTickets(qs, 1);
  const { rows } = await query(
    `SELECT count(*) FILTER (WHERE status = 'nao_iniciado')::int AS nao_iniciado,
            count(*) FILTER (WHERE status = 'em_aberto')::int    AS em_aberto,
            count(*) FILTER (WHERE status = 'resolvido')::int    AS resolvido
     FROM email_ia.tickets WHERE ${f.sql}`,
    f.valores,
  );
  return rows[0];
}

async function listaTickets(qs) {
  const f = filtroTickets(qs, 1, 'tk'); // FROM email_ia.tickets TK — o alias explícito
  const limite = f.temBusca ? '' : 'LIMIT 800';
  const { rows } = await query(
    `WITH ped AS (
       SELECT lower(remetente_email) AS em, count(DISTINCT transacao_id) AS pedidos
       FROM email_ia.mv_emails_x_pedidos WHERE transacao_id IS NOT NULL GROUP BY 1
     )
     SELECT tk.remetente_email, tk.nome, tk.status, tk.qtd_emails,
            tk.reaberturas, tk.primeiro_email_em, tk.ultimo_email_em,
            tk.iniciado_em, tk.resolvido_em,
            tk.resumo_conversa, tk.resumo_conversa_em,
            coalesce(ped.pedidos, 0)::int AS pedidos_unicos
     FROM email_ia.tickets tk
     LEFT JOIN ped ON ped.em = tk.remetente_email
     WHERE ${f.sql}
     ORDER BY tk.ultimo_email_em DESC NULLS LAST
     ${limite}`,
    f.valores,
  );
  return rows;
}

async function ticketsEvolucao() {
  const { rows } = await query(
    `SELECT to_char(dia, 'YYYY-MM-DD') AS dia, coalesce(i.n, 0)::int AS iniciados, coalesce(r.n, 0)::int AS resolvidos
     FROM (SELECT date_trunc('day', iniciado_em)::date AS dia, count(*) AS n
           FROM email_ia.tickets WHERE iniciado_em IS NOT NULL GROUP BY 1) i
     FULL JOIN (SELECT date_trunc('day', resolvido_em)::date AS dia, count(*) AS n
                FROM email_ia.tickets WHERE resolvido_em IS NOT NULL GROUP BY 1) r
     USING (dia)
     ORDER BY 1`,
  );
  return rows;
}

/*
 * As comparações que viram os "Insights automáticos" da aba de Tickets: 24h
 * × as 24h ANTERIORES. Mesmo formato do painel de Suporte IA (ver
 * server/dados.js) — só que aqui, como toda a lógica da Central de E-mail
 * IA mora na própria API (ver cabeçalho do arquivo), os números E as frases
 * nascem os dois aqui, não no painel.
 *
 * Sem recorte de produto/loja/período de propósito: é um pulso rápido do
 * "o que mudou agora", igual ao card equivalente da régua — os filtros do
 * topo continuam valendo só para o resto da tela.
 */
export async function ticketsTendencias() {
  const [geraisRes, categoriasRes, novasRes] = await Promise.all([
    query(
      `SELECT
         count(*) FILTER (WHERE primeiro_email_em >= now() - interval '24 hours')::int AS novos_atual,
         count(*) FILTER (WHERE primeiro_email_em <  now() - interval '24 hours'
                            AND primeiro_email_em >= now() - interval '48 hours')::int AS novos_anterior,
         count(*) FILTER (WHERE resolvido_em >= now() - interval '24 hours')::int AS resolvidos_atual,
         count(*) FILTER (WHERE resolvido_em <  now() - interval '24 hours'
                            AND resolvido_em >= now() - interval '48 hours')::int AS resolvidos_anterior
       FROM email_ia.tickets
       WHERE primeiro_email_em >= now() - interval '48 hours'
          OR resolvido_em      >= now() - interval '48 hours'`,
    ),
    // Por CATEGORIA de e-mail (devolução, cancelamento, dúvida sobre pedido…)
    // — mesmo padrão de `motivos24` em api/rotas/metricas.js (Suporte IA).
    query(
      // data_email (indexado), não criado_em: é quando o e-mail chegou de
      // verdade, e é a mesma coluna que o resto da Central de E-mail IA usa
      // pra período — criado_em é só quando o NOSSO processamento rodou.
      `SELECT categoria,
              count(*) FILTER (WHERE data_email >= now() - interval '24 hours')::int AS atual,
              count(*) FILTER (WHERE data_email <  now() - interval '24 hours')::int AS anterior
       FROM email_ia.emails
       WHERE data_email >= now() - interval '48 hours' AND categoria IS NOT NULL
       GROUP BY categoria ORDER BY atual DESC`,
    ),
    // Categoria com ocorrência nas 24h e NENHUMA nos 7 dias antes — mesmo
    // padrão de `motivosNovos` em metricas.js.
    query(
      `SELECT categoria, count(*)::int AS total
       FROM email_ia.emails a
       WHERE data_email >= now() - interval '24 hours' AND categoria IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM email_ia.emails b
           WHERE b.categoria = a.categoria
             AND b.data_email >= now() - interval '8 days'
             AND b.data_email <  now() - interval '24 hours')
       GROUP BY categoria ORDER BY total DESC LIMIT 5`,
    ),
  ]);
  return {
    ...geraisRes.rows[0],
    categorias_24h: categoriasRes.rows,
    categorias_novas_24h: novasRes.rows,
  };
}

/** As frases dos insights de Tickets — regras determinísticas, mesmo espírito de gerarInsights() em server/dados.js. */
export function gerarInsightsTickets(t) {
  const insights = [];
  const variacao = (atual, anterior) => (anterior > 0
    ? Math.round(((atual - anterior) / anterior) * 100)
    : null);

  const vNovos = variacao(t.novos_atual ?? 0, t.novos_anterior ?? 0);
  if (vNovos !== null && Math.abs(vNovos) >= 40 && Math.max(t.novos_atual, t.novos_anterior) >= 10) {
    insights.push({
      nivel: 'atencao',
      texto: `A abertura de novos tickets ${vNovos > 0 ? 'subiu' : 'caiu'} ${Math.abs(vNovos)}% `
        + `nas últimas 24h (${t.novos_anterior} → ${t.novos_atual}).`,
    });
  }

  // Por categoria de e-mail: mesmo corte do Suporte IA (≥30% de variação,
  // volume que importa) e mesmo "padrão novo" (categoria sem ocorrência na
  // semana anterior).
  for (const c of t.categorias_24h ?? []) {
    const v = variacao(c.atual, c.anterior);
    if (v === null || Math.abs(v) < 30 || Math.max(c.atual, c.anterior) < 5) continue;
    insights.push({
      nivel: v > 0 ? 'atencao' : 'info',
      texto: `Os e-mails sobre ${rotuloCategoria(c.categoria).toLowerCase()} `
        + `${v > 0 ? 'aumentaram' : 'caíram'} ${Math.abs(v)}% nas últimas 24h `
        + `(${c.anterior} → ${c.atual}).`,
    });
  }
  for (const c of t.categorias_novas_24h ?? []) {
    insights.push({
      nivel: 'atencao',
      texto: `Surgiu um padrão novo de contato por e-mail: ${rotuloCategoria(c.categoria).toLowerCase()} `
        + `(${c.total} e-mail${c.total === 1 ? '' : 's'} nas últimas 24h, nenhum na semana anterior).`,
    });
  }

  const vResolv = variacao(t.resolvidos_atual ?? 0, t.resolvidos_anterior ?? 0);
  if (vResolv !== null && Math.abs(vResolv) >= 40 && Math.max(t.resolvidos_atual, t.resolvidos_anterior) >= 10) {
    insights.push({
      nivel: vResolv < 0 ? 'alerta' : 'info',
      texto: `Os tickets resolvidos ${vResolv > 0 ? 'aumentaram' : 'caíram'} ${Math.abs(vResolv)}% `
        + `nas últimas 24h (${t.resolvidos_anterior} → ${t.resolvidos_atual}).`,
    });
  }

  if (!insights.length) {
    insights.push({ nivel: 'info', texto: 'Sem mudanças relevantes nas últimas 24h — a operação está estável.' });
  }

  const peso = { alerta: 0, atencao: 1, info: 2 };
  return insights.sort((a, b) => peso[a.nivel] - peso[b.nivel]).slice(0, 6);
}

/*
 * As comparações 24h × 24h anteriores do Suporte Escalado — extraída do
 * handler de GET /api/suporte-escalado/insights (que só chamava isto uma
 * vez) pra também poder alimentar a Home (Visão Geral) sem duplicar o SQL.
 * GLOBAL de propósito: soma todos os boards, não só o que a pessoa está
 * olhando — ver comentário original na rota abaixo.
 */
export async function suporteEscaladoTendencias() {
  const { rows } = await query(
    `SELECT
       count(*) FILTER (WHERE criado_em >= now() - interval '24 hours')::int AS novos_atual,
       count(*) FILTER (WHERE criado_em <  now() - interval '24 hours'
                          AND criado_em >= now() - interval '48 hours')::int AS novos_anterior,
       count(*) FILTER (WHERE finalizado_em >= now() - interval '24 hours')::int AS finalizados_atual,
       count(*) FILTER (WHERE finalizado_em <  now() - interval '24 hours'
                          AND finalizado_em >= now() - interval '48 hours')::int AS finalizados_anterior,
       -- Dos finalizados, quantos especificamente viraram reembolso — vem do
       -- HISTÓRICO (não do status atual do caso), porque um caso pode passar
       -- por 'reembolsado' e depois ser movido de novo; o histórico é o
       -- registro fiel de QUANDO essa transição aconteceu.
       (SELECT count(*)::int FROM email_ia.suporte_escalado_historico
        WHERE status_novo = 'reembolsado'
          AND mudou_em >= now() - interval '24 hours') AS reembolsados_atual,
       (SELECT count(*)::int FROM email_ia.suporte_escalado_historico
        WHERE status_novo = 'reembolsado'
          AND mudou_em <  now() - interval '24 hours'
          AND mudou_em >= now() - interval '48 hours') AS reembolsados_anterior
     FROM email_ia.suporte_escalado
     WHERE criado_em >= now() - interval '48 hours'
        OR finalizado_em >= now() - interval '48 hours'`,
  );
  return rows[0];
}

/** As frases dos insights de Suporte Escalado — mesmo espírito de gerarInsightsTickets() acima. */
export function gerarInsightsSuporteEscalado(t) {
  const insights = [];
  const variacao = (atual, anterior) => (anterior > 0
    ? Math.round(((atual - anterior) / anterior) * 100)
    : null);

  const vNovos = variacao(t.novos_atual ?? 0, t.novos_anterior ?? 0);
  if (vNovos !== null && Math.abs(vNovos) >= 30 && Math.max(t.novos_atual, t.novos_anterior) >= 5) {
    insights.push({
      nivel: vNovos > 0 ? 'alerta' : 'info',
      texto: `Os casos escalados pra suporte humano ${vNovos > 0 ? 'aumentaram' : 'caíram'} ${Math.abs(vNovos)}% `
        + `nas últimas 24h (${t.novos_anterior} → ${t.novos_atual}).`,
    });
  }

  const vFinal = variacao(t.finalizados_atual ?? 0, t.finalizados_anterior ?? 0);
  if (vFinal !== null && Math.abs(vFinal) >= 30 && Math.max(t.finalizados_atual, t.finalizados_anterior) >= 5) {
    insights.push({
      nivel: 'info',
      texto: `Os casos finalizados no suporte escalado ${vFinal > 0 ? 'aumentaram' : 'caíram'} ${Math.abs(vFinal)}% `
        + `nas últimas 24h (${t.finalizados_anterior} → ${t.finalizados_atual}).`,
    });
  }

  // Especificamente quantos casos viraram reembolso de verdade — um recorte
  // mais acionável do que "finalizados" em geral, que mistura reembolso com
  // reativação/outros desfechos.
  const vReemb = variacao(t.reembolsados_atual ?? 0, t.reembolsados_anterior ?? 0);
  if (vReemb !== null && Math.abs(vReemb) >= 25 && Math.max(t.reembolsados_atual, t.reembolsados_anterior) >= 3) {
    insights.push({
      nivel: vReemb > 0 ? 'alerta' : 'info',
      texto: `Os reembolsos consumados via suporte escalado ${vReemb > 0 ? 'aumentaram' : 'caíram'} ${Math.abs(vReemb)}% `
        + `nas últimas 24h (${t.reembolsados_anterior} → ${t.reembolsados_atual}).`,
    });
  }

  if (!insights.length) {
    insights.push({ nivel: 'info', texto: 'Sem mudanças relevantes nas últimas 24h — a operação está estável.' });
  }

  const peso = { alerta: 0, atencao: 1, info: 2 };
  return insights.sort((a, b) => peso[a.nivel] - peso[b.nivel]).slice(0, 6);
}

async function plataformas(qs) {
  const f = filtroEmails(qs, 1);
  const { rows } = await query(
    `SELECT plataforma_origem, count(*)::int AS total FROM email_ia.emails
     WHERE plataforma_origem IS NOT NULL AND ${f.sql} GROUP BY 1 ORDER BY 2 DESC`,
    f.valores,
  );
  return rows;
}

async function kpisPrincipais(qs) {
  const f = filtroEmails(qs, 1);
  const [principais, gerais, fotos] = await Promise.all([
    query(
      `SELECT
         count(*) FILTER (WHERE ${f.sql})::int AS total_emails,
         count(*) FILTER (WHERE pede_resposta AND ${f.sql})::int AS pendentes,
         count(*) FILTER (WHERE pede_resposta AND urgencia = 'alta' AND ${f.sql})::int AS urgencia_alta,
         count(*) FILTER (WHERE categoria IN ('devolucao','troca') AND ${f.sql})::int AS devolucoes,
         round(100.0 * count(*) FILTER (WHERE sentimento IN ('negativo','muito_negativo') AND ${f.sql})
           / NULLIF(count(*) FILTER (WHERE ${f.sql}), 0)) AS pct_negativo,
         count(*) FILTER (WHERE problema_pagamento IN ('compra_nao_reconhecida','cobranca_duplicada','cobranca_valor_maior') AND ${f.sql})::int AS cobranca_indevida,
         count(*) FILTER (WHERE problema_pagamento = 'pede_cancelamento_reembolso' AND ${f.sql})::int AS pede_reembolso,
         count(DISTINCT lower(remetente_email)) FILTER (WHERE ${f.sql})::int AS clientes_unicos,
         count(DISTINCT lower(remetente_email)) FILTER (WHERE categoria IN ('devolucao','troca') AND ${f.sql})::int AS clientes_devolucao
       FROM email_ia.emails`,
      f.valores,
    ),
    query(
      `SELECT (SELECT count(*) FROM email_ia.anexos)::int AS anexos,
              (SELECT count(*) FROM email_ia.emails WHERE erro_analise IS NOT NULL)::int AS com_erro`,
    ),
    query(
      `SELECT count(*)::int AS fotos_defeito FROM email_ia.anexos a
       JOIN email_ia.emails e USING (message_id) WHERE a.defeito_visivel AND ${filtroEmails(qs, 1, 'e').sql}`,
      filtroEmails(qs, 1, 'e').valores,
    ),
  ]);
  return { ...principais.rows[0], ...gerais.rows[0], ...fotos.rows[0] };
}

/** Quem já pediu devolução/troca e o pedido correspondente já foi cancelado na fila. */
async function devolucaoConfirmada() {
  const { rows } = await query(
    `WITH pedidos AS (
       SELECT lower(remetente_email) AS email,
              bool_or(status_pedido = 'cancelado') AS tem_cancelado,
              bool_or(transacao_id IS NOT NULL) AS tem_vinculo
       FROM email_ia.mv_emails_x_pedidos GROUP BY 1
     )
     SELECT
       count(DISTINCT lower(e.remetente_email))::int AS pediram,
       count(DISTINCT lower(e.remetente_email)) FILTER (WHERE p.tem_cancelado)::int AS cancelados,
       count(DISTINCT lower(e.remetente_email)) FILTER (WHERE p.tem_vinculo IS NOT TRUE)::int AS sem_vinculo
     FROM email_ia.emails e
     LEFT JOIN pedidos p ON p.email = lower(e.remetente_email)
     WHERE e.categoria IN ('devolucao','troca')`,
  );
  return rows[0];
}

async function barrasEnum(qs, coluna, extra = '') {
  const f = filtroEmails(qs, 1);
  const { rows } = await query(
    `SELECT ${coluna}, count(*)::int AS total FROM email_ia.emails
     WHERE ${coluna} IS NOT NULL ${extra} AND ${f.sql} GROUP BY 1 ORDER BY 2 DESC`,
    f.valores,
  );
  return rows;
}

async function sentimentos(qs) {
  const f = filtroEmails(qs, 1);
  const { rows } = await query(
    `SELECT sentimento, count(*)::int AS total FROM email_ia.emails
     WHERE sentimento IS NOT NULL AND ${f.sql}
     GROUP BY 1 ORDER BY array_position(ARRAY['positivo','neutro','negativo','muito_negativo'], sentimento)`,
    f.valores,
  );
  return rows;
}

async function evolucaoDiaria(qs) {
  const f = filtroEmails(qs, 1);
  const { rows } = await query(
    `SELECT to_char(date_trunc('day', data_email), 'YYYY-MM-DD') AS dia, count(*)::int AS total,
            count(*) FILTER (WHERE categoria IN ('devolucao','troca'))::int AS devolucoes
     FROM email_ia.emails WHERE data_email IS NOT NULL AND ${f.sql}
     GROUP BY 1 ORDER BY 1`,
    f.valores,
  );
  return rows;
}

async function taxaMensal(qs) {
  const f = filtroEmails(qs, 1);
  const { rows } = await query(
    `SELECT to_char(date_trunc('month', data_email), 'YYYY-MM') AS mes, count(*)::int AS total,
            count(*) FILTER (WHERE categoria IN ('devolucao','troca'))::int AS devolucoes,
            round(100.0 * count(*) FILTER (WHERE categoria IN ('devolucao','troca')) / NULLIF(count(*), 0), 1) AS pct
     FROM email_ia.emails
     WHERE data_email IS NOT NULL AND data_email >= now() - interval '12 months' AND ${f.sql}
     GROUP BY 1 ORDER BY 1`,
    f.valores,
  );
  return rows;
}

async function motivosPorMes(qs) {
  const f = filtroEmails(qs, 1);
  const { rows } = await query(
    `SELECT to_char(date_trunc('month', data_email), 'YYYY-MM') AS mes, motivo_devolucao, count(*)::int AS total
     FROM email_ia.emails
     WHERE categoria IN ('devolucao','troca') AND motivo_devolucao IS NOT NULL
       AND data_email >= now() - interval '12 months' AND ${f.sql}
     GROUP BY 1, 2 ORDER BY 1`,
    f.valores,
  );
  return rows;
}

async function defeitoTags(qs) {
  const f = filtroEmails(qs, 1, 'e'); // LEFT JOIN email_ia.emails E abaixo
  const { rows } = await query(
    `SELECT tag, count(*)::int AS total FROM (
       SELECT unnest(a.tags) AS tag FROM email_ia.anexos a
       LEFT JOIN email_ia.emails e USING (message_id)
       WHERE a.defeito_visivel AND ${f.sql}
     ) x GROUP BY 1 ORDER BY 2 DESC LIMIT 14`,
    f.valores,
  );
  return rows;
}

async function produtoMotivo(qs) {
  const f = filtroEmails(qs, 1);
  const { rows } = await query(
    `SELECT produto_mencionado, motivo_devolucao, count(*)::int AS total FROM email_ia.emails
     WHERE categoria IN ('devolucao','troca') AND produto_mencionado IS NOT NULL
       AND motivo_devolucao IS NOT NULL AND ${f.sql}
     GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 400`,
    f.valores,
  );
  return rows;
}

async function reincidentes(qs) {
  const f = filtroEmails(qs, 1);
  const { rows } = await query(
    `SELECT remetente_email, max(remetente_nome) AS nome, count(*)::int AS devolucoes,
            string_agg(DISTINCT motivo_devolucao, ', ') AS motivos,
            string_agg(DISTINCT produto_mencionado, ', ') AS produtos, max(data_email) AS ultimo
     FROM email_ia.emails WHERE categoria IN ('devolucao','troca') AND ${f.sql}
     GROUP BY 1 HAVING count(*) >= 2 ORDER BY 3 DESC LIMIT 100`,
    f.valores,
  );
  return rows;
}

async function pendentes(qs) {
  const f = filtroEmails(qs, 1);
  const { rows } = await query(
    `SELECT id, data_email, remetente_nome, remetente_email, assunto, categoria, urgencia,
            resumo, numero_pedido, produto_mencionado, motivo_devolucao, resposta_sugerida
     FROM email_ia.emails WHERE pede_resposta AND ${f.sql}
     ORDER BY CASE urgencia WHEN 'alta' THEN 1 WHEN 'media' THEN 2 ELSE 3 END, data_email
     LIMIT 500`,
    f.valores,
  );
  return rows;
}

/**
 * Quem já reclamou/pediu devolução e o pedido correspondente — cancelado ou
 * não. mv_emails_x_pedidos tem uma linha por E-MAIL (não por pedido), então
 * juntar direto `emails` (reclamações) com `mv_emails_x_pedidos` por
 * remetente_email multiplica linhas (todo e-mail de reclamação × todo e-mail
 * com pedido daquele cliente) — em cliente com histórico longo isso passava
 * de 400 mil linhas intermediárias e estourava o `statement_timeout` do
 * Postgres. Agrega as reclamações por cliente ANTES do join, e reduz
 * mv_emails_x_pedidos a um pedido por linha (DISTINCT), pra o join nunca
 * multiplicar por e-mail — só por pedido de fato.
 */
async function reclamantes(qs) {
  const condicoesPedidos = [];
  const valores = [];
  let i = 1;
  if (qs.produto) { condicoesPedidos.push(`produto = $${i}`); valores.push(String(qs.produto)); i += 1; }
  if (qs.loja) { condicoesPedidos.push(`plataforma = $${i}`); valores.push(String(qs.loja)); i += 1; }
  const whereM = condicoesPedidos.length ? `WHERE ${condicoesPedidos.join(' AND ')}` : '';

  const { rows } = await query(
    `WITH reclamantes_emails AS (
       SELECT lower(remetente_email) AS remetente_email,
              max(remetente_nome) AS nome,
              string_agg(DISTINCT motivo_devolucao, ', ') AS motivos,
              count(*)::int AS emails,
              max(data_email) AS ultimo_email
       FROM email_ia.emails
       WHERE categoria IN ('devolucao', 'troca', 'reclamacao')
       GROUP BY lower(remetente_email)
     ),
     pedidos AS (
       SELECT DISTINCT lower(remetente_email) AS remetente_email, transacao_id, produto, plataforma, status_pedido
       FROM email_ia.mv_emails_x_pedidos
       ${whereM}
     )
     SELECT re.remetente_email, re.nome, p.transacao_id AS pedido,
            max(p.produto) AS produto, max(p.plataforma) AS plataforma,
            re.motivos, re.emails, re.ultimo_email,
            CASE
              WHEN p.transacao_id IS NULL THEN 'sem_pedido_vinculado'
              WHEN bool_or(p.status_pedido = 'cancelado') THEN 'ja_cancelado'
              ELSE 'nao_cancelado'
            END AS situacao
     FROM reclamantes_emails re
     JOIN pedidos p ON p.remetente_email = re.remetente_email
     GROUP BY re.remetente_email, re.nome, p.transacao_id, re.motivos, re.emails, re.ultimo_email
     ORDER BY CASE
       WHEN p.transacao_id IS NULL THEN 2
       WHEN bool_or(p.status_pedido = 'cancelado') THEN 3
       ELSE 1
     END, re.ultimo_email DESC
     LIMIT 300`,
    valores,
  );
  return rows;
}

/*
 * Agrupa por produto NORMALIZADO (resolve_produto — a mesma função que já
 * dá nome a `disparos_pos_venda.produto_slug` na régua), não pelo texto cru
 * de `produto_mencionado`. Sem isso, "NeuroMind Pro", "NeuroMind Pro (6
 * Bottles)", "Neuro Mind Pro" e "Neuro Mind Pro 6 Bottles" apareciam como 4
 * linhas separadas no ranking, escondendo o volume real de cada produto
 * (achado em 04/09/2026: eram 4 linhas do MESMO produto, ~16× o próximo
 * produto de fato diferente). O alias do campo continua `produto_mencionado`
 * de propósito — o front (Mais Detalhes) já lê esse nome, só o CONTEÚDO
 * virou o nome oficial do produto em vez do texto cru.
 */
async function produtosComProblema(qs) {
  const f = filtroEmails(qs, 1, 'e');
  const { rows } = await query(
    // resolve_produto roda uma vez por texto distinto (~5 mil), não por e-mail (~30 mil, duas vezes): 2,7 s → 0,9 s, mesmo resultado.
    `SELECT coalesce(pr.nome, r.slug) AS produto_mencionado,
            sum(r.total)::int AS total, sum(r.dev)::int AS devolucoes, sum(r.rec)::int AS reclamacoes
     FROM (SELECT b.*, resolve_produto(b.p) AS slug
             FROM (SELECT e.produto_mencionado AS p, count(*) AS total,
                          count(*) FILTER (WHERE e.categoria IN ('devolucao','troca')) AS dev,
                          count(*) FILTER (WHERE e.categoria = 'reclamacao') AS rec
                     FROM email_ia.emails e
                    WHERE e.categoria IN ('devolucao','reclamacao','troca') AND e.produto_mencionado IS NOT NULL AND ${f.sql}
                    GROUP BY 1) b) r
     LEFT JOIN produtos pr ON pr.slug = r.slug
     GROUP BY 1 ORDER BY total DESC LIMIT 100`,
    f.valores,
  );
  return rows;
}

async function clientesRisco(qs) {
  const condicoes = ["sentimento IN ('negativo','muito_negativo')", "data_email >= now() - interval '30 days'"];
  const valores = [];
  condicaoProdutoLoja(qs, 'emails.remetente_email', condicoes, valores, 1); // FROM email_ia.emails sem alias

  const { rows } = await query(
    `SELECT remetente_email, max(remetente_nome) AS nome, count(*)::int AS emails_negativos, max(data_email) AS ultimo_contato
     FROM email_ia.emails
     WHERE ${condicoes.join(' AND ')}
     GROUP BY remetente_email HAVING count(*) >= 2 ORDER BY emails_negativos DESC LIMIT 100`,
    valores,
  );
  return rows;
}

async function miniGaleria(qs) {
  const f = filtroEmails(qs, 1, 'e'); // LEFT JOIN email_ia.emails E abaixo
  const { rows } = await query(
    `SELECT a.id, a.nome_arquivo, a.mime_type, a.tamanho_bytes, a.tipo_conteudo,
            a.descricao_ia, a.defeito_visivel, a.tags, a.criado_em,
            e.remetente_nome, e.remetente_email, e.assunto
     FROM email_ia.anexos a LEFT JOIN email_ia.emails e USING (message_id)
     WHERE ${f.sql} ORDER BY a.criado_em DESC LIMIT 60`,
    f.valores,
  );
  return rows;
}

async function ultimosEmails(qs) {
  const f = filtroEmails(qs, 1);
  // corpo_texto/resposta_sugerida (o texto real do cliente e da IA) só entram
  // quando o filtro é por um cliente exato (`email`) — é o caso de uso da
  // timeline de conversa (10/09/2026). Nas listas por motivo/categoria/etc.
  // (até 400 linhas, de clientes diferentes) isso só infligiria o payload
  // sem servir pra nada: ninguém lê corpo de e-mail numa tabela de resumo.
  const camposConversa = qs.email
    ? `, corpo_texto, resposta_sugerida, resposta_enviada_em, resposta_automatica,
       (SELECT coalesce(json_agg(json_build_object('id', a.id, 'nome', a.nome_arquivo, 'mime_type', a.mime_type, 'tamanho', a.tamanho_bytes) ORDER BY a.id), '[]'::json)
          FROM email_ia.anexos a WHERE a.message_id = email_ia.emails.message_id) AS anexos`
    : '';
  const { rows } = await query(
    `SELECT id, data_email, remetente_nome, remetente_email, assunto, categoria, sentimento, urgencia,
            pede_resposta, tem_anexo, resumo, erro_analise, numero_pedido, produto_mencionado, motivo_devolucao${camposConversa}
     FROM email_ia.emails WHERE ${f.sql} ORDER BY data_email DESC NULLS LAST LIMIT 400`,
    f.valores,
  );
  return rows;
}

/** Nome do usuário do painel para o histórico do kanban (movido_por). Token de serviço/integração = null (vale como "Sistema"). */
function nomeParaHistorico(req) {
  const u = req.usuario || {};
  if (u.servico) return null;
  return String(u.nome || u.email || '').trim().slice(0, 120) || null;
}
/** Roda `texto` numa transação com `sendtrace.usuario` definido (set_config local): o gatilho do histórico grava quem moveu. */
async function queryComoUsuario(req, texto, params) {
  const cliente = await pool.connect();
  try {
    await cliente.query('BEGIN');
    await cliente.query("SELECT set_config('sendtrace.usuario', $1, true)", [nomeParaHistorico(req) ?? '']);
    const r = await cliente.query(texto, params);
    await cliente.query('COMMIT');
    return r;
  } catch (e) {
    await cliente.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    cliente.release();
  }
}

/* Miniaturas das galerias (?w=): WebP redimensionado, guardado em memória (teto de ~300 itens, cada um dezenas de KB). Se o sharp não
   decodificar o formato (HEIC sem libheif etc.), devolve null e a rota serve o original como antes. */
const miniaturas = new Map();
const MINIATURAS_MAX = 600;
async function miniatura(id, largura, conteudo) {
  const chave = `${id}:${largura}`;
  if (miniaturas.has(chave)) return miniaturas.get(chave);
  let saida = null;
  try {
    saida = await sharp(conteudo, { failOn: 'none', limitInputPixels: 120_000_000 }).rotate().resize({ width: largura, withoutEnlargement: true }).webp({ quality: 72 }).toBuffer();
  } catch { return null; }
  if (miniaturas.size >= MINIATURAS_MAX) miniaturas.delete(miniaturas.keys().next().value);
  miniaturas.set(chave, saida);
  return saida;
}

export default async function rotasEmailIACentral(app) {
  app.get('/api/dados', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Central de E-mail IA'],
      summary: 'O dataset único das telas Tickets e Detalhes',
      description: 'Todos os cartões, barras e tabelas das duas telas saem daqui — os mesmos '
        + 'parâmetros de período/filtro/busca (dias OU data_de/data_ate, q, tq, cat, sent, urg, '
        + 'pede, area, resp, pgto, plat, motivo, produto, loja), aplicados no servidor a cada consulta. '
        + '`produto`/`loja` cruzam com o pedido do cliente (mv_emails_x_pedidos) — diferente de '
        + '`plat`, que olha só o e-mail em si. `dias` tem prioridade sobre `data_de`/`data_ate` '
        + 'se os dois vierem juntos.',
      security: [{ bearerAuth: [] }],
    },
  }, async (req) => {
    // Cache de 20 s por combinação de filtros: Tickets e Mais Detalhes pedem este mesmo conjunto (25 consultas, ~1,7 MB) e várias pessoas abrem
    // as mesmas telas. O resultado não depende de quem pergunta (a permissão da página já foi conferida acima).
    return memo(`dados:${JSON.stringify(Object.entries(req.query).sort())}`, 20_000, () => montarDados(req.query));
  });

  async function montarDados(consulta) {
    const qs = await resolverEmailsProdutoLoja(comPisoLancamento(consulta), query);
    const [
      ticketsKpisRes, ticketsRes, ticketsEvolucaoRes, ticketsTendenciasRes, evolucaoRes, plataformasRes,
      kpisRes, devolucaoConfRes, motivos, categorias, sentimentosRes, areas, responsaveis,
      pagamento, taxaMensalRes, motivosMes, defeitoTagsRes, produtoMotivoRes, reincidentesRes,
      pendentesRes, reclamantesRes, produtosRes, clientesRiscoRes, imagens, ultimos,
    ] = await Promise.all([
      ticketsKpis(qs),
      listaTickets(qs),
      ticketsEvolucao(),
      ticketsTendencias(),
      evolucaoDiaria(qs),
      plataformas(qs),
      kpisPrincipais(qs),
      devolucaoConfirmada(),
      barrasEnum({ ...qs }, 'motivo_devolucao', " AND categoria IN ('devolucao','troca')"),
      barrasEnum(qs, 'categoria'),
      sentimentos(qs),
      barrasEnum(qs, 'area_problema'),
      barrasEnum(qs, 'responsavel'),
      barrasEnum(qs, 'problema_pagamento', " AND problema_pagamento <> 'sem_problema_pagamento'"),
      taxaMensal(qs),
      motivosPorMes(qs),
      defeitoTags(qs),
      produtoMotivo(qs),
      reincidentes(qs),
      pendentes(qs),
      reclamantes(qs),
      produtosComProblema(qs),
      clientesRisco(qs),
      miniGaleria(qs),
      ultimosEmails(qs),
    ]);

    return {
      tickets_kpis: ticketsKpisRes,
      tickets: ticketsRes,
      tickets_evolucao: ticketsEvolucaoRes,
      tickets_tendencias: ticketsTendenciasRes,
      tickets_insights: gerarInsightsTickets(ticketsTendenciasRes),
      evolucao: evolucaoRes,
      plataformas: plataformasRes,
      kpis: kpisRes,
      devolucao_conf: devolucaoConfRes,
      motivos,
      categorias,
      sentimentos: sentimentosRes,
      areas,
      responsaveis,
      pagamento,
      taxa_mensal: taxaMensalRes,
      motivos_mes: motivosMes,
      defeito_tags: defeitoTagsRes,
      produto_motivo: produtoMotivoRes,
      reincidentes: reincidentesRes,
      pendentes: pendentesRes,
      reclamantes: reclamantesRes,
      produtos: produtosRes,
      clientes_risco: clientesRiscoRes,
      imagens,
      ultimos,
    };
  }

  /* ═══════════════════════════════  GET /api/emails  ═════════════════════════════ */

  app.get('/api/emails', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Central de E-mail IA'],
      summary: 'Só a lista de e-mails — mesmos filtros de /api/dados, sem os ~15 agregados',
      description: 'Usada pelo modal "ver e-mails" que abre ao clicar num filtro em Mais '
        + 'Detalhes (motivo, categoria, sentimento, área, responsável, pagamento, plataforma) ou '
        + 'numa linha (ticket, reincidente, reclamante, cliente de risco) — neste caso com '
        + '`email` (recorte exato, diferente do `q` por substring) para trazer o histórico '
        + 'completo daquele cliente. Pedir só a lista é bem mais leve que recarregar o dataset '
        + 'inteiro de /api/dados só para mostrar quem caiu no filtro. Mesmos parâmetros de '
        + 'período/filtro/busca.',
      security: [{ bearerAuth: [] }],
    },
  }, async (req) => {
    const qs = await resolverEmailsProdutoLoja(comPisoLancamento(req.query), query);
    return { itens: await ultimosEmails(qs) };
  });

  /* ═══════════════════════════════  GET /api/automacao  ═════════════════════════ */

  app.get('/api/automacao', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Central de E-mail IA'],
      summary: 'Execuções recentes do fluxo n8n de resposta automática (ao vivo)',
      security: [{ bearerAuth: [] }],
    },
  }, async () => {
    const { rows } = await query(
      `SELECT email_id, remetente_email, remetente_nome, assunto, etapa, detalhe,
              iniciado_em, atualizado_em
       FROM email_ia.execucoes_resposta_automatica
       ORDER BY atualizado_em DESC LIMIT 40`,
    );
    return { itens: rows, agora: new Date().toISOString() };
  });

  /* ═══════════════════════════════  POST /api/ticket  ════════════════════════════ */

  app.post('/api/ticket', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Central de E-mail IA'],
      summary: 'Muda o status de um ticket (Iniciar / Resolver / Reabrir)',
      security: [{ bearerAuth: [] }],
      body: {
        type: 'object',
        required: ['email', 'status'],
        properties: {
          email: { type: 'string' },
          status: { type: 'string', enum: ['nao_iniciado', 'em_aberto', 'resolvido'] },
        },
      },
    },
  }, async (req) => {
    const { email, status } = req.body;
    const { rows } = await query(
      `UPDATE email_ia.tickets SET status = $1,
         iniciado_em = CASE WHEN $1 = 'em_aberto' THEN coalesce(iniciado_em, now()) ELSE iniciado_em END,
         resolvido_em = CASE WHEN $1 = 'resolvido' THEN now() ELSE resolvido_em END,
         resolvido_por = CASE WHEN $1 = 'resolvido' THEN 'humano' ELSE NULL END,
         primeira_resposta_humana_em = coalesce(primeira_resposta_humana_em, now()),
         atualizado_em = now()
       WHERE remetente_email = lower($2)
       RETURNING remetente_email, status`,
      [status, email],
    );
    if (!rows[0]) throw new ErroHttp(404, 'Ticket não encontrado para este e-mail.');
    invalidar('dados:');   // a tela recarrega logo em seguida: sem isso ela veria o status antigo do cache
    return rows[0];
  });

  /* ═══════════════════════════════  GET /api/galeria  ════════════════════════════ */

  app.get('/api/galeria', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Central de E-mail IA'],
      summary: 'Grade paginada de anexos analisados por IA',
      security: [{ bearerAuth: [] }],
      querystring: {
        type: 'object',
        properties: {
          pagina: { type: 'integer', default: 1, minimum: 1 },
          por_pagina: { type: 'integer', default: 24, minimum: 6, maximum: 96 },
          tipo: { type: 'string' },
          defeito: { type: 'boolean', description: 'Só anexos com defeito_visivel=true, independente do tipo_conteudo — uma foto de produto danificado pode estar classificada como "foto_produto" e não só como "defeito".' },
          q: { type: 'string' },
          dias: { type: 'integer', minimum: 1 },
          data_de: { type: 'string' },
          data_ate: { type: 'string' },
          produto: { type: 'string' },
          loja: { type: 'string' },
        },
      },
    },
  }, async (req) => {
    const pagina = Math.max(1, Number(req.query.pagina) || 1);
    const porPagina = Math.min(96, Math.max(6, Number(req.query.por_pagina) || 24));
    const offset = (pagina - 1) * porPagina;
    const { onde, valores, proximoIndice: i } = await montarFiltroGaleria(req.query);

    const { rows } = await query(
      `SELECT json_build_object(
         'total', (SELECT count(*) FROM email_ia.anexos a
           LEFT JOIN email_ia.emails e USING (message_id) WHERE ${onde}),
         'total_defeito', (SELECT count(*)::int FROM email_ia.anexos WHERE defeito_visivel),
         'tipos', (SELECT COALESCE(json_agg(t), '[]'::json) FROM (
           SELECT coalesce(tipo_conteudo, 'sem_analise') AS tipo, count(*)::int AS total
           FROM email_ia.anexos GROUP BY 1 ORDER BY 2 DESC) t),
         'itens', (SELECT COALESCE(json_agg(t), '[]'::json) FROM (
           SELECT a.id, a.nome_arquivo, a.mime_type, a.tamanho_bytes, a.tipo_conteudo,
                  a.descricao_ia, a.defeito_visivel, a.tags, a.criado_em,
                  e.data_email, e.remetente_nome, e.remetente_email, e.assunto
           FROM email_ia.anexos a LEFT JOIN email_ia.emails e USING (message_id)
           WHERE ${onde}
           ORDER BY coalesce(e.data_email, a.criado_em) DESC, a.id DESC
           LIMIT $${i} OFFSET $${i + 1}) t)
       ) AS resultado`,
      [...valores, porPagina, offset],
    );
    return rows[0].resultado;
  });

  /* ═══════════════════════════════  GET /api/anexo/:id  ══════════════════════════ */

  app.get('/api/anexo/:id', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Central de E-mail IA'],
      summary: 'Ficha de um anexo — e-mail, pedido e os outros anexos do mesmo e-mail',
      description: 'Alimenta o modal de detalhe da galeria: o anexo em si, o e-mail que o '
        + 'trouxe (por message_id, sem FK), o pedido vinculado a esse e-mail (via '
        + 'mv_emails_x_pedidos, se houver) e os DEMAIS anexos do mesmo e-mail — para quando '
        + 'chegou mais de uma imagem junto.',
      security: [{ bearerAuth: [] }],
      params: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] },
    },
  }, async (req) => {
    const { rows } = await query(
      `SELECT json_build_object(
         'anexo', (SELECT row_to_json(x) FROM (
           SELECT id, nome_arquivo, mime_type, tamanho_bytes, tipo_conteudo, descricao_ia,
                  defeito_visivel, tags, hash_md5, criado_em
           FROM email_ia.anexos WHERE id = $1
         ) x),
         'email', (SELECT row_to_json(x) FROM (
           SELECT em.id, em.remetente_nome, em.remetente_email, em.assunto, em.data_email,
                  em.categoria, em.motivo_devolucao, em.produto_mencionado, em.numero_pedido,
                  em.sentimento, em.urgencia, em.resumo, em.area_problema, em.responsavel,
                  em.problema_pagamento, em.plataforma_origem, em.corpo_texto
           FROM email_ia.emails em
           JOIN email_ia.anexos a ON a.message_id = em.message_id
           WHERE a.id = $1
           LIMIT 1
         ) x),
         'pedido', (SELECT row_to_json(x) FROM (
           SELECT mv.transacao_id, mv.cliente_pedido, mv.produto, mv.plataforma,
                  mv.status_pedido, mv.vinculo, mv.pedido_em
           FROM email_ia.mv_emails_x_pedidos mv
           JOIN email_ia.emails em ON em.id = mv.email_id
           JOIN email_ia.anexos a ON a.message_id = em.message_id
           WHERE a.id = $1
           LIMIT 1
         ) x),
         'outros_anexos', (SELECT COALESCE(json_agg(x), '[]'::json) FROM (
           SELECT o.id, o.nome_arquivo, o.mime_type, o.tipo_conteudo
           FROM email_ia.anexos o
           JOIN email_ia.anexos a ON a.message_id = o.message_id
           WHERE a.id = $1 AND o.id <> a.id
           ORDER BY o.id
         ) x)
       ) AS resultado`,
      [req.params.id],
    );
    const resultado = rows[0].resultado;
    if (!resultado.anexo) throw new ErroHttp(404, 'Anexo não encontrado.');
    return resultado;
  });

  /* ═══════════════════════════════  GET /api/imagem/:id  ═════════════════════════ */

  app.get('/api/imagem/:id', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Central de E-mail IA'],
      summary: 'Serve o binário de uma imagem anexada a um e-mail',
      security: [{ bearerAuth: [] }],
      params: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] },
      querystring: { type: 'object', properties: { w: { type: 'integer', minimum: 64, maximum: 1600 } } },
    },
  }, async (req, resposta) => {
    // O anexo de um id nunca muda: o navegador guarda (também a miniatura) e nem pergunta de novo. Antes não havia cache nenhum e cada
    // miniatura das galerias baixava a imagem inteira (em média 1,1 MB; até 20 MB).
    const etag = `"img-${req.params.id}-${req.query.w ?? 0}"`;
    resposta.header('Cache-Control', 'private, max-age=604800, immutable').header('ETag', etag);
    if (req.headers['if-none-match'] === etag) return resposta.code(304).send();
    // Miniatura já pronta: serve da memória sem buscar a imagem original (1 MB ou mais) no banco.
    const pronta = req.query.w ? miniaturas.get(`${req.params.id}:${req.query.w}`) : null;
    if (pronta) return resposta.header('Content-Type', 'image/webp').send(pronta);
    const { rows } = await query(
      `SELECT mime_type, conteudo FROM email_ia.anexos
       WHERE id = $1 AND mime_type LIKE 'image/%'`,
      [req.params.id],
    );
    const anexo = rows[0];
    if (!anexo) { resposta.removeHeader('Cache-Control'); resposta.removeHeader('ETag'); throw new ErroHttp(404, 'Imagem não encontrada.'); }
    if (req.query.w && /^image\/(jpe?g|png|webp|heic|heif|tiff?|bmp)$/i.test(anexo.mime_type)) {
      const mini = await miniatura(req.params.id, req.query.w, anexo.conteudo);
      if (mini) return resposta.header('Content-Type', 'image/webp').send(mini);
    }
    resposta.header('Content-Type', anexo.mime_type);
    return resposta.send(anexo.conteudo);
  });

  /* ═══════════════════════════  GET /api/emails/:id/webmail  ═══════════════════ */

  app.get('/api/emails/:id/webmail', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Central de E-mail IA'],
      summary: 'Acha este e-mail na caixa real (IMAP) e devolve a URL do webmail',
      description: 'Conecta na caixa (Hostinger, IMAP, somente leitura), procura pelo '
        + '`message_id` deste e-mail e devolve `{ url }` pronta para abrir no webmail — '
        + 'usado pelo botão ✉ do kanban de Suporte Escalado. Pode levar alguns segundos '
        + '(é uma conexão IMAP ao vivo, não uma consulta ao Postgres).',
      security: [{ bearerAuth: [] }],
      params: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] },
    },
  }, async (req) => {
    if (!webmailConfigurado) {
      throw new ErroHttp(503, 'IMAP não configurado no servidor — falta SMTP_USUARIO/SMTP_SENHA (ou IMAP_USUARIO/IMAP_SENHA) no .env.');
    }
    const { rows } = await query(
      'SELECT message_id, pasta_imap FROM email_ia.emails WHERE id = $1', [req.params.id],
    );
    const email = rows[0];
    if (!email) throw new ErroHttp(404, 'E-mail não encontrado.');

    let achado;
    try {
      achado = await acharNoWebmail(email.message_id, email.pasta_imap);
    } catch (err) {
      throw new ErroHttp(502, `Não consegui falar com a caixa de e-mail: ${err.message}`);
    }
    if (!achado) throw new ErroHttp(404, 'Não encontrei este e-mail na caixa (pode ter sido movido ou apagado por lá).');

    return { url: urlWebmail(achado.pasta, achado.uid), pasta: achado.pasta };
  });

  /* ═══════════  GET /api/emails/:id/anexos-caixa[/:parte]  ═══════════
     PDF e outros arquivos que o cliente mandou (4º momento da Késsia, item 2): ficam só na caixa; aqui saem sob demanda, pelo IMAP. */
  const lerEmailImap = async (id) => {
    if (!webmailConfigurado) throw new ErroHttp(503, 'IMAP não configurado no servidor.');
    const { rows: [e] } = await query('SELECT message_id, pasta_imap FROM email_ia.emails WHERE id = $1', [id]);
    if (!e) throw new ErroHttp(404, 'E-mail não encontrado.');
    return e;
  };
  app.get('/api/emails/:id/anexos-caixa', {
    onRequest: [app.exigirSessao],
    schema: { tags: ['Central de E-mail IA'], summary: 'Lista os anexos (PDF e outros, fora imagem) do e-mail, lidos na caixa real', security: [{ bearerAuth: [] }], params: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] } },
  }, async (req) => {
    const e = await lerEmailImap(req.params.id);
    let anexos;
    try { anexos = await listarAnexosNaCaixa(e.message_id, e.pasta_imap); } catch (err) { throw new ErroHttp(502, `Não consegui falar com a caixa de e-mail: ${err.message}`); }
    if (anexos === null) throw new ErroHttp(404, 'Não encontrei este e-mail na caixa.');
    return { anexos };
  });
  app.get('/api/emails/:id/anexos-caixa/:parte', {
    onRequest: [app.exigirSessao],
    schema: { tags: ['Central de E-mail IA'], summary: 'Baixa um anexo do e-mail direto da caixa real', security: [{ bearerAuth: [] }], params: { type: 'object', properties: { id: { type: 'integer' }, parte: { type: 'string', pattern: '^[0-9.]{1,20}$' } }, required: ['id', 'parte'] } },
  }, async (req, resposta) => {
    const e = await lerEmailImap(req.params.id);
    let arq;
    try { arq = await baixarAnexoDaCaixa(e.message_id, e.pasta_imap, req.params.parte); } catch (err) {
      if (err.grande) throw new ErroHttp(413, err.message);
      throw new ErroHttp(502, `Não consegui falar com a caixa de e-mail: ${err.message}`);
    }
    if (!arq) throw new ErroHttp(404, 'Anexo não encontrado neste e-mail.');
    resposta.header('Content-Type', arq.mime_type || 'application/octet-stream');
    resposta.header('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(arq.nome)}`);
    resposta.header('X-Content-Type-Options', 'nosniff');
    return resposta.send(arq.conteudo);
  });

  /* ═══════════════════  boards do kanban de suporte escalado  ═════════════════
     Cada responsável tem o seu. Só admin cria/vincula/ativa-desativa (ver rotas
     abaixo); dono do board (+ admin) move cards, cria/edita/apaga colunas e
     escreve notas — as funções aqui embaixo aplicam essa regra em toda rota
     que precisa saber "de quem é este board/caso". */

  async function boardPorId(id) {
    const { rows } = await query(
      'SELECT id, nome, usuario_id, ativo FROM email_ia.suporte_escalado_boards WHERE id = $1', [id],
    );
    return rows[0] ?? null;
  }

  function podeGerenciarBoard(req, board) {
    // Gestor do Suporte Escalado (papel 072) gerencia qualquer board, como o administrador; usuário comum, só o próprio.
    return req.usuario.admin || req.usuario.gestorEscalado || req.usuario.gestorHumano || (board && board.usuario_id === req.usuario.user_id);
  }

  /** Apagar dado (3º momento da Késsia, item 10): só administrador ou gestor — o agente do board não apaga caso nem coluna. */
  function exigirGestorParaApagar(req) {
    if (!req.usuario.admin && !req.usuario.gestorEscalado && !req.usuario.gestorHumano) throw new ErroHttp(403, 'Só administradores e gestores apagam informações.');
  }

  /** Board do caso escalado `casoId` — usado pelas rotas que recebem o id do
   *  CASO (mover status, reativar, notas), não o id do board. */
  /** Leitura (contexto e notas) liberada também a quem recebeu um pedido de ajuda sobre o caso (066) — só leitura, só aquele caso. */
  async function podeLerCaso(req, board, casoId) {
    if (podeGerenciarBoard(req, board)) return true;
    if (req.usuario.user_id == null) return false;
    const { rows } = await query(
      `SELECT 1 FROM email_ia.suporte_escalado_ajuda a
         JOIN email_ia.suporte_escalado_boards b ON b.id = a.para_board_id
        WHERE a.suporte_escalado_id = $1 AND b.usuario_id = $2 LIMIT 1`,
      [casoId, req.usuario.user_id],
    );
    if (rows.length > 0) return true;
    // Quem é o responsável da logística do caso (pendência interna, 07/10) também lê o caso.
    const { rows: resp } = await query(
      `SELECT 1 FROM email_ia.suporte_escalado_ficha fi
         JOIN email_ia.suporte_escalado_boards b ON b.id = fi.responsavel_board_id
        WHERE fi.suporte_escalado_id = $1 AND b.usuario_id = $2 LIMIT 1`,
      [casoId, req.usuario.user_id],
    );
    return resp.length > 0;
  }

  async function boardDoCaso(casoId) {
    const { rows } = await query(
      `SELECT b.id, b.nome, b.usuario_id, b.ativo
       FROM email_ia.suporte_escalado s
       JOIN email_ia.suporte_escalado_boards b ON b.id = s.board_id
       WHERE s.id = $1`,
      [casoId],
    );
    return rows[0] ?? null;
  }

  app.get('/api/suporte-escalado/boards', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Central de E-mail IA'],
      summary: 'Lista os boards do kanban de suporte escalado',
      description: 'Administrador vê todos os boards (com o dono de cada um e quantos casos '
        + 'ainda não têm board — "órfãos", quando o roteamento automático não achou ninguém '
        + 'elegível). Quem não é administrador só vê o próprio board (lista vazia se ainda não '
        + 'tiver um vinculado).',
      security: [{ bearerAuth: [] }],
    },
  }, async (req) => {
    // `admin` vai na resposta pra a tela não depender de descobrir isso por
    // outro caminho — é o mesmo request que já sabe, via a sessão, se pode
    // gerenciar boards ou só ver/usar o próprio.
    const veTudo = !!(req.usuario.admin || req.usuario.gestorEscalado || req.usuario.gestorHumano);
    if (veTudo) {
      const [{ rows: boards }, { rows: orfaosRows }, meu] = await Promise.all([
        query(
          `SELECT b.id, b.nome, b.usuario_id, b.ativo, b.criado_em, u.email AS usuario_email, u.nome AS usuario_nome
           FROM email_ia.suporte_escalado_boards b
           LEFT JOIN public.painel_usuarios u ON u.id = b.usuario_id
           ORDER BY b.nome`,
        ),
        query('SELECT count(*)::int AS total FROM email_ia.suporte_escalado WHERE board_id IS NULL'),
        boardPorUsuario(req.usuario.user_id),
      ]);
      // `gestor`: vê todos os boards sem ser administrador (papel Gestor do Suporte Escalado); `meu_board_id`: o board dele, para abrir nele por padrão.
      return {
        admin: !!req.usuario.admin, gestor: !!(req.usuario.admin || req.usuario.gestorEscalado), gestor_humano: !!(req.usuario.admin || req.usuario.gestorHumano),
        boards, orfaos: orfaosRows[0].total, meu_board_id: meu?.id ?? null,
      };
    }
    const board = await boardPorUsuario(req.usuario.user_id);
    return { admin: false, gestor: false, gestor_humano: false, boards: board ? [board] : [], orfaos: 0, meu_board_id: board?.id ?? null };
  });

  async function boardPorUsuario(usuarioId) {
    if (!usuarioId) return null;
    const { rows } = await query(
      `SELECT b.id, b.nome, b.usuario_id, b.ativo, b.criado_em, u.email AS usuario_email, u.nome AS usuario_nome
       FROM email_ia.suporte_escalado_boards b
       LEFT JOIN public.painel_usuarios u ON u.id = b.usuario_id
       WHERE b.usuario_id = $1`,
      [usuarioId],
    );
    return rows[0] ?? null;
  }

  /** Cria as 7 colunas padrão de todo board novo (mesmo ponto de partida dos
   *  boards da Vitória/Rodrigo) — inclusive a `pendente`, obrigatória: o
   *  trigger de roteamento automático (email_ia.trg_suporte_escalado_rotear)
   *  só elege um board se ele tiver alguém pra receber o caso, e o kanban em
   *  si exige que toda coluna 'pendente' exista e nunca seja apagável.
   *  `formulario` (02/09/2026) também é tratada como fixa na prática — é pra
   *  onde o fluxo n8n manda todo caso em que a IA já enviou um formulário
   *  pro cliente (cenário_reembolso: insistencia_reembolso/ja_devolveu_produto/
   *  pede_endereco_devolucao) — mas só a `pendente` tem essa trava reforçada
   *  no código (DELETE .../colunas/:id). */
  async function semearColunasPadrao(boardId) {
    const padrao = [
      ['pendente', 'Pendente', 'Caso acabou de ser escalado pela IA — ainda ninguém olhou.', 1],
      ['pendente_recorrencia', 'Pendente - Recorrência', 'Cliente com recorrência (US$ 39 de entrada + renovação) — ainda ninguém olhou.', 1],
      ['formulario', 'Formulário', 'Esperando responder formulário.', 2],
      ['iniciado', 'Iniciado', 'Um humano já está atendendo este caso.', 3],
      ['esperando_resposta', 'Esperando resposta', 'A bola está com o cliente — aguardando ele responder.', 4],
      ['lead_respondeu', 'Lead respondeu', 'O cliente respondeu — a bola está com o agente.', 4],
      ['reembolsado', 'Reembolsado', 'O reembolso já foi processado.', 5],
      ['finalizado', 'Finalizado', 'Atendimento concluído.', 6],
    ];
    // Em série (não Promise.all): "pendente" e "pendente_recorrencia" empatam em ordem 1 e o desempate é o id —
    // em paralelo a ordem de inserção não é garantida e a Recorrência poderia aparecer antes da Pendente.
    for (const [chave, rotulo, descricao, ordem] of padrao) {
      await query(
        `INSERT INTO email_ia.suporte_escalado_colunas (board_id, chave, rotulo, descricao, ordem)
         VALUES ($1, $2, $3, $4, $5)`,
        [boardId, chave, rotulo, descricao, ordem],
      );
    }
  }

  /** Pessoas do painel que podem ser vinculadas a um board (id, nome, e-mail; só ativas) — para o formulário de board do administrador/gestor. */
  app.get('/api/suporte-escalado/usuarios', {
    onRequest: [app.exigirSessao],
    schema: { tags: ['Central de E-mail IA'], summary: 'Usuários ativos do painel, para vincular a um board (admin ou gestor)', security: [{ bearerAuth: [] }] },
  }, async (req) => {
    if (!req.usuario.admin && !req.usuario.gestorEscalado) throw new ErroHttp(403, 'Só administradores e gestores.');
    const { rows } = await query('SELECT id, email, nome FROM public.painel_usuarios WHERE ativo ORDER BY lower(coalesce(nome, email))');
    return { usuarios: rows };
  });

  app.post('/api/suporte-escalado/boards', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Central de E-mail IA'],
      summary: 'Cria um board novo no kanban de suporte escalado',
      description: 'Administradores e gestores do Suporte Escalado. Nasce com as mesmas 7 colunas padrão (incluindo a '
        + '"Pendente", fixa) e pode já vir vinculado a um usuário — cada usuário só pode ter '
        + 'um board.',
      security: [{ bearerAuth: [] }],
      body: {
        type: 'object',
        required: ['nome'],
        properties: {
          nome: { type: 'string', minLength: 1, maxLength: 120 },
          usuario_id: { type: ['integer', 'null'] },
        },
      },
    },
  }, async (req) => {
    if (!req.usuario.admin && !req.usuario.gestorEscalado) throw new ErroHttp(403, 'Só administradores e gestores criam boards.');
    const nome = req.body.nome.trim();
    if (!nome) throw new ErroHttp(400, 'Dê um nome para o board.');
    const usuarioId = req.body.usuario_id ?? null;
    let board;
    try {
      const { rows } = await query(
        `INSERT INTO email_ia.suporte_escalado_boards (nome, usuario_id, criado_por)
         VALUES ($1, $2, $3)
         RETURNING id, nome, usuario_id, ativo, criado_em`,
        [nome, usuarioId, req.usuario.user_id],
      );
      [board] = rows;
    } catch (err) {
      if (err.code === '23505') throw new ErroHttp(409, 'Este usuário já tem um board.');
      throw err;
    }
    await semearColunasPadrao(board.id);
    return board;
  });

  app.patch('/api/suporte-escalado/boards/:id', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Central de E-mail IA'],
      summary: 'Renomeia, vincula a um usuário ou ativa/desativa um board',
      description: 'Administradores e gestores do Suporte Escalado. Desativar (`ativo: false`) só tira o board do '
        + 'roteamento automático de casos novos — nunca apaga colunas nem casos. Não existe '
        + 'endpoint para apagar um board.',
      security: [{ bearerAuth: [] }],
      params: { type: 'object', required: ['id'], properties: { id: { type: 'integer' } } },
      body: {
        type: 'object',
        properties: {
          nome: { type: 'string', minLength: 1, maxLength: 120 },
          usuario_id: { type: ['integer', 'null'] },
          ativo: { type: 'boolean' },
        },
      },
    },
  }, async (req) => {
    const corpo = req.body ?? {};
    if (!req.usuario.admin && !req.usuario.gestorEscalado) throw new ErroHttp(403, 'Só administradores e gestores alteram boards.');
    const campos = [];
    const valores = [];
    let i = 1;
    if (corpo.nome !== undefined) {
      const nome = corpo.nome.trim();
      if (!nome) throw new ErroHttp(400, 'Dê um nome para o board.');
      campos.push(`nome = $${i}`); valores.push(nome); i += 1;
    }
    if (corpo.usuario_id !== undefined) {
      campos.push(`usuario_id = $${i}`); valores.push(corpo.usuario_id); i += 1;
    }
    if (corpo.ativo !== undefined) {
      campos.push(`ativo = $${i}`); valores.push(corpo.ativo); i += 1;
    }
    if (!campos.length) throw new ErroHttp(400, 'Nada para alterar.');
    valores.push(req.params.id);
    let rows;
    try {
      ({ rows } = await query(
        `UPDATE email_ia.suporte_escalado_boards SET ${campos.join(', ')} WHERE id = $${i}
         RETURNING id, nome, usuario_id, ativo, criado_em`,
        valores,
      ));
    } catch (err) {
      if (err.code === '23505') throw new ErroHttp(409, 'Este usuário já tem um board.');
      throw err;
    }
    if (!rows[0]) throw new ErroHttp(404, 'Board não encontrado.');
    return rows[0];
  });

  /* ═══════════════════════════  GET /api/suporte-escalado  ═══════════════════ */

  /* Visão geral (só admin): mesmas 5 métricas de sempre, mas somando TODOS
     os boards — não existe drag-and-drop aqui (cada board tem suas próprias
     colunas, não dá pra misturar num board só), então em vez de `colunas`
     pensadas pra um kanban único, o extra `boards_resumo` dá um resumo por
     board (dono, pendentes, total) pra uma tabela. `colunas` ainda volta
     preenchida — 1 linha por `chave` distinta entre todos os boards — só
     pra alimentar os KPIs do topo (mesmo componente de sempre) e os rótulos
     da tabela de transições. */
  async function visaoGeralBoards(dias) {
    const [colunasRes, kpisRes, itensRes, transicoesRes, movimentosRes, resumoBoardsRes] = await Promise.all([
      query(
        `SELECT DISTINCT ON (chave) chave, rotulo, descricao
         FROM email_ia.suporte_escalado_colunas
         ORDER BY chave, ordem`,
      ),
      query('SELECT status, count(*)::int AS total FROM email_ia.suporte_escalado GROUP BY status'),
      query(
        `SELECT s.id, s.remetente_email, s.nome, s.resumo_conversa, s.motivo_escalonamento, s.status,
                s.email_id, s.criado_em, s.atualizado_em, s.iniciado_em, s.finalizado_em,
                s.board_id, s.alerta_ameaca, s.alerta_ameaca_em, s.prioridade, b.nome AS board_nome, mv.produto AS produto_pedido, mv.plataforma AS plataforma_pedido,
                ult.movido_por, ult.mudou_em AS movido_em, ult.status_anterior AS movido_de
         FROM email_ia.suporte_escalado s
         LEFT JOIN email_ia.suporte_escalado_boards b ON b.id = s.board_id
         LEFT JOIN LATERAL (
           SELECT h.movido_por, h.mudou_em, h.status_anterior
             FROM email_ia.suporte_escalado_historico h
            WHERE h.suporte_escalado_id = s.id
            ORDER BY h.mudou_em DESC, h.id DESC LIMIT 1
         ) ult ON true
         LEFT JOIN email_ia.mv_emails_x_pedidos mv ON mv.email_id = s.email_id
         ORDER BY s.criado_em DESC`,
      ),
      query(
        `WITH eventos AS (
           SELECT status_anterior, status_novo, mudou_em,
                  LAG(mudou_em) OVER (PARTITION BY suporte_escalado_id ORDER BY mudou_em) AS entrou_em
           FROM email_ia.suporte_escalado_historico
         )
         SELECT status_anterior, status_novo,
                avg(extract(epoch FROM (mudou_em - entrou_em)) / 3600.0) AS media_h,
                percentile_cont(0.5) WITHIN GROUP (
                  ORDER BY extract(epoch FROM (mudou_em - entrou_em)) / 3600.0
                ) AS mediana_h,
                count(*)::int AS amostra
         FROM eventos
         WHERE entrou_em IS NOT NULL
         GROUP BY status_anterior, status_novo
         ORDER BY media_h DESC NULLS LAST`,
      ),
      query(
        `SELECT to_char(date_trunc('day', mudou_em), 'YYYY-MM-DD') AS dia, count(*)::int AS total
         FROM email_ia.suporte_escalado_historico
         WHERE status_anterior IS NOT NULL AND mudou_em > now() - ($1 || ' days')::interval
         GROUP BY 1 ORDER BY 1`,
        [dias],
      ),
      query(
        `SELECT b.id, b.nome, b.ativo, u.nome AS usuario_nome, u.email AS usuario_email,
                count(s.id)::int AS total,
                count(s.id) FILTER (WHERE s.status IN ('pendente', 'pendente_recorrencia'))::int AS pendentes
         FROM email_ia.suporte_escalado_boards b
         LEFT JOIN public.painel_usuarios u ON u.id = b.usuario_id
         LEFT JOIN email_ia.suporte_escalado s ON s.board_id = b.id
         GROUP BY b.id, b.nome, b.ativo, u.nome, u.email
         ORDER BY b.nome`,
      ),
    ]);

    const totalMovimentos = movimentosRes.rows.reduce((soma, r) => soma + r.total, 0);

    return {
      board: null,
      geral: true,
      colunas: colunasRes.rows,
      kpis: Object.fromEntries(kpisRes.rows.map((r) => [r.status, r.total])),
      itens: itensRes.rows,
      transicoes: transicoesRes.rows,
      movimentos_diarios: movimentosRes.rows,
      resumo_movimentos: {
        janela_dias: dias,
        total: totalMovimentos,
        media_por_dia: Math.round((totalMovimentos / dias) * 10) / 10,
      },
      boards_resumo: resumoBoardsRes.rows,
    };
  }

  /*
   * "Insights automáticos" do Suporte Escalado — mesmo formato das outras
   * abas (24h × 24h anteriores). GLOBAL, de propósito: somando todos os
   * boards, não só o que a pessoa está olhando — um pico de casos novos
   * importa mesmo que tenha caído noutro board. Por isso não pede board_id,
   * diferente da rota de baixo.
   */
  app.get('/api/suporte-escalado/insights', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Central de E-mail IA'],
      summary: 'Insights automáticos do Suporte Escalado (24h × 24h anteriores, todos os boards)',
      security: [{ bearerAuth: [] }],
    },
  }, async () => ({ insights: gerarInsightsSuporteEscalado(await suporteEscaladoTendencias()) }));

  /*
   * Mesmo formato de /api/regua/insights e /api/suporte-escalado/insights,
   * agora pra Tickets — extraído de dentro de GET /api/dados (que já calcula
   * isso pra tela de Tickets) pra a Home (Visão Geral) poder pedir só isto,
   * sem arrastar as outras ~20 sub-consultas daquela rota.
   */
  app.get('/api/tickets/insights', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Central de E-mail IA'],
      summary: 'Insights automáticos de Tickets (24h × 24h anteriores)',
      security: [{ bearerAuth: [] }],
    },
  }, async () => ({ insights: gerarInsightsTickets(await ticketsTendencias()) }));

  app.get('/api/suporte-escalado', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Central de E-mail IA'],
      summary: 'Kanban de suporte escalado — lista + KPIs por coluna, de UM board (ou geral)',
      description: 'Casos que a IA tirou de si (nunca mais responde este remetente até alguém '
        + 'reativar). `board_id` é obrigatório — o id de um board, ou o literal `todos` (só '
        + 'administrador) pra uma visão agregada de todos os boards, sem drag-and-drop (cada '
        + 'board tem colunas próprias — não dá pra misturar num board só). `q` busca em nome, '
        + 'e-mail, resumo da conversa e motivo do escalonamento — os KPIs refletem o mesmo '
        + 'recorte da busca (ignorado na visão geral). `plataforma` filtra pela origem do '
        + 'e-mail que gerou o caso (`digistore24`, `jvzoo`, `buygoods`, etc. — mesmo valor de '
        + '`email_ia.emails.plataforma_origem`), ou o literal `direto` pra casos sem plataforma '
        + '(e-mail caiu direto na nossa caixa, sem passar por helpdesk de reseller).',
      security: [{ bearerAuth: [] }],
      querystring: {
        type: 'object',
        required: ['board_id'],
        properties: {
          board_id: { type: 'string' },
          q: { type: 'string' },
          plataforma: { type: 'string' },
          dias: { type: 'integer', description: 'Janela (em dias) das métricas de transição/movimentação — padrão 30.' },
          ordem: { type: 'string', enum: ['recentes', 'prioridade'], description: "Ordem dos casos: 'recentes' (padrão, mais novos primeiro) ou 'prioridade' (P0→P3 e, dentro de cada uma, o mais antigo primeiro). Cada caso traz `prioridade` (0–3; null nos fechados)." },
        },
      },
    },
  }, async (req) => {
    const dias = Math.max(1, Number(req.query.dias) || 30);

    if (req.query.board_id === 'todos') {
      if (!req.usuario.admin && !req.usuario.gestorEscalado) throw new ErroHttp(403, 'Só administradores e gestores veem a visão geral de todos os boards.');
      return visaoGeralBoards(dias);
    }

    const boardId = Number(req.query.board_id);
    if (!Number.isInteger(boardId)) throw new ErroHttp(400, 'board_id inválido.');
    const board = await boardPorId(boardId);
    if (!board) throw new ErroHttp(404, 'Board não encontrado.');
    if (!podeGerenciarBoard(req, board)) throw new ErroHttp(403, 'Este board não é seu.');

    const condicoes = ['s.board_id = $1'];
    const valores = [boardId];
    let i = 2;
    if (req.query.q) {
      condicoes.push(`(s.nome ILIKE $${i} OR s.remetente_email ILIKE $${i}
        OR s.resumo_conversa ILIKE $${i} OR s.motivo_escalonamento ILIKE $${i})`);
      valores.push(`%${req.query.q}%`);
      i += 1;
    }
    // 'direto' = e-mail caiu sem passar por nenhum helpdesk de plataforma
    // (e.plataforma_origem vazio/NULL) — mesmo caso que o resto do painel já
    // mostra como "—" via rotularPlataforma(), só que aqui precisa de um
    // valor explícito no filtro pra representar essa opção. `e` é sempre um
    // LEFT JOIN com email_ia.emails (abaixo) — casos sem email_id (raros)
    // nunca batem num filtro de plataforma específico, só em "todas".
    if (req.query.plataforma === 'direto') {
      condicoes.push(`(e.plataforma_origem IS NULL OR e.plataforma_origem = '')`);
    } else if (req.query.plataforma) {
      condicoes.push(`e.plataforma_origem = $${i}`);
      valores.push(req.query.plataforma);
      i += 1;
    }
    const onde = condicoes.join(' AND ');

    const [colunasRes, kpisRes, itensRes, transicoesRes, movimentosRes] = await Promise.all([
      query(
        'SELECT id, chave, rotulo, descricao, ordem FROM email_ia.suporte_escalado_colunas WHERE board_id = $1 ORDER BY ordem, id',
        [boardId],
      ),
      query(
        `SELECT s.status, count(*)::int AS total
         FROM email_ia.suporte_escalado s
         LEFT JOIN email_ia.emails e ON e.id = s.email_id
         WHERE ${onde}
         GROUP BY s.status`,
        valores,
      ),
      query(
        `SELECT s.id, s.remetente_email, s.nome, s.resumo_conversa, s.motivo_escalonamento, s.status,
                s.email_id, s.criado_em, s.atualizado_em, s.iniciado_em, s.finalizado_em,
                s.data_entrega, s.alerta_ameaca, s.alerta_ameaca_em, s.prioridade, s.tag_motivo, s.prioridade_nivel, mv.produto AS produto_pedido, mv.plataforma AS plataforma_pedido, e.plataforma_origem,
                ult.movido_por, ult.mudou_em AS movido_em, ult.status_anterior AS movido_de
         FROM email_ia.suporte_escalado s
         LEFT JOIN LATERAL (
           SELECT h.movido_por, h.mudou_em, h.status_anterior
             FROM email_ia.suporte_escalado_historico h
            WHERE h.suporte_escalado_id = s.id
            ORDER BY h.mudou_em DESC, h.id DESC LIMIT 1
         ) ult ON true
         LEFT JOIN email_ia.mv_emails_x_pedidos mv ON mv.email_id = s.email_id
         LEFT JOIN email_ia.emails e ON e.id = s.email_id
         WHERE ${onde}
         ORDER BY ${req.query.ordem === 'prioridade' ? 's.prioridade ASC NULLS LAST, s.criado_em ASC' : 's.criado_em DESC'}`,
        valores,
      ),
      // Tempo médio/mediano gasto em CADA etapa, uma linha por par
      // (de onde saiu → pra onde foi), calculado a partir do histórico real
      // de transições (email_ia.suporte_escalado_historico, mantido por
      // trigger). status_anterior já vem certo em cada linha do histórico —
      // só falta saber HÁ QUANTO TEMPO essa etapa tinha começado, que é o
      // mudou_em da transição anterior do mesmo caso (LAG por suporte_escalado_id,
      // não filtrado por board — o tempo ENTRE duas transições do mesmo caso
      // vale igual não importa quem era o dono em cada ponta). Filtrado por
      // `h.board_id` (não `s.board_id` do caso hoje) — cada linha do
      // histórico já grava o board de quando aquela transição aconteceu, o
      // que importa quando um caso é TRANSFERIDO: o tempo de resposta velho
      // continua contando pro board antigo, não pro novo.
      query(
        `WITH eventos AS (
           SELECT h.board_id, h.status_anterior, h.status_novo, h.mudou_em,
                  LAG(h.mudou_em) OVER (PARTITION BY h.suporte_escalado_id ORDER BY h.mudou_em) AS entrou_em
           FROM email_ia.suporte_escalado_historico h
         )
         SELECT status_anterior, status_novo,
                avg(extract(epoch FROM (mudou_em - entrou_em)) / 3600.0) AS media_h,
                percentile_cont(0.5) WITHIN GROUP (
                  ORDER BY extract(epoch FROM (mudou_em - entrou_em)) / 3600.0
                ) AS mediana_h,
                count(*)::int AS amostra
         FROM eventos
         WHERE entrou_em IS NOT NULL AND board_id = $1
         GROUP BY status_anterior, status_novo
         ORDER BY media_h DESC NULLS LAST`,
        [boardId],
      ),
      // Quantos CASOS MUDARAM DE COLUNA por dia (não conta a criação em si) —
      // é o "quantos e-mails o suporte moveu hoje", útil pra ver ritmo de
      // atendimento independente de quantos casos novos chegaram.
      query(
        `SELECT to_char(date_trunc('day', mudou_em), 'YYYY-MM-DD') AS dia, count(*)::int AS total
         FROM email_ia.suporte_escalado_historico
         WHERE board_id = $2 AND status_anterior IS NOT NULL
           AND mudou_em > now() - ($1 || ' days')::interval
         GROUP BY 1 ORDER BY 1`,
        [dias, boardId],
      ),
    ]);

    const totalMovimentos = movimentosRes.rows.reduce((soma, r) => soma + r.total, 0);

    return {
      board,
      colunas: colunasRes.rows,
      kpis: Object.fromEntries(kpisRes.rows.map((r) => [r.status, r.total])),
      itens: await comPlataformaDaVenda(itensRes.rows),
      transicoes: transicoesRes.rows,
      movimentos_diarios: movimentosRes.rows,
      resumo_movimentos: {
        janela_dias: dias,
        total: totalMovimentos,
        media_por_dia: Math.round((totalMovimentos / dias) * 10) / 10,
      },
    };
  });

  /* ═══════════════════════  POST /api/suporte-escalado/status  ═══════════════ */

  app.post('/api/suporte-escalado/status', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Central de E-mail IA'],
      summary: 'Move um caso escalado entre colunas do kanban',
      security: [{ bearerAuth: [] }],
      body: {
        type: 'object',
        required: ['id', 'status'],
        properties: {
          id: { type: 'integer' },
          status: { type: 'string', minLength: 1, maxLength: 60 },
        },
      },
    },
  }, async (req) => {
    const { id, status } = req.body;
    const board = await boardDoCaso(id);
    if (!board) throw new ErroHttp(404, 'Caso escalado não encontrado.');
    if (!podeGerenciarBoard(req, board)) throw new ErroHttp(403, 'Este caso não é de um board seu.');
    const { rows: colunaRows } = await query(
      'SELECT 1 FROM email_ia.suporte_escalado_colunas WHERE board_id = $1 AND chave = $2', [board.id, status],
    );
    if (!colunaRows[0]) throw new ErroHttp(400, 'Coluna inválida.');
    const { rows } = await queryComoUsuario(req,
      `UPDATE email_ia.suporte_escalado SET status = $1,
         iniciado_em = CASE WHEN $1 NOT IN ('pendente', 'pendente_recorrencia') THEN coalesce(iniciado_em, now()) ELSE iniciado_em END,
         finalizado_em = CASE WHEN $1 = 'finalizado' THEN now() ELSE finalizado_em END,
         primeiro_toque_humano_em = coalesce(primeiro_toque_humano_em, now()),
         atualizado_em = now()
       WHERE id = $2
       RETURNING id, remetente_email, nome, resumo_conversa, motivo_escalonamento, status,
                 email_id, criado_em, atualizado_em, iniciado_em, finalizado_em`,
      [status, id],
    );
    if (!rows[0]) throw new ErroHttp(404, 'Caso escalado não encontrado.');
    return rows[0];
  });

  /* ═══════════════════════  POST /api/suporte-escalado/transferir  ════════════
     Manda um caso pro board de outro responsável — só admin (é uma decisão de
     gestão, não algo que o dono de um board faz sozinho). O caso entra no
     board novo como se tivesse acabado de ser escalado: volta pra "pendente"
     e perde iniciado_em/finalizado_em (quem está começando a atender agora é
     outra pessoa, não faz sentido herdar prazos de quem tratou antes). O
     histórico de ANTES da transferência não é reescrito — cada linha de
     suporte_escalado_historico já grava o board de quando aconteceu (ver
     schema-email-ia.sql, migração de 02/09), então as métricas de tempo do
     board antigo continuam corretas mesmo depois do caso sair de lá. */

  app.post('/api/suporte-escalado/transferir', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Central de E-mail IA'],
      summary: 'Transfere um caso escalado para o board de outro responsável',
      description: 'Só administradores e gestores do Suporte Escalado. O caso reinicia no board de destino: '
        + 'volta para a coluna "Pendente" e perde iniciado_em/finalizado_em.',
      security: [{ bearerAuth: [] }],
      body: {
        type: 'object',
        required: ['id', 'board_id'],
        properties: {
          id: { type: 'integer' },
          board_id: { type: 'integer' },
        },
      },
    },
  }, async (req) => {
    if (!req.usuario.admin && !req.usuario.gestorEscalado) throw new ErroHttp(403, 'Só administradores e gestores transferem casos entre boards.');
    const { id, board_id: boardIdDestino } = req.body;
    const destino = await boardPorId(boardIdDestino);
    if (!destino) throw new ErroHttp(404, 'Board de destino não encontrado.');
    const { rows } = await queryComoUsuario(req,
      `UPDATE email_ia.suporte_escalado
       SET board_id = $1, status = 'pendente', iniciado_em = NULL, finalizado_em = NULL,
           primeiro_toque_humano_em = coalesce(primeiro_toque_humano_em, now()), atualizado_em = now()
       WHERE id = $2
       RETURNING id, remetente_email, nome, resumo_conversa, motivo_escalonamento, status,
                 email_id, criado_em, atualizado_em, iniciado_em, finalizado_em, board_id`,
      [boardIdDestino, id],
    );
    if (!rows[0]) throw new ErroHttp(404, 'Caso escalado não encontrado.');
    return rows[0];
  });

  /* ═══════════════════  POST /api/suporte-escalado/transferir-em-massa  ══════════════
     Mesma regra de /transferir (o caso reinicia no board de destino), mas para vários casos de uma vez — o gestor marca os tickets
     na fila do Suporte Humano e manda todos ao outro agente (PDF de 07/10, item 7). Até 500 casos por chamada. */

  app.post('/api/suporte-escalado/transferir-em-massa', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Central de E-mail IA'],
      summary: 'Transfere vários casos escalados para o board de outro responsável',
      description: 'Só administradores e gestores. Cada caso volta para "Pendente" no board de destino, como em /transferir.',
      security: [{ bearerAuth: [] }],
      body: {
        type: 'object',
        required: ['ids', 'board_id'],
        additionalProperties: false,
        properties: {
          ids: { type: 'array', minItems: 1, maxItems: 500, uniqueItems: true, items: { type: 'integer' } },
          board_id: { type: 'integer' },
        },
      },
    },
  }, async (req) => {
    if (!req.usuario.admin && !req.usuario.gestorEscalado && !req.usuario.gestorHumano) throw new ErroHttp(403, 'Só administradores e gestores transferem casos entre boards.');
    const { ids, board_id: boardIdDestino } = req.body;
    const destino = await boardPorId(boardIdDestino);
    if (!destino) throw new ErroHttp(404, 'Board de destino não encontrado.');
    const { rows } = await queryComoUsuario(req,
      `UPDATE email_ia.suporte_escalado
       SET board_id = $1, status = 'pendente', iniciado_em = NULL, finalizado_em = NULL,
           primeiro_toque_humano_em = coalesce(primeiro_toque_humano_em, now()), atualizado_em = now()
       WHERE id = ANY($2::bigint[]) AND board_id IS DISTINCT FROM $1
       RETURNING id`,
      [boardIdDestino, ids],
    );
    return { transferidos: rows.length, ignorados: ids.length - rows.length };
  });

  /* ═══════════════════════  POST /api/suporte-escalado/reativar  ══════════════ */

  app.post('/api/suporte-escalado/reativar', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Central de E-mail IA'],
      summary: 'Reativa o atendimento automático: tira o caso do kanban de suporte escalado',
      description: 'Remove a linha de email_ia.suporte_escalado — o cliente volta a receber '
        + 'resposta automática da IA no próximo e-mail dele.',
      security: [{ bearerAuth: [] }],
      body: {
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'integer' } },
      },
    },
  }, async (req, resposta) => {
    const { id } = req.body;
    const board = await boardDoCaso(id);
    if (!board) throw new ErroHttp(404, 'Caso escalado não encontrado.');
    exigirGestorParaApagar(req);
    if (!podeGerenciarBoard(req, board)) throw new ErroHttp(403, 'Este caso não é de um board seu.');
    const r = await query('DELETE FROM email_ia.suporte_escalado WHERE id = $1', [id]);
    if (!r.rowCount) throw new ErroHttp(404, 'Caso escalado não encontrado.');
    resposta.code(204);
    return null;
  });

  /* ═══════════════════  POST /api/suporte-escalado/colunas  ═══════════════════
     Cria uma coluna nova no kanban. `chave` (o que fica gravado em
     suporte_escalado.status) é derivada do rótulo — minúsculo, sem acento,
     espaço vira `_` — e nunca muda depois, mesmo que o rótulo seja editado
     depois (ver comentário da tabela em schema-email-ia.sql). */

  function chaveDaColuna(rotulo, jaUsadas) {
    const base = rotulo
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 40) || 'coluna';
    let chave = base;
    let sufixo = 2;
    while (jaUsadas.has(chave)) {
      chave = `${base}_${sufixo}`;
      sufixo += 1;
    }
    return chave;
  }

  app.post('/api/suporte-escalado/colunas', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Central de E-mail IA'],
      summary: 'Cria uma coluna nova no kanban de suporte escalado',
      security: [{ bearerAuth: [] }],
      body: {
        type: 'object',
        required: ['board_id', 'rotulo'],
        properties: {
          board_id: { type: 'integer' },
          rotulo: { type: 'string', minLength: 1, maxLength: 60 },
          descricao: { type: 'string', maxLength: 300 },
        },
      },
    },
  }, async (req) => {
    const board = await boardPorId(req.body.board_id);
    if (!board) throw new ErroHttp(404, 'Board não encontrado.');
    if (!podeGerenciarBoard(req, board)) throw new ErroHttp(403, 'Este board não é seu.');
    const rotulo = req.body.rotulo.trim();
    if (!rotulo) throw new ErroHttp(400, 'Dê um nome para a coluna.');
    const descricao = req.body.descricao === undefined ? null : req.body.descricao.trim() || null;
    const { rows: existentes } = await query(
      'SELECT chave FROM email_ia.suporte_escalado_colunas WHERE board_id = $1', [board.id],
    );
    const chave = chaveDaColuna(rotulo, new Set(existentes.map((r) => r.chave)));
    const { rows } = await query(
      `INSERT INTO email_ia.suporte_escalado_colunas (board_id, chave, rotulo, descricao, ordem)
       SELECT $1, $2, $3, $4, coalesce(max(ordem), 0) + 1 FROM email_ia.suporte_escalado_colunas WHERE board_id = $1
       RETURNING id, board_id, chave, rotulo, descricao, ordem`,
      [board.id, chave, rotulo, descricao],
    );
    return rows[0];
  });

  /* ═══════════════════  PUT/DELETE /api/suporte-escalado/colunas/:id  ═════════ */

  async function colunaPorId(id) {
    const { rows } = await query(
      'SELECT id, board_id, chave, rotulo, descricao, ordem FROM email_ia.suporte_escalado_colunas WHERE id = $1',
      [id],
    );
    return rows[0] ?? null;
  }

  app.put('/api/suporte-escalado/colunas/:id', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Central de E-mail IA'],
      summary: 'Renomeia/redescreve uma coluna do kanban de suporte escalado',
      description: 'Só troca rótulo/descrição exibidos — a chave interna (gravada em suporte_escalado.status) não muda.',
      security: [{ bearerAuth: [] }],
      params: { type: 'object', required: ['id'], properties: { id: { type: 'integer' } } },
      body: {
        type: 'object',
        required: ['rotulo'],
        properties: {
          rotulo: { type: 'string', minLength: 1, maxLength: 60 },
          descricao: { type: 'string', maxLength: 300 },
        },
      },
    },
  }, async (req) => {
    const coluna = await colunaPorId(req.params.id);
    if (!coluna) throw new ErroHttp(404, 'Coluna não encontrada.');
    const board = await boardPorId(coluna.board_id);
    if (!podeGerenciarBoard(req, board)) throw new ErroHttp(403, 'Este board não é seu.');
    const rotulo = req.body.rotulo.trim();
    if (!rotulo) throw new ErroHttp(400, 'Dê um nome para a coluna.');
    const descricao = req.body.descricao === undefined ? null : req.body.descricao.trim() || null;
    const { rows } = await query(
      `UPDATE email_ia.suporte_escalado_colunas SET rotulo = $1, descricao = $2 WHERE id = $3
       RETURNING id, board_id, chave, rotulo, descricao, ordem`,
      [rotulo, descricao, req.params.id],
    );
    return rows[0];
  });

  app.delete('/api/suporte-escalado/colunas/:id', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Central de E-mail IA'],
      summary: 'Apaga uma coluna do kanban de suporte escalado',
      description: 'Recusa apagar se a coluna tiver algum caso nela, ou se for a coluna "pendente" '
        + '(é o destino padrão de todo caso escalado novo).',
      security: [{ bearerAuth: [] }],
      params: { type: 'object', required: ['id'], properties: { id: { type: 'integer' } } },
    },
  }, async (req, resposta) => {
    const coluna = await colunaPorId(req.params.id);
    if (!coluna) throw new ErroHttp(404, 'Coluna não encontrada.');
    const board = await boardPorId(coluna.board_id);
    exigirGestorParaApagar(req);
    if (!podeGerenciarBoard(req, board)) throw new ErroHttp(403, 'Este board não é seu.');
    if (coluna.chave === 'pendente') {
      throw new ErroHttp(409, 'A coluna "Pendente" é a entrada padrão de todo caso novo — não pode ser apagada.');
    }
    const { rows: qtd } = await query(
      'SELECT count(*)::int AS total FROM email_ia.suporte_escalado WHERE board_id = $1 AND status = $2',
      [coluna.board_id, coluna.chave],
    );
    if (qtd[0].total > 0) {
      throw new ErroHttp(
        409,
        `Esta coluna tem ${qtd[0].total} caso${qtd[0].total === 1 ? '' : 's'} — mova ou reative antes de apagar.`,
      );
    }
    await query('DELETE FROM email_ia.suporte_escalado_colunas WHERE id = $1', [req.params.id]);
    resposta.code(204);
    return null;
  });

  /* ═══════════════════════  GET /api/suporte-escalado/:id/contexto  ═══════════
     Ficha de compra do cliente, pro modal de detalhes do card: quem é, qual(is)
     pedido(s) fez, produto, status do pedido, quando comprou, quando mandou o
     primeiro e-mail. Tudo derivado ao vivo de tabelas que já existem — não
     duplica dado nenhum aqui. A ÚNICA coisa gravada localmente é
     `data_entrega`, porque não existe fonte nenhuma de rastreio/entrega no
     sistema hoje (nem transportadora integrada) — é digitada à mão pelo
     atendente (ver PUT .../data-entrega logo abaixo). */

  /* 09/11/2026 — compras ANTERIORES à base do SendTrace. `disparos_pos_venda` só começa em 31/07 (Digistore) e 03/08 (JVZoo/BuyGoods); o dash
     (`dash_pedidos`) tem as vendas desde fevereiro/maio. Quando o e-mail não tem nada no painel, o card e o "Vincular compra" caem para o dash:
     só leitura, sem rastreio (esses pedidos não passaram pelo coletor). O front é o pedido; upsell/downsell entram como itens do front pai. */
  const PLATAFORMA_DASH = { buygoods: 'BuyGoods', digistore24: 'DigiStore24', jvzoo: 'JVZoo', clickbank: 'ClickBank', cartpanda: 'CartPanda', vupim: 'Vupim' };
  const STATUS_DASH = { APPROVED: 'Aprovado', REFUNDED: 'Reembolsado', CHARGEBACK: 'Chargeback', CANCELED: 'Cancelado', PENDING: 'Pendente' };
  async function comprasDoDash(email) {
    if (!email) return [];
    const { rows } = await query(
      `SELECT plataforma, external_id, parent_external_id, status, product_type, product_name, bottles, gross, currency, ordered_at, refunded_at, chargeback_at
         FROM dash_pedidos WHERE lower(btrim(customer_email)) = lower(btrim($1)) AND product_type IN ('FRONTEND', 'UPSELL', 'DOWNSELL')
        ORDER BY ordered_at ASC`, [email]).catch(() => ({ rows: [] }));
    const chave = (r, id) => `${r.plataforma}:${id}`;
    const fronts = new Map();
    for (const r of rows) if (r.product_type === 'FRONTEND') fronts.set(chave(r, r.external_id), { f: r, filhos: [] });
    const avulsos = [];
    for (const r of rows) {
      if (r.product_type === 'FRONTEND') continue;
      const pai = r.parent_external_id ? fronts.get(chave(r, r.parent_external_id)) : null;
      if (pai) pai.filhos.push(r); else avulsos.push({ f: r, filhos: [] });
    }
    const item = (r, tipo) => ({
      tipo, transacao_id: r.external_id, id_exibicao: r.external_id, produto: r.product_name,
      quantidade: r.bottles != null ? Number(r.bottles) : null, valor: r.gross != null ? Number(r.gross) : null, moeda: r.currency || 'USD',
      reembolsado_em: r.refunded_at, chargeback_em: r.chargeback_at,
    });
    return [...fronts.values(), ...avulsos]
      .sort((a, b) => new Date(b.f.ordered_at) - new Date(a.f.ordered_at))
      .map(({ f, filhos }) => {
        const itens = [item(f, f.product_type === 'FRONTEND' ? 'front' : f.product_type.toLowerCase()),
          ...filhos.map((r) => item(r, r.product_type.toLowerCase()))];
        const ativos = itens.filter((i) => i.valor != null);
        return {
          fonte: 'dash', disparo_id: null, transacao_id: f.external_id, produto: f.product_name,
          plataforma: PLATAFORMA_DASH[String(f.plataforma).toLowerCase()] ?? f.plataforma,
          status_pedido: STATUS_DASH[f.status] ?? f.status, pedido_em: f.ordered_at, itens,
          valor: ativos.length ? ativos.reduce((s, i) => s + i.valor, 0) : null, moeda: f.currency || 'USD',
          rastreio_status: null, carrier_code: null, tracking_number: null, tracking_url: null,
        };
      });
  }

  app.get('/api/suporte-escalado/:id/contexto', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Central de E-mail IA'],
      summary: 'Ficha de compra do cliente de um caso escalado (cliente, pedido(s), produto, status, valor, rastreio)',
      security: [{ bearerAuth: [] }],
      params: { type: 'object', required: ['id'], properties: { id: { type: 'integer' } } },
    },
  }, async (req) => {
    const board = await boardDoCaso(req.params.id);
    if (!board) throw new ErroHttp(404, 'Caso escalado não encontrado.');
    if (!(await podeLerCaso(req, board, req.params.id))) throw new ErroHttp(403, 'Este caso não é de um board seu.');

    const { rows: casoRows } = await query(
      `SELECT remetente_email, nome, email_id, data_entrega, tag_motivo, prioridade_nivel,
              email_compra, compra_vinculada_por, compra_vinculada_em, compra_vinculada_busca
         FROM email_ia.suporte_escalado WHERE id = $1`,
      [req.params.id],
    );
    const caso = casoRows[0];
    const emailCompra = caso.email_compra || caso.remetente_email;   // 121: compra vinculada pelo agente vale no lugar do remetente

    const [principalRes, pedidosRes, ticketRes] = await Promise.all([
      // O pedido que a IA já vinculou a ESTE e-mail específico (mesma lógica
      // de match — número do pedido citado, e-mail, telefone ou nome — usada
      // em toda a Central de E-mail IA), quando o caso tem um email_id.
      caso.email_id && !caso.email_compra
        ? query(
          `SELECT transacao_id, produto, plataforma, status_pedido, pedido_em
           FROM email_ia.mv_emails_x_pedidos WHERE email_id = $1`,
          [caso.email_id],
        )
        : Promise.resolve({ rows: [] }),
      // TODOS os pedidos deste cliente (pode ter mais de um) — por e-mail,
      // mesmo índice que a tela de Tickets já usa.
      query(
        `SELECT d.id AS disparo_id, d.transacao_id, d.produto, d.plataforma, d.status AS status_pedido, d.criado_em AS pedido_em,
                -- 5º momento, item 5: o pedido com todos os itens (front, upsells, downsells), cada um com o seu Nº de transação, produto, frascos e valor
                -- 30/10: cada item traz também o Transaction ID da JVZoo (paykey WP-/PT-, vem do aviso da JVZoo) e a data do reembolso e do chargeback do item
                (SELECT coalesce(json_agg(json_build_object('tipo', x.etapa_funil, 'transacao_id', x.transacao_id, 'produto', x.produto,
                                                            'quantidade', x.quantidade, 'valor', x.valor, 'moeda', x.moeda,
                                                            -- 123: public.jvzoo_referencia liga o pedido (transacao_id) ao Transaction ID (WP-/PT-) e ao tipo de reembolso (REFUND/ALERT/DISPUTE); sem linha ali, vale o aviso da JVZoo
                                                            'paykey', coalesce((SELECT e.payload->>'paykey' FROM eventos_plataforma e
                                                                        WHERE e.transacao_id = x.transacao_id AND btrim(e.plataforma) = btrim(d.plataforma)
                                                                          AND e.payload->>'paykey' ~ '^(WP|PT)-' ORDER BY e.recebido_em DESC LIMIT 1),
                                                                        (SELECT j.paykey FROM public.jvzoo_referencia j WHERE j.transacao_id = x.transacao_id)),
                                                            'tipo_reembolso', (SELECT j.tipo_reembolso FROM public.jvzoo_referencia j WHERE j.transacao_id = x.transacao_id),
                                                            'disputa_dia', (SELECT to_char(j.disputa_dia, 'YYYY-MM-DD') FROM public.jvzoo_referencia j WHERE j.transacao_id = x.transacao_id),
                                                            'reembolsado_em', coalesce(
                                                              (SELECT j.reembolsado_em FROM public.jvzoo_referencia j WHERE j.transacao_id = x.transacao_id),
                                                              CASE WHEN x.etapa_funil = 'front' THEN d.reembolsado_em
                                                                   ELSE (SELECT u.reembolsado_em FROM compras_upsell_downsell u WHERE u.transacao_id = x.transacao_id AND btrim(u.plataforma) = btrim(d.plataforma) LIMIT 1) END,
                                                              (SELECT min(e.recebido_em) FROM eventos_plataforma e
                                                                WHERE e.transacao_id IN (x.transacao_id, 'BG-' || x.transacao_id) AND btrim(e.plataforma) = btrim(d.plataforma)
                                                                  AND e.evento IN ('RFND', 'refund'))),
                                                            'chargeback_em', CASE WHEN x.etapa_funil = 'front' THEN d.chargeback_em
                                                                   ELSE (SELECT u.chargeback_em FROM compras_upsell_downsell u WHERE u.transacao_id = x.transacao_id AND btrim(u.plataforma) = btrim(d.plataforma) LIMIT 1) END)), '[]'::json)
                   FROM public.pedido_detalhado(d.id) x) AS itens,
                coalesce((SELECT abs(e.valor) FROM eventos_plataforma e
                           WHERE e.transacao_id = d.transacao_id AND btrim(e.plataforma) = d.plataforma
                             AND e.evento IN ('SALE', 'payment', 'neworder') AND e.valor IS NOT NULL
                           ORDER BY e.recebido_em ASC LIMIT 1), r.total) AS valor,
                coalesce(r.currency, 'USD') AS moeda,
                r.provedor, r.status_interno AS rastreio_status, r.carrier_code, r.tracking_number, r.tracking_url,
                -- 20/11: upsell/downsell em envio conjunto herda o rastreio do pedido principal (rastreio_resolver, migração 136); true = o código é do pedido principal
                (r.transacao_id IS NOT NULL AND r.transacao_id <> d.transacao_id) AS rastreio_do_principal
         FROM disparos_pos_venda d
         LEFT JOIN rastreio_pedidos r ON r.transacao_id = public.rastreio_resolver(d.transacao_id)
         WHERE lower(d.email) = lower($1) ORDER BY d.criado_em DESC`,
        [emailCompra],
      ),
      query(
        'SELECT primeiro_email_em FROM email_ia.tickets WHERE lower(remetente_email) = lower($1)',
        [caso.remetente_email],
      ),
    ]);

    // 09/11: sem nada no painel (compra anterior à base), mostra o que o dash tem desse e-mail
    const doDash = pedidosRes.rows.length ? [] : await comprasDoDash(emailCompra);
    return {
      cliente: { nome: caso.nome, email: caso.remetente_email },
      data_entrega: caso.data_entrega,
      tag_motivo: caso.tag_motivo,
      prioridade_nivel: caso.prioridade_nivel,
      primeiro_email_em: ticketRes.rows[0]?.primeiro_email_em ?? null,
      pedido_principal: principalRes.rows[0] ?? null,
      pedidos: doDash.length ? doDash : pedidosRes.rows,
      pedidos_fonte: doDash.length ? 'dash' : 'painel',
      vinculo: caso.email_compra ? { email_compra: caso.email_compra, por: caso.compra_vinculada_por, em: caso.compra_vinculada_em, busca: caso.compra_vinculada_busca } : null,
    };
  });

  /* ═══════════  Vincular a compra certa ao ticket (121, pedido do Lucas 23/10/2026)  ═══════════
     O agente descobre o e-mail da compra (ou o nº do pedido / código de rastreio) e vincula; o card passa a puxar as compras desse e-mail.
     GET  .../vinculo-compra?busca=…   prévia: acha o e-mail (por e-mail, nº do pedido de front/upsell/downsell ou código de rastreio) e lista as compras. NÃO grava.
     PUT  .../vinculo-compra {busca}   grava o vínculo, recalcula valor/tier do ticket e deixa uma nota interna (auditoria).
     DELETE .../vinculo-compra         desfaz (volta a valer o remetente). Só quem gerencia o board do caso. */

  const RE_EMAIL_COMPRA = /^[^@\s,;]{1,120}@[^@\s,;]{1,120}\.[^@\s,;]{2,20}$/;
  const LISTA_COMPRAS = `SELECT d.transacao_id, d.produto, d.plataforma, d.criado_em AS pedido_em, d.status AS status_pedido
                           FROM disparos_pos_venda d WHERE lower(d.email) = lower($1) AND btrim(d.plataforma) NOT IN ('', 'teste') ORDER BY d.criado_em DESC LIMIT 20`;

  /** Resolve o que o agente digitou. Devolve {tipo, email, pedidos} ou lança ErroHttp (422/409). */
  async function resolverCompra(busca) {
    const b = String(busca ?? '').trim();
    if (b.length < 3 || b.length > 120) throw new ErroHttp(422, 'Digite o e-mail da compra ou o nº do pedido.');
    let email = null, tipo;
    if (RE_EMAIL_COMPRA.test(b)) { email = b.toLowerCase(); tipo = 'email'; }
    else {
      tipo = 'pedido';
      const { rows } = await query(
        `SELECT DISTINCT em FROM (
           SELECT lower(d.email) AS em FROM disparos_pos_venda d WHERE upper(d.transacao_id) = upper($1) OR upper(d.id_rastreio) = upper($1)
           UNION SELECT lower(u.email) FROM compras_upsell_downsell u WHERE upper(u.transacao_id) = upper($1)
           -- 30/10: o card agora mostra o Transaction ID da JVZoo (WP-/PT-); a busca também aceita ele e o PreKey com prefixo (WR-), vindos do aviso da JVZoo
           UNION SELECT lower(d.email) FROM eventos_plataforma e JOIN disparos_pos_venda d ON d.transacao_id = e.transacao_id
                  WHERE $1 ~* '^(WP|PT|WR)-' AND (upper(e.payload->>'paykey') = upper($1) OR upper(e.payload->>'prekey') = upper($1))
           UNION SELECT lower(u.email) FROM eventos_plataforma e JOIN compras_upsell_downsell u ON u.transacao_id = e.transacao_id
                  WHERE $1 ~* '^(WP|PT|WR)-' AND (upper(e.payload->>'paykey') = upper($1) OR upper(e.payload->>'prekey') = upper($1))
           UNION SELECT lower(d.email) FROM rastreio_pedidos r JOIN disparos_pos_venda d ON d.transacao_id = r.transacao_id
                  WHERE upper(r.tracking_number) = upper($1) OR upper(coalesce(r.order_number, '')) = upper($1)
           -- 09/11: pedidos anteriores à base do SendTrace, só no dash (nº do pedido da BuyGoods/Digistore/JVZoo ou sessão)
           UNION SELECT lower(btrim(p.customer_email)) FROM dash_pedidos p WHERE upper(p.external_id) = upper($1) OR upper(p.parent_external_id) = upper($1) OR upper(p.session_id::text) = upper($1)
         ) x WHERE em IS NOT NULL AND em <> ''`, [b]).catch(() => ({ rows: [] }));
      if (rows.length === 0) throw new ErroHttp(422, 'Não achei nenhuma compra com esse número. Confira o nº do pedido, ou digite o e-mail da compra.');
      if (rows.length > 1) throw new ErroHttp(409, 'Esse número aparece em mais de um e-mail. Digite o e-mail da compra.');
      email = rows[0].em;
    }
    let { rows: pedidos } = await query(LISTA_COMPRAS, [email]);
    let fonte = 'painel', valorDash = null;
    if (pedidos.length === 0) {   // 09/11: compra anterior à base do SendTrace — procura no dash
      const doDash = await comprasDoDash(email);
      if (doDash.length) {
        fonte = 'dash'; valorDash = doDash[0].valor;   // o pedido mais recente, igual à regra do valor do ticket
        pedidos = doDash.map((p) => ({ transacao_id: p.transacao_id, produto: p.produto, plataforma: p.plataforma, pedido_em: p.pedido_em, status_pedido: p.status_pedido, fonte: 'dash' }));
      }
    }
    if (pedidos.length === 0) throw new ErroHttp(422, 'Não achei compras para o e-mail ' + email + ' (nem no painel, nem no dash).');
    return { tipo, email, pedidos, fonte, valorDash };
  }

  async function casoParaVinculo(req) {
    const board = await boardDoCaso(req.params.id);
    if (!board) throw new ErroHttp(404, 'Caso escalado não encontrado.');
    if (!podeGerenciarBoard(req, board)) throw new ErroHttp(403, 'Este caso não é de um board seu.');
    const { rows } = await query('SELECT id, remetente_email, email_compra FROM email_ia.suporte_escalado WHERE id = $1', [req.params.id]);
    return rows[0];
  }

  const ROTA_VINCULO = { onRequest: [app.exigirSessao], schema: { tags: ['Central de E-mail IA'], security: [{ bearerAuth: [] }], params: { type: 'object', required: ['id'], properties: { id: { type: 'integer' } } } } };

  app.get('/api/suporte-escalado/:id/vinculo-compra', {
    ...ROTA_VINCULO, schema: { ...ROTA_VINCULO.schema, summary: 'Prévia do vínculo de compra (acha o e-mail e lista as compras; não grava)', querystring: { type: 'object', required: ['busca'], properties: { busca: { type: 'string', maxLength: 120 } } } },
  }, async (req) => {
    const caso = await casoParaVinculo(req);
    const r = await resolverCompra(req.query.busca);
    const { valorDash, ...previa } = r;
    return { ...previa, mesmo_do_remetente: r.email === String(caso.remetente_email).toLowerCase(), ja_vinculado: r.email === (caso.email_compra || '').toLowerCase() };
  });

  app.put('/api/suporte-escalado/:id/vinculo-compra', {
    ...ROTA_VINCULO, schema: { ...ROTA_VINCULO.schema, summary: 'Vincula a compra (e-mail ou nº do pedido) ao ticket', body: { type: 'object', required: ['busca'], additionalProperties: false, properties: { busca: { type: 'string', minLength: 3, maxLength: 120 } } } },
  }, async (req) => {
    const caso = await casoParaVinculo(req);
    const r = await resolverCompra(req.body.busca);
    if (r.email === String(caso.remetente_email).toLowerCase()) throw new ErroHttp(422, 'Esse já é o e-mail do ticket — não precisa vincular.');
    const quem = req.usuario.email ?? req.usuario.nome ?? null;
    await query(
      `UPDATE email_ia.suporte_escalado
          SET email_compra = $2, compra_vinculada_por = $3, compra_vinculada_em = now(), compra_vinculada_busca = $4,
              valor_pedido_usd = coalesce(email_ia.valor_pedido_do_cliente($2, now()), $5::numeric),   -- 09/11: sem pedido no painel, vale o do dash
              primeiro_toque_humano_em = coalesce(primeiro_toque_humano_em, now()), atualizado_em = now()
        WHERE id = $1`, [caso.id, r.email, quem, String(req.body.busca).trim(), r.valorDash]);
    await query(
      `INSERT INTO email_ia.suporte_escalado_notas (suporte_escalado_id, autor, nota) VALUES ($1, $2, $3)`,
      [caso.id, req.usuario.nome || req.usuario.email || null,
        `🔗 Compra vinculada ao ticket: ${r.email} (${r.pedidos.length} pedido(s); busca: "${String(req.body.busca).trim()}"). O card passa a mostrar as compras desse e-mail.`]);
    return { ok: true, email_compra: r.email, pedidos: r.pedidos.length };
  });

  app.delete('/api/suporte-escalado/:id/vinculo-compra', {
    ...ROTA_VINCULO, schema: { ...ROTA_VINCULO.schema, summary: 'Desfaz o vínculo de compra (volta a valer o e-mail do remetente)' },
  }, async (req) => {
    const caso = await casoParaVinculo(req);
    if (!caso.email_compra) return { ok: true, desfeito: false };
    await query(
      `UPDATE email_ia.suporte_escalado
          SET email_compra = NULL, compra_vinculada_por = NULL, compra_vinculada_em = NULL, compra_vinculada_busca = NULL,
              valor_pedido_usd = email_ia.valor_pedido_do_cliente(remetente_email, now()), atualizado_em = now()
        WHERE id = $1`, [caso.id]);
    await query(
      `INSERT INTO email_ia.suporte_escalado_notas (suporte_escalado_id, autor, nota) VALUES ($1, $2, $3)`,
      [caso.id, req.usuario.nome || req.usuario.email || null, `🔗 Vínculo de compra desfeito (era ${caso.email_compra}). Volta a valer o e-mail do ticket.`]);
    return { ok: true, desfeito: true };
  });

  /* ═══════════════════  PUT /api/suporte-escalado/:id/data-entrega  ═══════════ */

  app.put('/api/suporte-escalado/:id/data-entrega', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Central de E-mail IA'],
      summary: 'Registra a data de entrega de um caso escalado (digitada à mão)',
      description: 'Não existe integração de rastreio/transportadora — este campo é preenchido '
        + 'manualmente pelo atendente. Envie `data_entrega: null` para limpar.',
      security: [{ bearerAuth: [] }],
      params: { type: 'object', required: ['id'], properties: { id: { type: 'integer' } } },
      body: {
        type: 'object',
        required: ['data_entrega'],
        properties: { data_entrega: { type: ['string', 'null'], format: 'date' } },
      },
    },
  }, async (req) => {
    const board = await boardDoCaso(req.params.id);
    if (!board) throw new ErroHttp(404, 'Caso escalado não encontrado.');
    if (!podeGerenciarBoard(req, board)) throw new ErroHttp(403, 'Este caso não é de um board seu.');
    const { rows } = await query(
      `UPDATE email_ia.suporte_escalado SET data_entrega = $1,
         primeiro_toque_humano_em = coalesce(primeiro_toque_humano_em, now()), atualizado_em = now()
       WHERE id = $2 RETURNING id, data_entrega`,
      [req.body.data_entrega, req.params.id],
    );
    return rows[0];
  });

  /* ═══════════  Retenção (P10 do Rodrigo): oferta feita pelo CS, registrada no caso  ═══════════
     O CS registra o que ofereceu ao cliente que pediu reembolso (degrau, aceito ou não, valor preservado, quanto custou).
     Vai para `retencao_ofertas` — a mesma tabela que o dash lê em GET /api/retencao e de onde saem R4, G2, G3 e G4 da Home.
     O pedido é o mais recente do cliente (o que o dash chama de externalId); o valor sugerido vem do dash. */

  const DEGRAUS_SUGERIDOS = [
    'Orientação de uso (sem concessão)', 'Desconto no próximo pedido', 'Reembolso parcial',
    'Reenvio do produto', 'Bônus / brinde', 'Reembolso imediato (proteção)',
  ];

  async function casoParaRetencao(req) {
    const board = await boardDoCaso(req.params.id);
    if (!board) throw new ErroHttp(404, 'Caso escalado não encontrado.');
    if (!podeGerenciarBoard(req, board)) throw new ErroHttp(403, 'Este caso não é de um board seu.');
    const { rows } = await query('SELECT id, remetente_email, email_compra FROM email_ia.suporte_escalado WHERE id = $1', [req.params.id]);
    if (!rows.length) throw new ErroHttp(404, 'Caso escalado não encontrado.');
    return rows[0];
  }

  const CORPO_RETENCAO = {
    degrau_oferecido: { type: 'string', minLength: 1, maxLength: 80 },
    degrau_aceito: { type: ['string', 'null'], maxLength: 80 },
    status: { type: 'string', enum: ['oferecido', 'aceito', 'recusado'] },
    valor_preservado_usd: { type: ['number', 'null'], minimum: 0 },
    valor_concedido_usd: { type: ['number', 'null'], minimum: 0 },
    protecao: { type: 'boolean' },
  };

  app.get('/api/suporte-escalado/:id/retencao', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Central de E-mail IA'],
      summary: 'Ofertas de retenção já registradas para o cliente do caso + pedido sugerido',
      security: [{ bearerAuth: [] }],
      params: { type: 'object', required: ['id'], properties: { id: { type: 'integer' } } },
    },
  }, async (req) => {
    const caso = await casoParaRetencao(req);
    const [pedido, ofertas] = await Promise.all([
      pedidoDoCliente(caso.email_compra || caso.remetente_email),
      query(`SELECT id, transacao_id, plataforma, degrau_oferecido, degrau_aceito, status, valor_preservado_usd,
                    valor_concedido_usd, protecao, ocorrido_em, criado_por
             FROM retencao_ofertas WHERE lower(email) = lower($1) ORDER BY ocorrido_em DESC LIMIT 20`, [caso.remetente_email]),
    ]);
    return { pedido, degraus: DEGRAUS_SUGERIDOS, ofertas: ofertas.rows };
  });

  app.post('/api/suporte-escalado/:id/retencao', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Central de E-mail IA'],
      summary: 'Registra a oferta de retenção feita ao cliente do caso',
      description: 'O pedido é o mais recente do cliente. Conta como toque humano no caso.',
      security: [{ bearerAuth: [] }],
      params: { type: 'object', required: ['id'], properties: { id: { type: 'integer' } } },
      body: { type: 'object', required: ['degrau_oferecido'], additionalProperties: false, properties: CORPO_RETENCAO },
    },
  }, async (req, resposta) => {
    const caso = await casoParaRetencao(req);
    const pedido = await pedidoDoCliente(caso.email_compra || caso.remetente_email);
    if (!pedido) throw new ErroHttp(422, 'Não achei um pedido deste cliente para ligar a oferta. Registre pelo pedido, se souber o número.');
    const b = req.body;
    const status = b.status ?? 'oferecido';
    const { rows } = await query(
      `INSERT INTO retencao_ofertas (transacao_id, plataforma, email, degrau_oferecido, degrau_aceito, status,
                                     valor_preservado_usd, valor_concedido_usd, protecao, criado_por, caso_id)
       VALUES ($1, $2, lower($3), $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
      [pedido.externo_id ?? pedido.transacao_id, pedido.plataforma, caso.remetente_email, b.degrau_oferecido,
        status === 'aceito' ? (b.degrau_aceito ?? b.degrau_oferecido) : (b.degrau_aceito ?? null), status,
        b.valor_preservado_usd ?? null, b.valor_concedido_usd ?? null, b.protecao ?? false,
        req.usuario.email ?? null, caso.id],
    );
    await query(`UPDATE email_ia.suporte_escalado SET primeiro_toque_humano_em = coalesce(primeiro_toque_humano_em, now()),
                   atualizado_em = now() WHERE id = $1`, [caso.id]);
    return resposta.code(201).send({ id: rows[0].id });
  });

  app.put('/api/suporte-escalado/:id/retencao/:oferta', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Central de E-mail IA'],
      summary: 'Atualiza a oferta de retenção (aceite, recusa, valores)',
      security: [{ bearerAuth: [] }],
      params: { type: 'object', required: ['id', 'oferta'], properties: { id: { type: 'integer' }, oferta: { type: 'string' } } },
      body: { type: 'object', minProperties: 1, additionalProperties: false, properties: CORPO_RETENCAO },
    },
  }, async (req) => {
    const caso = await casoParaRetencao(req);
    const campos = Object.keys(req.body);
    const sets = campos.map((c, i) => `${c} = $${i + 3}`).join(', ');
    const { rows } = await query(
      `UPDATE retencao_ofertas SET ${sets} WHERE id = $1 AND lower(email) = lower($2) RETURNING id, status`,
      [req.params.oferta, caso.remetente_email, ...campos.map((c) => req.body[c])],
    );
    if (!rows.length) throw new ErroHttp(404, 'Oferta não encontrada para este cliente.');
    return rows[0];
  });

  /* ═══════════════════════  GET /api/suporte-escalado/:id/notas  ══════════════ */

  app.get('/api/suporte-escalado/:id/notas', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Central de E-mail IA'],
      summary: 'Notas internas de um caso escalado (ordem cronológica)',
      security: [{ bearerAuth: [] }],
      params: {
        type: 'object', required: ['id'], properties: { id: { type: 'integer' } },
      },
    },
  }, async (req) => {
    const board = await boardDoCaso(req.params.id);
    if (!board) throw new ErroHttp(404, 'Caso escalado não encontrado.');
    if (!(await podeLerCaso(req, board, req.params.id))) throw new ErroHttp(403, 'Este caso não é de um board seu.');
    const { rows } = await query(
      `SELECT id, suporte_escalado_id, autor, nota, criado_em, atualizado_em
       FROM email_ia.suporte_escalado_notas
       WHERE suporte_escalado_id = $1
       ORDER BY criado_em ASC`,
      [req.params.id],
    );
    return { notas: rows };
  });

  /* ═══════════════════════  POST /api/suporte-escalado/:id/notas  ═════════════ */

  app.post('/api/suporte-escalado/:id/notas', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Central de E-mail IA'],
      summary: 'Adiciona uma nota interna a um caso escalado',
      description: 'O autor vem da sessão de quem chama (não é campo do corpo) — não dá para '
        + 'assinar uma nota em nome de outra pessoa.',
      security: [{ bearerAuth: [] }],
      params: {
        type: 'object', required: ['id'], properties: { id: { type: 'integer' } },
      },
      body: {
        type: 'object',
        required: ['nota'],
        properties: { nota: { type: 'string', minLength: 1, maxLength: 4000 } },
      },
    },
  }, async (req) => {
    const board = await boardDoCaso(req.params.id);
    if (!board) throw new ErroHttp(404, 'Caso escalado não encontrado.');
    if (!podeGerenciarBoard(req, board)) throw new ErroHttp(403, 'Este caso não é de um board seu.');
    const autor = req.usuario.nome || req.usuario.email || null;
    const { rows } = await query(
      `INSERT INTO email_ia.suporte_escalado_notas (suporte_escalado_id, autor, nota)
       SELECT id, $2, $3 FROM email_ia.suporte_escalado WHERE id = $1
       RETURNING id, suporte_escalado_id, autor, nota, criado_em, atualizado_em`,
      [req.params.id, autor, req.body.nota.trim()],
    );
    if (!rows[0]) throw new ErroHttp(404, 'Caso escalado não encontrado.');
    return rows[0];
  });

  /* ═══════════════════════  PUT /api/suporte-escalado/notas/:notaId  ══════════ */

  app.put('/api/suporte-escalado/notas/:notaId', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Central de E-mail IA'],
      summary: 'Edita o texto de uma nota interna já salva',
      security: [{ bearerAuth: [] }],
      params: {
        type: 'object', required: ['notaId'], properties: { notaId: { type: 'integer' } },
      },
      body: {
        type: 'object',
        required: ['nota'],
        properties: { nota: { type: 'string', minLength: 1, maxLength: 4000 } },
      },
    },
  }, async (req) => {
    const { rows: notaRows } = await query(
      'SELECT suporte_escalado_id FROM email_ia.suporte_escalado_notas WHERE id = $1', [req.params.notaId],
    );
    if (!notaRows[0]) throw new ErroHttp(404, 'Nota não encontrada.');
    const board = await boardDoCaso(notaRows[0].suporte_escalado_id);
    if (!podeGerenciarBoard(req, board)) throw new ErroHttp(403, 'Este caso não é de um board seu.');
    const { rows } = await query(
      `UPDATE email_ia.suporte_escalado_notas SET nota = $1, atualizado_em = now()
       WHERE id = $2
       RETURNING id, suporte_escalado_id, autor, nota, criado_em, atualizado_em`,
      [req.body.nota.trim(), req.params.notaId],
    );
    return rows[0];
  });
}
