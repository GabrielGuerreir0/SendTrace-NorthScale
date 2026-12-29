/**
 * Pós-venda dos info produtos (migração 156) — funções puras (sem banco, sem rede): preenche as variáveis, monta o e-mail (HTML + texto) e confere
 * o que o painel grava numa etapa. Testado em modelo.test.js.
 *
 * Formato do corpo de uma etapa: parágrafos separados por linha em branco; uma linha só com `[[Texto do botão|https://…]]` vira botão.
 * Variáveis ({{nome}}): as de VARIAVEIS. Variável desconhecida é recusada ao salvar (evita "{{acess_url}}" chegar ao cliente).
 */
export const VARIAVEIS = {
  first_name: 'primeiro nome do cliente (vazio se não houver)',
  product: 'nome do produto (MindRenew, NewLung)',
  access_url: 'link de acesso do produto',
  amount: 'valor da cobrança (ex.: $44.00)',
  email: 'e-mail do cliente',
  guarantee_days: 'dias de garantia (60)',
  support_email: 'e-mail de suporte do info produto',
};
export const GATILHOS = { compra: 'Depois de uma compra paga', pagamento_recusado: 'Depois de um pagamento recusado' };

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const RE_VAR = /\{\{\s*([a-z_]+)\s*\}\}/g;
const RE_BOTAO = /^\[\[([^\]|]{1,80})\|([^\]]{1,500})\]\]$/;

