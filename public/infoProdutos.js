/**
 * Aba "Info produtos" (migrações 155/156) — MindRenew e NewLung, no mesmo padrão visual da Régua de pós-venda dos produtos físicos.
 *
 * Cinco sub-abas:
 *   Visão geral        insights, número-herói + indicadores, cartões por produto, gráficos de vendas/receita/e-mails e "precisa de atenção";
 *   Fluxo do pós-venda o fluxo em nós (mesmos nós e conectores da régua): Compra paga → e-mail → espera → … → fim, e a faixa do pagamento recusado.
 *                      Clicar no e-mail abre o editor com a prévia do que o cliente recebe; o relógio abre a espera;
 *   Vendas             cobranças lidas do Stripe, com filtros;
 *   E-mails enviados   o que o pós-venda enviou, está na fila ou deixou de enviar (e por quê);
 *   Configuração       chaves (Stripe e envio), produtos e as travas de segurança.
 * Todo texto vindo da API entra por `textContent` (nunca innerHTML). O editor só é editável para administrador.
 */
import { $, api, usuarioAtual, kpiCard } from './emailComum.js';
import { dataHora, n, truncar } from './format.js';
import { desenharColunas } from './charts.js';
import { svgGlifo, ligarArrasto } from './regua.js';

const ehAdmin = () => Boolean(usuarioAtual()?.admin);
/** Edita o fluxo e manda teste: administrador ou quem tem 'Info produtos: editar o fluxo' (mesma regra de podeEditarInfoProduto na API). */
const podeEditar = () => { const u = usuarioAtual(); const ac = (u?.acessos ?? []).map((a) => a.pagina); return Boolean(u?.admin || (ac.includes('infoprodutos') && ac.includes('infoprodutoseditar'))); };
const el = (tag, classe, texto) => {
  const e = document.createElement(tag);
  if (classe) e.className = classe;
  if (texto !== undefined && texto !== null) e.textContent = texto;
  return e;
};
const usd = (cents) => `US$ ${(Number(cents || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const botao = (rotulo, classe, onClick) => { const b = el('button', `btn ${classe || ''}`.trim(), rotulo); b.type = 'button'; b.addEventListener('click', onClick); return b; };
const cartao = (titulo, sub, ...filhos) => {
  const s = el('section', 'cartao');
  if (titulo) {
    const cab = el('header', 'cartao-cabeca'); const t = el('div');
    t.append(el('h2', null, titulo)); if (sub) t.append(el('p', 'cartao-sub', sub));
    cab.append(t); s.append(cab);
  }
  s.append(...filhos);
  return s;
};

const ROTULO_STATUS_VENDA = { pago: ['Paga', 'em_dia', '●'], falhou: ['Recusada', 'atrasado', '▲'], reembolsado: ['Reembolsada', 'travado', '■'], reembolso_parcial: ['Reembolso parcial', 'atrasado', '◐'], disputa: ['Disputa', 'travado', '■'] };
const ROTULO_STATUS_ENVIO = { fila: ['Na fila', 'processando', '◐'], enviando: ['Enviando', 'processando', '◐'], enviado: ['Enviado', 'finalizado', '✓'], ignorado: ['Não enviado', 'cancelado', '×'], falha_envio: ['Falha no envio', 'travado', '■'], inativo_postmark: ['Endereço inativo', 'travado', '■'] };
const ROTULO_MOTIVO = { reembolso: 'Cliente reembolsado', disputa: 'Disputa aberta', descadastrado: 'Descadastrado', pagou_depois: 'Pagou em seguida', ja_recebeu: 'Já recebeu esta etapa', assinatura_cancelada: 'Assinatura cancelada', dados_ausentes: 'Dados ausentes' };
const ROTULO_TIPO = { avulsa: 'Compra', assinatura: 'Assinatura', renovacao: 'Renovação' };
const GATILHOS = { compra: 'Compra paga', pagamento_recusado: 'Pagamento recusado' };

const selo = (rotulo, tom, icone) => {
  const s = el('span', 'selo-estado'); s.dataset.e = tom;
  const i = el('i', null, icone); s.append(i, document.createTextNode(rotulo));
  return s;
};

const S = { sub: 'visao', painel: null, resumo: null, etapas: null, vendas: [], envios: [], produtoCopy: '', fVendas: { produto: '', status: '', tipo: '', busca: '' }, fEnvios: { status: '', etapa_id: '' } };
const SUBS = ['visao', 'fluxo', 'vendas', 'emails', 'config'];

function aviso(texto, tom = 'aviso') {
  const p = $('ip-msg'); if (!p) return;
  p.hidden = !texto; p.textContent = texto || ''; p.dataset.tom = tom;
}
async function postar(rota, corpo) {
  const r = await api(rota, { metodo: 'POST', corpo });
  if (!r.ok) throw new Error(r.dados?.erro || r.dados?.message || `Erro ${r.status}`);
  return r.dados;
}
const lerGet = async (rota) => { const r = await api(rota); if (!r.ok) throw new Error(r.dados?.erro || `Erro ${r.status}`); return r.dados; };

/* ═══════════════════════════  Visão geral  ═══════════════════════════ */

function listaInsights(insights) {
  const ul = el('ul', 'sup-insights');
  for (const i of insights) { const li = el('li', 'sup-insight', i.texto); li.dataset.nivel = i.nivel; ul.append(li); }
  return cartao('Insights automáticos', 'Leitura das vendas do Stripe e do estado do pós-venda — tudo conferível nas outras abas.', ul);
}

function linhaHeroi(p) {
  const k = p.k;
  const secao = el('section', 'linha-heroi ip-linha-heroi');
  const heroi = el('div', 'cartao heroi');
  const porProduto = (p.produtos || []).map((x) => `${x.nome} ${n(x.vendas_30d)}`).join(' · ');
  heroi.append(el('p', 'heroi-rotulo', 'Vendas nos últimos 30 dias'), el('p', 'heroi-valor', n(k.pagas_30d)),
    el('p', 'heroi-nota', `${porProduto || 'sem vendas ainda'} · ${usd(k.receita_30d)} de receita líquida`));
  const kpis = el('div', 'kpis ip-kpis');
  const irVendas = (status) => () => { S.fVendas.status = status; irPara('vendas'); };
  kpis.append(
    kpiCard({ icone: '●', tom: 'em_dia', rotulo: 'Vendas 24 h', valor: n(k.pagas_24h), nota: `${n(k.pagas_24h_ant)} nas 24 h anteriores`, onClick: irVendas('') }),
    kpiCard({ icone: '◐', tom: 'processando', rotulo: 'Vendas 7 dias', valor: n(k.pagas_7d), nota: `${usd(k.receita_7d)} de receita`, onClick: irVendas('') }),
    kpiCard({ icone: '✓', tom: 'finalizado', rotulo: 'Receita 30 dias', valor: usd(k.receita_30d).replace('US$ ', '$'), nota: 'sem reembolsos totais e disputas' }),
    kpiCard({ icone: '▲', tom: 'atrasado', rotulo: 'Recusadas 7 dias', valor: n(k.recusadas_7d), nota: 'cobranças que o banco negou', onClick: irVendas('falhou') }),
    kpiCard({ icone: '■', tom: 'travado', rotulo: 'Reembolsos 30 dias', valor: n(k.reembolsos_30d), nota: 'feitos no período', onClick: irVendas('reembolsado') }),
    kpiCard({ icone: '■', tom: 'travado', rotulo: 'Disputas 30 dias', valor: n(k.disputas_30d), nota: 'abertas no banco', onClick: irVendas('disputa') }),
    kpiCard({ icone: '●', tom: 'em_dia', rotulo: 'Assinaturas ativas', valor: n(k.assinaturas_ativas), nota: 'pagas e não canceladas' }),
    kpiCard({ icone: '×', tom: 'cancelado', rotulo: 'Cancelamentos 30 dias', valor: n(k.cancelamentos_30d), nota: 'assinaturas canceladas' }),
  );
  secao.append(heroi, kpis);
  return secao;
}

function cartoesProduto(produtos) {
  const grade = el('div', 'familias-grade');
  const cores = ['em_dia', 'processando'];
  produtos.forEach((p, i) => {
    const c = el('button', 'familia-card'); c.type = 'button'; c.dataset.tom = cores[i % cores.length];
    c.title = `Ver o fluxo de pós-venda de ${p.nome}`;
    c.addEventListener('click', () => { S.produtoCopy = p.slug; irPara('fluxo'); });
    const nome = el('p', 'familia-card-nome', p.nome);
    const intuito = el('p', 'familia-card-intuito', p.acesso_url.replace(/^https:\/\//, '').replace(/\/$/, ''));
    const selos = el('div', 'familia-card-selos');
    for (const t of [`${n(p.vendas_30d)} vendas (30 d)`, usd(p.receita_30d), `${n(p.assinaturas_ativas)} assinaturas ativas`, `${n(p.etapas_ativas)} etapa${p.etapas_ativas === 1 ? '' : 's'} ativa${p.etapas_ativas === 1 ? '' : 's'}`, `${p.garantia_dias} dias de garantia`]) selos.append(el('span', 'familia-selo', t));
    c.append(nome, intuito, selos);
    grade.append(c);
  });
  return cartao('Visão por produto', 'Clique num produto para abrir o fluxo de pós-venda dele.', grade);
}

function listaAtencao(a) {
  const ul = el('ul', 'alertas');
  if (!a.resumo.length && !a.detalhes.length) { ul.append(el('li', 'vazio-suave', 'Nada recusado, nada travado, nenhum erro. Está tudo limpo.')); return ul; }
  const linha = (r) => {
    const li = el('li', 'alerta-linha'); li.dataset.tom = r.tom;
    const meio = el('div'); meio.append(el('div', 'alerta-txt', r.txt));
    if (r.sub) meio.append(el('div', 'alerta-sub', truncar(r.sub, 70)));
    li.append(el('span', 'alerta-ico', r.ico), meio, el('span', 'alerta-val', r.val === null ? (r.quando ? dataHora(r.quando) : '') : n(r.val)));
    return li;
  };
  ul.append(...a.resumo.map(linha), ...a.detalhes.map(linha));
  return ul;
}

function graficoCard(titulo, sub, id, span2 = true) {
  const c = el('div', `cartao${span2 ? ' span-2' : ''}`);
  const cab = el('header', 'cartao-cabeca'); const t = el('div');
  t.append(el('h2', null, titulo), el('p', 'cartao-sub', sub)); cab.append(t);
  const g = el('div', 'grafico'); g.id = id;
  c.append(cab, g);
  return c;
}

function funilEmails(f) {
  const linhas = [
    ['Enviados', f.enviados],
    ['Na fila', f.na_fila],
    ['Falhas no envio', f.falhas],
    ...f.ignorados.map((i) => [`Não enviados · ${ROTULO_MOTIVO[i.motivo] || i.motivo || 'sem motivo'}`, i.n]),
  ];
  const max = Math.max(...linhas.map((l) => l[1]), 1);
  const ul = el('ul', 'status-bruto');
  if (linhas.every((l) => !l[1])) { ul.append(el('li', 'vazio-suave', 'Nenhum e-mail do pós-venda ainda — o envio está desligado até o CS aprovar os textos.')); return ul; }
  for (const [rot, val] of linhas) {
    const li = el('li', 'status-linha');
    const barra = el('div', 'status-barra'); const p = el('span'); p.style.width = `${(val / max) * 100}%`; barra.append(p);
    li.append(el('span', 'status-nome', rot), el('span', 'status-num', n(val)), barra);
    ul.append(li);
  }
  return ul;
}

const dataDoDia = (s) => { const [a, m, d] = s.split('-').map(Number); return new Date(a, m - 1, d); };
const diaCurto = (d) => `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}`;

function desenharGraficosVisao() {
  const p = S.painel; if (!p || S.sub !== 'visao') return;
  const serie = (linhas, campo, fmt) => linhas.map((r) => { const d = dataDoDia(r.dia); return { valor: Number(r[campo]) || 0, data: d, rotulo: diaCurto(d), sub: fmt ? fmt(r) : null }; });
  const eixo = (d, i) => (i % 2 === 0 ? diaCurto(d.data) : '');
  const g1 = $('ip-graf-vendas'); if (g1) desenharColunas(g1, serie(p.vendas_por_dia, 'vendas'), { altura: 200, unidade: 'vendas', textoVazio: 'Nenhuma venda nos últimos 14 dias', rotuloEixoX: eixo });
  const g2 = $('ip-graf-receita'); if (g2) desenharColunas(g2, serie(p.vendas_por_dia, 'receita_cents').map((d) => ({ ...d, valor: d.valor / 100 })), { altura: 172, unidade: 'US$', textoVazio: 'Nenhuma receita nos últimos 14 dias', rotuloEixoX: eixo });
  const g3 = $('ip-graf-emails'); if (g3) desenharColunas(g3, serie(p.envios_por_dia, 'enviados'), { altura: 172, unidade: 'e-mails', textoVazio: 'Nenhum e-mail enviado nos últimos 14 dias', rotuloEixoX: eixo });
}

function montarVisao() {
  const p = S.painel; const alvo = $('ip-sub-visao');
  const atencao = el('div', 'cartao');
  const cabA = el('header', 'cartao-cabeca'); const tA = el('div'); tA.append(el('h2', null, 'Precisa de atenção')); cabA.append(tA);
  atencao.append(cabA, listaAtencao(p.atencao));
  const emails = el('div', 'cartao');
  const cabE = el('header', 'cartao-cabeca'); const tE = el('div'); tE.append(el('h2', null, 'E-mails do pós-venda'), el('p', 'cartao-sub', 'O que já saiu, o que espera na fila e o que deixou de sair por segurança.')); cabE.append(tE);
  emails.append(cabE, funilEmails(p.funil_emails));
  const l1 = el('section', 'grade-3 ip-par'); l1.append(graficoCard('Vendas por dia', 'Cobranças aprovadas nos últimos 14 dias (horário de São Paulo).', 'ip-graf-vendas'), atencao);
  const l2 = el('section', 'grade-3 ip-par'); l2.append(graficoCard('Receita por dia', 'Valor das vendas sem reembolso total, em dólares, últimos 14 dias.', 'ip-graf-receita'), emails);
  const l3 = el('section', 'grade-3 ip-par'); l3.append(graficoCard('E-mails enviados por dia', 'Mensagens do pós-venda entregues ao Postmark, últimos 14 dias.', 'ip-graf-emails'));
  alvo.replaceChildren(listaInsights(p.insights), linhaHeroi(p), cartoesProduto(p.produtos || []), l1, l2, l3);
  requestAnimationFrame(desenharGraficosVisao);
}

/* ═══════════════════════════  Fluxo do pós-venda  ═══════════════════════════ */

const GLIFO_ESPERA = 'relogio';
function no({ tipo, glifo, rot, sub, title }) {
  const b = el('div', 'rg-no'); b.dataset.tipo = tipo;
  const tile = el('span', 'rg-tile'); const ico = el('span', 'rg-ico'); ico.append(svgGlifo(glifo)); tile.append(ico); b.append(tile);
  b.append(el('span', 'rg-rot', rot)); if (sub !== undefined) b.append(el('span', 'rg-sub', sub));
  if (title) b.title = title;
  return b;
}
const liga = (nivel = 0, curta = false) => { const l = el('span', `rg-liga${curta ? ' rg-liga--curta' : ''}`); l.dataset.nivel = String(nivel); l.setAttribute('aria-hidden', 'true'); return l; };
function acionavel(b, acao) {
  b.tabIndex = 0; b.setAttribute('role', 'button'); b.addEventListener('click', acao);
  b.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); acao(); } });
}
function rotuloEspera(horas) {
  const h = Number(horas);
  if (h <= 0) return { l1: 'na hora', l2: 'sem espera' };
  if (h < 1) return { l1: `${Math.round(h * 60)} min`, l2: 'espera' };
  if (h < 48) return { l1: `${Number.isInteger(h) ? h : h.toFixed(1).replace('.', ',')} h`, l2: 'espera' };
  const d = h / 24;
  return { l1: `${Number.isInteger(d) ? d : d.toFixed(1).replace('.', ',')} dias`, l2: 'espera' };
}

function etapasDaFaixa(gatilho) {
  const todas = (S.etapas?.etapas || []).filter((e) => e.gatilho === gatilho && (!S.produtoCopy || !e.produto_slug || e.produto_slug === S.produtoCopy));
  return todas.sort((a, b) => Number(a.espera_h) - Number(b.espera_h) || a.ordem - b.ordem || a.id - b.id);
}

function noEmail(e) {
  const b = no({ tipo: 'email', glifo: 'envelope', rot: 'Enviar E-mail', sub: truncar(e.assunto.replace(/\{\{\s*product\s*\}\}/g, nomeProdutoSelecionado()).replace(/\{\{[^}]+\}\}/g, ''), 34) || '—' });
  if (!e.ativo) b.dataset.ativo = 'nao';
  if (S.produtoCopy) {
    const s = el('span', 'rg-copy-selo', e.produto_slug ? 'própria' : 'padrão'); s.dataset.origem = e.produto_slug ? 'propria' : 'padrao';
    s.title = e.produto_slug ? 'Etapa exclusiva deste produto' : 'Etapa padrão: vale para todos os info produtos';
    b.append(s);
  }
  b.title = podeEditar() ? 'Clique para ver o e-mail como o cliente recebe — e editá-lo' : 'Clique para ver o e-mail como o cliente recebe';
  acionavel(b, () => abrirEtapa(e));
  return b;
}
const nomeProdutoSelecionado = () => ((S.resumo?.produtos || []).find((p) => p.slug === S.produtoCopy)?.nome) || 'MindRenew';

function blocoEtapa(e, idx) {
  const sec = el('section', 'rg-etapa'); if (!e.ativo) sec.dataset.inativa = 'sim';
  const cab = el('header', 'rg-etapa-cab');
  const i = el('span', 'rg-etapa-idx', String(idx));
  if (e.ativo) i.style.setProperty('--cor-dominante', 'var(--st-em-dia)'); else { i.dataset.vazio = 'sim'; }
  i.title = e.ativo ? `${e.nome} — ativa` : `${e.nome} — desativada (rascunho): não envia`;
  cab.append(i, el('span', 'rg-etapa-rot', truncar(e.nome.replace(/^[A-Z]\d+ · /, ''), 22)));
  const qtd = el('button', 'rg-qtd'); qtd.type = 'button';
  qtd.dataset.tom = e.na_fila > 0 ? 'ativo' : e.enviados > 0 ? 'final' : 'neutro';
  qtd.title = `${n(e.enviados)} enviados · ${n(e.na_fila)} na fila · ${n(e.ignorados)} não enviados — clique para ver os e-mails desta etapa`;
  qtd.append(el('i', 'rg-qtd-ponto'), el('b', null, n(e.enviados)), el('span', null, 'enviados'));
  qtd.addEventListener('click', (ev) => { ev.stopPropagation(); S.fEnvios = { status: '', etapa_id: String(e.id) }; irPara('emails'); });
  cab.append(qtd);
  const nos = el('div', 'rg-etapa-nos'); nos.append(noEmail(e));
  sec.append(cab, nos);
  return sec;
}

function faixa(gatilho, tituloInicio, subInicio, glifoInicio) {
  const etapas = etapasDaFaixa(gatilho);
  const fita = el('div', 'rg-fita');
  const inicio = no({ tipo: 'inicio', glifo: glifoInicio, rot: tituloInicio, sub: subInicio });
  fita.append(inicio);
  let anterior = 0;
  etapas.forEach((e, i) => {
    const espera = Number(e.espera_h) - anterior;
    fita.append(liga(e.na_fila > 0 ? 2 : 0, i === 0 && espera <= 0));
    if (i === 0 && espera > 0 || i > 0) {
      const r = rotuloEspera(espera);
      const rel = no({ tipo: 'espera', glifo: GLIFO_ESPERA, rot: r.l1, sub: r.l2 });
      rel.title = podeEditar() ? 'Clique para editar o tempo de espera' : 'Tempo de espera antes deste e-mail';
      acionavel(rel, () => abrirEtapa(e, { focoEspera: true }));
      fita.append(rel, liga(0));
    }
    fita.append(blocoEtapa(e, i));
    anterior = Number(e.espera_h);
  });
  fita.append(liga(0));
  if (podeEditar()) {
    const mais = no({ tipo: 'email', glifo: 'mais', rot: 'Nova etapa', sub: 'adicionar e-mail' });
    mais.dataset.vazio = 'sim'; mais.title = 'Criar uma etapa nova nesta faixa';
    acionavel(mais, () => abrirEtapa(null, { gatilho, espera_h: etapas.length ? Number(etapas[etapas.length - 1].espera_h) + 24 : (gatilho === 'compra' ? 0 : 1) }));
    fita.append(mais, liga(0));
  }
  const totalEnv = etapas.reduce((a, e) => a + e.enviados, 0);
  const fim = no({ tipo: 'fim', glifo: 'fim', rot: gatilho === 'compra' ? 'Fim do pós-venda' : 'Fim do aviso', sub: `${n(totalEnv)} enviados` });
  acionavel(fim, () => { S.fEnvios = { status: 'enviado', etapa_id: '' }; irPara('emails'); });
  fita.append(fim);
  return { fita, vazia: !etapas.length };
}

function montarFluxo() {
  const alvo = $('ip-sub-fluxo'); const produtos = S.resumo.produtos || []; const cfg = S.resumo.config || {};
  const legenda = el('div', 'legenda'); legenda.setAttribute('role', 'list');
  for (const [txt, cor, ico] of [['Compra paga', 'var(--rg-inicio)', '●'], ['E-mail', 'var(--rg-email)', '✉'], ['Espera', 'var(--rg-espera)', '◔'], ['Etapa desativada (rascunho)', 'var(--st-cancelado)', '⏸'], ['Fim', 'var(--rg-fim)', '✓']]) {
    const li = el('span', 'legenda-item'); li.setAttribute('role', 'listitem');
    const m = el('span', 'legenda-marca'); m.style.background = cor;
    li.append(m, el('i', null, ico), el('span', null, txt)); legenda.append(li);
  }
  const barra = el('div', 'linha-barra'); const topo = el('div', 'linha-topo');
  const campo = el('label', 'campo linha-seletor'); campo.append(el('span', null, 'Pós-venda do produto'));
  const sel = el('select');
  const todos = el('option', null, 'Todos os info produtos'); todos.value = ''; sel.append(todos);
  for (const p of produtos) { const o = el('option', null, p.nome); o.value = p.slug; sel.append(o); }
  sel.value = S.produtoCopy;
  sel.addEventListener('change', () => { S.produtoCopy = sel.value; montarFluxo(); });
  campo.append(sel);
  const noAr = el('div', 'linha-noar');
  const envioLigado = cfg.info_envio_ativo === 'true';
  const sl = el('span', 'linha-noar-selo', envioLigado ? 'no ar' : 'desligado'); if (!envioLigado) sl.style.opacity = '.75';
  noAr.append(sl, el('span', 'linha-noar-nome', envioLigado ? 'Envio do pós-venda ligado' : 'Envio do pós-venda desligado'));
  const estado = el('div', 'linha-estado'); estado.append(el('p', 'linha-sub', envioLigado
    ? `Só vendas pagas desde ${dataHora(cfg.info_envio_desde)} recebem. Etapas desativadas não enviam.`
    : 'Nenhum cliente recebe e-mail por aqui até você ligar o envio (aba Configuração). Os textos abaixo são rascunho para o CS aprovar.'));
  topo.append(campo, noAr);
  if (podeEditar()) { const b = el('div', 'linha-botoes-admin'); b.append(botao('+ Nova etapa', 'btn-fantasma', () => abrirEtapa(null, { gatilho: 'compra', espera_h: 24 }))); topo.append(b); }
  topo.append(estado); barra.append(topo);

  const canvas = el('div', 'canvas-area'); canvas.id = 'ip-canvas';
  const raiz = el('div', 'rg'); canvas.append(raiz);
  const f1 = faixa('compra', 'Compra Paga', `${n(S.resumo.vendas.reduce((a, v) => a + v.pagas, 0))} vendas lidas`, 'compra');
  raiz.append(f1.fita);
  const lat = el('div', 'rg-laterais');
  lat.append(el('p', 'rg-laterais-tit', 'Pagamento recusado — sai da cobrança que o banco negou; some se o cliente pagar logo em seguida'));
  const f2 = faixa('pagamento_recusado', 'Pagamento Recusado', `${n(S.resumo.vendas.reduce((a, v) => a + v.falhas, 0))} recusadas`, 'compra');
  lat.append(f2.fita); raiz.append(lat);

  const rodape = el('footer', 'canvas-rodape');
  const totalEtapas = (S.etapas?.etapas || []).length; const ativas = (S.etapas?.etapas || []).filter((e) => e.ativo).length;
  for (const t of [`${totalEtapas} etapas · ${ativas} ativa${ativas === 1 ? '' : 's'} · ${totalEtapas - ativas} rascunho${totalEtapas - ativas === 1 ? '' : 's'}`, 'clique num e-mail para ver como o cliente recebe e editar', 'o contador de cada etapa abre a lista de e-mails dela', 'arraste o fundo para navegar pelo fluxo']) {
    if (rodape.childNodes.length) rodape.append(el('span', 'ponto', '·'));
    rodape.append(el('span', null, t));
  }
  const sec = el('section', 'cartao cartao--canvas');
  const cab = el('header', 'cartao-cabeca'); const t = el('div');
  t.append(el('h2', null, 'Fluxo de pós-venda'), el('p', 'cartao-sub', 'O passo a passo, como no fluxo dos produtos físicos: a compra paga dispara o e-mail, e o relógio laranja é a espera até o próximo.'));
  cab.append(t, legenda);
  sec.append(cab, barra, canvas, rodape);
  alvo.replaceChildren(sec);
  ligarArrasto(canvas, () => {});
}

/* ── editor de etapa, com prévia do e-mail ── */
function abrirEtapa(e, { gatilho = 'compra', espera_h = 24, focoEspera = false } = {}) {
  const admin = podeEditar();
  const dlg = el('dialog', 'janela');
  dlg.style.cssText = 'width:min(1120px,94vw);max-width:none;max-height:92vh;overflow:auto';
  const caixa = el('div', 'ip-edita');
  const esq = el('div', 'ip-col'); const dir = el('div', 'ip-col');
  const campo = (rotulo, ctrl) => { const l = el('label', 'ip-campo'); l.append(el('span', null, rotulo), ctrl); return l; };
  const nome = el('input'); nome.value = e?.nome ?? ''; nome.maxLength = 120;
  const gat = el('select'); for (const [v, r] of Object.entries(GATILHOS)) { const o = el('option', null, r); o.value = v; gat.append(o); } gat.value = e?.gatilho ?? gatilho;
  const espera = el('input'); espera.type = 'number'; espera.min = '0'; espera.max = '2160'; espera.step = '1'; espera.value = String(e ? Number(e.espera_h) : espera_h);
  const produto = el('select'); const todos = el('option', null, 'Todos os info produtos'); todos.value = ''; produto.append(todos);
  for (const p of S.resumo.produtos || []) { const o = el('option', null, p.nome); o.value = p.slug; produto.append(o); }
  produto.value = e ? (e.produto_slug ?? '') : S.produtoCopy;
  const ordem = el('input'); ordem.type = 'number'; ordem.min = '0'; ordem.max = '99'; ordem.value = String(e?.ordem ?? 0);
  const assunto = el('input'); assunto.value = e?.assunto ?? ''; assunto.maxLength = 200;
  const corpo = el('textarea'); corpo.rows = 12; corpo.value = e?.corpo_texto ?? '';
  const ativo = el('input'); ativo.type = 'checkbox'; ativo.checked = Boolean(e?.ativo);
  const ativoL = el('label', 'ip-campo'); ativoL.style.cssText = 'display:flex;gap:8px;align-items:center'; ativoL.append(ativo, document.createTextNode('Etapa ativa (só envia se o envio estiver ligado)'));
  for (const c of [nome, gat, espera, produto, ordem, assunto, corpo, ativo]) c.disabled = !admin;
  const grade = el('div'); grade.style.cssText = 'display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px';
  grade.append(campo('Quando dispara', gat), campo('Espera (horas)', espera), campo('Produto', produto), campo('Ordem', ordem));
  const dica = el('p', 'cartao-sub', `Variáveis: ${Object.keys(S.etapas.variaveis).map((k) => `{{${k}}}`).join(' ')} · uma linha só com [[Texto do botão|{{access_url}}]] vira botão.`);
  const msg = el('p', 'janela-msg'); msg.hidden = true;
  const mostrar = (t, tom = 'erro') => { msg.hidden = !t; msg.textContent = t || ''; msg.dataset.tom = tom; };
  esq.append(el('h3', null, e ? `Etapa: ${e.nome}` : 'Nova etapa'), campo('Nome interno (o cliente não vê)', nome), grade, campo('Assunto do e-mail', assunto), campo('Texto do e-mail', corpo), dica, ativoL, msg);

  const cabPrevia = el('p', 'ip-previa-cab'); const quadro = el('iframe', 'ip-previa'); quadro.setAttribute('sandbox', ''); quadro.title = 'Prévia do e-mail';
  dir.append(el('h3', null, 'Como o cliente recebe'), cabPrevia, quadro);
  let cronometro = null; let seq = 0;
  const atualizarPrevia = async () => {
    const meu = ++seq;
    try {
      const r = await postar('/api/info-produtos/previa', { assunto: assunto.value, corpo_texto: corpo.value, produto_slug: produto.value || null });
      if (meu !== seq) return;
      cabPrevia.replaceChildren(el('span', null, 'De: '), el('b', null, r.de), el('span', null, ' · Assunto: '), el('b', null, r.assunto));
      quadro.srcdoc = r.html;
    } catch (err) { if (meu === seq) { cabPrevia.textContent = err.message; quadro.srcdoc = ''; } }
  };
  const agendar = () => { clearTimeout(cronometro); cronometro = setTimeout(atualizarPrevia, 350); };
  for (const c of [assunto, corpo, produto]) c.addEventListener('input', agendar);

  const acoes = el('div', 'ip-acoes');
  if (admin) {
    if (e) {
      const para = el('input'); para.type = 'email'; para.placeholder = 'e-mail para o teste'; para.value = usuarioAtual()?.email ?? ''; para.style.maxWidth = '230px';
      const teste = botao('Enviar teste', 'btn-fantasma', async () => {
        teste.disabled = true;
        try { const r = await postar('/api/info-produtos/teste', { etapa_id: e.id, para: para.value, produto_slug: produto.value || null }); mostrar(`Teste enviado para ${r.para}, de ${r.de}. O teste usa o texto SALVO.`, 'ok'); }
        catch (err) { mostrar(err.message); }
        teste.disabled = false;
      });
      acoes.append(para, teste);
    }
    acoes.append(botao('Salvar', 'btn-forte', async () => {
      try {
        await postar('/api/info-produtos/etapas', { id: e?.id ?? null, nome: nome.value, gatilho: gat.value, espera_h: Number(espera.value), produto_slug: produto.value || null, ordem: Number(ordem.value), assunto: assunto.value, corpo_texto: corpo.value, ativo: ativo.checked });
        dlg.close(); await recarregar(); aviso('Etapa salva.', 'ok');
      } catch (err) { mostrar(err.message); }
    }));
  }
  acoes.append(botao('Fechar', 'btn-fantasma', () => dlg.close()));
  dir.append(acoes);
  caixa.append(esq, dir); dlg.append(caixa);
  dlg.addEventListener('close', () => { clearTimeout(cronometro); dlg.remove(); });
  document.body.append(dlg); dlg.showModal();
  if (focoEspera && admin) espera.focus();
  atualizarPrevia();
}

/* ═══════════════════════════  Vendas  ═══════════════════════════ */

function montarVendas() {
  const alvo = $('ip-sub-vendas'); const f = S.fVendas;
  const campoSel = (rotulo, valor, opcoes, onChange) => {
    const l = el('label', 'campo'); l.append(el('span', null, rotulo));
    const s = el('select'); for (const [v, r] of opcoes) { const o = el('option', null, r); o.value = v; s.append(o); } s.value = valor;
    s.addEventListener('change', () => onChange(s.value)); l.append(s); return l;
  };
  const filtros = el('div', 'ip-filtros');
  filtros.append(
    campoSel('Produto', f.produto, [['', 'Todos'], ...(S.resumo.produtos || []).map((p) => [p.slug, p.nome]), ['sem_produto', 'Sem produto']], async (v) => { f.produto = v; await carregarVendas(); montarVendas(); }),
    campoSel('Situação', f.status, [['', 'Todas'], ['pago', 'Pagas'], ['falhou', 'Recusadas'], ['reembolsado', 'Reembolsadas'], ['reembolso_parcial', 'Reembolso parcial'], ['disputa', 'Disputas']], (v) => { f.status = v; montarVendas(); }),
    campoSel('Tipo', f.tipo, [['', 'Todos'], ['avulsa', 'Compra'], ['assinatura', 'Assinatura'], ['renovacao', 'Renovação']], (v) => { f.tipo = v; montarVendas(); }),
  );
  const busca = el('label', 'campo'); busca.append(el('span', null, 'Buscar cliente'));
  const inp = el('input'); inp.type = 'search'; inp.placeholder = 'e-mail ou nome'; inp.value = f.busca;
  inp.addEventListener('input', () => { f.busca = inp.value; clearTimeout(montarVendas._t); montarVendas._t = setTimeout(() => { montarVendas(); $('ip-sub-vendas').querySelector('input[type=search]')?.focus(); }, 250); });
  busca.append(inp); filtros.append(busca);

  const q = f.busca.trim().toLowerCase();
  const linhas = S.vendas.filter((v) => (!f.status || v.status === f.status) && (!f.tipo || v.tipo === f.tipo) && (!q || `${v.email} ${v.nome ?? ''}`.toLowerCase().includes(q)));
  const tabela = el('table', 'sup-tabela');
  const cab = tabela.createTHead().insertRow(); for (const t of ['Quando', 'Cliente', 'Produto', 'Tipo', 'Valor', 'Situação', 'E-mails enviados']) cab.append(el('th', null, t));
  const corpo = tabela.createTBody();
  if (!linhas.length) { const td = corpo.insertRow().insertCell(); td.colSpan = 7; td.className = 'vazio-suave'; td.textContent = 'Nenhuma venda com esses filtros.'; }
  for (const v of linhas) {
    const tr = corpo.insertRow();
    tr.insertCell().textContent = dataHora(v.pago_em);
    tr.insertCell().textContent = `${v.nome ? `${v.nome} · ` : ''}${v.email}`;
    tr.insertCell().textContent = v.produto || '⚠ sem produto';
    tr.insertCell().textContent = ROTULO_TIPO[v.tipo] || v.tipo;
    tr.insertCell().textContent = usd(v.valor_cents);
    const st = tr.insertCell(); const [r, tom, ic] = ROTULO_STATUS_VENDA[v.status] || [v.status, 'cancelado', '●']; st.append(selo(r, tom, ic)); if (v.erro) st.title = v.erro;
    tr.insertCell().textContent = n(v.emails_enviados);
  }
  const wrap = el('div', 'ip-tabela-cartao'); wrap.append(tabela);
  alvo.replaceChildren(cartao('Vendas', `Últimas ${n(S.vendas.length)} cobranças lidas do Stripe (${n(linhas.length)} com os filtros).`, filtros, wrap));
}
async function carregarVendas() {
  const f = S.fVendas;
  S.vendas = (await lerGet(`/api/info-produtos/vendas?limite=300${f.produto ? `&produto=${encodeURIComponent(f.produto)}` : ''}`)).itens ?? [];
}

/* ═══════════════════════════  E-mails enviados  ═══════════════════════════ */

function montarEmails() {
  const alvo = $('ip-sub-emails'); const f = S.fEnvios;
  const campoSel = (rotulo, valor, opcoes, onChange) => {
    const l = el('label', 'campo'); l.append(el('span', null, rotulo));
    const s = el('select'); for (const [v, r] of opcoes) { const o = el('option', null, r); o.value = v; s.append(o); } s.value = valor;
    s.addEventListener('change', () => onChange(s.value)); l.append(s); return l;
  };
  const filtros = el('div', 'ip-filtros');
  filtros.append(
    campoSel('Situação', f.status, [['', 'Todas'], ...Object.entries(ROTULO_STATUS_ENVIO).map(([v, [r]]) => [v, r])], async (v) => { f.status = v; await carregarEnvios(); montarEmails(); }),
    campoSel('Etapa', f.etapa_id, [['', 'Todas'], ...(S.etapas?.etapas || []).map((e) => [String(e.id), e.nome])], async (v) => { f.etapa_id = v; await carregarEnvios(); montarEmails(); }),
  );
  const tabela = el('table', 'sup-tabela');
  const cab = tabela.createTHead().insertRow(); for (const t of ['Quando', 'Cliente', 'Produto', 'Etapa', 'Situação', 'Motivo']) cab.append(el('th', null, t));
  const corpo = tabela.createTBody();
  if (!S.envios.length) { const td = corpo.insertRow().insertCell(); td.colSpan = 6; td.className = 'vazio-suave'; td.textContent = 'Nenhum e-mail do pós-venda ainda. Quando o envio estiver ligado, eles aparecem aqui.'; }
  for (const x of S.envios) {
    const tr = corpo.insertRow();
    tr.insertCell().textContent = dataHora(x.enviado_em || x.enviar_em);
    tr.insertCell().textContent = x.email;
    tr.insertCell().textContent = x.produto || '—';
    tr.insertCell().textContent = x.etapa;
    const [r, tom, ic] = ROTULO_STATUS_ENVIO[x.status] || [x.status, 'cancelado', '●']; tr.insertCell().append(selo(r, tom, ic));
    const m = tr.insertCell(); m.textContent = x.status === 'ignorado' ? (ROTULO_MOTIVO[x.motivo] || x.motivo || '—') : (x.motivo || '—'); if (x.assunto) m.title = x.assunto;
  }
  const wrap = el('div', 'ip-tabela-cartao'); wrap.append(tabela);
  alvo.replaceChildren(cartao('E-mails enviados', 'Cada e-mail do pós-venda: o que saiu, o que espera na fila e o que deixou de sair por segurança (e por quê).', filtros, wrap));
}
async function carregarEnvios() {
  const f = S.fEnvios;
  S.envios = (await lerGet(`/api/info-produtos/envios?limite=200${f.status ? `&status=${encodeURIComponent(f.status)}` : ''}${f.etapa_id ? `&etapa_id=${encodeURIComponent(f.etapa_id)}` : ''}`)).itens ?? [];
}

/* ═══════════════════════════  Configuração  ═══════════════════════════ */

async function mudarConfig(corpo) {
  try { await postar('/api/info-produtos/config', corpo); await recarregar(); aviso('Configuração salva.', 'ok'); }
  catch (e) { aviso(e.message, 'erro'); }
}
function confirmarLigarEnvio(jaLigado) {
  if (jaLigado) return mudarConfig({ envio_ativo: false });
  const ativas = (S.etapas?.etapas || []).filter((e) => e.ativo);
  if (!ativas.length) { aviso('Ative pelo menos uma etapa (aba Fluxo do pós-venda) antes de ligar o envio.', 'erro'); return Promise.resolve(); }
  const fila = (S.resumo.fila || []).reduce((a, f) => a + f.n, 0);
  const ok = window.confirm(`Ligar o envio do pós-venda?\n\nEtapas ativas: ${ativas.map((e) => e.nome).join('; ')}.\n${fila ? `Já há ${fila} e-mail(s) na fila.\n` : ''}\nVale só para vendas pagas a partir de agora; o passado não recebe nada. Os textos já foram aprovados pelo CS?`);
  return ok ? mudarConfig({ envio_ativo: true }) : Promise.resolve();
}

function montarConfig() {
  const alvo = $('ip-sub-config'); const cfg = S.resumo.config || {};
  const stripeLigado = cfg.info_stripe_ativo === 'true'; const envioLigado = cfg.info_envio_ativo === 'true';
  const chave = (titulo, ligado, detalhe, rotuloAcao, acao) => {
    const l = el('div', 'ip-chave'); const t = el('div');
    t.append(el('strong', null, `${titulo}: ${ligado ? 'LIGADO' : 'desligado'}`), el('p', 'cartao-sub', detalhe));
    l.append(t); if (ehAdmin()) l.append(botao(rotuloAcao, ligado ? 'btn-fantasma' : 'btn-forte', acao));
    return l;
  };
  const chaves = el('div', 'ip-bloco-chaves');
  chaves.append(
    chave('Leitura do Stripe', stripeLigado, S.resumo.stripe_configurado ? 'Lê as cobranças do Stripe a cada 5 minutos e grava as vendas aqui. Nunca envia e-mail.' : '⚠ O servidor está sem STRIPE_API_KEY: ligar não faz nada até a chave entrar no .env.', stripeLigado ? 'Desligar' : 'Ligar leitura', () => mudarConfig({ stripe_ativo: !stripeLigado })),
    chave('Envio do pós-venda', envioLigado, `${envioLigado && cfg.info_envio_desde ? `Vale para vendas pagas desde ${dataHora(cfg.info_envio_desde)}. ` : ''}${S.resumo.postmark_configurado ? '' : '⚠ O servidor está sem POSTMARK_SERVER_TOKEN. '}Só as etapas ATIVAS saem.`, envioLigado ? 'Desligar' : 'Ligar envio', () => confirmarLigarEnvio(envioLigado)),
  );
  const fila = S.resumo.fila || [];
  chaves.append(el('p', 'cartao-sub', fila.length ? `Na fila agora: ${fila.map((x) => `${x.nome} — ${n(x.n)}${x.ativo ? '' : ' (etapa desativada, não sai)'}`).join(' · ')}.` : 'Nada agendado na fila neste momento.'));

  const tabela = el('table', 'sup-tabela');
  const cab = tabela.createTHead().insertRow(); for (const t of ['Produto', 'Link de acesso (vai no e-mail)', 'Remetente', 'Garantia']) cab.append(el('th', null, t));
  const corpo = tabela.createTBody();
  for (const p of S.resumo.produtos || []) {
    const tr = corpo.insertRow(); tr.insertCell().textContent = p.nome;
    const a = el('a', null, p.acesso_url); a.href = p.acesso_url; a.target = '_blank'; a.rel = 'noopener'; tr.insertCell().append(a);
    tr.insertCell().textContent = p.email_remetente; tr.insertCell().textContent = `${p.garantia_dias} dias`;
  }
  const wrap = el('div', 'ip-tabela-cartao'); wrap.append(tabela);

  const regras = el('ul', 'ip-lista-simples');
  for (const t of [
    'Só entram vendas pagas DEPOIS de ligar o envio. Nada do passado recebe e-mail.',
    'Cliente reembolsado ou com disputa aberta não recebe mais nada.',
    'Quem se descadastrou nunca recebe. Todo e-mail leva o link de descadastro.',
    'O aviso de pagamento recusado some se o cliente pagar logo em seguida.',
    'Cada etapa sai uma vez por cliente e produto. Assinatura cancelada para as etapas seguintes à confirmação.',
    'Resposta de agente a ticket de info produto sai como support@mydigitalaccess.site, nunca como a caixa dos produtos físicos.',
  ]) regras.append(el('li', null, t));
  alvo.replaceChildren(cartao('Chaves', 'Nada sai para cliente sem você ligar. O envio só vale para vendas pagas depois de ligar.', chaves), cartao('Produtos', 'Garantia de 60 dias · e-mails em inglês · remetente único.', wrap), cartao('Travas de segurança', 'O que o envio confere antes de cada e-mail.', regras));
}

/* ═══════════════════════════  navegação  ═══════════════════════════ */

async function carregarSub(sub) {
  try {
    if (sub === 'visao') { S.painel = await lerGet('/api/info-produtos/painel'); montarVisao(); }
    else if (sub === 'fluxo') { [S.resumo, S.etapas] = await Promise.all([lerGet('/api/info-produtos/resumo'), lerGet('/api/info-produtos/etapas')]); montarFluxo(); }
    else if (sub === 'vendas') { [S.resumo] = await Promise.all([lerGet('/api/info-produtos/resumo'), carregarVendas()]); montarVendas(); }
    else if (sub === 'emails') { [S.resumo, S.etapas] = await Promise.all([lerGet('/api/info-produtos/resumo'), lerGet('/api/info-produtos/etapas'), carregarEnvios()]).then((r) => [r[0], r[1]]); montarEmails(); }
    else if (sub === 'config') { [S.resumo, S.etapas] = await Promise.all([lerGet('/api/info-produtos/resumo'), lerGet('/api/info-produtos/etapas')]); montarConfig(); }
  } catch (err) { $(`ip-sub-${sub}`).replaceChildren(el('p', 'vazio-suave', `Não consegui carregar: ${err.message}`)); }
}
async function recarregar() { await carregarSub(S.sub); }

function irPara(sub) {
  S.sub = sub; aviso('');
  for (const x of SUBS) {
    $(`ip-sub-${x}`).hidden = x !== sub;
    $(`ip-subaba-btn-${x}`).setAttribute('aria-selected', String(x === sub));
  }
  try { sessionStorage.setItem('ip_sub', sub); } catch { /* sem armazenamento: tudo bem */ }
  return carregarSub(sub);
}

for (const x of SUBS) $(`ip-subaba-btn-${x}`).addEventListener('click', () => irPara(x));
$('aba-btn-infoprodutos').addEventListener('click', () => setTimeout(() => irPara(S.sub), 0));
let redim; window.addEventListener('resize', () => { clearTimeout(redim); redim = setTimeout(desenharGraficosVisao, 200); });
try { const g = sessionStorage.getItem('ip_sub'); if (SUBS.includes(g)) S.sub = g; } catch { /* idem */ }
if (!$('aba-infoprodutos').hidden) irPara(S.sub);
