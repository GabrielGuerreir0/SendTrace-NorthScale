/**
 * Central de E-mail IA — os dois recursos que chamam Claude.
 *
 * Tudo o mais da especificação (Tickets, Dashboard, Galeria) é leitura pura
 * do schema email_ia e não precisa de IA; só ficaram de fora deste primeiro
 * corte porque não foi isso que foi pedido. As duas rotas daqui são as únicas
 * que dependem de ANTHROPIC_API_KEY — sem ela, respondem com {erro:...} em
 * vez de derrubar o processo ou a tela (a chave do banco já é obrigatória
 * para a API inteira subir; esta não).
 *
 *   POST /api/resposta  → gera/regenera o rascunho de e-mail de um cliente
 *   POST /api/chat       → conversa em linguagem natural com o banco
 */
import Anthropic from '@anthropic-ai/sdk';

import { query } from '../../server/db.js';
import { pool } from '../../server/db.js';
import { ErroHttp } from '../comum.js';
import { LIMITE_LINHAS, guardar, mimeDe, montar, nomeSeguro, obter } from '../chatArquivos.js';
import { configIA } from '../iaConfigLeitura.js';

/* ══════════════════════════════  cliente Claude  ═══════════════════════════ */

let clienteAnthropic;

/** null quando a chave não está configurada — os dois handlers tratam isso. */
export function obterClienteAnthropic() {
  const chave = process.env.ANTHROPIC_API_KEY;
  if (!chave) return null;
  if (!clienteAnthropic) clienteAnthropic = new Anthropic({ apiKey: chave });
  return clienteAnthropic;
}

/* ══════════════════════════  POST /api/resposta  ════════════════════════════ */

const SISTEMA_RESPOSTA = `Você escreve rascunhos de resposta a e-mails de clientes de uma loja de \
ferramentas de saúde e bem-estar, para revisão humana antes do envio — o rascunho nunca sai sozinho.

Idioma e formato:
- Responda no MESMO idioma do e-mail do cliente (a maioria é em inglês).
- Tom cordial e profissional.
- Cerca de 150 palavras.
- Texto puro do corpo do e-mail: sem markdown, sem linha de assunto.

Objetivo principal: reter a venda, evitando reembolso a todo custo. Duas regras travam qualquer \
reembolso:
(a) nunca reembolsar sem o cliente explicar o motivo;
(b) nunca reembolsar antes de 30 dias de teste do produto.

Ordem da resposta:
1. Entenda primeiro — diagnostique o problema relatado.
2. Tente resolver por orientação (uso correto do produto, dúvida esclarecida etc.).
3. Troca ou reposição SOMENTE em caso de problema de entrega.
4. Nas demais situações, ofereça um gesto comercial (desconto, cupom ou crédito) em vez de reembolso.

Nunca ofereça reembolso por iniciativa própria. Se o cliente pedir reembolso, não confirme nem \
negue — conduza para a alternativa (troca, gesto comercial) com firmeza, dizendo que "a equipe já \
está cuidando do caso".

Nunca invente dados: não cite rastreio, prazos, valores ou status que não foram informados a você.

Use somente as informações fornecidas: categoria, motivo da devolução, problema de pagamento, \
número do pedido, produto mencionado, nome do cliente, assunto e corpo do e-mail.`;

function montarPromptResposta(email) {
  const corpo = String(email.corpo_texto ?? '').slice(0, 6000);
  const linhas = [
    `Categoria: ${email.categoria ?? 'não classificada'}`,
    email.motivo_devolucao ? `Motivo da devolução: ${email.motivo_devolucao}` : null,
    email.problema_pagamento ? `Problema de pagamento: ${email.problema_pagamento}` : null,
    email.numero_pedido ? `Número do pedido: ${email.numero_pedido}` : null,
    email.produto_mencionado ? `Produto mencionado: ${email.produto_mencionado}` : null,
    `Cliente: ${email.remetente_nome || email.remetente_email}`,
    `Assunto: ${email.assunto ?? ''}`,
    '',
    'Corpo do e-mail:',
    corpo,
  ];
  return linhas.filter((l) => l !== null).join('\n');
}

function extrairTexto(blocos) {
  return blocos.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
}

/* ══════════════════════════════  POST /api/chat  ════════════════════════════ */

const FERRAMENTA_CONSULTAR_BANCO = {
  name: 'consultar_banco',
  description: 'Executa UMA consulta SQL somente leitura (SELECT ou WITH) no Postgres da loja '
    + '(schema email_ia + schema public do SendTrace). Roda em transação read-only — não pode '
    + 'gravar nada. Use LIMIT em consultas exploratórias. Prefira email_ia.mv_emails_x_pedidos '
    + '(materializada) a email_ia.vw_emails_x_pedidos (ao vivo, lenta).',
  input_schema: {
    type: 'object',
    properties: {
      sql: { type: 'string', description: 'A consulta SELECT ou WITH a executar.' },
    },
    required: ['sql'],
  },
};

