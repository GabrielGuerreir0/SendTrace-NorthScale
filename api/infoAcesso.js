/**
 * IA de acesso dos info produtos (migração 158): cliente de MindRenew/NewLung que escreve dizendo que não consegue entrar no app recebe, sozinho,
 * o link do app que ELE comprou e o passo a passo do login. Os apps entram só com o e-mail da compra (sem senha e sem código).
 *
 * Cada e-mail novo passa por estas travas, na ordem (qualquer uma que falhe deixa o e-mail para o agente, como hoje):
 *   1. a IA "info_acesso" está LIGADA em Suporte IA › Configurações da IA (nasce desligada);
 *   2. o e-mail chegou nas últimas `janela_horas`, é de cliente direto, pede resposta e ninguém (IA ou agente) respondeu;
 *   3. o remetente tem compra com ACESSO ATIVO de pelo menos um info produto (api/pedidoDoCliente.js › infoProdutosPorEmail): sem compra, reembolsada,
 *      em disputa ou vencida, quem decide é um humano;
 *   4. o Claude classifica o pedido: precisa ser "sem_acesso", confiança "alta" e em inglês (o texto do e-mail é em inglês);
 *   5. no máximo 1 resposta enviada por cliente a cada 7 dias.
 * "Enviar de verdade" (extras.enviar_de_verdade) nasce 0: mesmo ligada, a IA só SIMULA — grava em info_acesso_execucoes o que enviaria. O e-mail sai
 * pela caixa dos info produtos (support@mydigitalaccess.site), sem cópia em Enviados (a cópia faria o leitor de Enviados tratar a resposta como de agente
 * e mover o card). A resposta fica nas colunas resposta_* do próprio e-mail do cliente, como a IA do n8n sempre fez (a aba "IA em conversa" lê dali).
 */
import Anthropic from '@anthropic-ai/sdk';
import { query } from '../server/db.js';
import { enviarRespostaSuporte } from '../server/emailSuporte.js';
import { configIA } from './iaConfigLeitura.js';
import { infoProdutosPorEmail } from './pedidoDoCliente.js';

export const CHAVE = 'info_acesso';
export const CHAVE_TEXTO = 'info_acesso_resposta';
export const MODELO_PADRAO = 'claude-haiku-4-5';
export const PROMPT_PADRAO = `Você lê UM e-mail de um cliente de um aplicativo de acesso (MindRenew ou NewLung) e decide se o pedido PRINCIPAL é ajuda para ENTRAR no aplicativo.
Responda SOMENTE com JSON: {"sem_acesso": true|false, "confianca": "alta|media|baixa", "idioma": "en|pt|es", "motivo": "até 15 palavras"}`;
export const TEXTO_PADRAO = `Hi {{nome}},

Thanks for reaching out, and sorry for the trouble getting in. Your access is active.

Here is your link:

{{acessos}}

How to sign in:
1. Open the link above.
2. Enter the email address you used for your purchase: **{{email}}**
3. That's it. There is no password and no code to type.

If it still doesn't work, please check that you typed exactly the email above (a different email address won't be recognized) and reply to this message. We'll help you right away.

Best regards,
Customer Support`;

const DIAS_ENTRE_RESPOSTAS = 7;
const REMETENTE_AUTOMATICO = /(no-?reply|do-?not-?reply|mailer-daemon|postmaster|bounce)/i;

let cliente;
const clienteAnthropic = () => { if (!process.env.ANTHROPIC_API_KEY) return null; cliente ??= new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY }); return cliente; };

/* ───────── texto da resposta ───────── */

