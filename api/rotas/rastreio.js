/**
 * Rastreamento de pedidos (Red Rock + FullStack) — leitura de
 * `rastreio_pedidos`/`rastreio_eventos`.
 *
 * Escrita é só dos scripts standalone na VPS (`/root/rastreio_redrock/` e,
 * desde 18/09/2026, `/root/rastreio_fullstack/`, acesso direto ao Postgres)
 * — esta API nunca fala com a Red Rock nem com a FullStack diretamente. A
 * coluna `provedor` já distingue as duas (e qualquer futura terceira) sem
 * precisar de mudança de schema. Ver o plano completo em `arquivo/
 * Rastreamento de Disparo (plano nao implementado)/PLANO.md`.
 *
 * Duas famílias de rota aqui: as internas (`/api/rastreio/...`, exigem
 * sessão, mesmo padrão do resto da API) e UMA pública (`/rastrear/:id`,
 * sem token — o lead consulta o próprio pedido). A pública nunca devolve
 * PII (endereço/e-mail/telefone) e é rate-limited por IP.
 */
import ExcelJS from 'exceljs';
import { query } from '../../server/db.js';
import { historicoInterno, historicoPublico, ocorrenciasDoPedido, tempoParado } from '../track17/historico.js';
import { DO_PRODUTO, DA_PLATAFORMA, BASE_PRODUTO, CHAVE_PRODUTO, SEM_PLATAFORMA } from '../sql.js';
import { fatiar, montarOrdem, ErroHttp } from '../comum.js';
import { paginado, paginacaoParams } from '../esquemas.js';
import { condicaoPeriodo } from '../filtrosEmailIA.js';
import { CORTE_HORA_ET, limiteCompra } from '../prazoEnvio.js';
import { cacheDeRota } from '../cacheCurto.js';

/** `dias`/`data_de`/`data_ate` documentados nas 3 rotas que os aceitam — ver condicaoPeriodo. */
const PERIODO_QS = {
  dias: { type: 'string', description: 'Janela relativa em dias (ex.: 7, 30, 60, 90). Tem prioridade sobre data_de/data_ate.' },
  data_de: { type: 'string', description: 'Pedidos comprados a partir desta data (formato YYYY-MM-DD).' },
  data_ate: { type: 'string', description: 'Pedidos comprados até esta data, incluída (formato YYYY-MM-DD).' },
};

/**
 * Produto/plataforma/provedor/período sobre `rastreio_pedidos r JOIN
 * disparos_pos_venda d` — os 4 recortes que a aba de Rastreio já mostra no
 * filtro (produto, plataforma e a sub-aba Red Rock/FullStack) mais o
 * período (07/09/2026, pedido do usuário; provedor, 18/09/2026, pra dividir
 * a aba em sub-abas por provedor) — usado igual nas sub-consultas de
 * `/api/metricas/rastreio/saude/`, cada uma com sua própria contagem de
 * placeholders (por isso sempre começa em $1 e devolve um `valores`
 * próprio). Toda query que usa `f.sql` precisa ter `r` no FROM/JOIN — as que
 * hoje chamam esta função sempre têm.
 */
function filtroCompra(qs, colunaData = 'd.criado_em') {
  const condicoes = [];
  const valores = [];
  let i = 1;
  if (qs.produto) { condicoes.push(`d.produto = $${i}`); valores.push(String(qs.produto)); i += 1; }
  // grupo de produto (todas as embalagens/ofertas do mesmo produto) — o filtro da aba Rastreio
  if (qs.produto_grupo) { condicoes.push(`${CHAVE_PRODUTO('d.')} = $${i}`); valores.push(String(qs.produto_grupo)); i += 1; }
  if (qs.plataforma === SEM_PLATAFORMA) condicoes.push(`nullif(btrim(d.plataforma), '') IS NULL`);
  else if (qs.plataforma) { condicoes.push(`btrim(d.plataforma) = $${i}`); valores.push(String(qs.plataforma)); i += 1; }
  // coalesce pro mesmo 'nenhum' que a tabela "Provedores" de /saude/ usa —
  // sem isto, provedor=nenhum (drill-down daquela linha) não bateria com
  // nada (a coluna é NULL, nunca a string 'nenhum').
  if (qs.provedor) { condicoes.push(`coalesce(r.provedor, 'nenhum') = $${i}`); valores.push(String(qs.provedor)); i += 1; }
  if (qs.transferido === '1') condicoes.push('r.transferido_redrock_em IS NOT NULL');   // 117: só os que passaram da RedRock para a FullStack
  condicaoPeriodo(qs, colunaData, condicoes, valores, i);
  return { sql: condicoes.length ? condicoes.join(' AND ') : '1=1', valores };
}

// 124 (02/11/2026): `rastreio_pedido_d` = disparos_pos_venda + pedido de origem dos rastreios da FullStack sem front; o valor do dash entra só quando o rastreio não tem total.
const COLUNAS_LISTA = `r.transacao_id, d.nome, d.produto, d.plataforma, r.provedor,
  r.status_interno, r.status_bruto, r.order_number, r.order_created_at, coalesce(r.total, d.valor_origem) AS total,
  coalesce(r.currency, d.moeda_origem) AS currency, r.fully_fulfilled, r.fully_fulfilled_at, r.tracking_number,
  r.carrier_code, r.tracking_url, r.tracking_status, r.shipped_at, r.delivered_at,
  r.ultima_consulta_em, r.ultimo_erro, r.criado_em, r.atualizado_em, r.transferido_redrock_em,
  sf.situacao AS situacao_fulfillment, sf.detalhe AS situacao_fulfillment_detalhe, sf.visto_em AS situacao_fulfillment_visto_em`;
/**
 * Situação do pedido vista no painel da fulfillment (migração 132, 16/11/2026): por que um pendente não sai (não chegou à Jetpack, hold por
 * endereço, cancelado lá como teste). Só vale enquanto o pedido está pendente — depois que sai, a explicação deixa de aparecer.
 */
const JOIN_SITUACAO = `LEFT JOIN rastreio_situacao_fulfillment sf ON sf.transacao_id = r.transacao_id AND r.status_interno = 'pending'`;
// 17/11 (card "Pendente de envio", mesma conta do Atlas): pedido cancelado ou de teste na fulfillment não é pendente; hold por endereço e linha
// sem venda ligada aparecem em linhas próprias e não entram no "no prazo"/"atrasado". Usam o JOIN_SITUACAO (sf) e a venda (d).
const NA_CONTA_PENDENTE = `sf.situacao IS DISTINCT FROM 'cancelado' AND sf.situacao IS DISTINCT FROM 'cancelado_teste'`;
const PENDENTE_NORMAL = `(${NA_CONTA_PENDENTE} AND sf.situacao IS DISTINCT FROM 'hold_endereco' AND d.transacao_id IS NOT NULL)`;

/**
 * A Red Rock só dá 4 status simples (pending/shipped/delivered/cancelled) —
 * pra enriquecer sem depender de um provedor novo (ver PLANO.md seção 13,
 * a Parcels API v4 é a opção paga, com data/local por evento), usa dois
 * dados que já vêm de graça e ninguém expunha:
 *   · `tracking_delivery_exceptions` — histórico bruto da transportadora,
 *     quando ela manda (visto até agora só em remessas USPS; GOFO, o
 *     carrier mais comum nos nossos pedidos, não preenche isso);
 *   · quanto tempo faz sem NENHUMA mudança detectada — calculado sobre o
 *     próprio histórico de polling (`atualizado_em`), não precisa de API
 *     nova nenhuma.
 */
const LIMITE_PARADO_DIAS = { pending: 3, shipped: 7 };

function checkpointsTransportadora(trackingArr) {
  const lista = Array.isArray(trackingArr) ? trackingArr : [];
  const atual = lista.find((t) => t.is_current) ?? lista[lista.length - 1];
  const bruto = atual?.tracking_delivery_exceptions;
  if (!bruto) return null;
  // A Red Rock manda isso com aspas simples sobrando na ponta (artefato do
  // lado deles, não é JSON) — tira antes de partir pelo separador.
  return String(bruto).replace(/^'+|'+$/g, '').split('|').map((s) => s.trim()).filter(Boolean);
}

function montarParado(statusInterno, atualizadoEm) {
  const limite = LIMITE_PARADO_DIAS[statusInterno];
  if (!limite || !atualizadoEm) return { parado: false, dias_sem_mudanca: null };
  const dias = (Date.now() - new Date(atualizadoEm).getTime()) / 86_400_000;
  return { parado: dias >= limite, dias_sem_mudanca: Math.floor(dias) };
}

const ROTULO_STATUS = {
  pendente_consulta: 'Consultando fornecedor',
  nao_encontrado: 'Rastreio ainda não disponível',
  pending: 'Pedido recebido, preparando envio',
  shipped: 'A caminho',
  delivered: 'Entregue',
  cancelled: 'Cancelado',
  exception: 'Rastreio ainda não disponível',
  desconhecido: 'Rastreio ainda não disponível',
};

/* ───────────────────  rate limit hand-rolled da rota pública  ──────────────
 *
 * Sem dependência nova (@fastify/rate-limit não está no package.json) — janela
 * fixa em memória por IP, reiniciada a cada minuto. Não precisa sobreviver a
 * um restart nem ser exata: o objetivo é travar scraping em massa (o
 * transacao_id do DigiStore24 tem só 8 caracteres, entropia baixa), não
 * fechar contra um atacante sofisticado.
 */
const JANELA_MS = 60_000;
const LIMITE_JANELA = 20;
const contadores = new Map();

function excedeuLimite(ip) {
  const agora = Date.now();
  const atual = contadores.get(ip);
  if (!atual || agora - atual.inicio >= JANELA_MS) {
    contadores.set(ip, { inicio: agora, n: 1 });
    return false;
  }
  atual.n += 1;
  return atual.n > LIMITE_JANELA;
}

// Limpeza periódica — sem isto o Map cresceria pra sempre com um IP por
// visitante único, nunca liberando memória de quem não volta mais.
setInterval(() => {
  const corte = Date.now() - JANELA_MS;
  for (const [ip, v] of contadores) if (v.inicio < corte) contadores.delete(ip);
}, JANELA_MS).unref();

function extrairIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (xff) return String(xff).split(',')[0].trim();
  return req.socket?.remoteAddress || 'desconhecido';
}

