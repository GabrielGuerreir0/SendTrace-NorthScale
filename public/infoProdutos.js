/**
 * Aba "Info produtos" (migrações 155/156) — MindRenew e NewLung.
 *
 * Mostra as chaves (leitura do Stripe e envio do pós-venda), o que está na fila antes de ligar, as etapas do pós-venda (editáveis por administrador:
 * texto, espera, ativa/desativada, nova etapa e e-mail de teste) e as últimas vendas lidas do Stripe.
 * Todo texto vindo da API entra por `textContent` (nunca innerHTML).
 */
import { $, api, usuarioAtual } from './emailComum.js';
import { dataHora, n } from './format.js';

const ehAdmin = () => Boolean(usuarioAtual()?.admin);
const el = (tag, classe, texto) => {
  const e = document.createElement(tag);
  if (classe) e.className = classe;
  if (texto !== undefined && texto !== null) e.textContent = texto;
  return e;
};
const usd = (cents) => `US$ ${(Number(cents || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const ROTULO_STATUS_VENDA = { pago: 'Pago', falhou: 'Recusado', reembolsado: 'Reembolsado', reembolso_parcial: 'Reembolso parcial', disputa: 'Disputa' };
const ROTULO_STATUS_ENVIO = { fila: 'Na fila', enviando: 'Enviando', enviado: 'Enviado', ignorado: 'Não enviado', falha_envio: 'Falha', inativo_postmark: 'Inativo no Postmark' };
const ROTULO_TIPO = { avulsa: 'Compra', assinatura: 'Assinatura', renovacao: 'Renovação' };

let resumo = null;
let etapasDados = null;
let vendasLista = [];
let filtroProduto = '';

function aviso(texto, tom = 'aviso') {
  const p = $('ip-msg');
  if (!p) return;
  p.hidden = !texto;
  p.textContent = texto || '';
  p.dataset.tom = tom;
}

const botao = (rotulo, classe, onClick) => { const b = el('button', `btn ${classe || ''}`.trim(), rotulo); b.type = 'button'; b.addEventListener('click', onClick); return b; };

async function postar(rota, corpo) {
  const r = await api(rota, { metodo: 'POST', corpo });
  if (!r.ok) throw new Error(r.dados?.erro || r.dados?.message || `Erro ${r.status}`);
  return r.dados;
}

/* ── cartão: chaves e fila ── */
function cartaoChaves() {
  const cfg = resumo.config || {};
  const sec = el('section', 'cartao');
  const cab = el('header', 'cartao-cabeca');
  const tit = el('div');
  tit.append(el('h2', null, 'Chaves'), el('p', 'cartao-sub', 'Nada sai para cliente sem você ligar. O envio só vale para vendas pagas depois de ligar — o passado não recebe nada.'));
  cab.append(tit);
  sec.append(cab);
  const grade = el('div');
  grade.style.cssText = 'display:grid;gap:12px;padding:4px 16px 16px';

  const linha = (titulo, ligado, detalhe, acaoRotulo, acao) => {
    const l = el('div');
    l.style.cssText = 'display:flex;gap:12px;align-items:center;justify-content:space-between;flex-wrap:wrap';
    const t = el('div');
    const nome = el('strong', null, `${titulo}: ${ligado ? 'LIGADO' : 'desligado'}`);
    t.append(nome, el('p', 'cartao-sub', detalhe));
    l.append(t);
    if (ehAdmin()) l.append(botao(acaoRotulo, ligado ? 'btn-fantasma' : 'btn-forte', acao));
    return l;
  };
  const stripeLigado = cfg.info_stripe_ativo === 'true';
  const envioLigado = cfg.info_envio_ativo === 'true';
  grade.append(
    linha('Leitura do Stripe', stripeLigado,
      resumo.stripe_configurado ? 'Lê as cobranças do Stripe a cada 5 minutos e grava as vendas aqui. Não envia e-mail.' : '⚠ O servidor está sem STRIPE_API_KEY: ligar não faz nada até a chave entrar no .env.',
      stripeLigado ? 'Desligar' : 'Ligar leitura', () => mudar({ stripe_ativo: !stripeLigado })),
    linha('Envio do pós-venda', envioLigado,
      `${envioLigado && cfg.info_envio_desde ? `Vale para vendas pagas desde ${dataHora(cfg.info_envio_desde)}. ` : ''}${resumo.postmark_configurado ? '' : '⚠ O servidor está sem POSTMARK_SERVER_TOKEN. '}Só as etapas ATIVAS saem.`,
      envioLigado ? 'Desligar' : 'Ligar envio', () => confirmarLigarEnvio(envioLigado)),
  );
  sec.append(grade);

  // o que está agendado (rule: listar o que está pendente antes de ligar qualquer envio)
  const fila = resumo.fila || [];
  const bloco = el('div');
  bloco.style.cssText = 'padding:0 16px 16px';
  bloco.append(el('p', 'cartao-sub', fila.length
    ? `Na fila agora: ${fila.map((f) => `${f.nome} — ${n(f.n)}${f.ativo ? '' : ' (etapa desativada, não sai)'}`).join(' · ')}.`
    : 'Nada agendado na fila neste momento.'));
  sec.append(bloco);
  return sec;
}

async function mudar(corpo) {
  try { await postar('/api/info-produtos/config', corpo); await carregar(); aviso('Configuração salva.', 'ok'); }
  catch (e) { aviso(e.message, 'erro'); }
}

function confirmarLigarEnvio(jaLigado) {
  if (jaLigado) return mudar({ envio_ativo: false });
  const ativas = (etapasDados?.etapas || []).filter((e) => e.ativo);
  if (!ativas.length) { aviso('Ative pelo menos uma etapa antes de ligar o envio.', 'erro'); return; }
  const ok = window.confirm(`Ligar o envio do pós-venda?\n\nEtapas ativas: ${ativas.map((e) => e.nome).join('; ')}.\n\nVale só para vendas pagas a partir de agora. O passado não recebe nada. Os textos já foram aprovados pelo CS?`);
  if (ok) mudar({ envio_ativo: true });
}

/* ── cartão: resumo por produto ── */
function cartaoProdutos() {
  const sec = el('section', 'cartao');
  const cab = el('header', 'cartao-cabeca');
  const tit = el('div');
  tit.append(el('h2', null, 'Produtos'), el('p', 'cartao-sub', 'Garantia de 60 dias · e-mails em inglês · remetente único.'));
  cab.append(tit);
  sec.append(cab);
  const tabela = el('table', 'sup-tabela');
  const cabT = tabela.createTHead().insertRow();
  for (const t of ['Produto', 'Link de acesso', 'Remetente', 'Pagas (7 dias)', 'Pagas (total)', 'Recusadas', 'Reembolsos', 'Disputas', 'Receita lida', 'Última venda']) cabT.append(el('th', null, t));
  const corpo = tabela.createTBody();
  const porSlug = new Map((resumo.vendas || []).map((v) => [v.produto_slug, v]));
  for (const p of resumo.produtos || []) {
    const v = porSlug.get(p.slug) || {};
    const tr = corpo.insertRow();
    const a = el('a', null, p.acesso_url); a.href = p.acesso_url; a.target = '_blank'; a.rel = 'noopener';
    tr.insertCell().textContent = p.nome;
    tr.insertCell().append(a);
    tr.insertCell().textContent = p.email_remetente;
    for (const x of [n(v.pagas_7d), n(v.pagas), n(v.falhas), n(v.reembolsos), n(v.disputas), usd(v.pago_cents)]) tr.insertCell().textContent = x;
    tr.insertCell().textContent = v.ultima ? dataHora(v.ultima) : '—';
  }
  const wrap = el('div'); wrap.style.cssText = 'overflow:auto;padding:0 16px 8px'; wrap.append(tabela);
  sec.append(wrap);
  if (resumo.vendas_sem_produto) sec.append(el('p', 'cartao-sub', `⚠ ${n(resumo.vendas_sem_produto)} venda(s) lida(s) do Stripe sem produto reconhecido — veja em "Vendas" (filtro "Sem produto").`));
  if ((resumo.envios || []).length) sec.append(el('p', 'cartao-sub', `E-mails do pós-venda: ${resumo.envios.map((e) => `${ROTULO_STATUS_ENVIO[e.status] || e.status} ${n(e.n)}`).join(' · ')}.`));
  return sec;
}

/* ── cartão: etapas ── */
function cartaoEtapas() {
  const sec = el('section', 'cartao');
  const cab = el('header', 'cartao-cabeca');
  const tit = el('div');
  tit.append(el('h2', null, 'Etapas do pós-venda'), el('p', 'cartao-sub', 'Os textos iniciais são RASCUNHO em inglês, todos desativados: a copy é do CS (Késsia/Rodrigo). Ative só depois do aval.'));
  cab.append(tit);
  if (ehAdmin()) cab.append(botao('+ Nova etapa', 'btn-forte', () => abrirEtapa(null)));
  sec.append(cab);
  const tabela = el('table', 'sup-tabela');
  const cabT = tabela.createTHead().insertRow();
  for (const t of ['Etapa', 'Quando', 'Produto', 'Situação', 'Enviados', 'Na fila', 'Não enviados', '']) cabT.append(el('th', null, t));
  const corpo = tabela.createTBody();
  const nomesProduto = Object.fromEntries((resumo.produtos || []).map((p) => [p.slug, p.nome]));
  for (const e of etapasDados.etapas) {
    const tr = corpo.insertRow();
    const espera = Number(e.espera_h);
    const quando = `${etapasDados.gatilhos[e.gatilho] || e.gatilho} · ${espera === 0 ? 'na hora' : espera % 24 === 0 ? `${espera / 24} dia(s) depois` : `${espera} h depois`}`;
    tr.insertCell().textContent = e.nome;
    tr.insertCell().textContent = quando;
    tr.insertCell().textContent = e.produto_slug ? nomesProduto[e.produto_slug] || e.produto_slug : 'Todos';
    const sit = tr.insertCell(); sit.textContent = e.ativo ? '✅ Ativa' : '⏸ Desativada (rascunho)';
    for (const x of [n(e.enviados), n(e.na_fila), n(e.ignorados)]) tr.insertCell().textContent = x;
    const acoes = tr.insertCell();
    acoes.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap';
    acoes.append(botao(ehAdmin() ? 'Editar' : 'Ver', 'btn-fantasma', () => abrirEtapa(e)));
  }
  const wrap = el('div'); wrap.style.cssText = 'overflow:auto;padding:0 16px 8px'; wrap.append(tabela);
  sec.append(wrap);
  return sec;
}

function abrirEtapa(e) {
  const admin = ehAdmin();
  const dlg = el('dialog', 'janela');
  const caixa = el('div');
  caixa.style.cssText = 'padding:18px;width:min(720px,92vw);display:grid;gap:10px';
  caixa.append(el('h3', null, e ? `Etapa: ${e.nome}` : 'Nova etapa'));
  const campo = (rotulo, ctrl) => { const l = el('label'); l.style.cssText = 'display:grid;gap:4px;font-size:13px'; l.append(el('span', null, rotulo), ctrl); return l; };
  const nome = el('input'); nome.value = e?.nome ?? ''; nome.maxLength = 120;
  const gatilho = el('select');
  for (const [v, r] of Object.entries(etapasDados.gatilhos)) { const o = el('option', null, r); o.value = v; gatilho.append(o); }
  gatilho.value = e?.gatilho ?? 'compra';
  const espera = el('input'); espera.type = 'number'; espera.min = '0'; espera.max = '2160'; espera.step = '1'; espera.value = String(e ? Number(e.espera_h) : 24);
  const produto = el('select');
  const todos = el('option', null, 'Todos os info produtos'); todos.value = ''; produto.append(todos);
  for (const p of resumo.produtos || []) { const o = el('option', null, p.nome); o.value = p.slug; produto.append(o); }
  produto.value = e?.produto_slug ?? '';
  const ordem = el('input'); ordem.type = 'number'; ordem.min = '0'; ordem.max = '99'; ordem.value = String(e?.ordem ?? 0);
  const assunto = el('input'); assunto.value = e?.assunto ?? ''; assunto.maxLength = 200;
  const corpoTxt = el('textarea'); corpoTxt.rows = 14; corpoTxt.value = e?.corpo_texto ?? '';
  corpoTxt.style.cssText = 'font-family:inherit;font-size:14px;width:100%;box-sizing:border-box';
  const ativo = el('input'); ativo.type = 'checkbox'; ativo.checked = Boolean(e?.ativo);
  const ativoL = el('label'); ativoL.append(ativo, document.createTextNode(' Etapa ativa (só sai se o envio estiver ligado)'));
  const linhaA = el('div'); linhaA.style.cssText = 'display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px';
  linhaA.append(campo('Quando dispara', gatilho), campo('Espera (horas)', espera), campo('Produto', produto), campo('Ordem', ordem));
  for (const c of [nome, assunto, corpoTxt, gatilho, espera, produto, ordem, ativo]) c.disabled = !admin;
  const dica = el('p', 'cartao-sub', `Variáveis: ${Object.keys(etapasDados.variaveis).map((k) => `{{${k}}}`).join(' ')} · Uma linha só com [[Texto do botão|{{access_url}}]] vira botão.`);
  const msg = el('p', 'janela-msg'); msg.hidden = true;
  const acoes = el('div'); acoes.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap';
  const mostrarErro = (t, tom = 'erro') => { msg.hidden = !t; msg.textContent = t || ''; msg.dataset.tom = tom; };

  if (admin) {
    const salvar = botao('Salvar', 'btn-forte', async () => {
      try {
        await postar('/api/info-produtos/etapas', { id: e?.id ?? null, nome: nome.value, gatilho: gatilho.value, espera_h: Number(espera.value), produto_slug: produto.value || null,
          ordem: Number(ordem.value), assunto: assunto.value, corpo_texto: corpoTxt.value, ativo: ativo.checked });
        dlg.close(); await carregar(); aviso('Etapa salva.', 'ok');
      } catch (err) { mostrarErro(err.message); }
    });
    if (e) {
      const para = el('input'); para.type = 'email'; para.placeholder = 'e-mail para o teste'; para.value = usuarioAtual()?.email ?? '';
      const teste = botao('Enviar teste', 'btn-fantasma', async () => {
        teste.disabled = true;
        try { const r = await postar('/api/info-produtos/teste', { etapa_id: e.id, para: para.value, produto_slug: produto.value || null }); mostrarErro(`Teste enviado para ${r.para} (de ${r.de}). Salve antes se mudou o texto: o teste usa o texto salvo.`, 'ok'); }
        catch (err) { mostrarErro(err.message); }
        teste.disabled = false;
      });
      acoes.append(para, teste);
    }
    acoes.append(salvar);
  }
  acoes.append(botao('Fechar', 'btn-fantasma', () => dlg.close()));
  caixa.append(campo('Nome interno (o cliente não vê)', nome), linhaA, campo('Assunto', assunto), campo('Texto do e-mail', corpoTxt), dica, ativoL, msg, acoes);
  dlg.append(caixa);
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
}

/* ── cartão: vendas ── */
function cartaoVendas() {
  const sec = el('section', 'cartao');
  const cab = el('header', 'cartao-cabeca');
  const tit = el('div');
  tit.append(el('h2', null, 'Vendas'), el('p', 'cartao-sub', 'Últimas cobranças lidas do Stripe (até 100).'));
  const sel = el('select');
  for (const [v, r] of [['', 'Todos'], ...(resumo.produtos || []).map((p) => [p.slug, p.nome]), ['sem_produto', 'Sem produto']]) { const o = el('option', null, r); o.value = v; sel.append(o); }
  sel.value = filtroProduto;
  sel.addEventListener('change', async () => { filtroProduto = sel.value; await carregarVendas(); montar(); });
  cab.append(tit, sel);
  sec.append(cab);
  const tabela = el('table', 'sup-tabela');
  const cabT = tabela.createTHead().insertRow();
  for (const t of ['Quando', 'Cliente', 'Produto', 'Tipo', 'Valor', 'Situação', 'E-mails enviados']) cabT.append(el('th', null, t));
  const corpo = tabela.createTBody();
  if (!vendasLista.length) {
    const td = corpo.insertRow().insertCell(); td.colSpan = 7; td.className = 'vazio-suave'; td.textContent = 'Nenhuma venda lida ainda. Ligue a leitura do Stripe acima.';
  }
  for (const v of vendasLista) {
    const tr = corpo.insertRow();
    tr.insertCell().textContent = dataHora(v.pago_em);
    tr.insertCell().textContent = `${v.nome ? v.nome + ' · ' : ''}${v.email}`;
    tr.insertCell().textContent = v.produto || '⚠ sem produto';
    tr.insertCell().textContent = ROTULO_TIPO[v.tipo] || v.tipo;
    tr.insertCell().textContent = usd(v.valor_cents);
    const st = tr.insertCell(); st.textContent = ROTULO_STATUS_VENDA[v.status] || v.status; if (v.erro) st.title = v.erro;
    tr.insertCell().textContent = n(v.emails_enviados);
  }
  const wrap = el('div'); wrap.style.cssText = 'overflow:auto;padding:0 16px 8px'; wrap.append(tabela);
  sec.append(wrap);
  return sec;
}

function montar() {
  const raiz = $('ip-raiz');
  const msg = el('p', 'janela-msg'); msg.id = 'ip-msg'; msg.hidden = true;
  raiz.replaceChildren(msg, cartaoChaves(), cartaoProdutos(), cartaoEtapas(), cartaoVendas());
}

async function carregarVendas() {
  const r = await api(`/api/info-produtos/vendas?limite=100${filtroProduto ? `&produto=${encodeURIComponent(filtroProduto)}` : ''}`);
  vendasLista = r.ok ? r.dados.itens ?? [] : [];
}

async function carregar() {
  try {
    const [r, e] = await Promise.all([api('/api/info-produtos/resumo'), api('/api/info-produtos/etapas')]);
    if (!r.ok || !e.ok) throw new Error(r.dados?.erro || e.dados?.erro || 'Não consegui carregar.');
    resumo = r.dados; etapasDados = e.dados;
    await carregarVendas();
    montar();
  } catch (err) {
    $('ip-raiz').replaceChildren(el('p', 'vazio-suave', `Não consegui carregar a aba: ${err.message}`));
  }
}

$('aba-btn-infoprodutos').addEventListener('click', () => setTimeout(carregar, 0));
if (!$('aba-infoprodutos').hidden) carregar();
