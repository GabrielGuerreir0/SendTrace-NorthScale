/**
 * Resposta ao cliente pelo SendTrace, com a identidade da caixa de suporte (support@) — PDF da Késsia de 07/10/2026, item 2.
 *
 * O envio é pela SMTP da Hostinger (decisão do Lucas, 07/10), com o MESMO login da caixa que o painel já lê por IMAP (a Hostinger não separa
 * credencial de envio e de leitura). A mensagem sai com `Message-ID` próprio e `In-Reply-To`/`References` do último e-mail do cliente (o e-mail cai
 * na mesma conversa na caixa do cliente) e uma cópia é gravada na pasta Enviados por IMAP (`APPEND`) — assim o webmail continua mostrando tudo e o
 * leitor de Enviados (cron de 5 em 5 min, `respostas_agente`) acha a mensagem, mas ela já é registrada aqui, na hora, para o ciclo agente ↔ lead andar.
 *
 * Variáveis (todas opcionais; sem login o painel responde 503 e o resto segue igual):
 *   SUPORTE_SMTP_USUARIO / SUPORTE_SMTP_SENHA   (padrão: IMAP_USUARIO/IMAP_SENHA, depois SMTP_USUARIO/SMTP_SENHA)
 *   SUPORTE_SMTP_HOST (smtp.hostinger.com) · SUPORTE_SMTP_PORT (465) · SUPORTE_SMTP_DE (padrão: "NorthScale Support <usuario>")
 *   SUPORTE_PASTA_ENVIADOS (INBOX.Sent) · IMAP_HOST / IMAP_PORT
 */
import { randomUUID } from 'node:crypto';
import nodemailer from 'nodemailer';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { ImapFlow } from 'imapflow';
import { mdParaHtml, mdParaTexto } from './formatoTexto.js';

const env = process.env;
const USUARIO = env.SUPORTE_SMTP_USUARIO || env.IMAP_USUARIO || env.SMTP_USUARIO;
const SENHA = env.SUPORTE_SMTP_SENHA || env.IMAP_SENHA || env.SMTP_SENHA;
const HOST = env.SUPORTE_SMTP_HOST || 'smtp.hostinger.com';
const PORTA = Number(env.SUPORTE_SMTP_PORT) || 465;
const DE = env.SUPORTE_SMTP_DE || (USUARIO && USUARIO.includes('@') ? `NorthScale Support <${USUARIO}>` : null);
const PASTA_ENVIADOS = env.SUPORTE_PASTA_ENVIADOS || 'INBOX.Sent';

/**
 * Identidades de envio. `padrao` = support@northsupplements.online (produtos físicos). `info` = support@mydigitalaccess.site, a caixa dos info produtos
 * (MindRenew, NewLung — 15/12/2026): resposta de agente a ticket de info produto NUNCA sai pela caixa padrão.
 *   INFO_SUPORTE_USUARIO / INFO_SUPORTE_SENHA (login da caixa na Hostinger) · INFO_SUPORTE_DE (padrão: "Customer Support <usuario>")
 */
const IDENTIDADES = {
  padrao: { usuario: USUARIO, senha: SENHA, de: DE },
  info: { usuario: env.INFO_SUPORTE_USUARIO, senha: env.INFO_SUPORTE_SENHA, de: env.INFO_SUPORTE_DE || (env.INFO_SUPORTE_USUARIO ? `Customer Support <${env.INFO_SUPORTE_USUARIO}>` : null) },
};
const identidadeConfigurada = (i) => Boolean(i.usuario && i.senha && i.de);
export const respostaConfigurada = identidadeConfigurada(IDENTIDADES.padrao);
export const infoRespostaConfigurada = identidadeConfigurada(IDENTIDADES.info);
/** Domínio do Message-ID (o mesmo do remetente), para a rota definir o id antes do envio. */
export const dominioDeEnvio = () => (DE?.match(/@([^>\s]+)/)?.[1] ?? 'localhost').replace(/>$/, '');

const transportes = {};
function obterTransporte(ident = 'padrao') {
  if (transportes[ident]) return transportes[ident];
  const i = IDENTIDADES[ident];
  transportes[ident] = nodemailer.createTransport({
    host: HOST, port: PORTA, secure: PORTA === 465, auth: { user: i.usuario, pass: i.senha }, pool: true, maxConnections: 2,
    connectionTimeout: 12000, greetingTimeout: 8000, socketTimeout: 30000,
  });
  return transportes[ident];
}

/** Copia a mensagem enviada para a pasta Enviados (o SMTP não faz isso sozinho). Falha aqui não desfaz o envio. */
async function copiarParaEnviados(raw, ident = 'padrao') {
  const i = IDENTIDADES[ident];
  const client = new ImapFlow({
    host: env.IMAP_HOST || 'imap.hostinger.com', port: Number(env.IMAP_PORT) || 993, secure: true,
    auth: { user: i.usuario, pass: i.senha }, logger: false,
  });
  await client.connect();
  try {
    await client.append(PASTA_ENVIADOS, raw, ['\\Seen']);
  } finally {
    await client.logout().catch(() => {});
  }
}

/** Envia a resposta. Devolve `{ messageId, enviadoEm, copiadoParaEnviados }`; lança se o SMTP recusar. */
export async function enviarRespostaSuporte({ para, assunto, texto, inReplyTo, references, messageId: idDefinido, anexos = [], copiarEnviados = true, identidade = 'padrao' }) {
  const ident = IDENTIDADES[identidade] ? identidade : 'padrao';
  const { usuario: USUARIO_ENVIO, de: DE_ENVIO } = IDENTIDADES[ident];
  if (!identidadeConfigurada(IDENTIDADES[ident])) throw Object.assign(new Error(ident === 'info' ? 'Envio pela caixa dos info produtos não configurado neste servidor (falta INFO_SUPORTE_USUARIO/INFO_SUPORTE_SENHA).' : 'Envio de resposta não configurado neste servidor.'), { naoConfigurado: true });
  const dominio = (DE_ENVIO.match(/@([^>\s]+)/)?.[1] ?? 'localhost').replace(/>$/, '');
  const messageId = idDefinido || `<${randomUUID()}@${dominio}>`;
  const enviadoEm = new Date();
  const opcoes = {
    // 4º momento, item 1: o texto do agente tem marcação leve (**negrito**, _itálico_, listas, [link](url)) → HTML + versão em texto puro.
    from: DE_ENVIO, to: para, subject: assunto, text: mdParaTexto(texto), html: mdParaHtml(texto), messageId, date: enviadoEm,
    ...(anexos.length ? { attachments: anexos.map((a) => ({ filename: a.nome, contentType: a.mime_type, content: a.conteudo })) } : {}),
    ...(inReplyTo ? { inReplyTo, references: references || inReplyTo } : {}),
  };
  const raw = await new MailComposer(opcoes).compile().build();
  await obterTransporte(ident).sendMail({ envelope: { from: USUARIO_ENVIO, to: [para] }, raw });
  let copiado = true;
  // copiarEnviados=false (Suporte Ativo do SPPL): a cópia em Enviados faria o leitor de Enviados registrar a mensagem como resposta de agente e mover cards do Escalado
  if (copiarEnviados) { try { await copiarParaEnviados(raw, ident); } catch { copiado = false; } } else copiado = false;
  return { messageId, enviadoEm, copiadoParaEnviados: copiado };
}