/**
 * As 4 formas de "duração de um pedido" que Saúde do rastreio conhece —
 * compartilhada entre o drill-down (`/saude/detalhe/`) e a série diária
 * (`/saude/serie/`), que precisam do MESMO cálculo, só que um devolve linha
 * a linha e o outro agrega por dia. `duracaoExpr` é a expressão crua em
 * horas (sem round/alias) — cada chamador decide o que fazer com ela.
 */
function resolverMetricaTempo(req, f) {
  const valores = [...f.valores];
  let i = valores.length + 1;
  const extra = [];
  let duracaoExpr;
  let de = `FROM rastreio_pedidos r JOIN rastreio_pedido_d d ON d.transacao_id = r.transacao_id`;

  if (req.query.metrica === 'deteccao') {
    duracaoExpr = `extract(epoch FROM (pe.detectado_em - d.criado_em)) / 3600`;
    de = `FROM (
            SELECT DISTINCT ON (transacao_id) transacao_id, detectado_em, fonte
            FROM rastreio_eventos WHERE status_anterior IS NULL
            ORDER BY transacao_id, detectado_em ASC
          ) pe
          JOIN rastreio_pedido_d d ON d.transacao_id = pe.transacao_id
          JOIN rastreio_pedidos r ON r.transacao_id = pe.transacao_id`;
    extra.push(`pe.fonte <> 'backfill-email'`);
  } else if (req.query.metrica === 'transporte') {
    duracaoExpr = `extract(epoch FROM (r.delivered_at - r.shipped_at)) / 3600`;
    extra.push(`r.status_interno = 'delivered'`, `r.shipped_at IS NOT NULL`, `r.delivered_at IS NOT NULL`);
  } else if (req.query.metrica === 'total') {
    duracaoExpr = `extract(epoch FROM (r.delivered_at - d.criado_em)) / 3600`;
    extra.push(`r.status_interno = 'delivered'`, `r.delivered_at IS NOT NULL`);
  } else if (req.query.metrica === 'transicao') {
    if (!req.query.status_novo) throw new ErroHttp(400, 'status_novo é obrigatório quando metrica=transicao.');
    duracaoExpr = `extract(epoch FROM (ev.detectado_em - ev.entrou_em)) / 3600`;
    de = `FROM (
            SELECT transacao_id, status_anterior, status_novo, detectado_em,
              LAG(detectado_em) OVER (PARTITION BY transacao_id ORDER BY detectado_em) AS entrou_em
            FROM rastreio_eventos WHERE fonte <> 'backfill-email'
          ) ev
          JOIN rastreio_pedido_d d ON d.transacao_id = ev.transacao_id
          JOIN rastreio_pedidos r ON r.transacao_id = ev.transacao_id`;
    extra.push(`ev.entrou_em IS NOT NULL`, `coalesce(ev.status_anterior, '') = $${i}`, `ev.status_novo = $${i + 1}`);
    valores.push(String(req.query.status_anterior ?? ''), String(req.query.status_novo));
    i += 2;
  } else {
    duracaoExpr = null;
    de = `FROM rastreio_pedidos r LEFT JOIN rastreio_pedido_d d ON d.transacao_id = r.transacao_id`;
    if (req.query.status_interno) { extra.push(`r.status_interno = $${i}`); valores.push(String(req.query.status_interno)); i += 1; }
    // provedor já entra via f.sql (filtroCompra) — não repetir aqui.
    // Espelha o WHERE extra da linha "sem_codigo_rastreio" em /saude/ — sem
    // isso o drill-down mostraria todo mundo naquele status/plataforma, não
    // só quem realmente está sem tracking_number (o que a linha representa).
    if (req.query.sem_codigo === '1') extra.push(`r.provedor IS NOT NULL`, `r.tracking_number IS NULL`);
  }

  // Clique num ponto do gráfico "Evolução no tempo": o dia do PONTO é o
  // mesmo dia de referência da série (`diaExpr` em /saude/serie/) — entrega
  // pra transporte/total, evento pras outras duas — NUNCA a data da compra.
  // Por isso é um parâmetro à parte (`dia`), não data_de/data_ate: aquele
  // passa por filtroCompra() e sempre filtra por `d.criado_em` (data da
  // COMPRA), que pra transporte/total é um dia completamente diferente do
  // que apareceu no gráfico — um pedido comprado em agosto pode ter sido
  // entregue em setembro, e é o dia de SETEMBRO que a pessoa clicou.
  if (req.query.dia) {
    const colunaDia = req.query.metrica === 'transporte' || req.query.metrica === 'total'
      ? 'r.delivered_at'
      : req.query.metrica === 'deteccao' ? 'pe.detectado_em'
        : req.query.metrica === 'transicao' ? 'ev.detectado_em'
          : 'r.criado_em';
    extra.push(`(${colunaDia})::date = $${i}::date`);
    valores.push(String(req.query.dia));
    i += 1;
  }

  // Clique numa faixa da tabela "Distribuição do tempo de entrega" — mesma
  // duracaoExpr que a métrica já calcula (transporte/total), só recorta por
  // intervalo em vez de igualar um dia. min/max em DIAS (a tabela mostra em
  // dias, não horas) — duracaoExpr já está em horas, por isso o *24.
  if (duracaoExpr && (req.query.duracao_dias_min || req.query.duracao_dias_max)) {
    if (req.query.duracao_dias_min) {
      extra.push(`(${duracaoExpr}) >= $${i}::numeric * 24`);
      valores.push(String(req.query.duracao_dias_min));
      i += 1;
    }
    if (req.query.duracao_dias_max) {
      extra.push(`(${duracaoExpr}) < $${i}::numeric * 24`);
      valores.push(String(req.query.duracao_dias_max));
      i += 1;
    }
  }

  return { de, extra, duracaoExpr, valores, i };
}

/**
 * Front (disparos_pos_venda) e upsell/downsell (compras_upsell_downsell) da
 * MESMA compra resolvem pra transacao_id DIFERENTES — o upsell usa o próprio
 * order_id_global da FullStack/BuyGoods (ver rastreio_fullstack.py,
 * _buscar_transacao_id) — então cada um vira uma linha própria em
 * `rastreio_pedidos`, às vezes num provedor diferente (Red Rock/FullStack),
 * mesmo sendo a MESMA pessoa/pedido físico. Junta os dois pelo e-mail do
 * cliente, restrito a 1 dia da compra de referência: front e upsell
 * acontecem na mesma sessão de checkout, a janela é só folga pra atraso de
 * import/fuso — não pra pegar uma recompra futura do mesmo cliente.
 */
async function buscarRelacionados(transacaoId, emailFront, compraCriadoEm) {
  let email = emailFront;
  let referenciaEm = compraCriadoEm;
  if (!email) {
    // transacaoId não bateu em disparos_pos_venda (d veio tudo NULL no LEFT
    // JOIN) — é um upsell/downsell resolvido pelo próprio order_id_global.
    const upsell = await query(
      'SELECT email, criado_em FROM compras_upsell_downsell WHERE transacao_id = $1 LIMIT 1',
      [transacaoId],
    );
    email = upsell.rows[0]?.email ?? null;
    referenciaEm = upsell.rows[0]?.criado_em ?? null;
  }
  if (!email || !referenciaEm) return [];

  const { rows } = await query(
    `SELECT todos.transacao_id, todos.origem, todos.produto, todos.plataforma, todos.criado_em,
            r2.provedor, r2.status_interno, r2.tracking_number, r2.carrier_code,
            r2.shipped_at, r2.delivered_at, r2.atualizado_em
     FROM (
       SELECT transacao_id, 'front' AS origem, produto, btrim(plataforma) AS plataforma, criado_em
       FROM disparos_pos_venda WHERE lower(email) = lower($1)
       UNION ALL
       SELECT transacao_id, 'upsell_downsell' AS origem, produto, btrim(plataforma) AS plataforma, criado_em
       FROM compras_upsell_downsell WHERE lower(email) = lower($1)
     ) todos
     LEFT JOIN rastreio_pedidos r2 ON r2.transacao_id = todos.transacao_id
     WHERE todos.transacao_id <> $2
       AND abs(extract(epoch FROM (todos.criado_em - $3::timestamptz))) <= 86400
     ORDER BY todos.criado_em ASC`,
    [email, transacaoId, referenciaEm],
  );
  return rows;
}

/**
 * Filtros da lista de pedidos (status, fulfillment, produto, plataforma, busca, período) — mesma regra da tabela da aba Rastreio
 * e da exportação (12/11/2026): o que está na tela é exatamente o que sai no arquivo.
 */
function filtrosLista(q) {
  const valores = [];
  const partes = ['1=1'];
  if (q.status === 'sem_codigo_rastreio') {
    partes.push(`r.tracking_number IS NULL AND r.status_interno IN ('pending', 'shipped', 'delivered', 'cancelled')`);
  } else if (q.status) {
    valores.push(q.status); partes.push(`r.status_interno = $${valores.length}`);
  }
  if (q.provedor) { valores.push(q.provedor); partes.push(`r.provedor = $${valores.length}`); }
  if (q.transferido === '1') partes.push('r.transferido_redrock_em IS NOT NULL');
  if (q.produto) { valores.push(q.produto); partes.push(`d.produto = $${valores.length}`); }
  if (q.produto_grupo) { valores.push(String(q.produto_grupo)); partes.push(`${CHAVE_PRODUTO('d.')} = $${valores.length}`); }
  if (q.plataforma === SEM_PLATAFORMA) partes.push(`nullif(btrim(d.plataforma), '') IS NULL`);
  else if (q.plataforma) { valores.push(q.plataforma); partes.push(`btrim(d.plataforma) = $${valores.length}`); }
  if (q.search) {
    valores.push(`%${q.search}%`);
    const i = valores.length;
    partes.push(`(r.transacao_id ILIKE $${i} OR d.nome ILIKE $${i} OR r.tracking_number ILIKE $${i})`);
  }
  condicaoPeriodo(q, 'd.criado_em', partes, valores, valores.length + 1);
  return { partes, valores };
}

