/**
 * SPPL — Suporte Ativo: envio pela API do Postmark (decisão do Lucas, 30/11/2026). Antes saía pela caixa SMTP do suporte (Hostinger, support@), que também é o
 * atendimento: um lote grande dividia cota e reputação com o suporte. Agora sai pelo Postmark, como a régua e a pesquisa de estorno (api/pesquisaEstornoEnvio.js).
 *
 * Remetente `NorthScale Support <support@northsupplements.online>` e Reply-To na mesma caixa: a resposta do cliente continua caindo no atendimento.
 * Um destinatário por mensagem. Abertura, bounce e spam voltam pelo webhook do Postmark (tabela `postmark_eventos`), pela tag `sppl-ativo`.
 */
import { mdParaHtml, mdParaTexto } from '../../server/formatoTexto.js';

const SUPORTE = 'support@northsupplements.online';
export const REMETENTE = process.env.SPPL_ATIVO_DE || `NorthScale Support <${SUPORTE}>`;
export const TAG = 'sppl-ativo';

/** Postmark só envia se o token do servidor estiver definido (lido na hora, para o teste poder trocar). */
export const postmarkConfigurado = () => Boolean(process.env.POSTMARK_SERVER_TOKEN);

/** Corpo da chamada `POST /email` do Postmark. Um destinatário só: lista ("a@x, b@y") é recusada para nunca expor outros clientes. */
export function montarMensagem({ para, assunto, texto, lote }) {
  const destino = String(para ?? '').trim();
  if (!destino || /[,;\s]/.test(destino)) throw Object.assign(new Error('Destinatário inválido (um e-mail por mensagem).'), { definitivo: true });
  return {
    From: REMETENTE, To: destino, ReplyTo: SUPORTE, Subject: String(assunto ?? ''),
    TextBody: mdParaTexto(texto), HtmlBody: mdParaHtml(texto),
    MessageStream: 'outbound', Tag: TAG, Metadata: lote ? { lote: String(lote) } : undefined,
  };
}

/**
 * Envia pelo Postmark. Devolve `{ messageId, enviadoEm }`. Lança com:
 *  - `naoConfigurado`: sem POSTMARK_SERVER_TOKEN;
 *  - `inativo`: Postmark recusou (erro 406: destinatário com bounce ou spam anterior) — não adianta tentar de novo;
 *  - `definitivo`: erro que repetir não resolve (destinatário inválido).
 */
export async function enviarPostmark(dados, { fetchFn = fetch, token = process.env.POSTMARK_SERVER_TOKEN } = {}) {
  if (!token) throw Object.assign(new Error('Envio por Postmark não configurado neste servidor.'), { naoConfigurado: true });
  const r = await fetchFn('https://api.postmarkapp.com/email', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-Postmark-Server-Token': token },
    body: JSON.stringify(montarMensagem(dados)),
    signal: AbortSignal.timeout(30_000),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.ErrorCode) {
    const e = new Error(`Postmark ${r.status} ${d.ErrorCode ?? ''}: ${d.Message ?? ''}`.trim());
    e.codigo = d.ErrorCode;
    if (d.ErrorCode === 406) { e.inativo = true; e.message = 'Postmark recusou: destinatário inativo (bounce ou spam anterior).'; }
    throw e;
  }
  return { messageId: d.MessageID, enviadoEm: d.SubmittedAt ? new Date(d.SubmittedAt) : new Date() };
}