/** "ana maria" → "Ana"; sem nome utilizável → "there" ("Hi there,"). */
export function primeiroNome(nome) {
  const p = String(nome ?? '').trim().split(/\s+/)[0] ?? '';
  if (!/^[\p{L}][\p{L}'-]{1,24}$/u.test(p)) return 'there';
  return p.charAt(0).toUpperCase() + p.slice(1).toLowerCase();
}

/** Um link por produto comprado: "- **MindRenew**: https://…". Só link https vem do cadastro (info_produtos.acesso_url). */
export function blocoDeAcessos(produtos) {
  return produtos.filter((p) => /^https:\/\//i.test(p.acesso_url ?? '')).map((p) => `- **${p.nome}**: ${p.acesso_url}`).join('\n');
}

/** Preenche {{nome}}, {{acessos}} e {{email}}. Marcador desconhecido fica como está (a pré-visualização mostra o erro de digitação). */
export function montarResposta(modelo, { nome, produtos, email }) {
  const valores = { nome: primeiroNome(nome), acessos: blocoDeAcessos(produtos), email: String(email ?? '').trim() };
  return String(modelo ?? '').replace(/\{\{\s*(nome|acessos|email)\s*\}\}/g, (_, k) => valores[k]).trim();
}

/* ───────── classificação ───────── */

/** Pergunta ao Claude se o e-mail é um pedido de acesso. Falha (sem chave, rede, JSON ruim) NÃO vira decisão: {falhou:true}. */
export async function classificar({ assunto, corpo }, { api = clienteAnthropic(), config } = {}) {
  if (!api) return { falhou: true, motivo: 'Sem chave da IA configurada.' };
  const cfg = config ?? await configIA(CHAVE, { ativo: false, modelo: MODELO_PADRAO, max_tokens: 300, temperatura: 0, prompt: PROMPT_PADRAO });
  const texto = `Assunto: ${String(assunto ?? '').slice(0, 300)}\n\n${String(corpo ?? '').slice(0, 4000)}`;
  try {
    const r = await api.messages.create({
      model: cfg.modelo, max_tokens: cfg.max_tokens, ...(cfg.temperatura === null ? {} : { temperature: cfg.temperatura }),
      system: cfg.prompt, messages: [{ role: 'user', content: texto }],
    });
    const bruto = (r.content || []).filter((b) => typeof b.text === 'string').map((b) => b.text).join('');
    if (!bruto.includes('{')) return { falhou: true, motivo: `IA sem resposta em texto (parou por ${r.stop_reason})` };
    const j = JSON.parse(bruto.slice(bruto.indexOf('{'), bruto.lastIndexOf('}') + 1));
    if (typeof j.sem_acesso !== 'boolean') return { falhou: true, motivo: 'resposta da IA sem o campo sem_acesso' };
    return {
      sem_acesso: j.sem_acesso,
      confianca: ['alta', 'media', 'baixa'].includes(j.confianca) ? j.confianca : 'baixa',
      idioma: ['en', 'pt', 'es'].includes(j.idioma) ? j.idioma : 'en',
      motivo: String(j.motivo ?? '').slice(0, 200), modelo: cfg.modelo,
    };
  } catch (e) { return { falhou: true, motivo: `Falha ao consultar a IA: ${String(e.message || e).slice(0, 120)}` }; }
}

/** Regra de decisão (pura): só responde sozinha com acesso ativo, pedido inequívoco de acesso e e-mail em inglês. */
export function decidir({ classe, produtosAtivos }) {
  if (!produtosAtivos.length) return { decisao: 'sem_compra_ativa', motivo: 'Sem compra de info produto com acesso ativo.' };
  if (classe.falhou) return { decisao: 'falhou', motivo: classe.motivo };
  if (!classe.sem_acesso) return { decisao: 'escalar', motivo: classe.motivo || 'Não é pedido de acesso.' };
  if (classe.confianca !== 'alta') return { decisao: 'escalar', motivo: `Pedido de acesso com confiança ${classe.confianca}: um agente confere.` };
  if (classe.idioma !== 'en') return { decisao: 'escalar', motivo: `Cliente escreveu em ${classe.idioma}; o texto automático é em inglês.` };
  return { decisao: 'responder', motivo: classe.motivo };
}

/* ───────── candidatos e rodada ───────── */

/** E-mails ainda sem decisão. A decisão vale por e-mail (UNIQUE em info_acesso_execucoes.email_id). */
export async function candidatos({ janelaHoras = 48, limite = 20, db = { query } } = {}) {
  const { rows } = await db.query(
    `SELECT e.id, e.remetente_email, e.remetente_nome, e.assunto, e.corpo_texto, e.message_id, e.data_email
       FROM email_ia.emails e
      WHERE e.data_email > now() - ($1::int * interval '1 hour')
        AND e.plataforma_origem IS NULL
        AND coalesce(e.pede_resposta, true)
        AND e.resposta_enviada_em IS NULL AND e.resposta_automatica IS NOT TRUE
        AND e.remetente_email !~* $3
        AND (e.destinatario ILIKE '%@mydigitalaccess.site%' OR EXISTS (SELECT 1 FROM info_vendas v WHERE lower(v.email) = lower(e.remetente_email)))
        AND NOT EXISTS (SELECT 1 FROM email_ia.info_acesso_execucoes x WHERE x.email_id = e.id)
        AND NOT EXISTS (SELECT 1 FROM email_ia.info_acesso_execucoes x WHERE lower(x.remetente) = lower(e.remetente_email) AND x.decisao = 'enviado'
                           AND x.criado_em > now() - ($2::int * interval '1 day'))
        AND NOT EXISTS (SELECT 1 FROM email_ia.respostas_agente r WHERE lower(r.para_email) = lower(e.remetente_email) AND r.enviado_em > e.data_email)
      ORDER BY e.data_email
      LIMIT $4`,
    [janelaHoras, DIAS_ENTRE_RESPOSTAS, REMETENTE_AUTOMATICO.source, limite],
  );
  return rows;
}

/**
 * Avalia UM e-mail e grava a decisão. `enviar=false` simula (nada sai). Devolve a linha gravada.
 * O INSERT inicial reserva o e-mail (UNIQUE): duas rodadas ao mesmo tempo nunca respondem duas vezes.
 */
export async function avaliar(c, { db = { query }, api, enviar = false, cfg, textoModelo, enviarEmail = enviarRespostaSuporte } = {}) {
  const email = String(c.remetente_email).toLowerCase();
  const { rows: reserva } = await db.query(
    `INSERT INTO email_ia.info_acesso_execucoes (email_id, remetente, decisao, motivo) VALUES ($1, $2, 'falhou', 'processando')
     ON CONFLICT (email_id) DO NOTHING RETURNING id`, [c.id, email]);
  if (!reserva.length) return null;
  const grava = async (campos) => {
    const k = { produtos: [], confianca: null, idioma: null, resposta: null, message_id: null, modelo: null, ...campos };
    const { rows: [r] } = await db.query(
      `UPDATE email_ia.info_acesso_execucoes SET produtos = $2, decisao = $3, confianca = $4, idioma = $5, motivo = $6, resposta = $7, message_id = $8, modelo = $9, versao_config = $10
        WHERE id = $1 RETURNING *`,
      [reserva[0].id, k.produtos, k.decisao, k.confianca, k.idioma, k.motivo, k.resposta, k.message_id, k.modelo, cfg?.versao ?? null]);
    return r;
  };
  try {
    const mapa = await infoProdutosPorEmail([email], { db });
    const ativos = (mapa.get(email) ?? []).filter((p) => p.acesso === 'ativo');
    const slugs = ativos.map((p) => p.slug);
    if (!ativos.length) return await grava({ ...decidir({ classe: {}, produtosAtivos: [] }) });
    const classe = await classificar({ assunto: c.assunto, corpo: c.corpo_texto }, { api, config: cfg });
    const d = decidir({ classe, produtosAtivos: ativos });
    const base = { produtos: slugs, confianca: classe.confianca ?? null, idioma: classe.idioma ?? null, modelo: classe.modelo ?? null };
    if (d.decisao !== 'responder') return await grava({ ...base, ...d });
    const resposta = montarResposta(textoModelo, { nome: c.remetente_nome, produtos: ativos, email });
    if (!enviar) return await grava({ ...base, decisao: 'simulado', motivo: d.motivo, resposta });
    const base2 = String(c.assunto || 'Your support request').replace(/^\s*(re|res)\s*:\s*/i, '');
    const envio = await enviarEmail({ para: email, assunto: `Re: ${base2}`, texto: resposta, inReplyTo: c.message_id || undefined, copiarEnviados: false, identidade: 'info' });
    await db.query(`UPDATE email_ia.emails SET resposta_automatica = true, resposta_sugerida = $2, resposta_enviada_em = $3 WHERE id = $1`, [c.id, resposta, envio.enviadoEm]);
    return await grava({ ...base, decisao: 'enviado', motivo: d.motivo, resposta, message_id: envio.messageId });
  } catch (e) {
    return grava({ decisao: 'falhou', motivo: `Erro: ${String(e.message || e).slice(0, 200)}` });
  }
}

/** Lê a configuração publicada: ligada?, enviar de verdade?, janela, lote e o texto do e-mail. */
export async function configuracao({ db = { query } } = {}) {
  const cfg = await configIA(CHAVE, { ativo: false, modelo: MODELO_PADRAO, max_tokens: 300, temperatura: 0, prompt: PROMPT_PADRAO }, { db });
  let extras = {};
  try { const { rows } = await db.query('SELECT extras FROM email_ia.ia_agentes WHERE chave = $1', [CHAVE]); extras = rows[0]?.extras ?? {}; } catch { /* migração 158 ainda não rodou */ }
  const modelo = await configIA(CHAVE_TEXTO, { ativo: false, modelo: MODELO_PADRAO, max_tokens: 300, temperatura: 0, prompt: TEXTO_PADRAO }, { db });
  return {
    cfg, ligada: cfg.deBanco && cfg.ativo === true, enviar: Number(extras.enviar_de_verdade) === 1,
    janelaHoras: Number(extras.janela_horas) || 48, lote: Number(extras.lote) || 20, textoModelo: modelo.prompt,
  };
}

/** Uma rodada. Desligada = não faz nada (nem consulta e-mails). Devolve contagens por decisão. */
export async function rodada({ db = { query }, api, log = () => {}, enviarEmail } = {}) {
  const c = await configuracao({ db });
  if (!c.ligada) return { desligada: true };
  const lista = await candidatos({ janelaHoras: c.janelaHoras, limite: c.lote, db });
  const contagem = {};
  for (const e of lista) {
    const r = await avaliar(e, { db, api, enviar: c.enviar, cfg: c.cfg, textoModelo: c.textoModelo, enviarEmail });
    if (r) contagem[r.decisao] = (contagem[r.decisao] ?? 0) + 1;
  }
  if (lista.length) log(`IA de acesso (info produtos): ${lista.length} e-mail(s) avaliado(s) ${JSON.stringify(contagem)}${c.enviar ? '' : ' — SIMULAÇÃO, nada foi enviado'}`);
  return { avaliados: lista.length, contagem, enviar: c.enviar };
}

export const rodadaPeriodica = (log) => rodada({ log });

/**
 * Teste sem efeito colateral (página/CLI): classifica a mensagem digitada para o e-mail informado e mostra o que a IA faria.
 * Não grava nada e não envia nada. `produtos` pode ser passado para testar sem compra real.
 */
export async function simular({ email, assunto = '', mensagem, nome = '', produtos, db = { query }, api } = {}) {
  const e = String(email ?? '').trim().toLowerCase();
  const compras = produtos ?? ((await infoProdutosPorEmail([e], { db })).get(e) ?? []);
  const ativos = compras.filter((p) => p.acesso === 'ativo');
  const c = await configuracao({ db });
  const classe = ativos.length ? await classificar({ assunto, corpo: mensagem }, { api, config: c.cfg }) : {};
  const d = decidir({ classe, produtosAtivos: ativos });
  return {
    compras: compras.map((p) => ({ slug: p.slug, nome: p.nome, acesso: p.acesso, motivo: p.motivo })), classificacao: classe, decisao: d.decisao, motivo: d.motivo,
    resposta: d.decisao === 'responder' ? montarResposta(c.textoModelo, { nome, produtos: ativos, email: e }) : null,
    ia_ligada: c.ligada, enviaria_de_verdade: c.ligada && c.enviar,
  };
}