/* ───────────────────  exportação (12/11/2026)  ───────────────────────────── */
const LIMITE_EXPORTACAO = 100_000;
const ROTULO_STATUS_EXPORT = {
  pendente_consulta: 'Consultando fornecedor', nao_encontrado: 'Não encontrado em nenhuma plataforma', pending: 'Pendente de envio',
  shipped: 'A caminho', delivered: 'Entregue', cancelled: 'Cancelado', exception: 'Erro na consulta', desconhecido: 'Status não mapeado',
};
const ROTULO_PROVEDOR_EXPORT = { redrock: 'Red Rock', fullstack: 'FullStack', jetstream: 'Jetpack' };
const fmtDataHora = (v) => (v
  ? new Date(v).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })
  : '');
const diasEntre = (de, ate = Date.now()) => (de ? Math.max(0, Math.floor((ate - new Date(de).getTime()) / 86_400_000)) : '');

/*
 * Prazo de envio por fulfillment (migração 131, 16/11/2026), editável na aba Rastreio. Substitui o corte fixo de 7 dias do card "Pendente de envio".
 * 17/11: o número é de dias ÚTEIS, com o corte de 14h ET na Jetpack — a regra do contrato, igual ao Atlas (api/prazoEnvio.js). Prazo vazio = nada
 * é marcado como atrasado.
 */
const PROVEDORES_PRAZO = ['fullstack', 'jetstream', 'redrock'];
const prazoValido = (v) => (v === null || v === undefined || v === '' ? null : Number.isInteger(Number(v)) && Number(v) >= 0 && Number(v) <= 60 ? Number(v) : undefined);
async function lerPrazoEnvio() {
  const { rows } = await query(`SELECT valor FROM config_disparos WHERE chave = 'rastreio_prazo_envio'`);
  let bruto = {};
  try { bruto = JSON.parse(rows[0]?.valor || '{}'); } catch { /* JSON quebrado: sem prazo */ }
  return Object.fromEntries(PROVEDORES_PRAZO.map((k) => [k, prazoValido(bruto[k]) ?? null]));
}
/** SQL: o pedido passou do prazo de envio do seu fulfillment? Compara a compra com o limite de cada fulfillment calculado agora (dias úteis + corte);
 *  fulfillment sem prazo nunca fica atrasado. Os limites são datas geradas aqui (ISO), não vêm do usuário. */
const sqlAtrasadoEnvio = (prazos, idade, agora = Date.now()) => {
  const casos = PROVEDORES_PRAZO.filter((k) => prazos[k] != null)
    .map((k) => `WHEN '${k}' THEN ${idade} < '${limiteCompra(prazos[k], CORTE_HORA_ET[k], agora).toISOString()}'::timestamptz`);
  return casos.length ? `coalesce(CASE r.provedor ${casos.join(' ')} END, false)` : 'false';
};

// Totais da aba Rastreio: 1 a 2 s de consulta cada e todo mundo abre as mesmas telas; 30 s de cache por combinação de filtros.
const cacheRastreio = cacheDeRota(30_000);