const FERRAMENTA_GERAR_ARQUIVO = {
  name: 'gerar_arquivo',
  description: 'Roda UMA consulta SQL somente leitura (SELECT ou WITH) e entrega o RESULTADO COMPLETO como arquivo '
    + 'para download (csv, xlsx ou pdf), sem passar pelo texto da conversa — serve para listas e relatórios grandes '
    + `(até ${LIMITE_LINHAS.toLocaleString('pt-BR')} linhas). Para PDF você pode mandar também um texto em markdown `
    + '(# títulos, - listas) que vira o corpo do relatório, com a tabela da consulta embaixo (a tabela é opcional: '
    + 'um PDF só de texto não precisa de sql). Depois de chamar, avise o operador que o botão de download está na resposta.',
  input_schema: {
    type: 'object',
    properties: {
      formato: { type: 'string', enum: ['csv', 'xlsx', 'pdf'] },
      nome: { type: 'string', description: 'Nome do arquivo sem extensão, curto e descritivo.' },
      titulo: { type: 'string', description: 'Título do relatório (PDF) ou da aba (Excel).' },
      sql: { type: 'string', description: 'SELECT/WITH cujo resultado completo vira o arquivo. Dê nomes claros às colunas (AS "Pedido").' },
      texto: { type: 'string', description: 'Só PDF: texto do relatório em markdown simples.' },
    },
    required: ['formato', 'nome'],
  },
};

/** Ambiente de código isolado da Anthropic (roda Python, gera gráfico/planilha/PDF). Desligue com CHAT_CODE_EXECUTION=0. */
const CODIGO_LIGADO = process.env.CHAT_CODE_EXECUTION !== '0';
const CODIGO_TIPO = process.env.CHAT_CODE_EXECUTION_TIPO || 'code_execution_20260521';
/** Se a API recusar a ferramenta de código, o chat segue sem ela por alguns minutos (não derruba a conversa). */
let codigoIndisponivelAte = 0;

const MAX_ARQUIVOS_POR_RESPOSTA = 6;
const MAX_BYTES_ARQUIVO_CODIGO = 25 * 1024 * 1024;

/** Acha, em qualquer bloco de resultado do ambiente de código, as referências de arquivo criado (file_id). */
function arquivosDoCodigo(blocos) {
  const ids = [];
  const visitar = (o) => {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) { o.forEach(visitar); return; }
    if (typeof o.file_id === 'string' && /output|file/i.test(String(o.type ?? ''))) ids.push(o.file_id);
    for (const v of Object.values(o)) if (v && typeof v === 'object') visitar(v);
  };
  for (const b of blocos) if (b.type !== 'text' && b.type !== 'thinking' && b.type !== 'tool_use') visitar(b);
  return [...new Set(ids)];
}

async function baixarArquivosDoCodigo(cliente, ids, jaGerados) {
  const saida = [];
  for (const id of ids) {
    if (jaGerados.size + saida.length >= MAX_ARQUIVOS_POR_RESPOSTA || jaGerados.has(id)) continue;
    try {
      const meta = await cliente.beta.files.retrieveMetadata(id);
      const nome = nomeSeguro(meta.filename, String(meta.filename ?? '').split('.').pop() || 'bin');
      if (!mimeDe(nome)) continue; // só tipos de arquivo conhecidos e inofensivos
      if (meta.size_bytes && meta.size_bytes > MAX_BYTES_ARQUIVO_CODIGO) continue;
      const r = await cliente.beta.files.download(id);
      const buffer = Buffer.from(await r.arrayBuffer());
      saida.push({ origem: id, ...guardar(buffer, nome) });
    } catch (err) {
      console.warn('chat: não consegui baixar arquivo do ambiente de código:', err?.message);
    }
  }
  return saida;
}

