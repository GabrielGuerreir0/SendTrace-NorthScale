/**
 * Suporte IA › Configurações da IA (migração 157; pedido do Lucas, 23/12/2026) — só administrador.
 *
 * Uma página para mexer em tudo que define como cada IA se comporta: ligada/desligada, modelo, limite de tokens, temperatura, parâmetros de tempo e o prompt
 * dividido em etapas (editar, ligar/desligar, reordenar, duplicar, remover). Fluxo seguro: editar → "Salvar rascunho" (nada muda no ar) → testar com uma mensagem
 * (sem enviar e-mail) → "Publicar" (sobe a versão e guarda a anterior no histórico; dá para restaurar).
 * Todo texto vindo do servidor entra por textContent/value, nunca por innerHTML.
 */
import { api, usuarioAtual } from './emailComum.js';
import { dataHora } from './format.js';

const $ = (id) => document.getElementById(id);

/** Cria elemento: h('div', { class: 'x', onclick }, filho1, 'texto'). */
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

const n = (v) => Number(v).toLocaleString('pt-BR');
const aproxTokens = (t) => Math.ceil(String(t ?? '').length / 3.6);
const clone = (o) => JSON.parse(JSON.stringify(o));
const LINHA = '='.repeat(50);
const montarLocal = (etapas) => etapas.filter((e) => e.ativa !== false).map((e) => (e.com_cabecalho ? `${LINHA}\n${e.titulo}\n${LINHA}\n` : '') + String(e.texto ?? '').trim()).join('\n\n');

let lista = null;            // { agentes, modelos, extras_rotulos, extras_limites }
let chave = null;            // IA aberta
let dados = null;            // detalhe da IA aberta (publicado + rascunho)
let trabalho = null;         // cópia que está sendo editada
let base = '';               // JSON da cópia salva (rascunho ?? publicado), para saber se há alteração não salva
let abertas = new Set();     // índices de etapas abertas
let filtro = '';
let aviso = { texto: '', tipo: '' };
let ocupado = false;
let timerPrevia = null;

const raiz = () => $('sup-subaba-config');
const sujo = () => JSON.stringify(trabalho) !== base;

/* ───────────────────────────  chamadas  ─────────────────────────── */
async function chamar(rota, opcoes) {
  const r = await api(rota, opcoes);
  if (!r.ok) throw new Error(r.dados?.erro || r.dados?.detail || `Falha (${r.status}).`);
  return r.dados;
}
function dizer(texto, tipo = '') { aviso = { texto, tipo }; const el = $('ia-aviso'); if (el) { el.textContent = texto; el.dataset.tipo = tipo; } }

async function carregarLista() {
  lista = await chamar('/api/ia-config');
}
async function abrir(nova) {
  if (chave && sujo() && !confirm('Há alterações não salvas nesta IA. Descartar e abrir outra?')) return;
  chave = nova;
  dados = await chamar(`/api/ia-config/${chave}`);
  const fonte = dados.rascunho ?? dados.publicado;
  trabalho = clone({ modelo: fonte.modelo, max_tokens: fonte.max_tokens, temperatura: fonte.temperatura, ativo: fonte.ativo, extras: fonte.extras ?? {}, etapas: fonte.etapas });
  base = JSON.stringify(trabalho);
  abertas = new Set(); filtro = '';
  dizer(dados.rascunho ? `Rascunho salvo por ${dados.rascunho.salvo_por} em ${dataHora(dados.rascunho.salvo_em)} — ainda não está no ar.` : '');
  desenhar();
}

/* ───────────────────────────  desenho  ─────────────────────────── */
function emblema(texto, tom) { return h('span', { class: 'ia-selo', 'data-tom': tom }, texto); }

