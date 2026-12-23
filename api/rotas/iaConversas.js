/**
 * Suporte IA › IA em conversa — só leitura; qualquer usuário com acesso a Suporte IA.
 *
 *   GET /api/ia-conversas?dias=30&estado=aguardando_ia&q=texto&limite=100  → situação da IA, contagens por estado e a lista de conversas
 *   GET /api/ia-conversas/conversa?email=cliente@exemplo.com               → os e-mails do cliente com a resposta da IA em cada um, o card e a etapa atual
 */
import { ErroHttp } from '../comum.js';
import { bancoReal, listarConversas, situacaoDaIA, conversaDoCliente, ESTADOS, ROTULOS } from '../iaConversas.js';

export default async function rotasIaConversas(app) {
  const tags = ['IA em conversa'];
  const base = { onRequest: [app.exigirSessao] };
  const seg = [{ bearerAuth: [] }];

  app.get('/api/ia-conversas', {
    ...base,
    schema: {
      tags, summary: 'Conversas em que a IA já respondeu, por estado', security: seg,
      querystring: { type: 'object', properties: {
        dias: { type: 'integer', minimum: 1, maximum: 365 },
        estado: { type: 'string', enum: ESTADOS },
        q: { type: 'string', maxLength: 120 },
        limite: { type: 'integer', minimum: 1, maximum: 500 },
      } },
    },
  }, async (req) => {
    const [situacao, lista] = await Promise.all([situacaoDaIA(bancoReal), listarConversas(bancoReal, req.query)]);
    return { situacao, rotulos: ROTULOS, ...lista };
  });

  app.get('/api/ia-conversas/conversa', {
    ...base,
    schema: { tags, summary: 'A conversa de um cliente com a IA', security: seg, querystring: { type: 'object', required: ['email'], properties: { email: { type: 'string', maxLength: 254 } } } },
  }, async (req) => {
    const c = await conversaDoCliente(bancoReal, req.query.email);
    if (!c) throw new ErroHttp(404, 'Não encontrei e-mails desse cliente.');
    return c;
  });
}
