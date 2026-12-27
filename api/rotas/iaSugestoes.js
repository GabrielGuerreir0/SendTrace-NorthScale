/**
 * "Resposta sugerida pela IA" no card (migração 159). Leitura para quem vê o caso; avaliar é aberto a todos os agentes (pedido do Lucas, 27/12/2026).
 * Estas rotas NUNCA enviam e-mail: a IA só grava a sugestão (n8n) e o agente decide o que fazer.
 *
 *   GET  /api/suporte-escalado/:id/sugestao-ia              → sugestão mais recente para o cliente do caso (+ minha nota, avaliações, o que o agente enviou)
 *   POST /api/suporte-escalado/sugestao-ia/:sid/avaliar     → { nota: boa|ajuste|errada, comentario? }
 *   GET  /api/suporte-escalado/sugestao-ia/prontidao?dias=  → painel "a IA já está pronta?" por caso do Manual
 */
import { ErroHttp } from '../comum.js';
import { sugestaoDoCaso, avaliar, prontidao, NOTAS } from '../iaSugestoes.js';

export default async function rotasIaSugestoes(app) {
  const tags = ['Central de E-mail IA'];
  const base = { onRequest: [app.exigirSessao] };
  const seg = [{ bearerAuth: [] }];
  const quem = (req) => req.usuario.nome || req.usuario.email || null;

  app.get('/api/suporte-escalado/sugestao-ia/prontidao', {
    ...base,
    schema: { tags, summary: 'A IA já está pronta para responder sozinha? Notas dos agentes por caso do Manual', security: seg,
      querystring: { type: 'object', properties: { dias: { type: 'integer', minimum: 1, maximum: 365, default: 30 } } } },
  }, async (req) => prontidao({ dias: req.query.dias ?? 30 }).catch(() => ({ dias: 30, geral: null, casos: [] })));   // migração 159 ainda não rodou

  app.get('/api/suporte-escalado/:id/sugestao-ia', {
    ...base,
    schema: { tags, summary: 'Resposta sugerida pela IA para o cliente deste caso', security: seg,
      params: { type: 'object', required: ['id'], properties: { id: { type: 'integer' } } } },
  }, async (req) => {
    const r = await sugestaoDoCaso(req.params.id, quem(req)).catch(() => ({ sugestao: null }));
    if (r === null) throw new ErroHttp(404, 'Caso escalado não encontrado.');
    return r;
  });

  app.post('/api/suporte-escalado/sugestao-ia/:sid/avaliar', {
    ...base,
    schema: { tags, summary: 'Avalia a sugestão da IA (boa, boa com ajuste ou errada)', security: seg,
      params: { type: 'object', required: ['sid'], properties: { sid: { type: 'integer' } } },
      body: { type: 'object', required: ['nota'], properties: { nota: { type: 'string', enum: NOTAS }, comentario: { type: 'string', maxLength: 1000 } } } },
  }, async (req) => {
    if (req.usuario.leitura) throw new ErroHttp(403, 'Esta chave é somente de leitura.');
    const r = await avaliar(req.params.sid, quem(req), req.body.nota, req.body.comentario);
    if (r.erro) throw new ErroHttp(r.status, r.erro);
    return r;
  });
}
