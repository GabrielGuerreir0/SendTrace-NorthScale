/**
 * Suporte IA › IA em conversa (pedido do Lucas, 23/12/2026) — só leitura.
 *
 * As conversas que a IA de respostas está tendo ANTES de virar card no Suporte Humano: quem espera a IA, quem espera o cliente, quem já foi
 * escalado (com o card) e quem foi resolvido. À direita, a conversa inteira em balões (cliente e IA) — o mesmo desenho do detalhe do e-mail.
 * Todo texto vindo do servidor entra por textContent, nunca por innerHTML.
 */
import { api } from './emailComum.js';
import { dataHora } from './format.js';
import { itensDaConversa } from './emailDetalhes.js';

const $ = (id) => document.getElementById(id);
const raiz = () => $('sup-subaba-conversas');

function h(tag, props = {}, ...filhos) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const f of filhos.flat()) if (f !== null && f !== undefined && f !== false) el.append(f.nodeType ? f : document.createTextNode(String(f)));
  return el;
}

const ROTULO_CURTO = { aguardando_ia: 'Esperando a IA', aguardando_cliente: 'Esperando o cliente', escalada: 'Escaladas', resolvida: 'Resolvidas' };
const TOM = { aguardando_ia: 'aviso', aguardando_cliente: 'ok', escalada: 'off', resolvida: 'off' };
const PERIODOS = [[7, 'Últimos 7 dias'], [14, 'Últimos 14 dias'], [30, 'Últimos 30 dias'], [90, 'Últimos 90 dias'], [365, 'Último ano']];

let estado = { dias: 30, filtro: '', busca: '', dados: null, aberta: null, conversa: null, carregando: false, erro: '', conversaErro: '' };
let timer = null;

const n = (v) => Number(v ?? 0).toLocaleString('pt-BR');
/** Com a IA desligada, "esperando a IA" engana: o cliente escreveu e ninguém vai responder por ela. */
const rotuloCurto = (k) => (k === 'aguardando_ia' && estado.dados && !estado.dados.situacao?.respondendo ? 'Sem resposta da IA' : ROTULO_CURTO[k]);
const ROTULO_SELO = { escalada: 'Escalada', resolvida: 'Resolvida' };   // no item da lista o selo é de UMA conversa (singular)
const rotuloSelo = (k) => ROTULO_SELO[k] ?? rotuloCurto(k);

function haQuanto(iso) {
  if (!iso) return '—';
  const min = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (min < 1) return 'agora';
  if (min < 60) return `há ${min} min`;
  const horas = Math.round(min / 60);
  if (horas < 48) return `há ${horas} h`;
  return `há ${Math.round(horas / 24)} dias`;
}

async function chamar(rota) {
  const r = await api(rota);
  if (!r.ok) throw new Error(r.dados?.erro || r.dados?.detail || `Falha (${r.status}).`);
  return r.dados;
}

async function carregar({ silencioso = false } = {}) {
  if (estado.carregando) return;
  estado.carregando = true; estado.erro = '';
  if (!silencioso && !estado.dados) desenhar();
  try {
    const p = new URLSearchParams({ dias: String(estado.dias), limite: '200' });
    if (estado.filtro) p.set('estado', estado.filtro);
    if (estado.busca) p.set('q', estado.busca);
    estado.dados = await chamar(`/api/ia-conversas?${p}`);
  } catch (e) { estado.erro = e.message; }
  estado.carregando = false;
  desenhar();
}

async function abrirConversa(email, { silencioso = false } = {}) {
  estado.aberta = email; estado.conversaErro = '';
  if (!silencioso) { estado.conversa = null; desenharLista(); desenharConversa(); }
  try {
    const c = await chamar(`/api/ia-conversas/conversa?email=${encodeURIComponent(email)}`);
    if (estado.aberta === email) estado.conversa = c;
  } catch (e) { if (estado.aberta === email) estado.conversaErro = e.message; }
  desenharConversa();
}

/* ───────────────────────────  desenho  ─────────────────────────── */
function faixaSituacao(s) {
  if (!s) return null;
  let texto; let tom;
  if (s.respondendo) { texto = 'A IA de respostas está LIGADA: ela responde os primeiros contatos e escala o que não resolve.'; tom = 'ok'; }
  else if (s.escalonamento_total) { texto = 'A IA de respostas está DESLIGADA: todo e-mail que pede resposta vira ticket direto no Suporte Humano. Esta lista só mostra conversas antigas, de quando a IA respondia.'; tom = 'aviso'; }
  else { texto = 'A IA de respostas não está respondendo agora (a chave em Configurações da IA está desligada ou o fluxo está inativo).'; tom = 'aviso'; }
  const ultima = s.ultima_resposta_automatica_em ? ` Última resposta automática: ${dataHora(s.ultima_resposta_automatica_em)}.` : '';
  return h('p', { class: 'ia-alerta ia-conv-faixa', 'data-tom': tom }, texto + ultima);
}