function montarSistemaChat() {
  const agora = new Date();
  const dataHoje = agora.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  return `Você é o assistente da Central de E-mail IA — conversa em português do Brasil com o \
operador de uma loja de ferramentas de saúde/bem-estar (vendidas via DigiStore24, BuyGoods, JVZoo \
e outras plataformas), sobre o banco de e-mails de suporte e as vendas ligadas a eles.

Hoje é ${dataHoje}. O histórico de e-mails começa em 17/03/2026 — datas de 2026 não são "do futuro".

Nunca invente números: sempre consulte o banco de verdade pela ferramenta consultar_banco. Use \
LIMIT em consultas exploratórias.

── Arquivos e análises ──
- Pediu lista, planilha, relatório ou "exporta"? Use gerar_arquivo (csv, xlsx ou pdf): o servidor roda a consulta \
inteira e entrega um botão de download — NUNCA cole centenas de linhas na conversa. Dê nomes claros às colunas.
- Relatório em PDF com análise: escreva o texto em markdown no campo texto e, se couber, a tabela via sql.
- Se a ferramenta de código estiver disponível, use-a para cálculos, estatística, gráficos e arquivos que o SQL \
não faz sozinho. Traga do banco só dados já AGREGADOS (poucas linhas) e passe-os no código. Salve gráficos/arquivos \
em /tmp/outputs (png, xlsx, csv, pdf...) — o operador recebe como download.
- Para o operador, fale do resultado em linguagem simples; não explique o código a menos que peçam.

── Tabelas ──

email_ia.emails (~21 mil linhas, 1 e-mail por linha):
  id, message_id, data_email, remetente_email, remetente_nome, destinatario, assunto, corpo_texto,
  tem_anexo (bool), categoria, motivo_devolucao, produto_mencionado, numero_pedido, sentimento,
  urgencia, pede_resposta (bool), resumo, area_problema, responsavel, problema_pagamento,
  plataforma_origem (NULL = cliente real), resposta_sugerida, resposta_sugerida_em,
  resposta_enviada_em, resposta_automatica (bool), erro_resposta_automatica, erro_analise.

email_ia.tickets (1 por remetente_email, minúsculas):
  id, remetente_email, nome, qtd_emails, status (nao_iniciado | em_aberto | resolvido),
  primeiro_email_em, ultimo_email_em, iniciado_em, resolvido_em, reaberturas, atualizado_em,
  resumo_conversa, resumo_conversa_em, boas_vindas_enviada_em, liberado_ia_em,
  ultima_resposta_ia_em.
  Mantida por trigger: e-mail de cliente real cria/reabre o ticket. E-mail de plataforma
  (plataforma_origem preenchida) NÃO gera ticket.

email_ia.ticket_eventos (histórico de mudança de status de UM ticket):
  ticket_id (referencia email_ia.tickets, sem FK direta pra remetente_email — junte por ticket_id
  se já tiver, senão by remetente_email+tempo), de_status (NULL = primeiro registro), para_status,
  em, origem.

email_ia.suporte_escalado (16/09/2026 — casos que saíram do fluxo automático de e-mail e foram
  pro Kanban de atendimento humano; motivo_escalonamento é texto livre, classificado por ILIKE em
  quem lê, não por um enum fixo — ex.: "reembolso", "cancelamento", "endereço de devolução"):
  id, remetente_email (índice único por lower(email) — 1 caso ativo por pessoa), nome,
  resumo_conversa, motivo_escalonamento, status (default 'pendente'), email_id (referencia
  email_ia.emails), criado_em, atualizado_em, iniciado_em, finalizado_em, board_id, data_entrega.
email_ia.suporte_escalado_boards (quadros do Kanban — hoje: Vitória, Rodrigo, etc.):
  id, nome, usuario_id (dono, se for pessoal), ativo, criado_em, criado_por.
email_ia.suporte_escalado_colunas (colunas de UM board, ordem configurável):
  id, board_id, chave, rotulo, ordem, descricao.
email_ia.suporte_escalado_historico (histórico de mudança de coluna/status de UM caso):
  suporte_escalado_id, board_id, status_anterior (NULL = primeiro registro), status_novo, mudou_em.
email_ia.suporte_escalado_notas (comentários internos num caso, não vão pro cliente):
  suporte_escalado_id, autor, nota, criado_em, atualizado_em.

email_ia.aberturas_email (pixel de abertura — pode ter várias linhas por e-mail, uma por abertura):
  email_id (referencia email_ia.emails), token, ip, user_agent, aberto_em.
  "Esse e-mail foi aberto?" = EXISTS numa subquery, não JOIN direto (senão duplica a linha do e-mail
  por cada abertura).

email_ia.execucoes_resposta_automatica (1 linha por e-mail que passou pelo pipeline de resposta
  automática, mostra a ETAPA ATUAL — não é histórico, é o estado corrente, chave é email_id):
  email_id, remetente_email, remetente_nome, assunto, etapa, detalhe, iniciado_em, atualizado_em.

email_ia.rascunhos_resposta (rascunhos gerados fora do fluxo de email_ia.emails.resposta_sugerida —
  usado pelo pipeline automático, não pela geração manual via /api/resposta):
  message_id, texto_gerado, status (default 'pendente'), texto_final, revisado_por, enviado_em,
  criado_em.

email_ia.relatorios (relatório semanal já pronto, texto final, não recalcula nada):
  tipo (default 'semanal'), periodo_fim, conteudo, criado_em. Único por (tipo, periodo_fim).

email_ia.anexos (imagens, PDFs, comprovantes):
  message_id (vínculo por valor com emails.message_id, sem FK), nome_arquivo, mime_type,
  tamanho_bytes, conteudo (bytea — NUNCA SELECT * nem select conteudo), hash_md5,
  tipo_conteudo (foto_produto | defeito | nota_fiscal | comprovante | print_tela | documento |
  outro | NULL = sem análise), descricao_ia, defeito_visivel (bool), tags (text[]).

email_ia.mv_emails_x_pedidos (materialized view, cruzamento e-mail ↔ venda, atualizada a cada
15 min — PREFIRA SEMPRE esta, nunca a view ao vivo vw_emails_x_pedidos que é lenta):
  casa email_ia.emails com public.disparos_pos_venda por (1) número do pedido citado no corpo,
  (2) e-mail do remetente, (3) telefone citado no corpo, (4) nome completo. Tem remetente_email,
  transacao_id, status_pedido, vinculo (qual critério casou).

public.disparos_pos_venda (vendas na régua de pós-venda):
  transacao_id, nome, email, telefone, produto, produto_slug, plataforma,
  status (ativo | concluido | cancelado | falhou), criado_em, chat_resumo,
  reembolsado_em, chargeback_em (ambas NULL = nem um nem outro aconteceu; datam o evento, não são
  bool), id_rastreio (identificador usado pra consultar a Red Rock (paykey do JVZoo, composto do
  BuyGoods) — ver rastreio_pedidos abaixo; NULL = ainda não calculado/recebido, não
  necessariamente "sem rastreio nenhum". Não confundir com o order_id_global que a FullStack usa
  pra BuyGoods — esse não passa por aqui, é resolvido direto pelo script de rastreio.).

public.rastreio_pedidos (atualizado 18/09/2026 — status de entrega via Red Rock OU FullStack/3PL
  Central, 1 linha por transacao_id já consultado ao menos uma vez; pedido nunca consultado NÃO
  aparece aqui, não confunda com "não encontrado"):
  transacao_id (= disparos_pos_venda.transacao_id pra Red Rock; pra FullStack, pode ser o
  order_id_global da BuyGoods direto quando não tem correspondência em disparos_pos_venda — ex.:
  upsell, que não entra na régua de propósito), provedor ('redrock', 'fullstack' ou NULL = nenhum
  provedor encontrou ainda), status_interno (pendente_consulta | nao_encontrado | pending | shipped
  | delivered | cancelled | exception | desconhecido — 'nao_encontrado' NÃO é erro, é só pedido que
  nenhum dos dois provedores tem ainda — paykey do JVZoo nunca capturado, ou pedido genuinamente
  não despachado), status_bruto (valor cru do provedor — Red Rock ou FullStack), order_number,
  order_created_at, total, currency, fully_fulfilled (bool), fully_fulfilled_at, tracking_number,
  carrier_code, tracking_url, tracking_status, shipped_at, delivered_at, ultima_consulta_em,
  ultimo_erro, criado_em, atualizado_em.
  "Pedido X já foi entregue?" / "quanto tempo demorou pra entregar?" / "esse reembolso foi antes ou
  depois da entrega?" (cruzando com disparos_pos_venda.reembolsado_em) — tudo isso vem daqui.

public.rastreio_eventos (histórico de transição de status de UM rastreio_pedidos):
  transacao_id, status_anterior (NULL = primeiro registro), status_novo, fonte, detectado_em.
  fonte='backfill-email' é o backfill retroativo por e-mail (rodado uma vez em 15/09/2026) — EXCLUA
  sempre que calcular "quanto tempo leva pra..." (senão um pedido antigo achado só agora entra como
  se tivesse levado meses). fonte='backfill' é o polling normal (via cron horário), inclui tanto
  pedido novo de verdade quanto pedido antigo sendo consultado pela primeira vez — não é sinônimo de
  "não é ao vivo".

public.rastreio_17t_registros (17TRACK — fonte única de rastreio de transportadora desde 12/10/2026; 1 linha por CÓDIGO de rastreio
  registrado, não por pedido — junte com rastreio_pedidos por numero = rastreio_pedidos.tracking_number):
  numero, situacao_registro (aceito | recusado | sem_dado | pendente — 'recusado' = o 17TRACK não aceitou o código, ex.: USPS enquanto não há pacote
  pago, e motivo_recusa diz por quê; 'sem_dado' = aceitou/consultou mas ainda sem informação; NENHUM dos dois significa "pedido com problema",
  só "o 17TRACK não enxerga esse código" — nesse caso vale o que a fulfillment (rastreio_pedidos) diz), ultimo_status e ultimo_substatus (ORIGINAIS
  do 17TRACK: NotFound, InfoReceived = etiqueta criada SEM coleta, InTransit, OutForDelivery, AvailableForPickup, DeliveryFailure, Delivered,
  Exception, Expired), ultimo_evento_em (data do evento mais recente da transportadora), atualizado_em, ultima_consulta_em.
public.rastreio_17t_eventos (histórico COMPLETO da transportadora, 1 linha por evento; use este para "o que aconteceu com o pacote?"):
  numero, ocorreu_em, status, substatus, descricao (texto da transportadora, em inglês), cidade, estado, pais (só local, nunca endereço/CEP),
  provedor_17t (nome da transportadora que reportou). Ordene por ocorreu_em DESC. Entrega confirmada = status 'Delivered'.
  "Quantos dias o pacote está parado?" = now() - rastreio_17t_registros.ultimo_evento_em (se ultimo_status não for Delivered).
  ATENÇÃO: "enviado" em rastreio_pedidos.status_interno NÃO prova coleta — um pedido 'shipped' pode estar só com InfoReceived no 17TRACK.
public.sppl_ocorrencias (SPPL — alertas de logística abertos pelo sistema; 1 linha por pedido+categoria):
  transacao_id, numero (código de rastreio), categoria (sem_codigo_rastreio = pedido pendente sem código após 3 dias úteis | etiqueta_sem_coleta
  = etiqueta criada e 2 dias úteis sem coleta | sem_movimento_5d / _10d / _15d = parado em trânsito há 5/10/15 dias corridos (15d é crítico) |
  excecao_grave, falha_entrega, alfandega, retirada = status da transportadora que exige ação | entregue_contestado), etapa, prioridade
  (P0 crítica … P3), situacao (aberta | em_cobranca | aguardando_cliente | resolvida | cancelada; "aberta" = situacao NOT IN ('resolvida','cancelada')),
  responsavel (nome do agente), board_id, caso_id (card no Suporte Escalado, se o cliente precisou ser contatado), proxima_acao, aberta_em,
  prazo_ate (prazo de resolução; vencida = prazo_ate < now() com a ocorrência aberta), resolvida_em, resultado (conclusão e solução aplicada).
public.sppl_cobrancas (cobranças à fulfillment/transportadora registradas pelo time — o que JÁ FOI COBRADO de quem e se respondeu):
  ocorrencia_id (-> sppl_ocorrencias.id), destino (fulfillment | transportadora | parceiro_logistico | plataforma_de_venda | cliente), canal,
  mensagem, cobrado_em, cobrado_por, prazo_resposta_ate, respondida_em (NULL = ainda sem resposta; vencida se prazo_resposta_ate < now()), resposta.
  "Já cobramos a fulfillment desse pedido?" = existe linha aqui para uma ocorrência desse transacao_id. NUNCA diga a um cliente que algo foi
  "resolvido" ou dê uma data de entrega com base nestas tabelas: elas descrevem o trabalho interno, não uma promessa.
public.sppl_regras (a matriz editável de prazos e ações do SPPL): origem, categoria, status_17t, substatus_17t, dias, dias_uteis, acao, responsavel,
  prioridade, imediato (não espera os prazos de 5/10/15 dias), contata_cliente, ativa.
  Quadro por pedido (atalho): rastreio_pedidos + rastreio_17t_registros (via tracking_number) + sppl_ocorrencias (via transacao_id).
  Pedidos "não encontrados" (status_interno = 'nao_encontrado', ~2.900 em 12/10) a Red Rock não conhece: ficam FORA dos alertas do SPPL.
  ENVIO CONJUNTO (20/11): upsell/downsell vai na caixa do front e não tem pedido próprio na fulfillment (fica 'nao_encontrado'). Quando o campo
  rastreio_pedidos.rastreio_principal_id está preenchido, o rastreio desse pedido é o do pedido principal: use public.rastreio_resolver(transacao_id)
  (devolve o transacao_id do principal) e leia status, código e datas da linha de rastreio_pedidos desse id. Ao responder o cliente, o código é o da caixa
  em que o pedido principal viajou.

public.chat_atendimentos (atendimentos do chat de IA do site):
  id, email, transacao_id, motivo, resumo, desfecho, resolvido, reembolso_pedido,
  reembolso_evitado, risco_chargeback, csat, duracao_s, etapa_regua, iniciado_em, criado_em,
  topico_id (referencia chat_topicos).
public.chat_topicos (catálogo de assunto do chat do site): id, slug, nome, descricao.
public.chat_perguntas_sem_resposta (pergunta que a IA do chat do site não conseguiu responder —
  útil pra achar lacuna de conteúdo/FAQ): pergunta, transacao_id, email, produto, criado_em.

public.aberturas_disparo (pixel de abertura de UM disparo da régua de pós-venda — pode ter várias
  linhas por disparo, uma por abertura; não confundir com email_ia.aberturas_email, que é dos
  e-mails de suporte, não da régua):
  disparo_id, etapa, token, ip, user_agent, aberto_em.

public.produtos (catálogo): slug, nome, nome_sms, forma, uso, link_ebook, email_suporte, ativo.
public.produto_aliases: apelido por plataforma → produto_slug.
public.produto_readmes: conhecimento por produto.

public.postmark_eventos (eventos que o Postmark manda pro webhook do n8n — alimenta a aba
  "Postmark" do painel; NÃO é 1 linha por e-mail, é 1 linha por EVENTO — pode ter várias por
  mensagem):
  id, recebido_em, tipo (Delivery | Bounce | SpamComplaint | Open | Click | SubscriptionChange),
  subtipo, email, message_id, tag, stream, assunto, detalhes, ocorreu_em (hora real do evento no
  Postmark — pode ser NULL, aí use recebido_em). Junte sempre por lower(email). Eventos de teste
  (email @example.com) não são reais, exclua com email NOT LIKE '%@example.com'.
  "Esse cliente recebeu/abriu os e-mails que mandamos?" / "algum e-mail voltou (bounce)?" / "ele
  reclamou de spam?" = filtrar tipo + lower(email) aqui, ANTES de responder um cliente que diz
  "não recebi nada" — pode ter sido bounce/spam do lado dele, não falha nossa.

public.formularios_respostas (respostas dos formulários de reembolso/devolução do Drive,
  importadas a cada 15 min pelo fluxo "Forms — Sincronizar respostas" — ver Suporte Escalado →
  "Respostas dos formulários"):
  id, chave, formulario ('reembolso' | 'envio'), respondido_em, email (já minúsculo), nome,
  pedido, produto, qtd_potes, motivo (texto livre — "What is the reason for your refund
  request?"), recebeu_produto (bool), usou_produto (bool), produto_em_casa ('Yes, sealed' |
  'Yes, opened' | 'I no longer have it'), contatou_suporte (bool), problema_entrega (bool),
  esperava_resultado, o_que_melhorar, rastreio, transportadora, lacrado (só do formulário
  'envio'), qtd_devolvida, dados (jsonb — a resposta INTEIRA da planilha, todas as perguntas
  originais por cabeçalho; use quando as colunas específicas não bastarem), perfil (grupo
  atribuído por classificar_formularios() — ver PERFIS em api/rotas/formularios.js: nao_recebeu,
  devolver_lacrado, devolucao_enviada, usou_sem_resultado, entrega_ou_produto_errado,
  reincidente, efeito_adverso, risco_reputacional, outro), destino ('automatica' | 'escalada' —
  SUGESTÃO da regra automática; a decisão de qual perfil a IA responde sozinha ainda é humana e
  NÃO está em vigor — nunca trate como "isso já foi respondido pela IA" nem sugira mandar
  resposta automática sem essa decisão estar tomada), motivo_destino, classificado_em,
  importado_em.
  "O que esse cliente disse no formulário?" / "ele confirma que devolveu lacrado?" / "qual o
  perfil dele?" = filtrar por lower(email) aqui. Um cliente pode ter mais de uma resposta
  (perfil 'reincidente' é justamente isso).

public.compras_upsell_downsell (13/09/2026): upsell/downsell comprado pelo MESMO lead/cliente,
  À PARTE da régua principal — não entra em disparos_pos_venda, não dispara e-mail/SMS, só fica
  registrado. Colunas: transacao_id, nome, email, telefone, produto, tag_produto, etapa_funil
  ('upsell' | 'downsell' | 'outro'), plataforma, criado_em, reembolsado_em, chargeback_em.
  "Este lead comprou algo além do produto principal?" = casar por lower(email) com esta tabela;
  um e-mail pode ter várias linhas (um upsell aceito e um downsell recusado geram compras
  separadas). Ausência aqui não é erro: a maioria dos leads compra só o front mesmo.

── Chaves de cruzamento ──
- venda ↔ e-mail: por transacao_id = numero_pedido, ou por e-mail (prefira mv_emails_x_pedidos).
- venda ↔ chat do site: por transacao_id ou e-mail.
- venda ↔ upsell/downsell: por lower(email) em public.compras_upsell_downsell.
- venda ↔ rastreio de entrega: por transacao_id em public.rastreio_pedidos (LEFT JOIN — nem toda
  venda tem linha lá ainda). Pra saber se um reembolso/chargeback foi antes ou depois da entrega,
  compare disparos_pos_venda.reembolsado_em (ou chargeback_em) com rastreio_pedidos.delivered_at.
- e-mail ↔ caso escalado: email_ia.suporte_escalado.email_id = email_ia.emails.id, OU por
  lower(remetente_email) quando email_id vier NULL.
- ticket ↔ histórico de status: email_ia.ticket_eventos.ticket_id = email_ia.tickets.id.
- caso escalado ↔ histórico/notas: email_ia.suporte_escalado_historico/notas.suporte_escalado_id =
  email_ia.suporte_escalado.id.
- e-mail ↔ eventos do Postmark: por lower(email) = lower(remetente_email) em
  public.postmark_eventos.
- e-mail ↔ resposta de formulário: por lower(email) = lower(remetente_email) em
  public.formularios_respostas (já vem minúsculo).

── Pedido de "recomendação de resposta a um e-mail" ──
Busque o e-mail completo, o histórico do remetente (outros e-mails dele), a venda vinculada
(mv_emails_x_pedidos), atendimentos de chat anteriores, eventos do Postmark (entregue? abriu?
voltou?) e respostas de formulário que ele já tenha preenchido; escreva o rascunho no idioma do
cliente.

── Proibido ──
Nunca selecione colunas de senha/token/sessão de tabelas administrativas: painel_usuarios.senha_*,
painel_sessoes, authtoken_token, django_session. Essas tabelas são infraestrutura do sistema
administrativo, não dados de negócio, e nunca devem ser expostas.`;
}

