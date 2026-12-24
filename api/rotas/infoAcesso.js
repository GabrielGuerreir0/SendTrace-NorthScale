/**
 * IA de acesso dos info produtos (migração 158) — só administrador (a configuração dela é em Suporte IA › Configurações da IA).
 *
 *   GET  /api/info-acesso/execucoes   → o que a IA decidiu em cada e-mail (enviado, simulado, escalar…), mais recentes primeiro
 *   POST /api/info-acesso/simular     → "e se este cliente escrevesse isto?": classifica e mostra a resposta. Não grava e não envia nada.
 */
import { ErroHttp } from '../comum.js';
import { query } from '../../server/db.js';
import { simular } from '../infoAcesso.js';
import { obterClienteAnthropic } from './emailIA.js';

export default async function rotasInfoAcesso(app) {
  const soAdmin = (req) => { if (!req.usuario?.admin) throw new ErroHttp(403, 'Só administradores veem a IA de acesso dos info produtos.'); };
  const tags = ['Configurações da IA'];
  const base = { onRequest: [app.exigirSessao] };
  const seg = [{ bearerAuth: [] }];

  app.get('/api/info-acesso/execucoes', {
    ...base,
    schema: { tags, summary: 'Decisões da IA de acesso dos info produtos (só admin)', security: seg,
      querystring: { type: 'object', properties: { limite: { type: 'integer', minimum: 1, maximum: 500, default: 100 }, decisao: { type: 'string', enum: ['enviado', 'simulado', 'escalar', 'sem_compra_ativa', 'falhou'] } } } },
  }, async (req) => {
    soAdmin(req);
    const { limite = 100, decisao } = req.query;
    const { rows } = await query(
      `SELECT x.id, x.email_id, x.remetente, x.produtos, x.decisao, x.confianca, x.idioma, x.motivo, x.resposta, x.message_id, x.modelo, x.versao_config, x.criado_em
         FROM email_ia.info_acesso_execucoes x ${decisao ? 'WHERE x.decisao = $2' : ''} ORDER BY x.criado_em DESC LIMIT $1`,
      decisao ? [limite, decisao] : [limite],
    ).catch(() => ({ rows: [] }));   // migração 158 ainda não rodou
    const { rows: resumo } = await query(`SELECT decisao, count(*)::int AS n FROM email_ia.info_acesso_execucoes WHERE criado_em > now() - interval '30 days' GROUP BY decisao`).catch(() => ({ rows: [] }));
    return { execucoes: rows, resumo_30_dias: Object.fromEntries(resumo.map((r) => [r.decisao, r.n])) };
  });

  app.post('/api/info-acesso/simular', {
    ...base,
    schema: { tags, summary: 'Simula a IA de acesso para um e-mail e uma mensagem; não grava nem envia (só admin)', security: seg,
      body: { type: 'object', required: ['email', 'mensagem'], properties: {
        email: { type: 'string', maxLength: 200 }, mensagem: { type: 'string', minLength: 1, maxLength: 4000 }, assunto: { type: 'string', maxLength: 300 }, nome: { type: 'string', maxLength: 120 },
      } } },
  }, async (req) => {
    soAdmin(req);
    const api = obterClienteAnthropic();
    if (!api) throw new ErroHttp(503, 'Simulação indisponível: ANTHROPIC_API_KEY não está configurada neste servidor.');
    return simular({ ...req.body, api });
  });
}
