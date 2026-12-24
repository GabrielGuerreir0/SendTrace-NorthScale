/**
 * Configurações da IA (migração 157): modelo, limite de tokens, temperatura e prompt dividido em etapas, com rascunho → publicar, histórico e teste.
 *
 * O n8n lê a versão PUBLICADA pelo SQL (`email_ia.ia_agente_publicado`); o painel lê pelo `configIA` (api/iaConfigLeitura.js). Aqui fica o miolo:
 * validação, montagem do prompt (a mesma regra da função SQL `ia_prompt_montado`) e as operações. Tudo recebe `db` ({ query, transacao }) para testar sem banco.
 */
import { query, pool } from '../server/db.js';
import { ErroHttp } from './comum.js';

/** Banco real: `transacao(fn)` roda `fn(cliente)` entre BEGIN/COMMIT (ROLLBACK se der erro). */
export const bancoReal = {
  query,
  async transacao(fn) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const r = await fn(c);
      await c.query('COMMIT');
      return r;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally { c.release(); }
  },
};

export const MODELOS_SUGERIDOS = [
  { id: 'claude-haiku-4-5', rotulo: 'Claude Haiku 4.5 — rápido e barato (usado hoje)' },
  { id: 'claude-sonnet-5', rotulo: 'Claude Sonnet 5 — equilíbrio' },
  { id: 'claude-sonnet-5-5', rotulo: 'Claude Sonnet 5.5' },
  { id: 'claude-opus-5-5', rotulo: 'Claude Opus 5.5 — o mais capaz (e o mais caro)' },
];

const LINHA = '='.repeat(50);
/** Mesma regra de `email_ia.ia_prompt_montado`: etapas ligadas, em ordem, com cabeçalho quando a etapa o usa, separadas por linha em branco. */
export function montarPrompt(etapas) {
  return etapas.filter((e) => e.ativa !== false)
    .map((e) => (e.com_cabecalho ? `${LINHA}\n${e.titulo}\n${LINHA}\n` : '') + String(e.texto ?? '').replace(/^[ \n\r\t]+|[ \n\r\t]+$/g, ''))
    .join('\n\n');
}
/** Estimativa grosseira (português/inglês misturados ≈ 3,6 caracteres por token). Serve de ordem de grandeza, não de cobrança. */
export const aproxTokens = (texto) => Math.ceil(String(texto ?? '').length / 3.6);

const LIMITES_EXTRAS = { espera_boas_vindas_min: [0, 2880], cadencia_min: [0, 1440], lote: [1, 200], enviar_de_verdade: [0, 1], janela_horas: [1, 168] };
const ROTULOS_EXTRAS = {
  espera_boas_vindas_min: 'Espera depois da boas-vindas (min)', cadencia_min: 'Intervalo entre respostas ao mesmo cliente (min)', lote: 'E-mails por rodada',
  enviar_de_verdade: 'Enviar de verdade? (0 = só simula e guarda o que enviaria, 1 = envia ao cliente)', janela_horas: 'Só e-mails dos últimos (horas)',
};
export { ROTULOS_EXTRAS, LIMITES_EXTRAS };