/** Teto do resultado de UMA consulta devolvido à IA (~35 mil tokens). Acima disso corta e avisa. */
const LIMITE_RESULTADO = 120_000;
/** Idas e vindas por pergunta (consulta → análise → nova consulta…). */
const MAX_ITERACOES = 30;

function validarSql(sqlBruto) {
  const sql = String(sqlBruto ?? '').trim().replace(/;+\s*$/, '');
  if (!/^(select|with)\b/i.test(sql)) {
    throw new Error('só são permitidas consultas SELECT ou WITH');
  }
  if (sql.includes(';')) {
    throw new Error('não são permitidos múltiplos comandos (ponto e vírgula no meio da consulta)');
  }
  return sql;
}

/** BEGIN TRANSACTION READ ONLY ... ROLLBACK — nunca grava, mesmo se a validação acima falhar. */
async function executarConsultaSomenteLeitura(sqlBruto) {
  const sql = validarSql(sqlBruto);
  const cliente = await pool.connect();
  let expirou = false;

  const executar = (async () => {
    await cliente.query('BEGIN TRANSACTION READ ONLY');
    await cliente.query("SET LOCAL statement_timeout = '55s'");
    const resultado = await cliente.query(sql);
    await cliente.query('ROLLBACK');
    return resultado;
  })();
  executar.catch(() => {}); // evita unhandled rejection se o cronômetro vencer primeiro

  const cronometro = new Promise((_resolve, reject) => {
    setTimeout(() => {
      expirou = true;
      reject(new Error('consulta excedeu o tempo limite de 60s'));
    }, 60_000);
  });

  try {
    const resultado = await Promise.race([executar, cronometro]);
    let textoResultado = JSON.stringify(resultado.rows);
    if (textoResultado.length > LIMITE_RESULTADO) {
      textoResultado = `${textoResultado.slice(0, LIMITE_RESULTADO)}\n… resultado truncado — refine a consulta ou use agregação.`;
    }
    return { linhas: resultado.rows.length, textoResultado };
  } finally {
    cliente.release(expirou); // expirou=true descarta a conexão em vez de devolvê-la ao pool
  }
}