function barra() {
  const d = estado.dados;
  const c = d?.contagens;
  const chips = [['', `Todas (${n(c?.total)})`], ...Object.keys(ROTULO_CURTO).map((k) => [k, `${rotuloCurto(k)} (${n(c?.[k])})`])];
  return h('div', { class: 'ia-conv-barra' },
    h('div', { class: 'ia-conv-chips', role: 'group', 'aria-label': 'Filtrar por situação' }, chips.map(([k, rotulo]) => h('button', {
      type: 'button', class: 'ch-filtro', 'aria-pressed': String(estado.filtro === k),
      onclick: () => { estado.filtro = k; carregar({ silencioso: true }); },
    }, rotulo))),
    h('div', { class: 'ia-conv-ferramentas' },
      h('select', { 'aria-label': 'Período', onchange: (e) => { estado.dias = Number(e.target.value); carregar({ silencioso: true }); } },
        PERIODOS.map(([v, r]) => h('option', { value: String(v), selected: v === estado.dias }, r))),
      h('input', { id: 'ia-conv-busca', type: 'search', placeholder: 'Buscar por e-mail ou nome', 'aria-label': 'Buscar', value: estado.busca,
        onkeydown: (e) => { if (e.key === 'Enter') { estado.busca = e.target.value.trim(); carregar({ silencioso: true }); } },
        onsearch: (e) => { if (!e.target.value && estado.busca) { estado.busca = ''; carregar({ silencioso: true }); } } }),
      h('button', { type: 'button', class: 'btn', onclick: () => carregar({ silencioso: true }) }, 'Atualizar')));
}

function linhaDaLista(i) {
  const sub = [
    `${n(i.respostas_ia)} resposta${i.respostas_ia === 1 ? '' : 's'} da IA`,
    `última ${haQuanto(i.ultima_ia_em)}`,
  ];
  if (i.estado === 'aguardando_ia') sub.push(`cliente escreveu ${haQuanto(i.ultimo_email_cliente_em)}`);
  const extra = i.card ? `Card #${i.card.id}${i.card.board ? ` · ${i.card.board}` : ''}${i.card.finalizado ? ' · finalizado' : ''}` : i.etapa;
  return h('button', { type: 'button', class: 'ia-item ia-conv-item', 'aria-current': String(estado.aberta === i.email), onclick: () => abrirConversa(i.email) },
    h('span', { class: 'ia-item-topo' }, h('strong', {}, i.nome || i.email), h('span', { class: 'ia-selo', 'data-tom': TOM[i.estado] }, rotuloSelo(i.estado))),
    i.nome ? h('span', { class: 'ia-item-meta' }, i.email) : null,
    h('span', { class: 'ia-item-meta' }, sub.join(' · ')),
    extra ? h('span', { class: 'ia-item-meta' }, extra) : null);
}

function desenharLista() {
  const alvo = $('ia-conv-lista'); if (!alvo) return;
  const d = estado.dados;
  if (estado.erro) { alvo.replaceChildren(h('p', { class: 'ia-erro' }, estado.erro)); return; }
  if (!d) { alvo.replaceChildren(h('p', { class: 'vazio-suave' }, 'Carregando…')); return; }
  if (!d.itens.length) {
    const algum = d.contagens.total > 0;
    alvo.replaceChildren(h('div', { class: 'ia-conv-vazio' },
      h('strong', {}, algum ? 'Nenhuma conversa neste filtro' : 'Nenhuma conversa da IA neste período'),
      h('span', {}, algum
        ? 'Mude a situação, o período ou a busca.'
        : (d.situacao?.respondendo ? 'Quando a IA responder alguém, a conversa aparece aqui.' : 'A IA está desligada. Quando ela voltar a responder, cada conversa aparece aqui, antes de virar card.'))));
    return;
  }
  const nos = d.itens.map(linhaDaLista);
  if (d.cortado) nos.push(h('p', { class: 'ia-item-meta' }, 'Mostrando as 200 mais recentes. Use a busca ou o filtro para achar as outras.'));
  alvo.replaceChildren(...nos);
}