export default async function rotasRastreio(app) {
  /* ═══════════════════════════  internas (painel)  ═══════════════════════ */

  app.get('/api/rastreio/', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Rastreio'],
      summary: 'Lista o rastreio dos pedidos',
      description: 'Junta com `disparos_pos_venda` pelo `transacao_id` pra trazer nome/produto/'
        + 'plataforma. Só existe linha aqui pro pedido que já foi consultado ao menos uma vez.',
      security: [{ bearerAuth: [] }],
      querystring: {
        type: 'object',
        properties: {
          ...paginacaoParams,
          status: {
            type: 'string',
            enum: [
              'pendente_consulta', 'nao_encontrado', 'pending', 'shipped', 'delivered', 'cancelled', 'exception', 'desconhecido',
              'sem_codigo_rastreio',
            ],
            description: "'sem_codigo_rastreio' não é um status_interno de verdade — é um atalho pra "
              + '"já encontrado num status (pending/shipped/delivered/cancelled) mas ainda sem tracking_number".',
          },
          provedor: { type: 'string' },
          transferido: { type: 'string', description: "'1' = só pedidos transferidos da RedRock para a FullStack (117)." },
          produto: { type: 'string' },
          produto_grupo: { type: 'string' },
          plataforma: { type: 'string' },
          search: { type: 'string', description: 'Procura em: transacao_id, nome, tracking_number.' },
          ordering: { type: 'string', description: 'Aceita: atualizado_em, criado_em, order_created_at.' },
          ...PERIODO_QS,
        },
      },
      response: { 200: paginado('RastreioPedido') },
    },
  }, async (req) => {
    const { partes, valores } = filtrosLista(req.query);
    const onde = `WHERE ${partes.join(' AND ')}`;
    const base = `FROM rastreio_pedidos r LEFT JOIN rastreio_pedido_d d ON d.transacao_id = r.transacao_id ${onde}`;

    const cont = await query(`SELECT count(*)::int AS n ${base}`, valores);
    const { limit, offset, envelope } = fatiar(req, cont.rows[0].n);
    const ordem = montarOrdem(req.query.ordering, ['atualizado_em', 'criado_em', 'order_created_at'], 'r.atualizado_em DESC');
    const { rows } = await query(
      `SELECT ${COLUNAS_LISTA} FROM rastreio_pedidos r LEFT JOIN rastreio_pedido_d d ON d.transacao_id = r.transacao_id ${JOIN_SITUACAO} ${onde}
       ORDER BY ${ordem}
       LIMIT $${valores.length + 1} OFFSET $${valores.length + 2}`,
      [...valores, limit, offset],
    );
    return envelope(rows);
  });

  app.get('/api/rastreio/exportar/', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Rastreio'],
      summary: 'Exporta os pedidos do rastreio (CSV ou Excel) com os MESMOS filtros da tabela',
      description: 'Sem paginação (até 100 mil linhas). Nome e e-mail do cliente só saem com `dados_cliente=1`.',
      security: [{ bearerAuth: [] }],
      querystring: {
        type: 'object',
        properties: {
          status: { type: 'string' }, provedor: { type: 'string' }, transferido: { type: 'string' }, produto: { type: 'string' },
          produto_grupo: { type: 'string' }, plataforma: { type: 'string' }, search: { type: 'string' },
          formato: { type: 'string', enum: ['csv', 'xlsx'] }, dados_cliente: { type: 'string' },
          ...PERIODO_QS,
        },
      },
    },
  }, async (req, reply) => {
    const { partes, valores } = filtrosLista(req.query);
    const comCliente = req.query.dados_cliente === '1';
    const { rows } = await query(
      `SELECT r.transacao_id, r.order_number, d.produto, btrim(d.plataforma) AS plataforma, r.provedor, r.status_interno, r.status_bruto,
              r.tracking_number, r.carrier_code, t17.ultimo_status AS status_17t, d.criado_em AS comprado_em, r.order_created_at,
              r.shipped_at, r.delivered_at, r.atualizado_em, r.ultima_consulta_em, coalesce(r.total, d.valor_origem) AS total,
              coalesce(r.currency, d.moeda_origem) AS currency, r.transferido_redrock_em, sf.detalhe AS situacao_fulfillment_detalhe${comCliente ? ', d.nome, d.email' : ''}
       FROM rastreio_pedidos r
       LEFT JOIN rastreio_pedido_d d ON d.transacao_id = r.transacao_id
       LEFT JOIN rastreio_17t_registros t17 ON t17.numero = r.tracking_number
       ${JOIN_SITUACAO}
       WHERE ${partes.join(' AND ')}
       ORDER BY coalesce(r.order_created_at, d.criado_em) DESC NULLS LAST, r.transacao_id
       LIMIT ${LIMITE_EXPORTACAO}`,
      valores,
    );
    const cabecalho = ['Pedido', 'Nº do pedido na fulfillment', 'Produto', 'Plataforma', 'Fulfillment', 'Status', 'Status na fulfillment',
      'Código de rastreio', 'Transportadora', 'Status 17TRACK', 'Comprado em', 'Pedido criado na fulfillment', 'Enviado em', 'Entregue em',
      'Dias desde a compra', 'Dias sem mudança', 'Última consulta', 'Valor', 'Moeda', 'Transferido RedRock → FullStack em', 'Situação na fulfillment',
      ...(comCliente ? ['Cliente', 'E-mail'] : [])];
    const linhas = rows.map((r) => [
      r.transacao_id, r.order_number ?? '', r.produto ?? '', r.plataforma ?? '', ROTULO_PROVEDOR_EXPORT[r.provedor] ?? (r.provedor ?? ''),
      ROTULO_STATUS_EXPORT[r.status_interno] ?? r.status_interno, r.status_bruto ?? '', r.tracking_number ?? '', r.carrier_code ?? '',
      r.status_17t ?? '', fmtDataHora(r.comprado_em), fmtDataHora(r.order_created_at), fmtDataHora(r.shipped_at), fmtDataHora(r.delivered_at),
      diasEntre(r.order_created_at ?? r.comprado_em), r.status_interno === 'pending' || r.status_interno === 'shipped' ? diasEntre(r.atualizado_em) : '',
      fmtDataHora(r.ultima_consulta_em), r.total ?? '', r.currency ?? '', fmtDataHora(r.transferido_redrock_em), r.situacao_fulfillment_detalhe ?? '',
      ...(comCliente ? [r.nome ?? '', r.email ?? ''] : []),
    ]);
    const dia = new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
    const base = `rastreio_${req.query.provedor || 'todos'}_${req.query.status || 'todos-status'}_${dia}`.replace(/[^a-zA-Z0-9_-]/g, '');
    if (req.query.formato === 'xlsx') {
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet('Pedidos');
      ws.addRow(cabecalho).font = { bold: true };
      for (const l of linhas) ws.addRow(l);
      ws.views = [{ state: 'frozen', ySplit: 1 }];
      ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: cabecalho.length } };
      ws.columns.forEach((c, i) => { c.width = Math.min(40, Math.max(12, String(cabecalho[i]).length + 2)); });
      const buf = await wb.xlsx.writeBuffer();
      return reply.header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
        .header('Content-Disposition', `attachment; filename="${base}.xlsx"`).send(Buffer.from(buf));
    }
    const escapar = (v) => { const s = v === null || v === undefined ? '' : String(v); return /[;"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const corpo = [cabecalho, ...linhas].map((l) => l.map(escapar).join(';')).join('\r\n');
    return reply.header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="${base}.csv"`).send(`\uFEFF${corpo}`);
  });

  /* ── prazo de envio por fulfillment (migração 131): leitura para quem tem a página; gravar só administrador ── */
  app.get('/api/rastreio/prazos-envio/', {
    onRequest: [app.exigirSessao],
    schema: { tags: ['Rastreio'], summary: 'Prazo de envio por fulfillment (dias úteis; Jetpack com corte às 14h ET) e histórico', security: [{ bearerAuth: [] }] },
  }, async () => {
    const { rows } = await query(`SELECT em, por, de, para FROM rastreio_prazo_envio_historico ORDER BY em DESC LIMIT 20`);
    return { prazos: await lerPrazoEnvio(), cortes_hora_et: CORTE_HORA_ET, historico: rows };
  });
  app.put('/api/rastreio/prazos-envio/', {
    onRequest: [app.exigirAdmin],
    schema: { tags: ['Rastreio'], summary: 'Grava o prazo de envio por fulfillment (só administrador)', security: [{ bearerAuth: [] }] },
  }, async (req) => {
    if (req.usuario?.leitura) throw new ErroHttp(403, 'Esta chave é somente de leitura.');
    const de = await lerPrazoEnvio(), para = { ...de };
    for (const k of PROVEDORES_PRAZO) {
      if (!Object.hasOwn(req.body ?? {}, k)) continue;
      const v = prazoValido(req.body[k]);
      if (v === undefined) throw new ErroHttp(422, 'O prazo de envio vai de 0 a 60 dias (ou vazio, sem prazo).');
      para[k] = v;
    }
    if (JSON.stringify(de) === JSON.stringify(para)) return { prazos: de, mudou: false };
    await query(`INSERT INTO config_disparos (chave, valor) VALUES ('rastreio_prazo_envio', $1) ON CONFLICT (chave) DO UPDATE SET valor = EXCLUDED.valor`, [JSON.stringify(para)]);
    await query(`INSERT INTO rastreio_prazo_envio_historico (por, de, para) VALUES ($1, $2, $3)`, [req.usuario?.email ?? null, JSON.stringify(de), JSON.stringify(para)]);
    return { prazos: para, mudou: true };
  });

  app.get('/api/rastreio/:transacao_id/', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Rastreio'],
      summary: 'Detalhe de um pedido + a linha do tempo (últimos 100 eventos)',
      security: [{ bearerAuth: [] }],
      params: { type: 'object', properties: { transacao_id: { type: 'string' } }, required: ['transacao_id'] },
      response: { 200: { $ref: 'RastreioDetalhe#' }, 404: { $ref: 'Erro#' } },
    },
  }, async (req) => {
    const { rows } = await query(
      `SELECT ${COLUNAS_LISTA}, r.tracking, r.cancellation, d.email, d.criado_em AS compra_criado_em
       FROM rastreio_pedidos r LEFT JOIN rastreio_pedido_d d ON d.transacao_id = r.transacao_id ${JOIN_SITUACAO}
       WHERE r.transacao_id = $1`,
      [req.params.transacao_id],
    );
    if (!rows[0]) throw new ErroHttp(404, 'Nenhum rastreio para este transacao_id ainda.');

    const eventos = await query(
      `SELECT id, status_anterior, status_novo, fonte, detectado_em
       FROM rastreio_eventos WHERE transacao_id = $1
       ORDER BY detectado_em DESC LIMIT 100`,
      [req.params.transacao_id],
    );
    // email/compra_criado_em não fazem parte do schema RastreioDetalhe — o
    // serializador do Fastify (fast-json-stringify) já os descarta sozinho
    // por não estarem declarados, não precisa apagar do objeto na mão.
    const detalhe = {
      ...rows[0],
      eventos: eventos.rows,
      relacionados: await buscarRelacionados(req.params.transacao_id, rows[0].email, rows[0].compra_criado_em),
      marcos: {
        criado_em: rows[0].order_created_at,
        enviado_em: rows[0].shipped_at,
        entregue_em: rows[0].delivered_at,
      },
      checkpoints_transportadora: checkpointsTransportadora(rows[0].tracking),
      ...montarParado(rows[0].status_interno, rows[0].atualizado_em),
      ...(await historicoInterno(req.params.transacao_id)),
      ocorrencias_sppl: await ocorrenciasDoPedido(req.params.transacao_id),
    };
    detalhe.tempo_parado = tempoParado(rows[0], detalhe.registro_17track);
    return detalhe;
  });

  /**
   * Produtos do filtro da aba Rastreio, AGRUPADOS (todas as embalagens/ofertas do mesmo produto juntas), com a contagem de pedidos no
   * recorte (provedor/plataforma/período). O valor `chave` é o que a aba manda de volta em `produto_grupo`.
   */
  app.get('/api/metricas/rastreio/produtos/', {
    onRequest: [app.exigirSessao],
    ...cacheRastreio,
    schema: {
      tags: ['Métricas'],
      summary: 'Produtos agrupados para o filtro da aba Rastreio (contagem de pedidos por produto)',
      security: [{ bearerAuth: [] }],
      querystring: {
        type: 'object',
        properties: {
          plataforma: { type: 'string' },
          provedor: { type: 'string', description: "'redrock', 'fullstack' ou 'nenhum' — sub-aba ativa da aba Rastreio." },
          transferido: { type: 'string' },
          ...PERIODO_QS,
        },
      },
    },
  }, async (req) => {
    const f = filtroCompra({ ...req.query, produto: undefined, produto_grupo: undefined });
    // A lista traz TODOS os produtos que já tiveram pedido (total 0 quando o recorte atual não tem nenhum), para o filtro não "perder" produto
    // ao trocar de sub-aba/plataforma/período.
    const { rows } = await query(
      `SELECT g.chave, coalesce(c.total, 0) AS total,
              coalesce(
                (SELECT p.nome FROM produtos p
                  WHERE p.slug <> '*' AND regexp_replace(lower(p.nome), '[^a-z0-9]', '', 'g') IN (g.chave, g.chave || 'pro')
                  ORDER BY length(p.nome) LIMIT 1),
                g.rotulo) AS nome
         FROM (
           SELECT ${CHAVE_PRODUTO('d.')} AS chave,
                  mode() WITHIN GROUP (ORDER BY ${BASE_PRODUTO('d.')}) AS rotulo
             FROM rastreio_pedido_d d
            GROUP BY 1
         ) g
         LEFT JOIN (
           SELECT ${CHAVE_PRODUTO('d.')} AS chave, count(*)::int AS total
             FROM rastreio_pedidos r JOIN rastreio_pedido_d d ON d.transacao_id = r.transacao_id
            WHERE ${f.sql}
            GROUP BY 1
         ) c ON c.chave = g.chave
        WHERE g.chave IS NOT NULL
        ORDER BY lower(coalesce(g.rotulo, g.chave))`,
      f.valores,
    );
    // Plataformas do filtro: todas as que já tiveram pedido, com a contagem no recorte (sub-aba/período) SEM o filtro de plataforma.
    const fp = filtroCompra({ ...req.query, produto: undefined, produto_grupo: undefined, plataforma: undefined });
    const { rows: plats } = await query(
      `SELECT g.plataforma, coalesce(c.total, 0) AS total
         FROM (SELECT DISTINCT btrim(plataforma) AS plataforma FROM rastreio_pedido_d
                WHERE nullif(btrim(plataforma), '') IS NOT NULL AND lower(btrim(plataforma)) <> 'teste') g
         LEFT JOIN (
           SELECT btrim(d.plataforma) AS plataforma, count(*)::int AS total
             FROM rastreio_pedidos r JOIN rastreio_pedido_d d ON d.transacao_id = r.transacao_id
            WHERE ${fp.sql}
            GROUP BY 1
         ) c ON c.plataforma = g.plataforma
        ORDER BY lower(g.plataforma)`,
      fp.valores,
    );
    // 26/11: "Sem plataforma" (pedido sem venda ligada); LEFT JOIN porque o rastreio sem origem nem tem linha na view
    const { rows: [sem] } = await query(
      `SELECT count(*)::int AS total FROM rastreio_pedidos r LEFT JOIN rastreio_pedido_d d ON d.transacao_id = r.transacao_id
        WHERE ${fp.sql} AND nullif(btrim(d.plataforma), '') IS NULL`,
      fp.valores,
    );
    plats.push({ plataforma: SEM_PLATAFORMA, total: sem?.total ?? 0 });
    return { plataformas: plats, produtos: rows.map((r) => ({ chave: r.chave, nome: r.chave === 'combos' ? 'Kits e combos' : r.chave === 'outros' ? 'Outros' : r.nome, total: r.total })) };
  });

  app.get('/api/metricas/rastreio/', {
    onRequest: [app.exigirSessao],
    ...cacheRastreio,
    schema: {
      tags: ['Métricas'],
      summary: 'Contagem por status de rastreio + taxa de entrega',
      security: [{ bearerAuth: [] }],
      querystring: {
        type: 'object',
        properties: {
          produto: { type: 'string' }, produto_grupo: { type: 'string', description: 'Chave do produto sem embalagem (ver /api/metricas/rastreio/produtos/).' }, plataforma: { type: 'string' },
          provedor: { type: 'string', description: "'redrock', 'fullstack' ou 'nenhum' (sem provedor ainda) — sub-aba ativa da aba Rastreio." },
          transferido: { type: 'string' },
          ...PERIODO_QS,
        },
      },
      response: { 200: { $ref: 'ResumoRastreio#' } },
    },
  }, async (req) => {
    const condicoes = [];
    const valores = [null, null];
    if (req.query.provedor) {
      valores.push(req.query.provedor);
      condicoes.push(`coalesce(r.provedor, 'nenhum') = $${valores.length}`);
    }
    if (req.query.transferido === '1') condicoes.push('r.transferido_redrock_em IS NOT NULL');
    if (req.query.produto_grupo) {
      valores.push(String(req.query.produto_grupo));
      condicoes.push(`${CHAVE_PRODUTO('d.')} = $${valores.length}`);
    }
    condicaoPeriodo(req.query, 'd.criado_em', condicoes, valores, valores.length + 1);
    const filtroPeriodo = condicoes.length ? `AND ${condicoes.join(' AND ')}` : '';
    const { rows } = await query(
      `SELECT
         count(*)::int                                                    AS total,
         count(*) FILTER (WHERE r.status_interno = 'pendente_consulta')::int AS pendente_consulta,
         count(*) FILTER (WHERE r.status_interno = 'nao_encontrado' AND r.rastreio_principal_id IS NULL)::int    AS nao_encontrado,
         count(*) FILTER (WHERE r.status_interno = 'pending' AND ${NA_CONTA_PENDENTE})::int AS pending,
         count(*) FILTER (WHERE r.status_interno = 'shipped')::int           AS shipped,
         count(*) FILTER (WHERE r.status_interno = 'delivered')::int         AS delivered,
         count(*) FILTER (WHERE r.status_interno = 'cancelled')::int         AS cancelled,
         count(*) FILTER (WHERE r.status_interno = 'exception')::int         AS exception,
         count(*) FILTER (WHERE r.status_interno = 'desconhecido')::int      AS desconhecido,
         count(*) FILTER (
           WHERE r.tracking_number IS NULL AND r.status_interno IN ('pending', 'shipped', 'delivered', 'cancelled')
         )::int AS sem_codigo_rastreio
       FROM rastreio_pedidos r LEFT JOIN rastreio_pedido_d d ON d.transacao_id = r.transacao_id ${JOIN_SITUACAO}
       WHERE ${DO_PRODUTO(1, 'd.')} AND ${DA_PLATAFORMA(2, 'd.')} ${filtroPeriodo}`,
      [req.query.produto ?? null, req.query.plataforma ?? null, ...valores.slice(2)],
    );
    const t = rows[0];
    const base = t.shipped + t.delivered;

    // ── 06/11: cada card mostra DE ONDE vem o número (grupos que somam o total do card). Mesmos filtros da consulta acima. ──
    // Se alguma tabela de apoio faltar (ex.: rastreio_busca_tentativas é criada pelo instalar.sh do VPS), devolve só os números de sempre.
    try {
    const parametros = [req.query.produto ?? null, req.query.plataforma ?? null, ...valores.slice(2)];
    const origem = `FROM rastreio_pedidos r
       LEFT JOIN rastreio_pedido_d d ON d.transacao_id = r.transacao_id
       LEFT JOIN rastreio_17t_registros t17 ON t17.numero = r.tracking_number
       LEFT JOIN rastreio_busca_tentativas bt ON bt.transacao_id = r.transacao_id
       ${JOIN_SITUACAO}
       WHERE ${DO_PRODUTO(1, 'd.')} AND ${DA_PLATAFORMA(2, 'd.')} ${filtroPeriodo}`;
    const idade7 = `coalesce(r.order_created_at, r.criado_em)`;
    // 16/11: os campos *_ate7 / *_mais7 / pendente_mais7 mantêm o nome (o schema da resposta e a tela usam), mas agora são "no prazo" × "atrasado"
    // pelo prazo de envio de cada fulfillment (migração 131), não mais o corte fixo de 7 dias.
    // 17/11: o atraso só conta para o pedido normal; hold por endereço e linha sem venda ligada viram linhas próprias (como o "Fora da conta" do Atlas).
    const atrasadoEnvio = `(${sqlAtrasadoEnvio(await lerPrazoEnvio(), idade7)} AND ${PENDENTE_NORMAL})`;
    // 09/11: o "não encontrado" separa o que está FORA da conta: reembolso/chargeback; cliente com outro pedido já enviado em ±3 dias (provável envio
    // conjunto do upsell/downsell: a regra do funil diz que o up/down vai na mesma fulfillment do front); e pedido novo (menos de 2 dias úteis).
    // Só o que sobra ('risco') entra no número do card. As linhas "fora" continuam visíveis numa tabela própria.
    const CLASSE_NE = `CASE
         WHEN d.reembolsado_em IS NOT NULL OR d.chargeback_em IS NOT NULL THEN 'reemb'
         -- 20/11 (migração 136): envio conjunto = a venda tem pedido PRINCIPAL atrelado (rastreio_principal_id, preenchido por atrelar_principal.py:
         -- upsell/downsell → front do mesmo e-mail, enviado, ±3 dias). É o mesmo critério da ficha do suporte/IA; fronts e casos ambíguos voltam a "risco".
         WHEN r.rastreio_principal_id IS NOT NULL THEN 'envio_conjunto'
         WHEN d.criado_em IS NOT NULL AND sppl_somar_dias_uteis(d.criado_em, 2) > now() THEN 'recente'
         ELSE 'risco' END`;
    const [rA, rB, rC, rD] = await Promise.all([
      query(`SELECT
         count(*) FILTER (WHERE r.provedor = 'redrock'   AND d.transacao_id IS NOT NULL)::int AS f_redrock,
         count(*) FILTER (WHERE r.provedor = 'fullstack' AND d.transacao_id IS NOT NULL)::int AS f_fullstack,
         count(*) FILTER (WHERE r.provedor = 'jetstream' AND d.transacao_id IS NOT NULL)::int AS f_jetstream,
         -- 12/11: linhas que a fulfillment tem mas que não ligam a nenhuma venda (nem pedido de origem): aparecem separadas, não misturadas com os pedidos do SendTrace.
         count(*) FILTER (WHERE r.provedor = 'redrock'   AND d.transacao_id IS NULL)::int AS sv_redrock,
         count(*) FILTER (WHERE r.provedor = 'fullstack' AND d.transacao_id IS NULL)::int AS sv_fullstack,
         count(*) FILTER (WHERE r.provedor = 'jetstream' AND d.transacao_id IS NULL)::int AS sv_jetstream,
         count(*) FILTER (WHERE r.provedor IS NULL)::int       AS f_nenhum,
         count(*) FILTER (WHERE r.status_interno = 'shipped' AND t17.ultimo_status = 'Delivered')::int AS entregue_17t,
         count(*) FILTER (WHERE r.status_interno = 'shipped' AND t17.ultimo_status IN ('InTransit','InfoReceived','OutForDelivery','AvailableForPickup'))::int AS cam_transito,
         count(*) FILTER (WHERE r.status_interno = 'shipped' AND t17.ultimo_status IN ('Exception','DeliveryFailure','NotFound','Expired'))::int AS cam_problema,
         count(*) FILTER (WHERE r.status_interno = 'shipped' AND t17.ultimo_status IS NULL)::int AS cam_sem_17t,
         count(*) FILTER (WHERE r.status_interno = 'pending' AND r.provedor = 'jetstream' AND ${PENDENTE_NORMAL} AND NOT ${atrasadoEnvio})::int AS pend_js_ate7,
         count(*) FILTER (WHERE r.status_interno = 'pending' AND r.provedor = 'jetstream' AND ${atrasadoEnvio})::int AS pend_js_mais7,
         count(*) FILTER (WHERE r.status_interno = 'pending' AND r.provedor = 'fullstack' AND ${PENDENTE_NORMAL} AND NOT ${atrasadoEnvio})::int AS pend_fs_ate7,
         count(*) FILTER (WHERE r.status_interno = 'pending' AND r.provedor = 'fullstack' AND ${atrasadoEnvio})::int AS pend_fs_mais7,
         count(*) FILTER (WHERE r.status_interno = 'pending' AND r.provedor = 'redrock'   AND ${PENDENTE_NORMAL} AND NOT ${atrasadoEnvio})::int AS pend_rr_ate7,
         count(*) FILTER (WHERE r.status_interno = 'pending' AND r.provedor = 'redrock'   AND ${atrasadoEnvio})::int AS pend_rr_mais7,
         count(*) FILTER (WHERE r.status_interno = 'pending' AND sf.situacao = 'hold_endereco')::int AS pend_hold_endereco,
         count(*) FILTER (WHERE r.status_interno = 'pending' AND d.transacao_id IS NULL AND ${NA_CONTA_PENDENTE} AND sf.situacao IS DISTINCT FROM 'hold_endereco')::int AS pend_sem_venda,
         count(*) FILTER (WHERE r.status_interno = 'cancelled' AND r.tracking_number IS NULL)::int AS canc_sem_codigo,
         count(*) FILTER (WHERE r.status_interno = 'pending' AND r.tracking_number IS NULL AND r.provedor = 'jetstream')::int AS sc_pend_js,
         count(*) FILTER (WHERE r.status_interno = 'pending' AND r.tracking_number IS NULL AND r.provedor = 'fullstack')::int AS sc_pend_fs,
         count(*) FILTER (WHERE r.status_interno = 'pending' AND r.tracking_number IS NULL AND r.provedor = 'redrock')::int   AS sc_pend_rr,
         count(*) FILTER (WHERE r.status_interno = 'pending' AND r.tracking_number IS NULL AND r.provedor = 'jetstream' AND ${atrasadoEnvio})::int AS sc_pend_js_mais7,
         count(*) FILTER (WHERE r.status_interno = 'pending' AND r.tracking_number IS NULL AND r.provedor = 'fullstack' AND ${atrasadoEnvio})::int AS sc_pend_fs_mais7,
         count(*) FILTER (WHERE r.status_interno = 'pending' AND r.tracking_number IS NULL AND r.provedor = 'redrock'   AND ${atrasadoEnvio})::int AS sc_pend_rr_mais7,
         count(*) FILTER (WHERE r.status_interno = 'nao_encontrado' AND r.rastreio_principal_id IS NULL AND bt.ultima_tentativa_em >= now() - interval '2 days')::int AS ne_buscado_48h
       ${origem}`, parametros),
      query(`SELECT coalesce(nullif(btrim(d.plataforma), ''), '') AS plataforma,
               ${CLASSE_NE} AS classe,
               CASE WHEN bt.ultimo_resultado = 'ambiguo' THEN 'ambiguo'
                    WHEN bt.ultimo_resultado LIKE 'nao_achado%' THEN 'nao_achado'
                    WHEN bt.transacao_id IS NULL THEN 'nunca' ELSE 'outro' END AS grupo,
               -- 16/11 (20/11: pelo principal atrelado): no envio conjunto, em qual fulfillment saiu o pedido principal
               CASE WHEN ${CLASSE_NE} = 'envio_conjunto' THEN
                 (SELECT rp.provedor FROM rastreio_pedidos rp WHERE rp.transacao_id = r.rastreio_principal_id) END AS ful_irma,
               count(*)::int AS n
             ${origem} AND r.status_interno = 'nao_encontrado' AND r.rastreio_principal_id IS NULL
             GROUP BY 1, 2, 3, 4 ORDER BY 5 DESC`, parametros),
      query(`SELECT x.chave, x.n,
               coalesce((SELECT p.nome FROM produtos p
                          WHERE p.slug <> '*' AND regexp_replace(lower(p.nome), '[^a-z0-9]', '', 'g') IN (x.chave, x.chave || 'pro')
                          ORDER BY length(p.nome) LIMIT 1), x.rotulo) AS nome
             FROM (SELECT ${CHAVE_PRODUTO('d.')} AS chave, mode() WITHIN GROUP (ORDER BY ${BASE_PRODUTO('d.')}) AS rotulo, count(*)::int AS n
                     ${origem} AND r.status_interno = 'nao_encontrado' AND r.rastreio_principal_id IS NULL AND ${CLASSE_NE} = 'risco' GROUP BY 1) x
             ORDER BY x.n DESC`, parametros),
      // 12/11: TODOS os produtos, uma linha por produto com a contagem de cada card (alimenta "Por produto" nos cards e a tabela de resumo).
      query(`SELECT x.chave, x.total, x.pendente, x.pendente_mais7, x.a_caminho, x.entregue, x.cancelado, x.sem_codigo, x.nao_encontrado,
               coalesce((SELECT p.nome FROM produtos p
                          WHERE p.slug <> '*' AND regexp_replace(lower(p.nome), '[^a-z0-9]', '', 'g') IN (x.chave, x.chave || 'pro')
                          ORDER BY length(p.nome) LIMIT 1), x.rotulo) AS nome
             FROM (SELECT ${CHAVE_PRODUTO('d.')} AS chave, mode() WITHIN GROUP (ORDER BY ${BASE_PRODUTO('d.')}) AS rotulo,
                     count(*)::int AS total,
                     count(*) FILTER (WHERE r.status_interno = 'pending' AND ${NA_CONTA_PENDENTE})::int AS pendente,
                     count(*) FILTER (WHERE r.status_interno = 'pending' AND ${atrasadoEnvio})::int AS pendente_mais7,
                     count(*) FILTER (WHERE r.status_interno = 'shipped' AND t17.ultimo_status IS DISTINCT FROM 'Delivered')::int AS a_caminho,
                     count(*) FILTER (WHERE r.status_interno = 'delivered' OR (r.status_interno = 'shipped' AND t17.ultimo_status = 'Delivered'))::int AS entregue,
                     count(*) FILTER (WHERE r.status_interno = 'cancelled')::int AS cancelado,
                     count(*) FILTER (WHERE r.tracking_number IS NULL AND r.status_interno IN ('pending', 'shipped', 'delivered', 'cancelled'))::int AS sem_codigo,
                     count(*) FILTER (WHERE r.status_interno = 'nao_encontrado' AND r.rastreio_principal_id IS NULL)::int AS nao_encontrado
                   ${origem} GROUP BY 1) x
             ORDER BY x.pendente DESC, x.total DESC`, parametros),
    ]);
    const a = rA.rows[0];
    const soma = (...xs) => xs.reduce((s, x) => s + (x || 0), 0);
    // "Outros" fecha a conta de cada card: o que não cai nos grupos conhecidos aparece, nunca some.
    const comResto = (linhas, total) => {
      const resto = total - soma(...linhas.map((l) => l.v));
      return resto !== 0 ? [...linhas, { id: 'outros', v: resto }] : linhas;
    };
    const entregueAjust = t.delivered + a.entregue_17t;
    const caminhoAjust = t.shipped - a.entregue_17t;
    const scPend = soma(a.sc_pend_js, a.sc_pend_fs, a.sc_pend_rr);
    const neFora = soma(...rB.rows.filter((r) => r.classe !== 'risco').map((r) => r.n));
    // 20/11: os atrelados ao pedido principal (rastreio_principal_id) já estão ligados ao banco: não entram mais neste card nem em "fora da conta".
    const neLivre = t.nao_encontrado - neFora;   // = só o que fica "a verificar" (classe risco)
    const topProdutos = rC.rows.slice(0, 6).map((r) => ({ id: r.chave === null ? 'sem_produto' : r.chave === 'combos' ? 'kits' : r.chave === 'outros' ? 'outros_produtos' : 'produto', nome: r.nome ?? null, v: r.n }));
    const restoProdutos = rC.rows.slice(6).reduce((s, r) => s + r.n, 0);
    const quebras = {
      total: comResto([{ id: 'forn_redrock', v: a.f_redrock }, { id: 'forn_fullstack', v: a.f_fullstack }, { id: 'forn_jetstream', v: a.f_jetstream }, { id: 'forn_nenhum', v: a.f_nenhum },
        { id: 'sv_redrock', v: a.sv_redrock }, { id: 'sv_fullstack', v: a.sv_fullstack }, { id: 'sv_jetstream', v: a.sv_jetstream }], t.total),
      taxa: [{ id: 'entregue_fornecedor', v: t.delivered }, { id: 'entregue_17t', v: a.entregue_17t }, { id: 'a_caminho', v: caminhoAjust }],
      entregue: comResto([{ id: 'entregue_fornecedor', v: t.delivered }, { id: 'entregue_17t', v: a.entregue_17t }], entregueAjust),
      a_caminho: comResto([{ id: 'cam_transito', v: a.cam_transito }, { id: 'cam_problema', v: a.cam_problema }, { id: 'cam_sem_17t', v: a.cam_sem_17t }], caminhoAjust),
      pendente: comResto([
        { id: 'pend_jetstream_ate7', v: a.pend_js_ate7 }, { id: 'pend_jetstream_mais7', v: a.pend_js_mais7 },
        { id: 'pend_fullstack_ate7', v: a.pend_fs_ate7 }, { id: 'pend_fullstack_mais7', v: a.pend_fs_mais7 },
        { id: 'pend_redrock_ate7', v: a.pend_rr_ate7 }, { id: 'pend_redrock_mais7', v: a.pend_rr_mais7 },
        { id: 'pend_hold_endereco', v: a.pend_hold_endereco }, { id: 'pend_sem_venda', v: a.pend_sem_venda },
      ], t.pending),
      cancelado: comResto([{ id: 'canc_sem_codigo', v: a.canc_sem_codigo }], t.cancelled),
      sem_codigo: comResto([
        { id: 'sc_pend_jetstream', v: a.sc_pend_js, d: a.sc_pend_js_mais7 }, { id: 'sc_pend_fullstack', v: a.sc_pend_fs, d: a.sc_pend_fs_mais7 },
        { id: 'sc_pend_redrock', v: a.sc_pend_rr, d: a.sc_pend_rr_mais7 }, { id: 'sc_cancelado', v: a.canc_sem_codigo },
      ], t.sem_codigo_rastreio),
      // 07/11: reembolsado/chargeback saem da conta do "não encontrado" (a Késsia só considera pedidos sem reembolso) e viram uma tabela à parte.
      nao_encontrado: comResto(rB.rows.filter((r) => r.classe === 'risco').map((r) => ({ id: `ne_${r.grupo}`, plataforma: r.plataforma, v: r.n })), neLivre),
      nao_encontrado_fora: (() => {   // uma linha por plataforma + motivo (a consulta separa também pelo grupo de busca, que aqui não interessa)
        const m = new Map();
        for (const r of rB.rows.filter((x) => x.classe !== 'risco')) {
          const k = `${r.plataforma}|${r.classe}|${r.ful_irma ?? ''}`;
          m.set(k, { id: `ne_fora_${r.classe}`, plataforma: r.plataforma, ful: r.ful_irma ?? null, v: (m.get(k)?.v || 0) + r.n });
        }
        return [...m.values()].sort((a, b) => b.v - a.v);
      })(),
      nao_encontrado_sem_reembolso: neLivre,
      nao_encontrado_buscado_48h: a.ne_buscado_48h,
      nao_encontrado_produtos: comResto([...topProdutos, ...(restoProdutos > 0 ? [{ id: 'outros_produtos', nome: null, v: restoProdutos }] : [])], neLivre),
      sem_codigo_pendentes: scPend,
      por_produto: rD.rows.map((r) => ({
        id: r.chave === null ? 'sem_produto' : r.chave === 'combos' ? 'kits' : r.chave === 'outros' ? 'outros_produtos' : 'produto',
        chave: r.chave, nome: r.nome ?? null, total: r.total, pendente: r.pendente, pendente_mais7: r.pendente_mais7, a_caminho: r.a_caminho,
        entregue: r.entregue, cancelado: r.cancelado, sem_codigo: r.sem_codigo, nao_encontrado: r.nao_encontrado,
      })),
    };
    return {
      ...t,
      taxa_entrega: base > 0 ? Math.round((t.delivered / base) * 1000) / 10 : null,
      delivered_ajustado: entregueAjust,
      shipped_ajustado: caminhoAjust,
      taxa_entrega_ajustada: base > 0 ? Math.round((entregueAjust / base) * 1000) / 10 : null,
      quebras,
    };
    } catch (err) {
      req.log.warn({ err }, 'rastreio: quebras por card indisponíveis; devolvendo só os totais');
      return { ...t, taxa_entrega: base > 0 ? Math.round((t.delivered / base) * 1000) / 10 : null };
    }
  });

  app.get('/api/metricas/rastreio/saude/', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Métricas'],
      summary: 'Saúde do rastreio: velocidade de detecção, cobertura e transições de status',
      description: 'Todas as médias/medianas excluem `fonte = \'backfill-email\'` (o backfill '
        + 'retroativo por e-mail, rodado uma vez em 15/09/2026) — sem isso, um pedido antigo '
        + '"achado" só hoje entraria como se tivesse levado meses pra ser detectado. Aceita os '
        + 'mesmos recortes de produto/plataforma/provedor/período da lista de pedidos.',
      security: [{ bearerAuth: [] }],
      querystring: {
        type: 'object',
        properties: {
          produto: { type: 'string' }, produto_grupo: { type: 'string', description: 'Chave do produto sem embalagem (ver /api/metricas/rastreio/produtos/).' }, plataforma: { type: 'string' },
          provedor: { type: 'string', description: "'redrock', 'fullstack' ou 'nenhum' — sub-aba ativa da aba Rastreio." },
          transferido: { type: 'string' },
          ...PERIODO_QS,
        },
      },
      response: { 200: { $ref: 'SaudeRastreio#' } },
    },
  }, async (req) => {
    // Mesmo filtro (produto/plataforma/provedor/período), reaproveitado nas 9
    // sub-consultas — cada `query()` é independente, então os placeholders
    // $1/$2/... recomeçam certos em cada uma sem precisar recalcular nada.
    const f = filtroCompra(req.query);
    const [
      tempoParaEncontrar, naoEncontrados, transicoesStatus, semCodigoRastreio, funilPorPlataforma, provedores,
      tempoTransporte, tempoTotal, distribuicaoEntrega,
    ] = await Promise.all([
      query(`
        WITH primeiro_evento AS (
          SELECT DISTINCT ON (transacao_id) transacao_id, detectado_em, fonte
          FROM rastreio_eventos WHERE status_anterior IS NULL
          ORDER BY transacao_id, detectado_em ASC
        )
        SELECT btrim(d.plataforma) AS plataforma,
          count(*)::int AS amostras,
          round(avg(extract(epoch FROM (pe.detectado_em - d.criado_em)) / 3600)::numeric, 1)::float8 AS media_horas,
          round(percentile_cont(0.5) WITHIN GROUP (
            ORDER BY extract(epoch FROM (pe.detectado_em - d.criado_em)) / 3600
          )::numeric, 1)::float8 AS mediana_horas
        FROM primeiro_evento pe
        JOIN rastreio_pedido_d d ON d.transacao_id = pe.transacao_id
        JOIN rastreio_pedidos r ON r.transacao_id = pe.transacao_id
        WHERE pe.fonte <> 'backfill-email' AND ${f.sql}
        GROUP BY 1 ORDER BY amostras DESC
      `, f.valores),
      query(`
        SELECT btrim(d.plataforma) AS plataforma,
          count(*)::int AS total,
          round(avg(extract(epoch FROM (now() - d.criado_em)) / 86400)::numeric, 1)::float8 AS media_dias_desde_compra,
          min(d.criado_em) AS compra_mais_antiga,
          max(d.criado_em) AS compra_mais_recente
        FROM rastreio_pedidos r JOIN rastreio_pedido_d d ON d.transacao_id = r.transacao_id
        WHERE r.status_interno = 'nao_encontrado' AND ${f.sql}
        GROUP BY 1 ORDER BY total DESC
      `, f.valores),
      query(`
        WITH eventos AS (
          SELECT transacao_id, status_anterior, status_novo, detectado_em,
            LAG(detectado_em) OVER (PARTITION BY transacao_id ORDER BY detectado_em) AS entrou_em
          FROM rastreio_eventos WHERE fonte <> 'backfill-email'
        )
        SELECT status_anterior, status_novo,
          count(*)::int AS amostras,
          round(avg(extract(epoch FROM (detectado_em - entrou_em)) / 3600)::numeric, 1)::float8 AS media_horas,
          round(percentile_cont(0.5) WITHIN GROUP (
            ORDER BY extract(epoch FROM (detectado_em - entrou_em)) / 3600
          )::numeric, 1)::float8 AS mediana_horas
        FROM eventos ev JOIN rastreio_pedido_d d ON d.transacao_id = ev.transacao_id
        JOIN rastreio_pedidos r ON r.transacao_id = ev.transacao_id
        WHERE ev.entrou_em IS NOT NULL AND ${f.sql}
        GROUP BY 1, 2 ORDER BY amostras DESC
      `, f.valores),
      query(`
        SELECT r.status_interno, btrim(d.plataforma) AS plataforma, count(*)::int AS total
        FROM rastreio_pedidos r LEFT JOIN rastreio_pedido_d d ON d.transacao_id = r.transacao_id
        WHERE r.provedor IS NOT NULL AND r.tracking_number IS NULL
          AND r.status_interno IN ('pending', 'shipped', 'delivered', 'cancelled')
          AND ${f.sql}
        GROUP BY 1, 2 ORDER BY total DESC
      `, f.valores),
      query(`
        SELECT btrim(d.plataforma) AS plataforma,
          count(*)::int AS total,
          count(*) FILTER (WHERE r.status_interno = 'pendente_consulta')::int AS pendente_consulta,
          count(*) FILTER (WHERE r.status_interno = 'nao_encontrado')::int AS nao_encontrado,
          count(*) FILTER (WHERE r.status_interno = 'pending')::int AS pending,
          count(*) FILTER (WHERE r.status_interno = 'shipped')::int AS shipped,
          count(*) FILTER (WHERE r.status_interno = 'delivered')::int AS delivered,
          count(*) FILTER (WHERE r.status_interno = 'cancelled')::int AS cancelled
        FROM rastreio_pedidos r LEFT JOIN rastreio_pedido_d d ON d.transacao_id = r.transacao_id
        WHERE ${f.sql}
        GROUP BY 1 ORDER BY total DESC
      `, f.valores),
      query(`
        SELECT coalesce(r.provedor, 'nenhum') AS provedor, count(*)::int AS total
        FROM rastreio_pedidos r LEFT JOIN rastreio_pedido_d d ON d.transacao_id = r.transacao_id
        WHERE ${f.sql}
        GROUP BY 1 ORDER BY total DESC
      `, f.valores),
      // tempo_transporte/tempo_total: calculados direto de shipped_at/delivered_at/
      // d.criado_em (timestamps que a própria Red Rock devolve), não de
      // rastreio_eventos — por isso já têm massa de dado agora (pedidos antigos
      // "achados" só hoje já chegam com essas colunas preenchidas), diferente de
      // transicoes_status (que só ganha amostra quando o polling PEGA a mudança
      // acontecendo ao vivo). Não precisa excluir fonte='backfill-email' porque
      // não depende de rastreio_eventos nenhum.
      query(`
        SELECT btrim(d.plataforma) AS plataforma,
          count(*)::int AS amostras,
          round(avg(extract(epoch FROM (r.delivered_at - r.shipped_at)) / 3600)::numeric, 1)::float8 AS media_horas,
          round(percentile_cont(0.5) WITHIN GROUP (
            ORDER BY extract(epoch FROM (r.delivered_at - r.shipped_at)) / 3600
          )::numeric, 1)::float8 AS mediana_horas
        FROM rastreio_pedidos r JOIN rastreio_pedido_d d ON d.transacao_id = r.transacao_id
        WHERE r.status_interno = 'delivered' AND r.shipped_at IS NOT NULL AND r.delivered_at IS NOT NULL AND ${f.sql}
        GROUP BY 1 ORDER BY amostras DESC
      `, f.valores),
      query(`
        SELECT btrim(d.plataforma) AS plataforma,
          count(*)::int AS amostras,
          round(avg(extract(epoch FROM (r.delivered_at - d.criado_em)) / 3600)::numeric, 1)::float8 AS media_horas,
          round(percentile_cont(0.5) WITHIN GROUP (
            ORDER BY extract(epoch FROM (r.delivered_at - d.criado_em)) / 3600
          )::numeric, 1)::float8 AS mediana_horas
        FROM rastreio_pedidos r JOIN rastreio_pedido_d d ON d.transacao_id = r.transacao_id
        WHERE r.status_interno = 'delivered' AND r.delivered_at IS NOT NULL AND ${f.sql}
        GROUP BY 1 ORDER BY amostras DESC
      `, f.valores),
      // Distribuição do tempo total (compra → entrega) em faixas de dias, por
      // plataforma — pergunta que os números médios/medianos de tempo_total
      // não respondem sozinhos: "quantos pedidos demoraram MUITO", não só
      // "qual a média". Faixas fixas (não configuráveis) de propósito: é um
      // quadro pra escanear rápido, não mais um filtro pra configurar.
      query(`
        SELECT btrim(d.plataforma) AS plataforma,
          CASE
            WHEN extract(epoch FROM (r.delivered_at - d.criado_em)) / 86400 < 3 THEN 1
            WHEN extract(epoch FROM (r.delivered_at - d.criado_em)) / 86400 < 7 THEN 2
            WHEN extract(epoch FROM (r.delivered_at - d.criado_em)) / 86400 < 15 THEN 3
            ELSE 4
          END AS ordem,
          CASE
            WHEN extract(epoch FROM (r.delivered_at - d.criado_em)) / 86400 < 3 THEN 'Até 3 dias'
            WHEN extract(epoch FROM (r.delivered_at - d.criado_em)) / 86400 < 7 THEN '3 a 7 dias'
            WHEN extract(epoch FROM (r.delivered_at - d.criado_em)) / 86400 < 15 THEN '7 a 15 dias'
            ELSE '15 dias ou mais'
          END AS faixa,
          CASE
            WHEN extract(epoch FROM (r.delivered_at - d.criado_em)) / 86400 < 3 THEN 0
            WHEN extract(epoch FROM (r.delivered_at - d.criado_em)) / 86400 < 7 THEN 3
            WHEN extract(epoch FROM (r.delivered_at - d.criado_em)) / 86400 < 15 THEN 7
            ELSE 15
          END AS faixa_min_dias,
          CASE
            WHEN extract(epoch FROM (r.delivered_at - d.criado_em)) / 86400 < 3 THEN 3
            WHEN extract(epoch FROM (r.delivered_at - d.criado_em)) / 86400 < 7 THEN 7
            WHEN extract(epoch FROM (r.delivered_at - d.criado_em)) / 86400 < 15 THEN 15
            ELSE NULL
          END AS faixa_max_dias,
          count(*)::int AS total
        FROM rastreio_pedidos r JOIN rastreio_pedido_d d ON d.transacao_id = r.transacao_id
        WHERE r.status_interno = 'delivered' AND r.delivered_at IS NOT NULL AND ${f.sql}
        GROUP BY 1, 2, 3, 4, 5 ORDER BY 1, 2
      `, f.valores),
    ]);

    return {
      tempo_para_encontrar: tempoParaEncontrar.rows,
      nao_encontrados: naoEncontrados.rows,
      transicoes_status: transicoesStatus.rows,
      sem_codigo_rastreio: semCodigoRastreio.rows,
      funil_por_plataforma: funilPorPlataforma.rows,
      provedores: provedores.rows,
      tempo_transporte: tempoTransporte.rows,
      tempo_total: tempoTotal.rows,
      distribuicao_entrega: distribuicaoEntrega.rows,
    };
  });

  /**
   * Drill-down: os pedidos por trás de UMA linha de qualquer tabela de
   * Saúde do rastreio (mesmo filtro produto/plataforma/período da linha,
   * mais a dimensão específica que a linha representa). `metrica` decide
   * qual duração (se alguma) calcular por pedido — os nomes espelham as 4
   * consultas de tempo de `/saude/` mais um modo `lista` sem duração, pras
   * tabelas que são só contagem (nao_encontrados, sem_codigo_rastreio,
   * funil_por_plataforma, provedores).
   */
  app.get('/api/metricas/rastreio/saude/detalhe/', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Métricas'],
      summary: 'Drill-down: pedidos por trás de uma linha de Saúde do rastreio',
      security: [{ bearerAuth: [] }],
      querystring: {
        type: 'object',
        required: ['metrica'],
        properties: {
          ...paginacaoParams,
          produto: { type: 'string' },
          produto_grupo: { type: 'string' },
          plataforma: { type: 'string' },
          metrica: { type: 'string', enum: ['deteccao', 'transporte', 'total', 'transicao', 'lista'] },
          status_anterior: { type: 'string', description: 'Obrigatório quando metrica=transicao (vazio representa null, primeiro evento).' },
          status_novo: { type: 'string', description: 'Obrigatório quando metrica=transicao.' },
          status_interno: { type: 'string', description: 'Filtro extra pra metrica=lista (ex.: linha de funil_por_plataforma ou sem_codigo_rastreio).' },
          provedor: { type: 'string', description: "'redrock', 'fullstack' ou 'nenhum' — sub-aba ativa da aba Rastreio (vale pra qualquer metrica, não só lista)." },
          transferido: { type: 'string', description: "'1' = só pedidos transferidos da RedRock para a FullStack (117)." },
          sem_codigo: { type: 'string', enum: ['1'], description: "Filtro extra pra metrica=lista (linha de sem_codigo_rastreio) — restringe a 'provedor IS NOT NULL AND tracking_number IS NULL'." },
          dia: {
            type: 'string',
            description: 'Clique num ponto do gráfico de linha (YYYY-MM-DD) — filtra pelo dia de '
              + 'REFERÊNCIA da métrica (entrega pra transporte/total, evento pras outras), não pela '
              + 'data da compra. Independente de dias/data_de/data_ate (não usar os dois juntos).',
          },
          duracao_dias_min: { type: 'string', description: 'Clique numa faixa de "Distribuição do tempo de entrega" — só com metrica=transporte ou metrica=total.' },
          duracao_dias_max: { type: 'string', description: 'Exclusivo (< , não <=) — junto com duracao_dias_min forma a faixa clicada.' },
          ...PERIODO_QS,
        },
      },
      response: { 200: paginado('RastreioDetalheLinha') },
    },
  }, async (req) => {
    const f = filtroCompra(req.query);
    const { de, extra, duracaoExpr, valores } = resolverMetricaTempo(req, f);

    const COLUNAS_BASE = `r.transacao_id, d.nome, d.produto, btrim(d.plataforma) AS plataforma,
      r.status_interno, r.tracking_number, d.criado_em, r.shipped_at, r.delivered_at`;
    const duracaoSql = duracaoExpr ? `round((${duracaoExpr})::numeric, 1)::float8` : 'NULL::float8';
    const ordem = duracaoExpr ? 'duracao_horas DESC' : 'r.atualizado_em DESC';

    const onde = [f.sql, ...extra].join(' AND ');
    const base = `${de} WHERE ${onde}`;

    const cont = await query(`SELECT count(*)::int AS n ${base}`, valores);
    const { limit, offset, envelope } = fatiar(req, cont.rows[0].n);
    const { rows } = await query(
      `SELECT ${COLUNAS_BASE}, ${duracaoSql} AS duracao_horas ${base}
       ORDER BY ${ordem} LIMIT $${valores.length + 1} OFFSET $${valores.length + 2}`,
      [...valores, limit, offset],
    );
    return envelope(rows);
  });

  /**
   * Série diária (por plataforma) da mesma duração que `/saude/detalhe/`
   * calcula pedido a pedido — insumo do gráfico de linha "Evolução no
   * tempo". Não aceita metrica=lista (não tem duração pra agregar por dia).
   */
  app.get('/api/metricas/rastreio/saude/serie/', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Métricas'],
      summary: 'Série diária de tempo de Saúde do rastreio, por plataforma',
      security: [{ bearerAuth: [] }],
      querystring: {
        type: 'object',
        required: ['metrica'],
        properties: {
          produto: { type: 'string' },
          produto_grupo: { type: 'string' },
          plataforma: { type: 'string' },
          provedor: { type: 'string', description: "'redrock', 'fullstack' ou 'nenhum' — sub-aba ativa da aba Rastreio." },
          transferido: { type: 'string', description: "'1' = só pedidos transferidos da RedRock para a FullStack (117)." },
          metrica: { type: 'string', enum: ['deteccao', 'transporte', 'total', 'transicao'] },
          status_anterior: { type: 'string', description: 'Obrigatório quando metrica=transicao (vazio representa null, primeiro evento).' },
          status_novo: { type: 'string', description: 'Obrigatório quando metrica=transicao.' },
          ...PERIODO_QS,
        },
      },
      response: { 200: { $ref: 'SerieSaudeRastreio#' } },
    },
  }, async (req) => {
    const f = filtroCompra(req.query);
    const { de, extra, duracaoExpr, valores } = resolverMetricaTempo(req, f);
    if (!duracaoExpr) throw new ErroHttp(400, 'metrica precisa ser deteccao, transporte, total ou transicao.');

    // Dia de referência do ponto: quando a duração "aconteceu" — a data de
    // entrega pra transporte/total (não a da compra), o dia do evento pras
    // outras duas. Mesmo raciocínio de agrupar por status_anterior/novo em
    // vez de por compra: queremos achar QUANDO a operação ficou lenta, não
    // quando o pedido entrou.
    const diaExpr = req.query.metrica === 'transporte' || req.query.metrica === 'total'
      ? 'r.delivered_at' : req.query.metrica === 'deteccao' ? 'pe.detectado_em' : 'ev.detectado_em';

    const onde = [f.sql, ...extra].join(' AND ');
    const { rows } = await query(`
      SELECT (${diaExpr})::date AS dia, btrim(d.plataforma) AS plataforma,
        count(*)::int AS amostras,
        round(avg(${duracaoExpr})::numeric, 1)::float8 AS media_horas,
        round(percentile_cont(0.5) WITHIN GROUP (ORDER BY ${duracaoExpr})::numeric, 1)::float8 AS mediana_horas
      ${de} WHERE ${onde}
      GROUP BY 1, 2 ORDER BY 1, 2
    `, valores);

    return { pontos: rows };
  });

  /* ═══════════════════════════  pública (lead)  ═══════════════════════ */

  app.get('/rastrear/:transacao_id', {
    schema: {
      tags: ['Rastreio'],
      summary: 'Rastreio público de um pedido (sem login) — pelo código do pedido ou pelo código de rastreio',
      description: 'Pro lead consultar o próprio pedido pelo transacao_id. Nunca devolve '
        + 'endereço, e-mail ou telefone. `encontrado: false` cobre 3 situações diferentes '
        + '(pedido inexistente, ainda não consultado, ou não encontrado em nenhuma plataforma, '
        + 'Red Rock ou FullStack) de propósito — a resposta não diz qual, pra não virar oráculo '
        + 'de que IDs existem.',
      params: { type: 'object', properties: { transacao_id: { type: 'string' } }, required: ['transacao_id'] },
      response: { 200: { $ref: 'RastreioPublico#' }, 429: { $ref: 'Erro#' } },
    },
  }, async (req, resposta) => {
    if (excedeuLimite(extrairIp(req.raw))) {
      throw new ErroHttp(429, 'Muitas consultas em pouco tempo. Tente de novo em 1 minuto.');
    }
    // Sem cache no navegador: um "ainda não chegou" guardado não deve
    // esconder um "chegou" real na próxima vez que o lead checar.
    resposta.header('Cache-Control', 'no-store');

    const { rows } = await query(
      `SELECT r.status_interno, r.carrier_code, r.tracking_number, r.tracking_url,
              r.tracking_status, r.order_created_at, r.shipped_at, r.delivered_at,
              r.tracking, r.atualizado_em, d.produto, r.transacao_id
       FROM rastreio_pedidos r LEFT JOIN rastreio_pedido_d d ON d.transacao_id = r.transacao_id
       WHERE r.transacao_id = $1 OR r.tracking_number = $1
       ORDER BY (r.transacao_id = $1) DESC LIMIT 1`,
      [req.params.transacao_id],
    );   // aceita também o código de rastreio: o e-mail do código manda esse número (23/10/2026)
    const MOSTRAVEL = new Set(['pending', 'shipped', 'delivered', 'cancelled']);
    if (!rows[0] || !MOSTRAVEL.has(rows[0].status_interno)) {
      return { encontrado: false };
    }

    const r = rows[0];
    const tid = r.transacao_id;   // a consulta pode ter vindo pelo código de rastreio: daqui em diante vale o id do pedido
    const eventos = await query(
      `SELECT status_novo, detectado_em FROM rastreio_eventos
       WHERE transacao_id = $1 ORDER BY detectado_em DESC LIMIT 20`,
      [tid],
    );
    return {
      encontrado: true,
      produto: r.produto,
      status_interno: r.status_interno,
      status_rotulo: ROTULO_STATUS[r.status_interno] ?? 'Rastreio ainda não disponível',
      carrier_code: r.carrier_code,
      tracking_number: r.tracking_number,
      tracking_url: r.tracking_url,
      tracking_status: r.tracking_status,
      shipped_at: r.shipped_at,
      delivered_at: r.delivered_at,
      eventos: eventos.rows.map((e) => ({ status: e.status_novo, em: e.detectado_em })),
      marcos: { criado_em: r.order_created_at, enviado_em: r.shipped_at, entregue_em: r.delivered_at },
      checkpoints_transportadora: checkpointsTransportadora(r.tracking),
      ...montarParado(r.status_interno, r.atualizado_em),
      ...(await historicoPublico(tid)),
    };
  });
}