function desenharLista() {
  const grupo = (titulo, itens) => h('section', { class: 'ia-grupo' }, h('h3', {}, titulo),
    itens.map((a) => h('button', { type: 'button', class: 'ia-item', 'aria-current': a.chave === chave ? 'true' : 'false', onclick: () => abrir(a.chave).catch((e) => dizer(e.message, 'erro')) },
      h('span', { class: 'ia-item-topo' }, h('b', {}, a.nome), emblema(a.ativo ? 'ligada' : 'desligada', a.ativo ? 'ok' : 'off')),
      h('span', { class: 'ia-item-meta' }, `${a.modelo} · ${n(a.max_tokens)} tokens · v${a.versao}`),
      a.tem_rascunho ? emblema('rascunho não publicado', 'aviso') : null)));
  return h('nav', { class: 'ia-lista', 'aria-label': 'IAs' },
    grupo('Respondem clientes (n8n)', lista.agentes.filter((a) => a.onde_roda === 'n8n')),
    grupo('Dentro do painel', lista.agentes.filter((a) => a.onde_roda === 'painel')));
}

function campoNumero(rotulo, valor, onInput, { min, max, step = 1, dica } = {}) {
  const id = `ia-c-${Math.random().toString(36).slice(2, 8)}`;
  return h('label', { class: 'ia-campo', for: id }, h('span', {}, rotulo),
    h('input', { id, type: 'number', min, max, step, value: valor ?? '', oninput: (e) => onInput(e.target.value) }),
    dica ? h('small', {}, dica) : null);
}

function desenharGeral() {
  const ag = dados.agente;
  const conhecido = lista.modelos.some((m) => m.id === trabalho.modelo);
  const selId = 'ia-modelo';
  const seletor = h('select', { id: selId, onchange: (e) => { if (e.target.value === '__outro') { $('ia-modelo-outro').hidden = false; $('ia-modelo-outro').focus(); } else { $('ia-modelo-outro').hidden = true; trabalho.modelo = e.target.value; atualizarTudo(); } } },
    lista.modelos.map((m) => h('option', { value: m.id, selected: m.id === trabalho.modelo }, m.rotulo)),
    h('option', { value: '__outro', selected: !conhecido }, 'Outro modelo (digitar o identificador)…'));
  const outro = h('input', { id: 'ia-modelo-outro', type: 'text', placeholder: 'ex.: claude-haiku-5-5', hidden: conhecido, value: conhecido ? '' : trabalho.modelo, maxlength: 80, 'aria-label': 'Identificador do modelo',
    oninput: (e) => { trabalho.modelo = e.target.value.trim(); atualizarTudo(); } });
  const extras = Object.keys(dados.publicado.extras ?? {}).concat(Object.keys(trabalho.extras)).filter((k, i, v) => v.indexOf(k) === i && lista.extras_rotulos[k]);
  return h('section', { class: 'cartao ia-bloco' },
    h('header', { class: 'cartao-cabeca' }, h('div', {}, h('h2', {}, '1 · Geral'), h('p', { class: 'cartao-sub' }, ag.onde_roda === 'n8n' ? 'Valem para o fluxo do n8n assim que a configuração for publicada (ele lê daqui a cada e-mail).' : 'Valem no painel em até 1 minuto depois de publicar.'))),
    h('div', { class: 'ia-grade' },
      h('label', { class: 'ia-campo ia-campo--interruptor' },
        h('input', { type: 'checkbox', checked: trabalho.ativo, onchange: (e) => { trabalho.ativo = e.target.checked; atualizarTudo(); } }),
        h('span', {}, h('b', {}, trabalho.ativo ? 'IA ligada' : 'IA desligada'), h('small', {}, ag.onde_roda === 'n8n' ? 'Desligada: o fluxo não busca nem responde e-mails, mesmo com o fluxo ativo no n8n.' : 'Desligada: o recurso para de usar IA e avisa na tela.'))),
      h('div', { class: 'ia-campo' }, h('label', { for: selId }, 'Modelo'), seletor, outro),
      campoNumero('Limite de tokens da resposta', trabalho.max_tokens, (v) => { trabalho.max_tokens = v === '' ? '' : Number(v); atualizarTudo(); }, { min: 50, max: 64000, step: 50, dica: `Teto do que o modelo pode escrever. ≈ ${n(Math.round((Number(trabalho.max_tokens) || 0) * 0.75))} palavras. Resposta cortada = aumentar aqui.` }),
      campoNumero('Temperatura (opcional)', trabalho.temperatura ?? '', (v) => { trabalho.temperatura = v === '' ? null : Number(v); atualizarTudo(); }, { min: 0, max: 1, step: 0.05, dica: '0 = mais previsível; 1 = mais criativo. Vazio = padrão do modelo.' }),
      extras.map((k) => campoNumero(lista.extras_rotulos[k], trabalho.extras[k] ?? '', (v) => { if (v === '') delete trabalho.extras[k]; else trabalho.extras[k] = Number(v); atualizarTudo(); },
        { min: lista.extras_limites[k][0], max: lista.extras_limites[k][1], dica: `Entre ${n(lista.extras_limites[k][0])} e ${n(lista.extras_limites[k][1])}.` }))));
}