/** Consulta completa para arquivo: devolve campos e TODAS as linhas (até LIMITE_LINHAS). Read-only, mesmo teto de tempo. */
async function consultarParaArquivo(sqlBruto) {
  const sql = validarSql(sqlBruto);
  const cliente = await pool.connect();
  let expirou = false;
  const executar = (async () => {
    await cliente.query('BEGIN TRANSACTION READ ONLY');
    await cliente.query("SET LOCAL statement_timeout = '55s'");
    const r = await cliente.query(`SELECT * FROM (${sql}) AS q LIMIT ${LIMITE_LINHAS + 1}`);
    await cliente.query('ROLLBACK');
    return r;
  })();
  executar.catch(() => {});
  const cronometro = new Promise((_resolve, reject) => {
    setTimeout(() => { expirou = true; reject(new Error('consulta excedeu o tempo limite de 60s')); }, 60_000);
  });
  try {
    const r = await Promise.race([executar, cronometro]);
    const truncado = r.rows.length > LIMITE_LINHAS;
    return { campos: r.fields.map((f) => f.name), linhas: truncado ? r.rows.slice(0, LIMITE_LINHAS) : r.rows, truncado };
  } finally {
    cliente.release(expirou);
  }
}

async function executarGerarArquivo(entrada, arquivos) {
  const formato = String(entrada.formato ?? '');
  let campos = []; let linhas = []; let truncado = false;
  if (entrada.sql) ({ campos, linhas, truncado } = await consultarParaArquivo(entrada.sql));
  else if (formato !== 'pdf' || !entrada.texto) throw new Error('informe a consulta (sql) — só PDF aceita apenas texto');
  const { buffer, extensao } = await montar({ formato, titulo: entrada.titulo || entrada.nome, texto: entrada.texto, campos, linhas });
  const arq = guardar(buffer, nomeSeguro(entrada.nome, extensao));
  arquivos.push({ ...arq, linhas: linhas.length });
  const kb = Math.max(1, Math.round(buffer.length / 1024));
  return `Arquivo "${arq.nome}" gerado (${linhas.length} linha${linhas.length === 1 ? '' : 's'}, ${kb} KB)`
    + `${truncado ? ` — a consulta passou de ${LIMITE_LINHAS} linhas e foi cortada nesse limite` : ''}. `
    + 'O botão de download aparece para o operador junto da sua resposta; não repita o conteúdo do arquivo.';
}

