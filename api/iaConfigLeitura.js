/**
 * Lê a configuração PUBLICADA de uma IA do painel (modelo, limite de tokens, temperatura, prompt, ligada) — migração 157.
 *
 * Nunca derruba quem chama: sem banco, sem a tabela ou sem a linha, devolve o `padrao` (os mesmos valores que ficavam no código antes) com `deBanco: false`.
 * Cache de 60 s por IA: uma alteração publicada na página vale em até 1 minuto, sem reiniciar nada.
 */
import { query } from '../server/db.js';
import { montarPrompt } from './iaConfig.js';

const TTL_MS = 60_000;
const cache = new Map();

/** Esvazia o cache (testes e logo depois de publicar, para valer na hora neste processo). */
export function limparCacheIA(chave) { if (chave) cache.delete(chave); else cache.clear(); }

/**
 * @param {string} chave  ex.: 'reversao_indireta'
 * @param {{modelo:string,max_tokens:number,temperatura?:number|null,prompt:string}} padrao  valores do código, usados como reserva
 * @returns {Promise<{ativo:boolean,modelo:string,max_tokens:number,temperatura:number|null,prompt:string,versao:number|null,deBanco:boolean}>}
 */
export async function configIA(chave, padrao, { db = { query }, agora = () => Date.now() } = {}) {
  const hit = cache.get(chave);
  if (hit && agora() - hit.em < TTL_MS) return hit.valor;
  let valor = { ativo: true, modelo: padrao.modelo, max_tokens: padrao.max_tokens, temperatura: padrao.temperatura ?? null, prompt: padrao.prompt, versao: null, deBanco: false };
  try {
    const { rows } = await db.query('SELECT ativo, modelo, max_tokens, temperatura FROM email_ia.ia_agentes WHERE chave = $1', [chave]);
    if (rows[0]) {
      const { rows: et } = await db.query('SELECT titulo, texto, com_cabecalho, ativa FROM email_ia.ia_prompt_etapas WHERE agente = $1 ORDER BY ordem, id', [chave]);
      const prompt = montarPrompt(et);
      const v = await db.query('SELECT versao FROM email_ia.ia_agentes WHERE chave = $1', [chave]);
      valor = { ativo: rows[0].ativo, modelo: rows[0].modelo, max_tokens: rows[0].max_tokens, temperatura: rows[0].temperatura === null ? null : Number(rows[0].temperatura), prompt: prompt || padrao.prompt, versao: v.rows[0]?.versao ?? null, deBanco: true };
    }
  } catch { /* migração 157 ainda não rodou ou banco fora: segue com o padrão do código */ }
  cache.set(chave, { valor, em: agora() });
  return valor;
}