function desenharConversa() {
  const alvo = $('ia-conv-detalhe'); if (!alvo) return;
  if (!estado.aberta) { alvo.replaceChildren(h('div', { class: 'ia-conv-vazio' }, h('strong', {}, 'Escolha uma conversa'), h('span', {}, 'A conversa inteira do cliente com a IA aparece aqui.'))); return; }
  if (estado.conversaErro) { alvo.replaceChildren(h('p', { class: 'ia-erro' }, estado.conversaErro)); return; }
  const c = estado.conversa;
  if (!c) { alvo.replaceChildren(h('p', { class: 'vazio-suave' }, 'Carregando a conversa…')); return; }
  const item = estado.dados?.itens.find((i) => i.email === c.email);
  const cab = [h('h2', {}, c.nome || c.email)];
  if (c.nome) cab.push(h('p', { class: 'ia-item-meta' }, c.email));
  if (item) cab.push(h('p', {}, h('span', { class: 'ia-selo', 'data-tom': TOM[item.estado] }, item.estado === 'aguardando_ia' && !estado.dados.situacao?.respondendo ? 'Cliente respondeu — a IA não respondeu (desligada)' : estado.dados.rotulos[item.estado])));
  if (c.card) cab.push(h('p', { class: 'ia-item-meta' }, `Card #${c.card.id}${c.card.board ? ` · ${c.card.board}` : ''} · ${c.card.finalizado_em ? 'finalizado' : 'aberto'} desde ${dataHora(c.card.criado_em)}`));
  if (c.card?.motivo_escalonamento) cab.push(h('p', { class: 'ia-conv-nota' }, h('b', {}, 'Motivo do escalonamento: '), c.card.motivo_escalonamento));
  else if (c.ticket?.resumo_conversa) cab.push(h('p', { class: 'ia-conv-nota' }, h('b', {}, 'Resumo: '), c.ticket.resumo_conversa));
  if (item?.etapa) cab.push(h('p', { class: 'ia-conv-nota' }, h('b', {}, 'A IA está: '), item.etapa));
  const erros = c.emails.filter((e) => e.erro_resposta_automatica);
  if (erros.length) cab.push(h('p', { class: 'ia-alerta' }, `A IA falhou ao responder ${erros.length} e-mail${erros.length === 1 ? '' : 's'} desta conversa.`));
  const baloes = itensDaConversa({ emails: c.emails }).map((i) => i.b);
  alvo.replaceChildren(h('header', { class: 'ia-conv-cab' }, cab), h('div', { class: 'ia-conv-baloes' }, baloes.length ? baloes : h('p', { class: 'vazio-suave' }, 'Sem texto de mensagem para mostrar.')));
}

function desenhar() {
  const alvo = raiz(); if (!alvo) return;
  const d = estado.dados;
  // Reaproveita o esqueleto (para não perder o foco da busca nem a rolagem) e só redesenha as partes.
  if (!$('ia-conv-lista')) {
    alvo.replaceChildren(
      h('div', { id: 'ia-conv-faixa' }), h('div', { id: 'ia-conv-barra' }),
      h('div', { class: 'ia-pagina ia-conv-pagina' }, h('div', { id: 'ia-conv-lista', class: 'ia-lista ia-conv-lista' }), h('div', { id: 'ia-conv-detalhe', class: 'ia-editor ia-conv-detalhe' })));
  }
  $('ia-conv-faixa').replaceChildren(...[faixaSituacao(d?.situacao)].filter(Boolean));
  const foco = document.activeElement?.id === 'ia-conv-busca';
  const pos = foco ? document.activeElement.selectionStart : null;
  $('ia-conv-barra').replaceChildren(barra());
  if (foco) { const b = $('ia-conv-busca'); b.focus(); try { b.setSelectionRange(pos, pos); } catch { /* campo search: tudo bem */ } }
  desenharLista();
  desenharConversa();
}

/* ───────────────────────────  ciclo de vida  ─────────────────────────── */
function visivel() { return raiz() && !raiz().hidden && !document.hidden; }
function ligarAtualizacao() {
  clearInterval(timer);
  // A lista se atualiza sozinha só enquanto a aba está à vista (a cada 60 s); a conversa aberta é recarregada junto.
  timer = setInterval(() => { if (visivel()) { carregar({ silencioso: true }); if (estado.aberta) abrirConversa(estado.aberta, { silencioso: true }); } }, 60000);
}
window.addEventListener('ia-conversas-abrir', () => { desenhar(); carregar({ silencioso: Boolean(estado.dados) }); ligarAtualizacao(); });