/** Valida e normaliza o corpo de um rascunho. Devolve { valor } ou lança ErroHttp 400 com TODAS as falhas juntas. */
export function validarConfig(c) {
  const erros = [];
  const out = {};
  if (typeof c !== 'object' || c === null) throw new ErroHttp(400, 'Corpo inválido.');
  const modelo = String(c.modelo ?? '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{2,79}$/.test(modelo)) erros.push('Modelo inválido (use o identificador, ex.: claude-haiku-4-5).'); else out.modelo = modelo;
  const mt = Number(c.max_tokens);
  if (!Number.isInteger(mt) || mt < 50 || mt > 64000) erros.push('O limite de tokens da resposta precisa ser um número inteiro entre 50 e 64.000.'); else out.max_tokens = mt;
  if (c.temperatura === null || c.temperatura === undefined || c.temperatura === '') out.temperatura = null;
  else {
    const t = Number(c.temperatura);
    if (!(t >= 0 && t <= 1)) erros.push('A temperatura precisa estar entre 0 e 1 (ou vazia para usar o padrão do modelo).'); else out.temperatura = Math.round(t * 100) / 100;
  }
  out.ativo = Boolean(c.ativo);
  out.extras = {};
  for (const [k, [min, max]] of Object.entries(LIMITES_EXTRAS)) {
    if (c.extras?.[k] === undefined || c.extras[k] === null || c.extras[k] === '') continue;
    const v = Number(c.extras[k]);
    if (!Number.isInteger(v) || v < min || v > max) erros.push(`${ROTULOS_EXTRAS[k]}: número inteiro entre ${min} e ${max}.`); else out.extras[k] = v;
  }
  const et = Array.isArray(c.etapas) ? c.etapas : [];
  if (!et.length) erros.push('O prompt precisa de pelo menos uma etapa.');
  if (et.length > 80) erros.push('No máximo 80 etapas.');
  out.etapas = et.slice(0, 80).map((e, i) => {
    const titulo = String(e?.titulo ?? '').trim();
    if (!titulo || titulo.length > 120) erros.push(`Etapa ${i + 1}: título obrigatório (até 120 caracteres).`);
    const descricao = String(e?.descricao ?? '').trim().slice(0, 300);
    const texto = String(e?.texto ?? '');
    if (texto.length > 60000) erros.push(`Etapa ${i + 1} ("${titulo.slice(0, 30)}"): texto passa de 60.000 caracteres.`);
    return { titulo, descricao, texto, com_cabecalho: e?.com_cabecalho !== false, ativa: e?.ativa !== false };
  });
  if (out.etapas.length && !out.etapas.some((e) => e.ativa && e.texto.trim())) erros.push('Deixe ao menos uma etapa ligada e com texto.');
  if (out.etapas.reduce((s, e) => s + e.texto.length, 0) > 250000) erros.push('O prompt inteiro passa de 250.000 caracteres.');
  if (erros.length) throw new ErroHttp(400, erros.join(' '));
  return { valor: out };
}

const instantaneo = (a, etapas) => ({
  modelo: a.modelo, max_tokens: a.max_tokens, temperatura: a.temperatura === null || a.temperatura === undefined ? null : Number(a.temperatura),
  ativo: a.ativo, extras: a.extras ?? {},
  etapas: etapas.map((e) => ({ titulo: e.titulo, descricao: e.descricao, texto: e.texto, com_cabecalho: e.com_cabecalho, ativa: e.ativa })),
});

async function carregarAgente(db, chave) {
  const { rows } = await db.query('SELECT * FROM email_ia.ia_agentes WHERE chave = $1', [chave]);
  if (!rows[0]) throw new ErroHttp(404, 'IA não encontrada.');
  const { rows: etapas } = await db.query('SELECT titulo, descricao, texto, com_cabecalho, ativa FROM email_ia.ia_prompt_etapas WHERE agente = $1 ORDER BY ordem, id', [chave]);
  return { agente: rows[0], etapas };
}

export async function listar(db = bancoReal) {
  const { rows } = await db.query(
    `SELECT a.chave, a.nome, a.descricao, a.onde_roda, a.fluxo_n8n, a.modelo, a.max_tokens, a.temperatura, a.ativo, a.extras, a.versao, a.atualizado_por, a.atualizado_em,
            a.rascunho IS NOT NULL AS tem_rascunho, a.rascunho ->> 'salvo_em' AS rascunho_em, a.rascunho ->> 'salvo_por' AS rascunho_por,
            (SELECT count(*)::int FROM email_ia.ia_prompt_etapas e WHERE e.agente = a.chave AND e.ativa) AS etapas_ativas,
            length(email_ia.ia_prompt_montado(a.chave)) AS caracteres
       FROM email_ia.ia_agentes a ORDER BY a.ordem, a.chave`);
  return { modelos: MODELOS_SUGERIDOS, extras_rotulos: ROTULOS_EXTRAS, extras_limites: LIMITES_EXTRAS, agentes: rows.map((r) => ({ ...r, temperatura: r.temperatura === null ? null : Number(r.temperatura), tokens_aprox: aproxTokens('x'.repeat(r.caracteres || 0)) })) };
}

export async function detalhe(db, chave) {
  const { agente, etapas } = await carregarAgente(db, chave);
  const publicado = instantaneo(agente, etapas);
  const { rascunho, ...resto } = agente;
  return {
    agente: { ...resto, temperatura: resto.temperatura === null ? null : Number(resto.temperatura) },
    publicado,
    rascunho: rascunho ?? null,
    modelos: MODELOS_SUGERIDOS, extras_rotulos: ROTULOS_EXTRAS, extras_limites: LIMITES_EXTRAS,
  };
}

export async function salvarRascunho(db, chave, corpo, por) {
  const { valor } = validarConfig(corpo);
  const { rowCount } = await db.query(
    `UPDATE email_ia.ia_agentes SET rascunho = $2::jsonb WHERE chave = $1`,
    [chave, JSON.stringify({ ...valor, salvo_por: por, salvo_em: new Date().toISOString() })]);
  if (!rowCount) throw new ErroHttp(404, 'IA não encontrada.');
  return { ok: true };
}

export async function descartarRascunho(db, chave) {
  const { rowCount } = await db.query('UPDATE email_ia.ia_agentes SET rascunho = NULL WHERE chave = $1', [chave]);
  if (!rowCount) throw new ErroHttp(404, 'IA não encontrada.');
  return { ok: true };
}

/** Publica o rascunho: troca a configuração e as etapas, sobe a versão e guarda a versão nova no histórico. Tudo numa transação. */
export async function publicar(db, chave, motivo, por) {
  return db.transacao(async (c) => {
    const { rows } = await c.query('SELECT versao, rascunho FROM email_ia.ia_agentes WHERE chave = $1 FOR UPDATE', [chave]);
    if (!rows[0]) throw new ErroHttp(404, 'IA não encontrada.');
    if (!rows[0].rascunho) throw new ErroHttp(409, 'Não há rascunho para publicar. Salve as alterações primeiro.');
    const { valor } = validarConfig(rows[0].rascunho);   // revalida: o que está guardado pode ter sido gravado por outra versão do código
    const versao = rows[0].versao + 1;
    await c.query(
      `UPDATE email_ia.ia_agentes SET modelo = $2, max_tokens = $3, temperatura = $4, ativo = $5, extras = $6::jsonb, versao = $7, atualizado_por = $8, atualizado_em = now(), rascunho = NULL WHERE chave = $1`,
      [chave, valor.modelo, valor.max_tokens, valor.temperatura, valor.ativo, JSON.stringify(valor.extras), versao, por]);
    await c.query('DELETE FROM email_ia.ia_prompt_etapas WHERE agente = $1', [chave]);
    for (const [i, e] of valor.etapas.entries()) {
      await c.query('INSERT INTO email_ia.ia_prompt_etapas (agente, ordem, titulo, descricao, texto, com_cabecalho, ativa) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [chave, i + 1, e.titulo, e.descricao, e.texto, e.com_cabecalho, e.ativa]);
    }
    await c.query('INSERT INTO email_ia.ia_agentes_historico (agente, versao, snapshot, motivo, publicado_por) VALUES ($1,$2,$3::jsonb,$4,$5)',
      [chave, versao, JSON.stringify({ modelo: valor.modelo, max_tokens: valor.max_tokens, temperatura: valor.temperatura, ativo: valor.ativo, extras: valor.extras, etapas: valor.etapas }),
        String(motivo ?? '').trim().slice(0, 300) || null, por]);
    return { ok: true, versao };
  });
}

export async function historico(db, chave) {
  const { rows } = await db.query(
    `SELECT versao, motivo, publicado_por, publicado_em, snapshot ->> 'modelo' AS modelo, (snapshot ->> 'max_tokens')::int AS max_tokens,
            jsonb_array_length(snapshot -> 'etapas') AS etapas, (snapshot ->> 'ativo')::boolean AS ativo
       FROM email_ia.ia_agentes_historico WHERE agente = $1 ORDER BY versao DESC LIMIT 100`, [chave]);
  return { versoes: rows };
}

/** Restaurar = copiar uma versão antiga para o RASCUNHO. Nada muda no ar até alguém publicar. */
export async function restaurar(db, chave, versao, por) {
  const { rows } = await db.query('SELECT snapshot FROM email_ia.ia_agentes_historico WHERE agente = $1 AND versao = $2', [chave, versao]);
  if (!rows[0]) throw new ErroHttp(404, 'Versão não encontrada.');
  await salvarRascunho(db, chave, rows[0].snapshot, por);
  return { ok: true };
}

export function previa(corpo) {
  const { valor } = validarConfig({ modelo: 'previa-x', max_tokens: 1000, ...corpo });
  const prompt = montarPrompt(valor.etapas);
  return { prompt, caracteres: prompt.length, tokens_aprox: aproxTokens(prompt), etapas_ativas: valor.etapas.filter((e) => e.ativa).length };
}

/** Saída estruturada que o n8n exige do Claude nas IAs de resposta (mesmo esquema do nó "Gerar Resposta com Claude"). */
export const ESQUEMA_RESPOSTA = {
  type: 'object',
  properties: {
    cenario_reembolso: { type: 'string', enum: ['nao_aplica', 'cancelar_sem_motivo', 'insiste_cancelamento', 'cobranca_duplicada_pergunta', 'cobranca_duplicada_pede_reembolso', 'upgrade_enganoso', 'nao_posso_pagar', 'nao_posso_pagar_pede_reembolso', 'saude', 'ameaca_chargeback', 'nao_fui_eu', 'pedido_nao_encontrado_pede_ajuda', 'devolucao_pede_endereco', 'devolucao_ja_enviada', 'reembolso_processado_pergunta', 'nao_chegou', 'onde_esta_pedido', 'acha_golpe', 'transferir_equipe'] },
    resposta: { type: 'string' }, resumo_conversa: { type: 'string' }, conversa_resolvida: { type: 'boolean' }, precisa_suporte_humano: { type: 'boolean' }, motivo_escalonamento: { type: 'string' },
  },
  required: ['cenario_reembolso', 'resposta', 'resumo_conversa', 'conversa_resolvida', 'precisa_suporte_humano', 'motivo_escalonamento'],
  additionalProperties: false,
};

/**
 * Teste sem enviar nada a ninguém: chama o Claude com a configuração (rascunho ou publicada) e a mensagem digitada.
 * `cliente` = SDK da Anthropic (injetável). Devolve o texto, o JSON lido (quando der), o uso de tokens e o tempo.
 */
export async function testar(db, chave, { mensagem, usar = 'rascunho', cliente }) {
  const texto = String(mensagem ?? '').trim();
  if (!texto) throw new ErroHttp(400, 'Escreva a mensagem de teste.');
  if (texto.length > 8000) throw new ErroHttp(400, 'A mensagem de teste passa de 8.000 caracteres.');
  if (!cliente) throw new ErroHttp(503, 'Teste indisponível: ANTHROPIC_API_KEY não está configurada neste servidor.');
  const d = await detalhe(db, chave);
  const cfg = usar === 'publicado' || !d.rascunho ? d.publicado : validarConfig(d.rascunho).valor;
  const sistema = montarPrompt(cfg.etapas);
  const pedido = { model: cfg.modelo, max_tokens: cfg.max_tokens, system: sistema, messages: [{ role: 'user', content: texto }] };
  if (cfg.temperatura !== null) pedido.temperature = cfg.temperatura;
  const resposta = d.agente.onde_roda === 'n8n' ? { ...pedido, output_config: { format: { type: 'json_schema', schema: ESQUEMA_RESPOSTA } } } : pedido;
  const t0 = Date.now();
  let r;
  try { r = await cliente.messages.create(resposta); } catch (e) { throw new ErroHttp(502, `A Anthropic recusou o teste: ${String(e.message || e).slice(0, 300)}`); }
  const bruto = (r.content || []).filter((b) => typeof b.text === 'string').map((b) => b.text).join('');
  let json = null;
  try { json = JSON.parse(bruto.slice(bruto.indexOf('{'), bruto.lastIndexOf('}') + 1)); } catch { /* resposta em texto livre */ }
  return { usou: usar === 'publicado' || !d.rascunho ? 'publicado' : 'rascunho', modelo: cfg.modelo, texto: bruto, json, parou_por: r.stop_reason ?? null, uso: r.usage ?? null, ms: Date.now() - t0 };
}
