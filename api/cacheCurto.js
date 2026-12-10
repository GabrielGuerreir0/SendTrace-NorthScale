/**
 * Cache em memória de vida curta para consultas pesadas e muito repetidas (fila, painel da equipe): vários agentes abrem as mesmas telas e a tela
 * recarrega sozinha. Junta chamadas simultâneas (uma consulta só) e é limpo por `invalidar()` quando alguém muda um ticket (resposta, ficha,
 * transferência, mesclagem), então o agente vê o efeito do que acabou de fazer sem esperar o prazo.
 * O cache vem DEPOIS da checagem de permissão em cada rota — a chave nunca substitui a autorização.
 */
const guardado = new Map();   // chave → { ate, valor } | { promessa }

/** Chaves com busca livre nunca se repetem: sem teto o mapa só cresceria. Passou de MAX, sai o que já venceu e, se preciso, o mais antigo. */
const MAX = 200;
function limpar() {
  if (guardado.size <= MAX) return;
  const agora = Date.now();
  for (const [k, v] of guardado) if (v.valor !== undefined && v.ate <= agora) guardado.delete(k);
  for (const k of guardado.keys()) { if (guardado.size <= MAX) break; guardado.delete(k); }   // Map guarda a ordem de inserção: o primeiro é o mais antigo
}

export async function memo(chave, ttlMs, calcular) {
  const agora = Date.now();
  const item = guardado.get(chave);
  if (item?.valor !== undefined && item.ate > agora) return item.valor;
  if (item?.promessa) return item.promessa;
  const promessa = (async () => {
    try {
      const valor = await calcular();
      guardado.set(chave, { valor, ate: Date.now() + ttlMs });
      limpar();
      return valor;
    } catch (err) {
      guardado.delete(chave);
      throw err;
    }
  })();
  guardado.set(chave, { promessa });
  return promessa;
}

/** Limpa tudo que começa com `prefixo` (sem argumento, tudo). */
export function invalidar(prefixo = '') {
  for (const k of guardado.keys()) if (k.startsWith(prefixo)) guardado.delete(k);
}

/**
 * Cache de GET inteiro por URL (com a querystring), para rotas cujo corpo não depende de quem pergunta. Entra como `preHandler` + `onSend` da rota,
 * então roda DEPOIS da checagem de permissão (`onRequest`). Só guarda resposta 200 em texto; o teto de 100 URLs descarta a mais antiga.
 */
export function cacheDeRota(ttlMs) {
  const itens = new Map();   // url → { ate, tipo, corpo }
  return {
    preHandler: async (req, reply) => {
      const hit = itens.get(req.url);
      if (hit && hit.ate > Date.now()) return reply.header('Content-Type', hit.tipo).header('X-Cache', 'hit').send(hit.corpo);
    },
    onSend: async (req, reply, payload) => {
      if (reply.statusCode === 200 && typeof payload === 'string' && !reply.getHeader('X-Cache')) {
        if (itens.size >= 100) itens.delete(itens.keys().next().value);
        itens.set(req.url, { ate: Date.now() + ttlMs, tipo: String(reply.getHeader('content-type') ?? 'application/json; charset=utf-8'), corpo: payload });
      }
      return payload;
    },
  };
}