function resumoEtapas() {
  const ativas = trabalho.etapas.filter((e) => e.ativa);
  const car = montarLocal(trabalho.etapas).length;
  return `${ativas.length} de ${trabalho.etapas.length} etapas ligadas · ${n(car)} caracteres ≈ ${n(aproxTokens('x'.repeat(car)))} tokens por e-mail`;
}

function mover(i, d) { const j = i + d; if (j < 0 || j >= trabalho.etapas.length) return; const [e] = trabalho.etapas.splice(i, 1); trabalho.etapas.splice(j, 0, e); abertas = new Set([...abertas].map((k) => (k === i ? j : k === j ? i : k))); desenharEtapas(); atualizarTudo(); }

function cartaoEtapa(e, i) {
  const aberta = abertas.has(i) || (filtro && true);
  const corpo = h('div', { class: 'ia-etapa-corpo' },
    h('label', { class: 'ia-campo' }, h('span', {}, 'Para que serve (só aparece aqui, não vai ao modelo)'), h('input', { type: 'text', maxlength: 300, value: e.descricao, oninput: (ev) => { e.descricao = ev.target.value; atualizarTudo(); } })),
    h('label', { class: 'ia-campo' }, h('span', {}, 'Texto da etapa (vai ao modelo)'),
      h('textarea', { rows: Math.min(28, Math.max(6, String(e.texto).split('\n').length + 1)), spellcheck: 'false', oninput: (ev) => { e.texto = ev.target.value; atualizarTudo(false); } }, e.texto)),
    h('div', { class: 'ia-etapa-acoes' },
      h('label', { class: 'ia-check' }, h('input', { type: 'checkbox', checked: e.com_cabecalho, onchange: (ev) => { e.com_cabecalho = ev.target.checked; atualizarTudo(); } }), 'Mostrar o título como cabeçalho (=== TÍTULO ===) no prompt'),
      h('span', { class: 'ia-etapa-botoes' },
        h('button', { type: 'button', class: 'btn', onclick: () => { trabalho.etapas.splice(i + 1, 0, { ...clone(e), titulo: `${e.titulo} (cópia)` }); abertas = new Set([i + 1]); desenharEtapas(); atualizarTudo(); } }, 'Duplicar'),
        h('button', { type: 'button', class: 'btn btn-perigo', onclick: () => { if (confirm(`Remover a etapa "${e.titulo}"? (Só some do rascunho; a versão publicada continua até você publicar.)`)) { trabalho.etapas.splice(i, 1); abertas = new Set(); desenharEtapas(); atualizarTudo(); } } }, 'Remover'))));
  const det = h('details', { class: 'ia-etapa', 'data-ativa': e.ativa ? '1' : '0', open: aberta },
    h('summary', {},
      h('span', { class: 'ia-etapa-num' }, String(i + 1)),
      h('input', { type: 'text', class: 'ia-etapa-titulo', value: e.titulo, maxlength: 120, 'aria-label': `Título da etapa ${i + 1}`, onclick: (ev) => ev.stopPropagation(), onkeydown: (ev) => ev.stopPropagation(), oninput: (ev) => { e.titulo = ev.target.value; atualizarTudo(); } }),
      h('span', { class: 'ia-etapa-info' }, `${n(e.texto.length)} car.`),
      h('label', { class: 'ia-interruptor', title: 'Ligar/desligar esta etapa no prompt', onclick: (ev) => ev.stopPropagation() }, h('input', { type: 'checkbox', checked: e.ativa, 'aria-label': `Etapa ${i + 1} ligada`, onchange: (ev) => { e.ativa = ev.target.checked; det.dataset.ativa = e.ativa ? '1' : '0'; atualizarTudo(); } }), h('span', {}, e.ativa ? 'ligada' : 'desligada')),
      h('button', { type: 'button', class: 'btn btn-icone', title: 'Subir', 'aria-label': 'Subir etapa', disabled: i === 0, onclick: (ev) => { ev.preventDefault(); mover(i, -1); } }, '↑'),
      h('button', { type: 'button', class: 'btn btn-icone', title: 'Descer', 'aria-label': 'Descer etapa', disabled: i === trabalho.etapas.length - 1, onclick: (ev) => { ev.preventDefault(); mover(i, 1); } }, '↓')),
    h('p', { class: 'ia-etapa-desc' }, e.descricao || 'Sem descrição.'),
    corpo);
  det.addEventListener('toggle', () => { if (det.open) abertas.add(i); else abertas.delete(i); });
  return det;
}