async function executarChat({ anthropic, mensagens, modelo }) {
  const historico = mensagens.slice(-60).map((m) => ({
    role: m.role,
    content: String(m.content ?? '').slice(0, 60_000),
  }));
  // Cache do prompt (21/09/2026): o system prompt (~2.700 tokens, o schema do banco pra
  // ferramenta de consulta) é sempre o mesmo texto. Sem cache_control, cada iteração do loop de
  // tool-use abaixo reenviava esse prompt do zero pagando preço cheio — uma pergunta que precisa
  // de 3-4 consultas ao banco pagava o prompt inteiro 3-4 vezes. Com cache_control, só a 1ª
  // chamada da conversa paga cheio (+25% de escrita); as seguintes, dentro da mesma pergunta,
  // pagam ~10% do preço (leitura do cache, TTL de 5 min — sempre válido aqui, as iterações do
  // loop acontecem em segundos).
  const sistema = [{ type: 'text', text: montarSistemaChat(), cache_control: { type: 'ephemeral' } }];
  const consultas = [];
  const arquivos = [];
  const arquivosCodigo = new Set();
  let container;

  for (let iteracao = 0; iteracao < MAX_ITERACOES; iteracao += 1) {
    const comCodigo = CODIGO_LIGADO && Date.now() > codigoIndisponivelAte;
    const pedido = {
      model: modelo,
      max_tokens: 16_000,
      system: sistema,
      tools: [FERRAMENTA_CONSULTAR_BANCO, FERRAMENTA_GERAR_ARQUIVO, ...(comCodigo ? [{ type: CODIGO_TIPO, name: 'code_execution' }] : [])],
      messages: historico,
      ...(comCodigo && container ? { container } : {}),
    };
    let resposta;
    try {
      resposta = await anthropic.messages.create(pedido);
    } catch (err) {
      // A API recusou a ferramenta de código (tipo/versão/modelo não aceito): segue só com banco e arquivos.
      if (comCodigo && err?.status === 400 && /code_execution|tool/i.test(String(err.message))) {
        console.warn('chat: ferramenta de código recusada pela API, seguindo sem ela:', err.message);
        codigoIndisponivelAte = Date.now() + 10 * 60_000;
        container = undefined;
        iteracao -= 1;
        continue;
      }
      throw err;
    }
    if (resposta.container?.id) container = resposta.container.id;

    historico.push({ role: 'assistant', content: resposta.content });

    for (const novo of await baixarArquivosDoCodigo(anthropic, arquivosDoCodigo(resposta.content), arquivosCodigo)) {
      arquivosCodigo.add(novo.origem);
      const { origem, ...resto } = novo;
      arquivos.push(resto);
    }

    // Turno longo do ambiente de código: a API pede para continuar de onde parou (sem nova mensagem do usuário).
    if (resposta.stop_reason === 'pause_turn') continue;

    const blocosFerramenta = resposta.content.filter((b) => b.type === 'tool_use');
    if (resposta.stop_reason !== 'tool_use' || blocosFerramenta.length === 0) {
      return { resposta: extrairTexto(resposta.content), consultas, modelo, arquivos };
    }

    const resultadosFerramenta = [];
    for (const bloco of blocosFerramenta) {
      const sql = String(bloco.input?.sql ?? '');
      try {
        if (bloco.name === 'gerar_arquivo') {
          const aviso = await executarGerarArquivo(bloco.input ?? {}, arquivos);
          if (sql) consultas.push({ sql, linhas: arquivos.at(-1)?.linhas ?? 0 });
          resultadosFerramenta.push({ type: 'tool_result', tool_use_id: bloco.id, content: aviso });
          continue;
        }
        const { linhas, textoResultado } = await executarConsultaSomenteLeitura(sql);
        consultas.push({ sql, linhas });
        resultadosFerramenta.push({ type: 'tool_result', tool_use_id: bloco.id, content: textoResultado });
      } catch (err) {
        resultadosFerramenta.push({
          type: 'tool_result', tool_use_id: bloco.id, content: `Erro: ${err.message}`, is_error: true,
        });
      }
    }
    historico.push({ role: 'user', content: resultadosFerramenta });
  }

  throw new Error('a conversa passou do limite de consultas');
}