export const primeiroNome = (nome) => {
  const p = String(nome ?? '').trim().split(/\s+/)[0] || '';
  return /^[\p{L}'-]{2,30}$/u.test(p) ? p.charAt(0).toUpperCase() + p.slice(1).toLowerCase() : '';
};

export const formatarValor = (cents, moeda = 'usd') => {
  try { return new Intl.NumberFormat('en-US', { style: 'currency', currency: String(moeda || 'usd').toUpperCase() }).format((Number(cents) || 0) / 100); }
  catch { return `${((Number(cents) || 0) / 100).toFixed(2)}`; }
};

export function preencher(texto, vars) {
  return String(texto ?? '').replace(RE_VAR, (_, k) => (vars[k] === undefined || vars[k] === null ? '' : String(vars[k])));
}

/** Variáveis desconhecidas usadas num texto (para recusar ao salvar). */
export const variaveisDesconhecidas = (texto) => [...new Set([...String(texto ?? '').matchAll(RE_VAR)].map((m) => m[1]).filter((k) => !(k in VARIAVEIS)))];

/**
 * Link de acesso com a origem (?src=) para o painel Pulso saber qual mensagem trouxe a pessoa ao app: e0, e1… = etapa do pós-venda,
 * p1… = e-mail de pagamento recusado, ia = resposta do suporte. Só mexe em link https; o resto volta como veio.
 */
export function comOrigem(url, src) {
  const u = String(url ?? '');
  if (!/^https:\/\//i.test(u) || !/^[a-z0-9_-]{1,24}$/.test(String(src ?? ''))) return u;
  try { const x = new URL(u); x.searchParams.set('src', src); return x.toString(); } catch { return u; }
}

/** Origem de uma etapa: e<ordem> (compra) ou p<ordem> (pagamento recusado). */
export const origemDaEtapa = (etapa) => `${etapa?.gatilho === 'pagamento_recusado' ? 'p' : 'e'}${Number.isInteger(Number(etapa?.ordem)) ? Number(etapa.ordem) : 0}`;

/** Variáveis de uma venda. `venda`: linha de info_vendas; `produto`: linha de info_produtos. */
export const variaveisDaVenda = (venda, produto) => ({
  first_name: primeiroNome(venda.nome),
  product: produto.nome,
  access_url: produto.acesso_url,
  amount: formatarValor(venda.valor_cents, venda.moeda),
  email: venda.email,
  guarantee_days: produto.garantia_dias,
  support_email: produto.email_remetente,
});

/** Saudação sem nome ("Hi {{first_name}}," → "Hi,") quando o cliente não tem primeiro nome utilizável. */
const arrumaSaudacao = (t) => t.replace(/^(Hi|Hello|Dear)\s*,/gm, '$1,').replace(/^(Hi|Hello|Dear) {2,}/gm, '$1 ').replace(/ +,/g, ',');

/**
 * Devolve { assunto, html, texto }. `etapa`: linha de info_etapas; `descadastro`: URL ('' se não houver).
 * O destino de um botão só vira link se começar com https://.
 */
export function montarEmail({ etapa, venda, produto, descadastro = '' }) {
  const vars = { ...variaveisDaVenda(venda, produto), access_url: comOrigem(produto.acesso_url, origemDaEtapa(etapa)) };
  const assunto = arrumaSaudacao(preencher(etapa.assunto, vars)).replace(/\s+/g, ' ').trim();
  const corpo = arrumaSaudacao(preencher(etapa.corpo_texto, vars)).replace(/\r/g, '').trim();
  const blocos = corpo.split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);

  const html = [];
  const texto = [];
  for (const b of blocos) {
    const m = b.match(RE_BOTAO);
    if (m && /^https:\/\//i.test(m[2].trim())) {
      const href = m[2].trim();
      html.push('<table role="presentation" cellpadding="0" cellspacing="0" style="margin:6px 0 18px"><tr><td style="border-radius:8px;background:#2f4fd8">'
        + `<a href="${esc(href)}" style="display:inline-block;padding:13px 26px;color:#ffffff;text-decoration:none;font-weight:700;font-size:16px">${esc(m[1].trim())}</a></td></tr></table>`);
      texto.push(`${m[1].trim()}: ${href}`);
    } else {
      html.push(`<p style="margin:0 0 14px">${esc(b).replace(/\n/g, '<br>')}</p>`);
      texto.push(b);
    }
  }
  const rodape = `You are receiving this email because you purchased ${produto.nome}.`;
  const htmlFinal = `<div style="display:none;max-height:0;overflow:hidden">${esc(assunto)}</div>`
    + '<div style="background:#eef0f4;padding:24px 12px"><div style="max-width:560px;margin:0 auto;font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',Roboto,Arial,sans-serif;font-size:16px;line-height:1.55;color:#1f2430">'
    + `<div style="background:#ffffff;border-radius:10px;padding:30px 26px">${html.join('')}</div>`
    + '<div style="padding:18px 24px;text-align:center;font-size:12px;color:#9aa0ab;line-height:1.6">'
    + `<p style="margin:0">${esc(rodape)}</p><p style="margin:6px 0 0">${esc(produto.email_remetente)}</p>`
    + (descadastro ? `<p style="margin:10px 0 0">Don't want these emails? <a href="${esc(descadastro)}" style="color:#9aa0ab;text-decoration:underline">Unsubscribe</a>.</p>` : '')
    + '</div></div></div>';
  const textoFinal = `${texto.join('\n\n')}\n\n--\n${rodape}\n${produto.email_remetente}${descadastro ? `\nUnsubscribe: ${descadastro}` : ''}\n`;
  return { assunto, html: htmlFinal, texto: textoFinal };
}

/** Confere o que o painel manda ao salvar uma etapa. Devolve `{ etapa }` limpa ou `{ erro }`. */
export function validarEtapa(b, slugsValidos = []) {
  if (!b || typeof b !== 'object') return { erro: 'Corpo inválido.' };
  const txt = (v, min, max) => { const s = String(v ?? '').replace(/\r/g, '').trim(); return s.length >= min && s.length <= max ? s : null; };
  if (!(b.gatilho in GATILHOS)) return { erro: 'Escolha o gatilho da etapa.' };
  const nome = txt(b.nome, 2, 120); if (!nome) return { erro: 'Dê um nome à etapa (2 a 120 caracteres).' };
  const assunto = txt(b.assunto, 2, 200); if (!assunto) return { erro: 'O assunto precisa ter de 2 a 200 caracteres.' };
  const corpo = txt(b.corpo_texto, 10, 8000); if (!corpo) return { erro: 'O texto precisa ter de 10 a 8.000 caracteres.' };
  const espera = Number(b.espera_h);
  if (!Number.isFinite(espera) || espera < 0 || espera > 24 * 90) return { erro: 'A espera precisa estar entre 0 e 2.160 horas (90 dias).' };
  const ordem = b.ordem === undefined || b.ordem === null || b.ordem === '' ? 0 : Number(b.ordem);
  if (!Number.isInteger(ordem) || ordem < 0 || ordem > 99) return { erro: 'A ordem precisa ser um número de 0 a 99.' };
  const slug = b.produto_slug ? String(b.produto_slug) : null;
  if (slug && !slugsValidos.includes(slug)) return { erro: 'Produto desconhecido.' };
  const desc = [...new Set([...variaveisDesconhecidas(assunto), ...variaveisDesconhecidas(corpo)])];
  if (desc.length) return { erro: `Variável desconhecida: ${desc.map((d) => `{{${d}}}`).join(', ')}. Use só: ${Object.keys(VARIAVEIS).map((k) => `{{${k}}}`).join(', ')}.` };
  const id = b.id === undefined || b.id === null || b.id === '' ? null : Number(b.id);
  if (id !== null && (!Number.isInteger(id) || id <= 0)) return { erro: 'Etapa inválida.' };
  return { etapa: { id, gatilho: b.gatilho, nome, assunto, corpo_texto: corpo, espera_h: espera, ordem, produto_slug: slug, ativo: b.ativo === true } };
}