function desenharEtapas() {
  const alvo = $('ia-etapas'); if (!alvo) return;
  alvo.replaceChildren();
  const q = filtro.trim().toLowerCase();
  let vistas = 0;
  trabalho.etapas.forEach((e, i) => {
    if (q && !(`${e.titulo}\n${e.descricao}\n${e.texto}`.toLowerCase().includes(q))) return;
    vistas++; alvo.append(cartaoEtapa(e, i));
  });
  if (!vistas) alvo.append(h('p', { class: 'vazio-suave' }, q ? 'Nenhuma etapa tem esse texto.' : 'Nenhuma etapa. Use "+ Nova etapa".'));
}

function desenharPrompt() {
  return h('section', { class: 'cartao ia-bloco' },
    h('header', { class: 'cartao-cabeca' },
      h('div', {}, h('h2', {}, '2 · Prompt por etapas'), h('p', { class: 'cartao-sub' }, 'O modelo recebe as etapas ligadas, nesta ordem, uma depois da outra. Cada etapa é um bloco de regras; desligue uma para testar sem ela.')),
      h('div', { class: 'ia-barra' },
        h('input', { type: 'search', class: 'ia-busca', placeholder: 'Buscar nas etapas…', 'aria-label': 'Buscar nas etapas', value: filtro, oninput: (e) => { filtro = e.target.value; desenharEtapas(); } }),
        h('button', { type: 'button', class: 'btn', onclick: () => { abertas = new Set(trabalho.etapas.map((_, i) => i)); desenharEtapas(); } }, 'Abrir todas'),
        h('button', { type: 'button', class: 'btn', onclick: () => { abertas = new Set(); desenharEtapas(); } }, 'Recolher'),
        h('button', { type: 'button', class: 'btn btn-forte ia-btn-menor', onclick: () => { trabalho.etapas.push({ titulo: 'Nova etapa', descricao: '', texto: '', com_cabecalho: true, ativa: true }); abertas = new Set([trabalho.etapas.length - 1]); filtro = ''; desenharEtapas(); atualizarTudo(); } }, '+ Nova etapa'))),
    h('p', { class: 'ia-resumo', id: 'ia-resumo' }, resumoEtapas()),
    h('div', { id: 'ia-etapas', class: 'ia-etapas' }));
}

function desenharPrevia() {
  const det = h('details', { class: 'cartao ia-bloco ia-previa' },
    h('summary', {}, h('h2', {}, '3 · Prévia do prompt montado'), h('span', { class: 'cartao-sub' }, 'O texto exato que vai ao modelo, com as etapas ligadas.')),
    h('div', { class: 'ia-barra' }, h('button', { type: 'button', class: 'btn', onclick: async () => { try { await navigator.clipboard.writeText(montarLocal(trabalho.etapas)); dizer('Prompt copiado.', 'ok'); } catch { dizer('Não consegui copiar.', 'erro'); } } }, 'Copiar')),
    h('pre', { id: 'ia-previa-texto', class: 'ia-pre' }, 'Abra para ver…'));
  det.addEventListener('toggle', () => { if (det.open) atualizarPrevia(); });
  return det;
}
function atualizarPrevia() {
  const pre = $('ia-previa-texto'); if (!pre || !pre.closest('details').open) return;
  clearTimeout(timerPrevia);
  timerPrevia = setTimeout(async () => {
    try { const r = await chamar('/api/ia-config/previa', { metodo: 'POST', corpo: { etapas: trabalho.etapas } }); pre.textContent = r.prompt || '(vazio)'; }
    catch (e) { pre.textContent = `Não consegui montar a prévia: ${e.message}`; }
  }, 500);
}