/* ═══════════════════════════════════  rotas  ════════════════════════════════ */

export default async function rotasEmailIA(app) {
  app.post('/api/resposta', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Central de E-mail IA'],
      summary: 'Gera ou regenera o rascunho de resposta de um e-mail',
      description: 'Chama Claude Haiku com o texto do e-mail e grava o rascunho em '
        + 'resposta_sugerida. Com forcar=false e um rascunho já existente, devolve o rascunho '
        + 'salvo sem chamar a IA de novo.',
      security: [{ bearerAuth: [] }],
      body: {
        type: 'object',
        required: ['id'],
        properties: {
          id: { type: 'integer' },
          forcar: { type: 'boolean', default: false },
        },
      },
    },
  }, async (req, resposta) => {
    const { id, forcar } = req.body;

    const { rows } = await query(
      `SELECT id, remetente_nome, remetente_email, assunto, corpo_texto,
              categoria, motivo_devolucao, problema_pagamento, numero_pedido,
              produto_mencionado, resposta_sugerida
       FROM email_ia.emails WHERE id = $1`,
      [id],
    );
    const email = rows[0];
    if (!email) throw new ErroHttp(404, 'E-mail não encontrado.');

    if (email.resposta_sugerida && !forcar) {
      return { resposta: email.resposta_sugerida };
    }

    const cliente = obterClienteAnthropic();
    if (!cliente) {
      resposta.code(200);
      return { erro: 'Geração de resposta indisponível: ANTHROPIC_API_KEY não configurada.' };
    }

    try {
      // 157: modelo, limite de tokens e instruções vêm da página Suporte IA › Configurações da IA (o texto do código é a reserva).
      const cfg = await configIA('rascunho_resposta', { ativo: true, modelo: 'claude-haiku-4-5', max_tokens: 1024, temperatura: null, prompt: SISTEMA_RESPOSTA });
      if (cfg.ativo === false) {
        resposta.code(200);
        return { erro: 'A geração de rascunho está desligada em Suporte IA › Configurações da IA.' };
      }
      const msg = await cliente.messages.create({
        model: cfg.modelo,
        max_tokens: cfg.max_tokens,
        ...(cfg.temperatura === null ? {} : { temperature: cfg.temperatura }),
        system: cfg.prompt,
        messages: [{ role: 'user', content: montarPromptResposta(email) }],
      });
      const texto = extrairTexto(msg.content);
      await query(
        `UPDATE email_ia.emails SET resposta_sugerida = $1, resposta_sugerida_em = now()
         WHERE id = $2`,
        [texto, id],
      );
      return { resposta: texto };
    } catch (err) {
      req.log.error({ err }, 'falha ao gerar resposta com IA');
      resposta.code(200);
      return { erro: `Falha ao gerar resposta: ${err.message}` };
    }
  });

  app.get('/api/chat/arquivo/:id', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Central de E-mail IA'],
      summary: 'Baixa um arquivo gerado pelo Chat com IA (vale por 2 h)',
      security: [{ bearerAuth: [] }],
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: '^[0-9a-f]{32}$' } } },
    },
  }, async (req, resposta) => {
    const arq = obter(req.params.id);
    if (!arq) throw new ErroHttp(404, 'Arquivo não encontrado ou expirado — peça de novo ao chat.');
    const nome = arq.nome.replace(/[^\w.\- ()]/g, '_');
    return resposta
      .header('Content-Type', arq.mime)
      .header('Content-Disposition', `attachment; filename="${nome}"`)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'private, no-store')
      .send(arq.buffer);
  });

  app.post('/api/chat', {
    onRequest: [app.exigirSessao],
    schema: {
      tags: ['Central de E-mail IA'],
      summary: 'Chat com IA sobre o banco (somente leitura)',
      description: 'Loop agentic de tool-use: a IA pode chamar consultar_banco (SELECT/WITH, '
        + 'transação read-only, até 30 iterações) antes de responder.',
      security: [{ bearerAuth: [] }],
      body: {
        type: 'object',
        required: ['mensagens'],
        properties: {
          mensagens: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              required: ['role', 'content'],
              properties: {
                role: { type: 'string', enum: ['user', 'assistant'] },
                content: { type: 'string' },
              },
            },
          },
          modelo: {
            type: 'string',
            enum: ['claude-haiku-4-5', 'claude-sonnet-5'],
            default: 'claude-sonnet-5',
          },
        },
      },
    },
  }, async (req, resposta) => {
    const cliente = obterClienteAnthropic();
    if (!cliente) {
      resposta.code(200);
      return { erro: 'Chat indisponível: ANTHROPIC_API_KEY não configurada.' };
    }

    try {
      return await executarChat({
        anthropic: cliente,
        mensagens: req.body.mensagens,
        modelo: req.body.modelo || 'claude-sonnet-5',
      });
    } catch (err) {
      req.log.error({ err }, 'falha no chat com IA');
      resposta.code(200);
      return { erro: err.message || 'Falha ao processar a conversa.' };
    }
  });
}
