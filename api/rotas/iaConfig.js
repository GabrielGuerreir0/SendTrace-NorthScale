/**
 * Configurações da IA (migração 157) — só administrador.
 *
 *   GET    /api/ia-config                        → as IAs (modelo, tokens, ligada, versão, se há rascunho) + modelos sugeridos
 *   GET    /api/ia-config/:chave                 → uma IA: versão publicada + rascunho (se houver)
 *   PUT    /api/ia-config/:chave/rascunho        → salva o rascunho (nada muda no ar)
 *   DELETE /api/ia-config/:chave/rascunho        → descarta o rascunho
 *   POST   /api/ia-config/:chave/publicar        → publica o rascunho (sobe a versão; entra no histórico)
 *   GET    /api/ia-config/:chave/historico       → versões publicadas
 *   POST   /api/ia-config/:chave/restaurar       → copia uma versão antiga para o rascunho (não publica)
 *   POST   /api/ia-config/:chave/testar          → roda o Claude com a configuração e a mensagem digitada (não envia e-mail a ninguém)
 *   POST   /api/ia-config/previa                 → prompt montado, caracteres e tokens aproximados
 */
import { ErroHttp } from '../comum.js';
import { bancoReal, listar, detalhe, salvarRascunho, descartarRascunho, publicar, historico, restaurar, testar, previa } from '../iaConfig.js';
import { limparCacheIA } from '../iaConfigLeitura.js';
import { obterClienteAnthropic } from './emailIA.js';

export default async function rotasIaConfig(app) {
  const soAdmin = (req) => { if (!req.usuario?.admin) throw new ErroHttp(403, 'Só administradores mexem na configuração da IA.'); };
  const quem = (req) => String(req.usuario?.nome || req.usuario?.email || 'administrador').slice(0, 120);
  const chaveSchema = { type: 'object', required: ['chave'], properties: { chave: { type: 'string', pattern: '^[a-z][a-z0-9_]{2,40}$' } } };
  const tags = ['Configurações da IA'];
  const base = { onRequest: [app.exigirSessao] };
  const seg = [{ bearerAuth: [] }];

  app.get('/api/ia-config', { ...base, schema: { tags, summary: 'Lista as IAs e suas configurações (só admin)', security: seg } },
    async (req) => { soAdmin(req); return listar(bancoReal); });

  app.post('/api/ia-config/previa', { ...base, schema: { tags, summary: 'Prompt montado a partir das etapas (só admin)', security: seg, body: { type: 'object' } } },
    async (req) => { soAdmin(req); return previa(req.body); });

  app.get('/api/ia-config/:chave', { ...base, schema: { tags, summary: 'Uma IA: publicada e rascunho (só admin)', security: seg, params: chaveSchema } },
    async (req) => { soAdmin(req); return detalhe(bancoReal, req.params.chave); });

  app.put('/api/ia-config/:chave/rascunho', { ...base, bodyLimit: 2 * 1024 * 1024, schema: { tags, summary: 'Salva o rascunho (só admin)', security: seg, params: chaveSchema, body: { type: 'object' } } },
    async (req) => { soAdmin(req); return salvarRascunho(bancoReal, req.params.chave, req.body, quem(req)); });

  app.delete('/api/ia-config/:chave/rascunho', { ...base, schema: { tags, summary: 'Descarta o rascunho (só admin)', security: seg, params: chaveSchema } },
    async (req) => { soAdmin(req); return descartarRascunho(bancoReal, req.params.chave); });

  app.post('/api/ia-config/:chave/publicar', { ...base, schema: { tags, summary: 'Publica o rascunho (só admin)', security: seg, params: chaveSchema, body: { type: 'object', properties: { motivo: { type: 'string', maxLength: 300 } } } } },
    async (req) => {
      soAdmin(req);
      const r = await publicar(bancoReal, req.params.chave, req.body?.motivo, quem(req));
      limparCacheIA(req.params.chave);
      req.log.info({ ia: req.params.chave, versao: r.versao, por: quem(req) }, 'configuração da IA publicada');
      return r;
    });

  app.get('/api/ia-config/:chave/historico', { ...base, schema: { tags, summary: 'Versões publicadas (só admin)', security: seg, params: chaveSchema } },
    async (req) => { soAdmin(req); return historico(bancoReal, req.params.chave); });

  app.post('/api/ia-config/:chave/restaurar', { ...base, schema: { tags, summary: 'Copia uma versão antiga para o rascunho (só admin)', security: seg, params: chaveSchema, body: { type: 'object', required: ['versao'], properties: { versao: { type: 'integer', minimum: 1 } } } } },
    async (req) => { soAdmin(req); return restaurar(bancoReal, req.params.chave, req.body.versao, quem(req)); });

  app.post('/api/ia-config/:chave/testar', { ...base, bodyLimit: 64 * 1024, schema: { tags, summary: 'Testa a configuração com uma mensagem (só admin; não envia e-mail)', security: seg, params: chaveSchema, body: { type: 'object', required: ['mensagem'], properties: { mensagem: { type: 'string', maxLength: 8000 }, usar: { type: 'string', enum: ['rascunho', 'publicado'] } } } } },
    async (req) => { soAdmin(req); return testar(bancoReal, req.params.chave, { mensagem: req.body.mensagem, usar: req.body.usar, cliente: obterClienteAnthropic() }); });
}