function desenharTeste() {
  const msg = h('textarea', { id: 'ia-teste-msg', rows: 5, maxlength: 8000, placeholder: 'Cole aqui um e-mail de cliente (ou escreva um). Ex.: "Hi, I want my money back, the product did nothing."' });
  const usar = h('select', { id: 'ia-teste-usar', 'aria-label': 'Qual versão testar' }, h('option', { value: 'rascunho' }, 'Testar o rascunho (o que estou editando, depois de salvo)'), h('option', { value: 'publicado' }, 'Testar a versão publicada'));
  const saida = h('div', { id: 'ia-teste-saida', class: 'ia-teste-saida', 'aria-live': 'polite' });
  const btn = h('button', { type: 'button', class: 'btn btn-forte ia-btn-menor', onclick: async () => {
    btn.disabled = true; saida.replaceChildren(h('p', { class: 'cartao-sub' }, 'Consultando o modelo…'));
    try {
      if (usar.value === 'rascunho' && sujo()) throw new Error('Salve o rascunho antes de testar (o teste usa o que está salvo).');
      const r = await chamar(`/api/ia-config/${chave}/testar`, { metodo: 'POST', corpo: { mensagem: msg.value, usar: usar.value } });
      saida.replaceChildren(
        h('p', { class: 'cartao-sub' }, `Versão testada: ${r.usou} · modelo ${r.modelo} · ${r.ms} ms · ${r.uso ? `${n(r.uso.input_tokens)} tokens de entrada, ${n(r.uso.output_tokens)} de saída` : 'uso não informado'}${r.parou_por === 'max_tokens' ? ' · ⚠ CORTADA pelo limite de tokens' : ''}`),
        r.json ? h('dl', { class: 'ia-json' }, Object.entries(r.json).flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, typeof v === 'string' ? v : JSON.stringify(v))])) : h('pre', { class: 'ia-pre' }, r.texto || '(sem texto)'),
        h('p', { class: 'cartao-sub' }, 'Nada foi enviado a ninguém.'));
    } catch (e) { saida.replaceChildren(h('p', { class: 'ia-erro' }, e.message)); } finally { btn.disabled = false; }
  } }, 'Rodar teste');
  return h('section', { class: 'cartao ia-bloco' },
    h('header', { class: 'cartao-cabeca' }, h('div', {}, h('h2', {}, '4 · Testar'), h('p', { class: 'cartao-sub' }, 'Roda o Claude com esta configuração e a mensagem abaixo. Não envia e-mail nem grava nada em cliente; gasta tokens como uma chamada normal. O contexto do pedido (rastreio, valor, ficha do produto) que o fluxo real injeta não entra no teste.'))),
    msg, h('div', { class: 'ia-barra' }, usar, btn), saida);
}

function desenharHistorico() {
  const alvo = h('div', { id: 'ia-historico' }, h('p', { class: 'vazio-suave' }, 'Abra para carregar…'));
  const det = h('details', { class: 'cartao ia-bloco' }, h('summary', {}, h('h2', {}, '5 · Histórico de versões'), h('span', { class: 'cartao-sub' }, 'Cada publicação guarda a versão inteira. Restaurar copia para o rascunho; nada muda no ar até publicar.')), alvo);
  det.addEventListener('toggle', async () => {
    if (!det.open) return;
    try {
      const r = await chamar(`/api/ia-config/${chave}/historico`);
      alvo.replaceChildren(h('table', { class: 'sup-tabela ia-tab' },
        h('thead', {}, h('tr', {}, ['Versão', 'Quando', 'Quem', 'Modelo', 'Tokens', 'Etapas', 'O que mudou', ''].map((t) => h('th', { scope: 'col' }, t)))),
        h('tbody', {}, r.versoes.map((v) => h('tr', {},
          h('td', {}, `v${v.versao}${v.versao === dados.agente.versao ? ' (no ar)' : ''}`), h('td', {}, dataHora(v.publicado_em)), h('td', {}, v.publicado_por ?? '—'), h('td', {}, v.modelo), h('td', {}, n(v.max_tokens)), h('td', {}, v.etapas), h('td', {}, v.motivo ?? '—'),
          h('td', {}, v.versao === dados.agente.versao ? null : h('button', { type: 'button', class: 'btn', onclick: async () => {
            if (sujo() && !confirm('Há alterações não salvas. Restaurar substitui o rascunho. Continuar?')) return;
            try { await chamar(`/api/ia-config/${chave}/restaurar`, { metodo: 'POST', corpo: { versao: v.versao } }); await recarregar(); dizer(`Versão ${v.versao} copiada para o rascunho. Revise e publique.`, 'ok'); } catch (e) { dizer(e.message, 'erro'); }
          } }, 'Restaurar')))))));
    } catch (e) { alvo.replaceChildren(h('p', { class: 'ia-erro' }, e.message)); }
  });
  return det;
}

function desenharRodape() {
  const motivo = h('input', { id: 'ia-motivo', type: 'text', maxlength: 300, placeholder: 'O que mudou? (opcional, vai para o histórico)', 'aria-label': 'O que mudou' });
  return h('div', { class: 'ia-rodape', role: 'region', 'aria-label': 'Salvar e publicar' },
    h('p', { id: 'ia-aviso', class: 'ia-aviso', 'aria-live': 'polite', 'data-tom': aviso.tipo }, aviso.texto),
    h('span', { id: 'ia-estado', class: 'ia-estado' }),
    motivo,
    h('button', { type: 'button', class: 'btn btn-fantasma', id: 'ia-descartar', onclick: descartar }, 'Descartar alterações'),
    h('button', { type: 'button', class: 'btn', id: 'ia-salvar', onclick: salvar }, 'Salvar rascunho'),
    h('button', { type: 'button', class: 'btn btn-forte ia-btn-menor', id: 'ia-publicar', onclick: publicarAgora }, 'Publicar'));
}

function desenhar() {
  const ag = dados.agente;
  raiz().replaceChildren(
    h('div', { class: 'ia-pagina' },
      desenharLista(),
      h('div', { class: 'ia-editor' },
        h('header', { class: 'ia-editor-topo' },
          h('div', {}, h('h2', {}, ag.nome), h('p', { class: 'cartao-sub' }, ag.descricao)),
          h('div', { class: 'ia-selos' }, emblema(ag.onde_roda === 'n8n' ? 'roda no n8n' : 'roda no painel', 'neutro'), emblema(`versão ${ag.versao}`, 'neutro'), ag.atualizado_por ? emblema(`publicada por ${ag.atualizado_por} em ${dataHora(ag.atualizado_em)}`, 'neutro') : null)),
        ag.onde_roda === 'n8n' ? h('p', { class: 'ia-alerta' }, 'Esta IA escreve e envia e-mail direto ao cliente, sem revisão humana. Teste antes de publicar e publique uma mudança de cada vez.') : null,
        desenharGeral(), desenharPrompt(), desenharPrevia(), desenharTeste(), desenharHistorico(), desenharRodape())));
  desenharEtapas(); atualizarTudo(false);
}

/** Atualiza o que depende do estado (contadores, botões, prévia). `reescreverResumo=false` evita redesenhar enquanto digita. */
function atualizarTudo() {
  const r = $('ia-resumo'); if (r) r.textContent = resumoEtapas();
  const s = sujo();
  const st = $('ia-estado'); if (st) st.textContent = s ? '● alterações não salvas' : (dados?.rascunho ? '● rascunho salvo, não publicado' : '✓ igual ao que está no ar');
  const sv = $('ia-salvar'), ds = $('ia-descartar'), pb = $('ia-publicar');
  if (sv) sv.disabled = !s || ocupado;
  if (ds) ds.disabled = !(s || dados?.rascunho) || ocupado;
  if (pb) pb.disabled = ocupado || s || !dados?.rascunho;   // só publica o que está salvo como rascunho
  if (pb) pb.title = s ? 'Salve o rascunho antes de publicar.' : (!dados?.rascunho ? 'Nada a publicar: não há alterações.' : 'Publicar o rascunho');
  atualizarPrevia();
}

/* ───────────────────────────  ações  ─────────────────────────── */
async function recarregar() { await carregarLista(); const c = chave; chave = null; await abrir(c); }
async function salvar() {
  ocupado = true; atualizarTudo(); dizer('Salvando…');
  try {
    await chamar(`/api/ia-config/${chave}/rascunho`, { metodo: 'PUT', corpo: trabalho });
    dados = await chamar(`/api/ia-config/${chave}`); base = JSON.stringify(trabalho);
    await carregarLista(); dizer('Rascunho salvo. Nada mudou no ar.', 'ok');
  } catch (e) { dizer(e.message, 'erro'); } finally { ocupado = false; desenhar(); }
}
async function descartar() {
  if (!confirm(dados.rascunho ? 'Descartar o rascunho e voltar à versão publicada?' : 'Descartar as alterações não salvas?')) return;
  ocupado = true;
  try { if (dados.rascunho) await chamar(`/api/ia-config/${chave}/rascunho`, { metodo: 'DELETE' }); const c = chave; chave = null; await carregarLista(); await abrir(c); dizer('Alterações descartadas.', 'ok'); }
  catch (e) { dizer(e.message, 'erro'); } finally { ocupado = false; desenhar(); }
}
async function publicarAgora() {
  const ag = dados.agente;
  const msg = ag.onde_roda === 'n8n'
    ? `Publicar nova versão de "${ag.nome}"?\n\nO fluxo do n8n passa a usar este prompt, modelo e limite no próximo e-mail${trabalho.ativo ? ', e a IA fica LIGADA: ela responde clientes sem revisão humana' : ' (a IA continua desligada)'}.`
    : `Publicar nova versão de "${ag.nome}"? Vale no painel em até 1 minuto.`;
  if (!confirm(msg)) return;
  ocupado = true; atualizarTudo(); dizer('Publicando…');
  try {
    const r = await chamar(`/api/ia-config/${chave}/publicar`, { metodo: 'POST', corpo: { motivo: $('ia-motivo')?.value ?? '' } });
    const c = chave; chave = null; await carregarLista(); await abrir(c); dizer(`Publicada: versão ${r.versao}.`, 'ok');
  } catch (e) { dizer(e.message, 'erro'); } finally { ocupado = false; desenhar(); }
}

/* ───────────────────────────  sub-abas do Suporte IA  ─────────────────────────── */
let iniciado = false;
async function iniciarConfig() {
  const alvo = raiz();
  if (!iniciado) {
    iniciado = true;
    alvo.replaceChildren(h('p', { class: 'vazio-suave' }, 'Carregando…'));
    try { await carregarLista(); await abrir(lista.agentes[0].chave); }
    catch (e) { iniciado = false; alvo.replaceChildren(h('p', { class: 'ia-erro' }, e.message)); }
  }
}
function mostrar(qual) {
  for (const [nome, painel] of [['painel', 'sup-subaba-painel'], ['conversas', 'sup-subaba-conversas'], ['config', 'sup-subaba-config']]) {
    $(painel).hidden = qual !== nome;
    $(`sup-subaba-btn-${nome}`).setAttribute('aria-selected', String(qual === nome));
  }
  try { sessionStorage.setItem('supSubaba', qual); } catch { /* sem armazenamento: tudo bem */ }
  if (qual === 'config') iniciarConfig();
  if (qual === 'conversas') window.dispatchEvent(new CustomEvent('ia-conversas-abrir'));
}
function liberarAdmin() {
  const adm = Boolean(usuarioAtual()?.admin);
  const b = $('sup-subaba-btn-config'); if (b) b.hidden = !adm;
  if (!adm && b && $('sup-subaba-config') && !$('sup-subaba-config').hidden) mostrar('painel');
  return adm;
}
$('sup-subaba-btn-painel')?.addEventListener('click', () => mostrar('painel'));
$('sup-subaba-btn-config')?.addEventListener('click', () => mostrar('config'));
$('sup-subaba-btn-conversas')?.addEventListener('click', () => mostrar('conversas'));
$('aba-btn-suporte')?.addEventListener('click', liberarAdmin);
liberarAdmin();
setTimeout(liberarAdmin, 1500);   // o perfil do usuário chega depois do carregamento do módulo
window.addEventListener('beforeunload', (e) => { if (chave && trabalho && sujo()) { e.preventDefault(); e.returnValue = ''; } });
