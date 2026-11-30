/**
 * MONIT-SPPL — tela "Monitoramento Logístico" (Késsia, 26/11/2026): classificação dos pedidos em aberto em 5 grupos / 24 classes, lista ordenável com
 * filtros, ficha do pedido com a linha do tempo do 17Track, e (módulos à parte) tratativas e prazos. SEMPRE em português.
 * Os textos de negócio (nomes, "como tratar", urgência) vêm da API (`/api/rastreio/monit/config`): a tela não os repete. Todo texto da API entra por textContent.
 */
import { api as apiBase, montarPaginacao } from './emailComum.js';
import { el, fmtData, fmtDataHora, fmtValor, rotPlataforma, campoSelect, campoTexto, criarJanela, selo, mensagem } from './spplComum.js';
import { desenharJornada } from './monitJornada.js';

const BASE = '/api/rastreio/monit';
/** O painel (BFF) devolve o motivo da recusa em `erro`; as telas leem `detail`. Aqui os dois viram `detail`, para a mensagem real chegar à pessoa. */
async function api(rota, opcoes) { const r = await apiBase(rota, opcoes); if (!r.ok && r.dados && !r.dados.detail && r.dados.erro) r.dados.detail = r.dados.erro; return r; }
const estado = {
  cfg: null, leitura: null, resumo: null, dados: null, carregando: false, aba: 'classificacao',
  filtros: { desde: '2026-10-01', reemb: 'sem' },                                  // globais (valem para todas as abas)
  lista: { grupo: '', classe: '', causa: '', q: '', fulfillment: '', plataforma: '', tratado: '', multi: false, ordem: 'dias_desde_evento', dir: 'desc', pagina: 1 },
  selecionados: new Set(), tamanho: 100,
  semEmail: new Set(),   // pedidos já vistos nas listas que NÃO têm e-mail do cliente (para o contador da seleção)
};
let raiz = null; let temporizador = null; let iniciado = false; let tokenLista = 0; let msgEl = null;
const modulos = {};   // módulos carregados sob demanda (tratativas, prazos, indicadores)
const ARQUIVOS = { tratativas: './monitTratativas.js', prazos: './monitPrazos.js', indicadores: './monitIndicadores.js', email: './monitEmail.js' };
/** Importa e inicia um módulo uma única vez. `raizDe` = onde ele desenha (aba ou bloco). */
async function modulo(nome, raizDe) {
  if (modulos[nome]) return modulos[nome];
  const m = await import(ARQUIVOS[nome]); modulos[nome] = m;
  m.iniciar({ raiz: raizDe ?? raiz.querySelector(`.mon-painel[data-aba=${nome}]`), estado, api, abrirFicha, parametros, filtrarPor, abrirEmailPadrao });
  return m;
}

const CSS = `
.mon-topo { display: flex; flex-wrap: wrap; gap: 10px 16px; align-items: flex-end; justify-content: space-between; margin: 0 0 12px; }
.mon-topo .sppl-filtros { margin: 0; }
.mon-lido { font-size: 12px; color: var(--tinta-fraca); display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
.mon-lido b { color: var(--tinta); font-variant-numeric: tabular-nums; }
.mon-seg { display: inline-flex; border: 1px solid var(--borda); border-radius: 10px; overflow: hidden; }
.mon-seg button { appearance: none; border: 0; background: var(--superficie-2, var(--superficie)); color: var(--tinta); padding: 7px 12px; font: inherit; font-size: 12px; cursor: pointer; border-right: 1px solid var(--borda); }
.mon-seg button:last-child { border-right: 0; }
.mon-seg button[aria-pressed="true"] { background: color-mix(in srgb, var(--st-em-dia) 18%, var(--superficie)); font-weight: 600; }
.mon-abas { display: flex; gap: 6px; margin: 0 0 14px; border-bottom: 1px solid var(--borda); }
.mon-abas button { appearance: none; border: 0; background: none; color: var(--tinta-fraca); padding: 8px 14px; font: inherit; font-size: 13px; cursor: pointer; border-bottom: 2px solid transparent; margin-bottom: -1px; }
.mon-abas button[aria-selected="true"] { color: var(--tinta); border-bottom-color: var(--st-em-dia); font-weight: 600; }
.mon-grupos { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 10px; margin: 0 0 12px; }
.mon-grupo { appearance: none; text-align: left; border: 1px solid var(--borda); border-radius: 12px; background: var(--superficie-2, var(--superficie)); padding: 12px 14px; cursor: pointer; color: var(--tinta); font: inherit; }
.mon-grupo:hover { border-color: var(--eixo); }
.mon-grupo[aria-pressed="true"] { border-color: var(--st-em-dia); box-shadow: 0 0 0 2px color-mix(in srgb, var(--st-em-dia) 25%, transparent); }
.mon-grupo b { font: 600 24px/1.1 var(--fonte-mono); font-variant-numeric: tabular-nums; }
.mon-grupo small { display: block; color: var(--tinta-fraca); font-size: 11px; margin-top: 2px; }
.mon-grupo .mon-nome { display: flex; justify-content: space-between; gap: 8px; font-size: 12.5px; font-weight: 600; margin-bottom: 6px; }
.mon-pilha { display: flex; height: 8px; border-radius: 6px; overflow: hidden; background: var(--trilho); margin-top: 8px; }
.mon-pilha i { display: block; height: 100%; }
.mon-avisos { display: flex; flex-wrap: wrap; gap: 8px; margin: 0 0 12px; }
.mon-aviso { border: 1px solid #E0A526; background: color-mix(in srgb, #E0A526 14%, var(--superficie)); border-radius: 10px; padding: 7px 12px; font-size: 12.5px; cursor: pointer; color: var(--tinta); font: inherit; font-size: 12.5px; }
.mon-todo { border: 1px solid var(--borda); border-radius: 12px; padding: 12px 14px; margin: 0 0 14px; background: var(--superficie-2, var(--superficie)); }
.mon-todo summary { cursor: pointer; font-weight: 600; font-size: 13px; }
.mon-barra { display: grid; grid-template-columns: minmax(150px, 260px) 1fr 90px; gap: 10px; align-items: center; width: 100%; appearance: none; border: 0; background: none; padding: 3px 0; text-align: left; cursor: pointer; color: var(--tinta); font: inherit; font-size: 12.5px; }
.mon-barra:hover { background: color-mix(in srgb, var(--tinta) 5%, transparent); }
.mon-barra .mon-trilho { height: 10px; border-radius: 6px; background: var(--trilho); overflow: hidden; }
.mon-barra .mon-trilho i { display: block; height: 100%; border-radius: 6px; }
.mon-barra span:last-child { text-align: right; font-variant-numeric: tabular-nums; color: var(--tinta-fraca); }
.mon-gtit { font-size: 11px; text-transform: uppercase; letter-spacing: .05em; color: var(--tinta-fraca); margin: 10px 0 3px; }
.mon-tabela th[data-ordem] { cursor: pointer; user-select: none; white-space: nowrap; }
.mon-tabela th[data-ordem]:hover { color: var(--st-em-dia); }
.mon-tabela td { vertical-align: top; }
.mon-tabela .mon-pt { max-width: 280px; }
.mon-cl { display: inline-block; padding: 1px 8px; border-radius: 999px; font-size: 11.5px; border: 1px solid var(--borda); white-space: nowrap; }
/* Suporte Ativo (aba Tratativas): mesmo desenho do painel da Késsia — faixa azul no título, colunas coloridas por grupo, lista em cartão claro. Cartões claros nos dois temas. */
.mt-cartao { color-scheme: light; padding: 0 !important; border: 0 !important; border-radius: 18px; overflow: hidden; background: #fff; color: #141633; box-shadow: 0 6px 20px rgba(18, 22, 51, .14); }
.mt-faixa { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 14px; padding: 12px 18px; background: linear-gradient(90deg, #1D24B0, #3B44D6); }
.mt-faixa h4 { margin: 0; font-size: 13px; letter-spacing: .07em; text-transform: uppercase; color: #fff; }
.mt-faixa span { color: #C9CCFF; font-size: 11.5px; }
.mt-faixa--lista { padding: 14px 18px; }
.mt-faixa--lista span { flex-basis: 100%; order: 3; }
.mt-modelos { order: 2; margin-left: auto; appearance: none; border: 0; border-radius: 999px; padding: 7px 16px; font: inherit; font-size: 12.5px; font-weight: 700; color: #C2552C; background: #fff; cursor: pointer; box-shadow: 0 2px 8px rgba(0, 0, 0, .15); }
.mt-modelos:hover { background: #FFF3EE; }
.mt-grade { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 13rem), 1fr)); gap: 12px; padding: 14px; }
.mt-col { --g-c: #3A3F5C; align-self: start; background: color-mix(in srgb, var(--g-c) 12%, #fff); border: 1px solid color-mix(in srgb, var(--g-c) 45%, transparent); border-radius: 14px; overflow: hidden; padding-bottom: 6px; }
.mt-col-t { margin: 0 0 6px; padding: 8px 12px; background: var(--g-c); color: #fff; font-size: 11px; font-weight: 700; letter-spacing: .07em; text-transform: uppercase; }
.mt-col.g-logistica .mt-col-t { color: #141A86; }
.mt-item { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 0 6px; align-items: center; width: calc(100% - 12px); margin: 1px 6px; padding: 6px 8px; text-align: left; font: inherit; font-size: 12px; color: #141633; background: rgba(255, 255, 255, .7); border: 0; border-radius: 8px; cursor: pointer; }
.mt-item:hover { background: #fff; }
.mt-item[aria-pressed="true"] { background: #fff; box-shadow: inset 0 0 0 2px var(--g-c); }
.mt-item .nm { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mt-item .ct { font-weight: 700; background: #fff; border-radius: 999px; padding: 1px 8px; font-size: 11px; font-variant-numeric: tabular-nums; }
.mt-item .barra { grid-column: 1 / -1; height: 4px; margin-top: 4px; border-radius: 2px; background: color-mix(in srgb, var(--g-c) 20%, #fff); overflow: hidden; }
.mt-item .barra i { display: block; height: 100%; background: var(--g-c); }
.mt-filtros { margin: 0 !important; padding: 12px 16px; background: color-mix(in srgb, #8FA3F2 14%, #fff); border-bottom: 1px solid color-mix(in srgb, #8FA3F2 35%, transparent); color: #3A3F5C; }
.mt-contagem { margin-left: auto; font-weight: 700; font-size: 12.5px; color: #1D24B0; background: #fff; border-radius: 999px; padding: 4px 12px; }
.mt-cartao .sppl-acoes { padding: 12px 16px 0; }
.mt-cartao .tabela-envolve { padding: 8px 16px 14px; color: #141633; }
.mt-cartao > .cartao-sub { padding: 0 16px 14px; }
.mt-cartao .cartao-sub, .mt-cartao .sppl-acoes span { color: #5B6078; }
.mt-cartao table { background: #fff; color: #141633; }
.mt-cartao th { background: #F3F4FB; color: #3A3F5C; border-color: #E4E6F2; }
.mt-cartao td { color: #141633; border-color: #E4E6F2; }
.mt-cartao tbody tr:hover td { background: #F3F4FB; }
.mt-cartao .mon-vazio { color: #5B6078; }
.mt-cartao input[type="search"], .mt-cartao select { background: #fff; color: #141633; border: 1px solid color-mix(in srgb, #8FA3F2 55%, transparent); border-radius: 10px; }
.mt-filtros label, .mt-filtros .campo-rotulo { color: #3A3F5C; }
.mt-cartao .btn { background: #fff; color: #1D24B0; border: 1px solid #C9CCFF; }
.mt-cartao .btn:hover:not(:disabled) { background: #EEF0FF; }
.mt-cartao .btn-forte { background: #1D24B0; color: #fff; border-color: #1D24B0; }
.mt-cartao .btn:disabled { opacity: .5; }
.mt-cartao input[type="checkbox"] { accent-color: #1D24B0; }
.mt-kpi { background: color-mix(in srgb, #8FA3F2 12%, #fff) !important; border: 1px solid color-mix(in srgb, #8FA3F2 35%, transparent) !important; border-radius: 14px !important; color: #3A3F5C; }
.mt-kpi b { color: #1D24B0 !important; }
.mt-kpi span { color: #5B6078 !important; }
.mt-kpi.ok { background: #E6F9EE !important; border-color: color-mix(in srgb, #2FA866 55%, transparent) !important; }
.mt-kpi.ok b { color: #0E4A27 !important; }
.mt-kpi.aberto { background: color-mix(in srgb, #3A3F5C 6%, #fff) !important; border-color: color-mix(in srgb, #3A3F5C 18%, transparent) !important; }
.mt-kpi.aberto b { color: #3A3F5C !important; }
.mt-kpi.perdido { background: #FBEAE3 !important; border-color: color-mix(in srgb, #C2552C 35%, transparent) !important; }
.mt-kpi.perdido b { color: #8F3A19 !important; }
/* ═══ MONIT-SPPL no desenho do painel da Késsia: fundo azul-marinho, faixas azuis, cartões por grupo ═══ */
#monit-raiz { color-scheme: dark; --tinta: #E9ECFF; --tinta-fraca: #AAB2E0; --borda: rgba(143, 163, 242, .28); --eixo: rgba(143, 163, 242, .5); --superficie: #121850; --superficie-2: #121850; --trilho: rgba(255, 255, 255, .14);
  background: #0B1033; color: var(--tinta); border-radius: 24px; padding: 16px; }
.mon-cabeca { display: grid; gap: 14px; margin: 0 0 18px; padding: 16px 22px 12px; border-radius: 20px; color: #fff; background: linear-gradient(90deg, #1D24B0, #2F3BD6); }
.mon-cab-l1, .mon-cab-l2 { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 16px; }
.mon-marca { display: flex; align-items: center; gap: 14px; }
.mon-logo { height: 34px; width: auto; display: block; }
.mon-marca .sep { width: 1px; height: 26px; background: rgba(255, 255, 255, .4); }
.mon-marca .nome { font-size: 12px; font-weight: 700; letter-spacing: .16em; color: #E3E6FF; }
.mon-cabeca .mon-lido { color: #C9CCFF; font-size: 11.5px; }
.mon-cabeca .mon-abas { margin: 0; border: 0; gap: 4px; }
.mon-cabeca .mon-abas button { color: #E3E6FF; font-weight: 600; padding: 8px 12px; border-bottom: 2px solid transparent; }
.mon-cabeca .mon-abas button[aria-selected="true"] { color: #fff; border-bottom-color: #fff; }
.mon-cabeca .sppl-filtros { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 0; }
.mon-pilula { display: inline-flex; align-items: center; gap: 8px; background: #fff; color: #3A3F5C; border-radius: 999px; padding: 4px 6px 4px 14px; font-size: 12px; margin: 0; }
.mon-pilula label, .mon-pilula span { color: #5B6078; font-size: 11.5px; }
.mon-cabeca .mon-pilula, .mon-pilula label, .mon-pilula .campo { display: inline-flex !important; flex-direction: row !important; align-items: center; gap: 8px; margin: 0; }
.mon-pilula input { background: #F1F2FA; color: #141633; border: 0; border-radius: 8px; padding: 3px 6px; font-size: 12px; }
.mon-pilula .btn { background: none; border: 0; color: #1D24B0; font-weight: 700; padding: 4px 10px; }
.mon-pilula .mon-seg { border: 0; background: transparent; }
.mon-pilula .mon-seg button { background: transparent; color: #1D24B0; font-weight: 600; border: 0; border-radius: 999px; padding: 5px 10px; }
.mon-pilula .mon-seg button[aria-pressed="true"] { background: #1D24B0; color: #fff; }

.mon-resumo { display: grid; gap: 14px; margin: 0 0 18px; padding: 14px 16px 16px; border: 2px solid #8FA3F2; border-radius: 22px; background: #0E1442; box-shadow: 0 0 0 4px rgba(143, 163, 242, .12); }
.mon-resumo h3 { margin: 0; display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 12px; font-size: 18px; color: #fff; }
.mon-resumo h3 span { font-size: 12.5px; font-weight: 400; color: #AAB2E0; }
.mon-resumo .mon-grupos { grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 12px; margin: 0; }
@media (max-width: 1150px) { .mon-resumo .mon-grupos { grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); } }
.mon-grupo { position: relative; display: grid; align-content: start; min-height: 118px; padding: 14px 16px 12px; border: 0; border-radius: 16px; background: #3A3F5C; color: #fff; }
.mon-grupo[data-g="logistica"] { background: #8FA3F2; color: #141A86; }
.mon-grupo[data-g="cliente"] { background: #C2552C; }
.mon-grupo[data-g="ok"] { background: #7FE3A0; color: #0E4A27; }
.mon-grupo[aria-pressed="true"] { box-shadow: 0 0 0 3px #fff; }
.mon-grupo .mon-nome { margin: 0 0 6px; padding-right: 34px; text-transform: uppercase; letter-spacing: .06em; font-size: 11.5px; font-weight: 800; }
.mon-grupo .mon-ico { position: absolute; top: 12px; right: 14px; width: 26px; height: 26px; opacity: .5; }
.mon-grupo .mon-num { display: flex; align-items: baseline; gap: 8px; }
.mon-grupo b { font-size: 34px; line-height: 1; font-weight: 800; }
.mon-grupo .mon-pct { font-size: 12px; font-weight: 600; opacity: .85; }
.mon-grupo small { color: inherit; opacity: .9; font-size: 12px; margin-top: 6px; }
.mon-grupo .mon-pilha { background: rgba(255, 255, 255, .25); height: 6px; margin-top: 10px; }
.mon-grupo .mon-pilha i { background: #fff !important; }
.mon-grupo[data-g="logistica"] .mon-pilha, .mon-grupo[data-g="ok"] .mon-pilha { background: rgba(20, 26, 134, .18); }
.mon-grupo[data-g="logistica"] .mon-pilha i, .mon-grupo[data-g="ok"] .mon-pilha i { background: #141A86 !important; }
.mon-resumo .mon-avisos { display: grid; gap: 8px; margin: 0; max-width: 920px; }
.mon-aviso { display: flex; align-items: center; gap: 12px; text-align: left; background: #fff; color: #3A3F5C; border: 0; border-radius: 12px; padding: 9px 14px; font-size: 12px; cursor: pointer; }
.mon-aviso .tag { flex: none; font-size: 10px; font-weight: 800; letter-spacing: .06em; color: #8A8FA8; background: #EEF0F7; border-radius: 6px; padding: 2px 6px; }
.mon-aviso b { flex: none; font-size: 18px; color: #141633; }
.mon-aviso u { color: #1D24B0; }

.mon-todo { margin: 0 0 18px; padding: 0; border: 0; background: none; }
.mon-todo summary { list-style: none; cursor: pointer; display: flex; flex-wrap: wrap; align-items: center; gap: 4px 14px; padding: 14px 18px; border-radius: 20px 20px 0 0; background: linear-gradient(90deg, #1D24B0, #3B44D6); color: #fff; }
.mon-todo:not([open]) summary { border-radius: 20px; }
.mon-todo summary::-webkit-details-marker { display: none; }
.mon-todo summary h3 { margin: 0; font-size: 17px; font-weight: 800; }
.mon-todo summary span { color: #C9CCFF; font-size: 12px; }
.mon-todo summary::after { content: "Recolher ⌃"; margin-left: auto; padding: 6px 14px; border-radius: 999px; background: rgba(255, 255, 255, .18); font-size: 12px; font-weight: 700; }
.mon-todo:not([open]) summary::after { content: "Expandir ⌄"; }
#mon-todo-corpo { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; padding: 18px; background: #0E1442; border: 1px solid var(--borda); border-top: 0; border-radius: 0 0 20px 20px; }
@media (max-width: 900px) { #mon-todo-corpo { grid-template-columns: 1fr; } }
.mon-vg { --g-c: #3A3F5C; display: grid; align-content: start; gap: 2px; padding: 12px 14px; border: 1px solid rgba(143, 163, 242, .18); border-radius: 14px; background: rgba(255, 255, 255, .03); }
.mon-vg-h { display: flex; justify-content: space-between; align-items: center; gap: 10px; margin-bottom: 6px; padding-bottom: 6px; border-bottom: 2px solid var(--g-c); }
.mon-vg-h .mon-gtit { margin: 0; padding: 3px 14px; border-radius: 999px; background: var(--g-c); color: #fff; font-size: 12.5px; font-weight: 800; }
.mon-vg[data-g="logistica"] .mon-gtit { color: #141A86; }
.mon-vg[data-g="ok"] .mon-gtit { color: #0E4A27; }
.mon-vg-h small { color: #AAB2E0; font-size: 12px; }

.mon-secoes { display: grid; gap: 14px; margin: 0 0 18px; }
.mon-faixa-grande { padding: 18px 22px; border-radius: 20px; background: linear-gradient(90deg, #1D24B0, #3B44D6); color: #fff; }
.mon-faixa-grande h3 { margin: 0 0 4px; font-size: 26px; font-weight: 800; }
.mon-faixa-grande p { margin: 0; max-width: 90ch; font-size: 13.5px; opacity: .92; }
.mon-sec { --g-c: #3A3F5C; overflow: hidden; border-radius: 18px; background: color-mix(in srgb, var(--g-c) 22%, #0E1442); border: 1px solid color-mix(in srgb, var(--g-c) 55%, transparent); }
.mon-sec-h { display: flex; align-items: center; gap: 10px; padding: 10px 16px; background: var(--g-c); color: #fff; }
.mon-sec-h h4 { margin: 0; font-size: 17px; }
.mon-sec-h .cnt { padding: 2px 12px; border-radius: 999px; background: rgba(255, 255, 255, .22); font-weight: 800; font-size: 13px; }
.mon-sec-h small { margin-left: auto; opacity: .9; font-size: 12px; }
.mon-sec-h .mon-ico-h { width: 20px; height: 20px; }
.mon-sec[data-g="logistica"] .mon-sec-h { color: #141A86; }
.mon-sec[data-g="ok"] .mon-sec-h { color: #0E4A27; }
.mon-sec-grade { display: flex; flex-wrap: wrap; gap: 10px; padding: 12px; }
.mon-card { position: relative; flex: 1 1 190px; max-width: 270px; display: grid; gap: 4px; text-align: left; padding: 12px; border: 1px solid rgba(255, 255, 255, .1); border-radius: 14px; background: rgba(10, 14, 50, .55); color: #fff; cursor: pointer; }
.mon-card:hover { background: rgba(10, 14, 50, .8); }
.mon-card[aria-pressed="true"] { box-shadow: inset 0 0 0 2px #fff; }
.mon-card .ico { position: absolute; top: 12px; right: 12px; width: 18px; height: 18px; opacity: .45; }
.mon-card .nm { padding-right: 24px; font-size: 13px; font-weight: 700; }
.mon-card .num { font-size: 28px; font-weight: 800; line-height: 1.1; }
.mon-card .pc { font-size: 11.5px; opacity: .75; }
.mon-card .barra { display: block; height: 4px; margin-top: 4px; border-radius: 2px; background: rgba(255, 255, 255, .14); overflow: hidden; }
.mon-card .barra i { display: block; height: 100%; background: var(--g-c); }
.mon-sec[data-g="semrastreio"] .mon-card .barra i, .mon-sec[data-g="devolucao"] .mon-card .barra i { background: #8FA3F2; }

#mon-lista-topo { margin-top: 6px; padding: 14px 18px; border-radius: 20px 20px 0 0; background: linear-gradient(90deg, #1D24B0, #3B44D6); }
#mon-lista-topo h3 { margin: 0 !important; font-size: 17px; font-weight: 800; color: #fff; }
.mon-tabela thead th { background: #D4967A; color: #fff; }
#mon-btn-xlsx { background: #7FE3A0; color: #0E4A27; border: 0; font-weight: 800; }
html.mon-so-leitura [data-operar] { display: none !important; }   /* quem só visualiza não vê os botões de gravar (o servidor também recusa) */
.mon-ficha dl { display: grid; grid-template-columns: max-content 1fr; gap: 3px 14px; margin: 0 0 12px; font-size: 13px; }
.mon-ficha dt { color: var(--tinta-fraca); }
.mon-ficha dd { margin: 0; overflow-wrap: anywhere; }
.mon-ficha h3 { margin: 16px 0 6px; font-size: 13px; }
.mon-caixa { border: 1px solid var(--borda); border-radius: 10px; padding: 10px 12px; margin: 0 0 12px; background: var(--superficie-2, var(--superficie)); font-size: 13px; }
.mon-tl { width: 100%; border-collapse: collapse; font-size: 12.5px; }
.mon-tl th, .mon-tl td { text-align: left; padding: 5px 8px; border-bottom: 1px solid var(--borda); vertical-align: top; }
.mon-tl tr[data-atual="1"] td { background: color-mix(in srgb, var(--st-atrasado) 16%, transparent); }
.mon-tl tr[data-relevante="0"] td { color: var(--tinta-fraca); }
.mon-vazio { color: var(--tinta-fraca); padding: 14px 4px; font-size: 13px; }
`;

const n = (v) => Number(v ?? 0).toLocaleString('pt-BR');
const pct = (v, t) => (t ? `${(100 * v / t).toLocaleString('pt-BR', { maximumFractionDigits: 1 })}%` : '0%');
const hora = (iso) => (iso ? new Date(iso).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—');
const grupoDe = (id) => estado.cfg.grupos.find((g) => g.id === id);
const classeDe = (k) => estado.cfg.classes.find((c) => c.chave === k);
const rotFul = (f) => estado.cfg.rotulo_fulfillment[String(f || '').toLowerCase()] ?? f ?? '—';
const rotPlat = (p) => (p ? rotPlataforma(p) : 'Não identificada');
const seguro = (url) => (typeof url === 'string' && /^https?:\/\//i.test(url) ? url : null);
function link(texto, url) { const u = seguro(url); if (!u) return el('span', texto ?? '—'); const a = el('a', texto); a.href = u; a.target = '_blank'; a.rel = 'noopener noreferrer'; return a; }

/** Parâmetros globais + os da lista, em query string. */
function parametros({ lista = true, extra = {} } = {}) {
  const p = new URLSearchParams();
  const g = estado.filtros; p.set('desde', g.desde); p.set('reemb', g.reemb);
  if (lista) { const l = estado.lista; for (const k of ['grupo', 'classe', 'causa', 'q', 'fulfillment', 'plataforma', 'tratado']) if (l[k]) p.set(k, l[k]); if (l.multi) p.set('multi', '1'); }
  else { const l = estado.lista; for (const k of ['fulfillment', 'plataforma']) if (l[k]) p.set(k, l[k]); }
  for (const [k, v] of Object.entries(extra)) if (v !== undefined && v !== '') p.set(k, v);
  return p.toString();
}

/* ───────────────────────────────  carregamento  ─────────────────────────────── */

async function carregarEstado() { const r = await api(`${BASE}/estado`); if (r.ok) { estado.leitura = r.dados; desenharLido(); } }
function desenharLido() {
  const a = raiz?.querySelector('#mon-lido'); if (!a) return;
  a.replaceChildren(); if (estado.leitura?.erro) a.append(selo('falha na última leitura', 'alto'));
}

async function carregarResumo() {
  const r = await api(`${BASE}/resumo?${parametros({ lista: false })}`);
  if (r.ok) { estado.resumo = r.dados; if (r.dados.lido_em) estado.leitura = { ...(estado.leitura ?? {}), lido_em: r.dados.lido_em }; desenharLido(); desenharBlocos(); desenharVisaoTodo(); desenharSecoes(); modulos.indicadores?.recarregar?.(); }
  else mensagem(msgEl, r.dados?.detail ?? 'Não foi possível carregar o resumo.', true);
}

async function carregarLista() {
  const meu = ++tokenLista;
  const corpo = raiz.querySelector('#mon-corpo'); if (!estado.dados) corpo.replaceChildren(linhaVazia('carregando…'));
  const r = await api(`${BASE}/lista?${parametros({ extra: { ordem: estado.lista.ordem, dir: estado.lista.dir, pagina: estado.lista.pagina, tamanho: estado.tamanho } })}`);
  if (meu !== tokenLista) return;   // chegou uma resposta mais nova
  if (!r.ok) { corpo.replaceChildren(linhaVazia(r.dados?.detail ?? 'Não foi possível carregar a lista.')); return; }
  estado.dados = r.dados; lembrarSemEmail(r.dados.itens); desenharTabela();
}

async function carregarTudo() { await Promise.all([carregarResumo(), carregarLista()]); }

async function atualizarAgora() {
  const b = raiz.querySelector('#mon-atualizar'); b.disabled = true; b.textContent = 'Atualizando…'; mensagem(msgEl, 'Recalculando a classificação (leva alguns segundos)…');
  try {
    const r = await api(`${BASE}/atualizar`, { metodo: 'POST', corpo: {} });
    if (!r.ok) mensagem(msgEl, r.dados?.detail ?? 'Não foi possível atualizar.', true);
    else if (r.dados.ok === false) mensagem(msgEl, `Falha ao recalcular: ${r.dados.erro}`, true);
    else mensagem(msgEl, r.dados.reaproveitada ? 'A leitura tem menos de 20 segundos: nada a refazer.' : `Atualizado: ${n(r.dados.linhas)} pedidos classificados.`);
    await carregarEstado(); await carregarTudo();
    if (modulos[estado.aba]?.recarregar) modulos[estado.aba].recarregar();
  } finally { setTimeout(() => { b.disabled = false; b.textContent = 'Atualizar dados'; }, 4000); }
}

/* ───────────────────────────────  blocos e barras  ─────────────────────────────── */

function filtrarPor({ grupo = '', classe = '', multi = false }, extra = {}) {
  Object.assign(estado.lista, { grupo, classe, causa: '', multi, pagina: 1 }, extra); estado.selecionados.clear();
  sincronizarCampos(); desenharBlocos(); desenharSecoes(); carregarLista(); if ('plataforma' in extra || 'fulfillment' in extra) carregarResumo();
  raiz.querySelector('#mon-lista-topo')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function desenharBlocos() {
  const r = estado.resumo; const caixa = raiz.querySelector('#mon-grupos'); caixa.replaceChildren(); if (!r) return;
  for (const g of estado.cfg.grupos) {
    const total = r.por_grupo[g.id] ?? 0;
    const b = el('button', undefined, 'mon-grupo'); b.type = 'button'; b.dataset.g = g.id; b.setAttribute('aria-pressed', String(estado.lista.grupo === g.id && !estado.lista.classe)); b.title = g.oQueE;
    const num = el('div', undefined, 'mon-num'); num.append(el('b', n(total)), el('span', `${pct(total, r.total)} do total`, 'mon-pct'));
    b.append(icone(g.id), el('div', g.nome, 'mon-nome'), num, el('small', g.dica));
    const pilha = el('div', undefined, 'mon-pilha');
    for (const c of estado.cfg.classes.filter((x) => x.grupo === g.id)) {
      const v = r.por_classe[c.chave] ?? 0; if (!v) continue;
      const seg = el('i'); seg.style.width = `${(100 * v / (total || 1))}%`; seg.style.opacity = String(0.45 + 0.55 * (v / (total || 1))); seg.title = `${c.nome}: ${n(v)}`; pilha.append(seg);
    }
    b.append(pilha);
    b.addEventListener('click', () => filtrarPor(estado.lista.grupo === g.id && !estado.lista.classe ? {} : { grupo: g.id }));
    caixa.append(b);
  }
  const av = raiz.querySelector('#mon-avisos'); av.replaceChildren();
  if (r.verificar) {
    const b = el('button', undefined, 'mon-aviso'); b.type = 'button';
    b.append(el('span', 'Atenção', 'tag'), el('b', n(r.verificar)), el('span', 'dos pedidos de Sem rastreio são "Não encontrado na fulfillment": vendas aprovadas que o SendTrace não ligou a nenhuma fulfillment. Pode ser falha de ligação, não falta de envio; o dev está conferindo. Clique para ver a lista.'));
    b.addEventListener('click', () => filtrarPor({ grupo: 'semrastreio', classe: 'nao_encontrado' })); av.append(b);
  }
  if (r.multi_rastreios) {
    const b = el('button', undefined, 'mon-aviso'); b.type = 'button';
    b.append(el('span', `${n(r.multi_rastreios)} pedidos têm mais de um código de rastreio (possível envio duplicado ou reenvio). `), el('u', 'Ver esses pedidos'));
    b.addEventListener('click', () => filtrarPor({ multi: true })); av.append(b);
  }
}

function desenharVisaoTodo() {
  const r = estado.resumo; const caixa = raiz.querySelector('#mon-todo-corpo'); caixa.replaceChildren(); if (!r) return;
  const tot = raiz.querySelector('#mon-todo-total'); if (tot) tot.textContent = n(r.total);
  const maximo = Math.max(1, ...Object.values(r.por_classe));
  for (const g of estado.cfg.grupos) {
    const classes = estado.cfg.classes.filter((c) => c.grupo === g.id && (r.por_classe[c.chave] ?? 0) > 0); if (!classes.length) continue;
    const sec = el('div', undefined, 'mon-vg'); sec.dataset.g = g.id; sec.style.setProperty('--g-c', COR_GRUPO[g.id] ?? g.cor);
    const cab = el('div', undefined, 'mon-vg-h'); cab.append(el('span', g.nome, 'mon-gtit'), el('small', `${n(r.por_grupo[g.id] ?? 0)} pedidos · ${pct(r.por_grupo[g.id] ?? 0, r.total)} do total`)); sec.append(cab);
    for (const c of classes) {
      const v = r.por_classe[c.chave]; const b = el('button', undefined, 'mon-barra'); b.type = 'button'; b.title = c.comoTratar;
      const tr = el('span', undefined, 'mon-trilho'); const i = el('i'); i.style.width = `${(100 * v / maximo)}%`; i.style.background = COR_BARRA[g.id] ?? g.cor; tr.append(i);
      b.append(el('span', c.nome), tr, el('span', `${n(v)} · ${pct(v, r.total)}`));
      b.addEventListener('click', () => filtrarPor({ grupo: g.id, classe: c.chave }));
      sec.append(b);
    }
    caixa.append(sec);
  }
  if (!caixa.childNodes.length) caixa.append(el('p', 'Nenhum pedido com estes filtros.', 'mon-vazio'));
}

/** Blocos por grupo, com um cartão por classe (tratados/pedidos, % do grupo): clicar abre a lista daquele motivo. */
function desenharSecoes() {
  const r = estado.resumo; const caixa = raiz.querySelector('#mon-secoes'); caixa.replaceChildren(); if (!r) return;
  const faixa = el('div', undefined, 'mon-faixa-grande');
  faixa.append(el('h3', 'Monitoramento Logístico'), el('p', 'Cada pedido em aberto, classificado pelo motivo. Quem tem código de rastreio é classificado pelo que a transportadora escreveu no último evento importante; quem ainda não tem, pela situação na fulfillment (dentro do prazo, atrasado ou não encontrado). Clique num bloco ou card para listar os pedidos daquele motivo e baixar a planilha em Excel, por exemplo para mandar o e-mail padrão de endereço para todos de uma vez.'));
  caixa.append(faixa);
  for (const g of estado.cfg.grupos) {
    const total = r.por_grupo[g.id] ?? 0;
    const sec = el('section', undefined, 'mon-sec'); sec.dataset.g = g.id; sec.style.setProperty('--g-c', COR_GRUPO[g.id] ?? g.cor);
    const h = el('div', undefined, 'mon-sec-h'); h.append(icone(g.id, 'mon-ico-h'), el('h4', g.nome), el('span', n(total), 'cnt'), el('small', g.dica)); sec.append(h);
    const grade = el('div', undefined, 'mon-sec-grade');
    for (const c of estado.cfg.classes.filter((x) => x.grupo === g.id)) {
      const v = r.por_classe[c.chave] ?? 0;
      const card = el('button', undefined, 'mon-card'); card.type = 'button'; card.title = c.comoTratar; card.setAttribute('aria-pressed', String(estado.lista.classe === c.chave));
      const barra = el('span', undefined, 'barra'); const i = el('i'); i.style.width = `${total ? 100 * v / total : 0}%`; barra.append(i);
      card.append(icone(g.id, 'ico'), el('span', c.nome, 'nm'), el('span', n(v), 'num'), el('span', `${pct(v, total)} do grupo`, 'pc'), barra);
      card.addEventListener('click', () => filtrarPor({ grupo: g.id, classe: c.chave })); grade.append(card);
    }
    sec.append(grade); caixa.append(sec);
  }
}

/* ───────────────────────────────  tabela  ─────────────────────────────── */

const linhaVazia = (t) => { const tr = document.createElement('tr'); const td = document.createElement('td'); td.colSpan = 14; td.className = 'mon-vazio'; td.textContent = t; tr.append(td); return tr; };
const celula = (rotulo, conteudo, classe) => { const td = document.createElement('td'); td.dataset.label = rotulo; if (classe) td.className = classe; if (conteudo instanceof Node) td.append(conteudo); else td.textContent = conteudo ?? '—'; return td; };

const COLUNAS = [
  ['Pedido', 'pedido'], ['Cliente', 'nome_cliente'], ['Classificação', 'classe'], ['Causa', null], ['O que a transportadora informou', null], ['Dias desde o evento', 'dias_desde_evento'],
  ['Fulfillment', 'fulfillment'], ['Pagamento', 'plataforma'], ['Reembolso', null], ['E-mails', 'emails_enviados'], ['Código de rastreio', 'rastreio'], ['Data do pedido', 'data_pedido'], ['Dias sem movimentação', 'dias_sem_movimentacao'],
];

function linha(p) {
  const tr = document.createElement('tr'); tr.className = 'sup-linha-clique';
  const marca = document.createElement('input'); marca.type = 'checkbox'; marca.checked = estado.selecionados.has(p.pedido_id); marca.setAttribute('aria-label', `Selecionar o pedido ${p.pedido}`);
  marca.addEventListener('click', (e) => { e.stopPropagation(); if (marca.checked) estado.selecionados.add(p.pedido_id); else estado.selecionados.delete(p.pedido_id); atualizarBarraSelecao(); });
  const tdm = document.createElement('td'); tdm.append(marca); tr.append(tdm);
  const g = grupoDe(p.grupo); const cl = el('span', p.classe_nome, 'mon-cl'); if (g) cl.style.borderColor = g.cor;
  if (p.urgencia) cl.title = p.urgencia;
  tr.append(
    celula('Pedido', p.pedido), celula('Cliente', p.nome_cliente || '—'), celula('Classificação', cl),
    celula('Causa', p.causa ? (classeDe(p.causa)?.nome ?? p.causa) : '—'),
    celula('O que a transportadora informou', p.texto_pt || '—', 'mon-pt'),
    celula('Dias desde o evento', p.dias_desde_evento === null || p.dias_desde_evento === undefined ? '—' : n(p.dias_desde_evento)),
    celula('Fulfillment', rotFul(p.fulfillment)), celula('Pagamento', rotPlat(p.plataforma)), celula('Reembolso', p.reembolso_cb),
    celula('E-mails', p.emails_enviados ? `${p.emails_enviados}${p.tratativas ? ` · ${p.tratativas} trat.` : ''}` : (p.tratativas ? `0 · ${p.tratativas} trat.` : '0')),
    celula('Código de rastreio', p.rastreio ? link(p.rastreio, p.link_rastreio) : '—'),
    celula('Data do pedido', fmtData(p.data_pedido)), celula('Dias sem movimentação', p.dias_sem_movimentacao === null || p.dias_sem_movimentacao === undefined ? '—' : n(p.dias_sem_movimentacao)),
  );
  tr.querySelector('a')?.addEventListener('click', (e) => e.stopPropagation());
  tr.addEventListener('click', () => abrirFicha(p.pedido_id));
  return tr;
}

function desenharTabela() {
  const d = estado.dados; const corpo = raiz.querySelector('#mon-corpo'); corpo.replaceChildren();
  const tit = raiz.querySelector('#mon-lista-titulo');
  const l = estado.lista; const partes = [];
  if (l.classe) partes.push(classeDe(l.classe)?.nome); else if (l.grupo) partes.push(grupoDe(l.grupo)?.nome);
  tit.textContent = `${partes.length ? partes.join(' · ') : 'Todos os pedidos em aberto'} — ${n(d.total)} pedido(s)`;
  if (!d.itens.length) corpo.append(linhaVazia('Nenhum pedido com estes filtros.'));
  for (const p of d.itens) corpo.append(linha(p));
  // cabeçalho com a seta da ordenação
  for (const th of raiz.querySelectorAll('#mon-tabela th[data-ordem]')) { const ativo = th.dataset.ordem === l.ordem; th.dataset.seta = ativo ? (l.dir === 'asc' ? ' ▲' : ' ▼') : ''; th.textContent = th.dataset.rot + th.dataset.seta; }
  const total = Math.max(1, Math.ceil(d.total / estado.tamanho));
  const pag = raiz.querySelector('#mon-paginacao');
  if (d.total > estado.tamanho) montarPaginacao(pag, { pagina: d.pagina, totalPaginas: total, total: d.total, rotuloItem: 'pedido' }, (nova) => { estado.lista.pagina = nova; carregarLista(); });
  else pag.replaceChildren();
  atualizarBarraSelecao();
}

function atualizarBarraSelecao() {
  const m = modulos.tratativas; if (m?.aoMudarSelecao) m.aoMudarSelecao();
  const t = raiz.querySelector('#mon-sel-texto'); if (!t) return;
  const k = estado.selecionados.size;
  const sem = [...estado.selecionados].filter((id) => estado.semEmail.has(id)).length;
  t.textContent = k ? `${n(k)} pedido(s) selecionado(s)${sem ? ` · ${n(sem)} sem e-mail do cliente` : ''}` : 'Nenhum pedido selecionado';
  for (const id of ['mon-btn-limpar', 'mon-btn-tratativa', 'mon-btn-email']) { const b = raiz.querySelector(`#${id}`); if (b) b.hidden = !k; }
  const todos = raiz.querySelector('#mon-marca-todos'); if (todos) todos.checked = Boolean(estado.dados?.itens.length) && estado.dados.itens.every((p) => estado.selecionados.has(p.pedido_id));
}

/** Guarda quais pedidos das listas já carregadas não têm e-mail do cliente (contador da seleção; o editor de e-mail confere de novo no servidor). */
export function lembrarSemEmail(itens) { for (const p of itens ?? []) { if (p.email_cliente) estado.semEmail.delete(p.pedido_id); else estado.semEmail.add(p.pedido_id); } }

/** "Preparar e-mail padrão" para os pedidos selecionados: o mesmo editor serve a lista da Classificação e a da aba Tratativas. */
async function abrirEmailPadrao(aoFinalizar) {
  if (!estado.selecionados.size) return;
  try {
    const m = await modulo('email', raiz);
    await m.abrirEditor([...estado.selecionados], (res) => {
      estado.selecionados.clear(); for (const cb of raiz.querySelectorAll('input[type=checkbox]')) cb.checked = false; atualizarBarraSelecao();
      mensagem(msgEl, res.tipo === 'enviados' ? `${n(res.enfileirados)} e-mail(s) enfileirado(s).` : `${n(res.gravadas)} pedido(s) marcado(s) como enviado(s).`);
      carregarLista(); modulos.tratativas?.recarregar?.(); carregarEstado(); if (aoFinalizar) aoFinalizar(res);
    });
  } catch { mensagem(msgEl, 'Não foi possível abrir o editor de e-mail.', true); }
}

/** Marca TODOS os pedidos do filtro atual (não só os da página): lê as páginas de 500 até acabar (máx. 20 mil). */
async function selecionarTodosDoFiltro() {
  mensagem(msgEl, 'Selecionando todos do filtro…');
  for (let pagina = 1; pagina <= 40; pagina += 1) {
    const r = await api(`${BASE}/lista?${parametros({ extra: { ordem: 'pedido', dir: 'asc', pagina, tamanho: 500 } })}`); if (!r.ok) break;
    for (const p of r.dados.itens) estado.selecionados.add(p.pedido_id);
    lembrarSemEmail(r.dados.itens);
    if (pagina * 500 >= r.dados.total) break;
  }
  for (const cb of raiz.querySelectorAll('#mon-corpo input[type=checkbox]')) cb.checked = true;
  atualizarBarraSelecao(); mensagem(msgEl, `${n(estado.selecionados.size)} pedido(s) selecionado(s).`);
}

function sincronizarCampos() {
  const l = estado.lista; const set = (id, v) => { const e = raiz.querySelector(`#${id}`); if (e) e.value = v; };
  set('mon-f-ful', l.fulfillment); set('mon-f-plat', l.plataforma); set('mon-f-tratado', l.tratado); set('mon-f-q', l.q);
  const sc = raiz.querySelector('#mon-f-causa'); if (sc) sc.value = l.causa;
  const cl = raiz.querySelector('#mon-f-classe'); if (cl) cl.value = l.classe;
  const gr = raiz.querySelector('#mon-f-grupo'); if (gr) gr.value = l.grupo;
}

/* ───────────────────────────────  ficha do pedido  ─────────────────────────────── */

const jan = () => criarJanela('mon-ficha');
export async function abrirFicha(id) {
  const j = jan(); const corpo = j.refazer('Ficha do pedido', 'carregando…'); j.abrir();
  const r = await api(`${BASE}/pedido/${encodeURIComponent(id)}/folha`);
  if (!r.ok) { corpo.append(el('p', r.dados?.detail ?? 'Não foi possível abrir a ficha.', 'mon-vazio')); return; }
  const f = r.dados; const p = f.pedido; const c = f.classificacao;
  const corpo2 = j.refazer(`Pedido ${p.pedido}`, f.aviso ?? (c ? `${c.classe_nome} · classificação calculada em ${hora(c.calculado_em)}` : ''));
  corpo2.classList.add('mon-ficha');
  if (c) {
    const cx = el('div', undefined, 'mon-caixa'); const g = grupoDe(c.grupo);
    cx.append(el('b', `${c.classe_nome}`), el('span', ` · ${g?.nome ?? ''}${c.urgencia ? ` · ${c.urgencia}` : ''}`));
    if (c.causa) cx.append(el('div', `Causa: ${classeDe(c.causa)?.nome ?? c.causa}`));
    if (c.texto_pt) cx.append(el('div', `A transportadora informou: ${c.texto_pt}`));
    if (c.texto_transportadora && c.texto_transportadora !== c.texto_pt) cx.append(el('div', `Texto original: ${c.texto_transportadora}`));
    cx.append(el('div', `Como tratar: ${c.como_tratar}`));
    if (c.motivo_suporte_ativo) cx.append(el('div', `Motivo no Suporte Ativo: ${c.motivo_suporte_ativo}`));
    corpo2.append(cx);
  }
  const dl = el('dl');
  const campo = (t, v) => { dl.append(el('dt', t)); const dd = el('dd'); if (v instanceof Node) dd.append(v); else dd.textContent = v === null || v === undefined || v === '' ? '—' : String(v); dl.append(dd); };
  campo('Cliente', p.nome); campo('E-mail', p.email); campo('Endereço', p.endereco); campo('Produtos', p.produtos);
  campo('Pagamento', rotPlat(p.plataforma)); campo('Valor', p.valor === null || p.valor === undefined ? '—' : fmtValor(p.valor)); campo('Data do pedido', fmtDataHora(p.data_pedido));
  campo('Fulfillment', rotFul(p.fulfillment)); campo('Transportadora', p.transportadora); campo('Status interno', p.status_interno); campo('Último status no 17Track', p.ultimo_status_17t);
  campo('Código de rastreio', p.rastreio ? link(`${p.rastreio} (abrir no 17Track)`, p.link_rastreio) : '—');
  if (c) { campo('Última movimentação real', c.ultima_movimentacao ? `${fmtDataHora(c.ultima_movimentacao)} (${n(c.dias_sem_movimentacao)} dia(s))` : '—'); campo('Reembolso / chargeback', c.reembolso_cb); campo('Outros rastreios', c.outros_rastreios); }
  if (p.reembolsado_em) campo('Reembolsado em', fmtDataHora(p.reembolsado_em)); if (p.chargeback_em) campo('Chargeback em', fmtDataHora(p.chargeback_em));
  campo('E-mails enviados', f.emails.enviados ? `${f.emails.enviados} (${f.emails.tipos ?? ''}) · último em ${fmtDataHora(f.emails.ultimo)}` : '0');
  corpo2.append(dl);

  const jornada = desenharJornada(f.jornada); if (jornada) corpo2.append(jornada);
  corpo2.append(el('h3', 'Linha do tempo'));
  if (!f.eventos.length) corpo2.append(el('p', 'Sem eventos registrados.', 'mon-vazio'));
  else {
    const tab = el('table', undefined, 'mon-tl'); const th = el('thead'); const trh = el('tr');
    for (const h of ['Quando', 'Tipo', 'O que aconteceu', 'Detalhe (original)', 'Local', 'Rastreio']) trh.append(el('th', h));
    th.append(trh); const tb = el('tbody');
    for (const e of f.eventos) {
      const tr = el('tr'); tr.dataset.atual = e.atual ? '1' : '0'; tr.dataset.relevante = e.relevante || e.tipo !== 'Rastreio' ? '1' : '0';
      const tit = el('td'); tit.append(el('span', e.titulo)); if (e.atual) tit.append(document.createTextNode(' '), selo('evento atual', 'alto')); if (e.tipo === 'Rastreio' && e.relevante) tit.title = 'Movimento real: zera os dias sem movimentação';
      tr.append(el('td', fmtDataHora(e.quando)), el('td', e.tipo), tit, el('td', e.detalhe && e.detalhe !== e.titulo ? e.detalhe : ''), el('td', e.local ?? ''), el('td', e.rastreio ?? ''));
      tb.append(tr);
    }
    tab.append(th, tb); const env = el('div', undefined, 'tabela-envolve'); env.append(tab); corpo2.append(env);
  }
  // e-mail padrão deste pedido (o mesmo editor da lista, com um pedido só)
  const bloco = el('div'); bloco.append(el('h3', 'E-mail padrão'));
  const bEm = el('button', 'Preparar e-mail padrão', 'btn btn-forte'); bEm.type = 'button'; bEm.dataset.operar = '1'; bEm.disabled = !p.email; bEm.title = p.email ? '' : 'Este pedido não tem e-mail do cliente.';
  bEm.addEventListener('click', async () => { try { const m = await modulo('email', raiz); await m.abrirEditor([p.pedido_id], () => { abrirFicha(p.pedido_id); carregarLista(); modulos.tratativas?.recarregar?.(); }); } catch { mensagem(msgEl, 'Não foi possível abrir o editor de e-mail.', true); } });
  bloco.append(bEm); corpo2.append(bloco);
  try { const t = await modulo('tratativas'); corpo2.append(t.fichaTratativas(f)); } catch { /* sem o bloco de tratativas */ }
}

/* ───────────────────────────────  montagem  ─────────────────────────────── */

function montarFiltrosLista() {
  const cx = el('div', undefined, 'sppl-filtros'); const cfg = estado.cfg;
  const b = campoTexto('Buscar', { tipo: 'search', max: 80, placeholder: 'Pedido, cliente, e-mail ou código de rastreio', cresce: true }); b.input.id = 'mon-f-q';
  let t0; b.input.addEventListener('input', () => {
    clearTimeout(t0); t0 = setTimeout(() => { estado.lista.q = b.input.value.trim(); estado.lista.pagina = 1; carregarLista(); modulos.indicadores?.buscar(estado.lista.q); }, 600);
  });
  const mk = (rot, id, ops, chave, extra) => { const c = campoSelect(rot, ops, estado.lista[chave], (v) => { estado.lista[chave] = v; if (extra) extra(v); estado.lista.pagina = 1; estado.selecionados.clear(); desenharBlocos(); carregarLista(); if (chave === 'fulfillment' || chave === 'plataforma') carregarResumo(); }); c.select.id = id; return c; };
  const grupo = mk('Grupo', 'mon-f-grupo', [['', 'Todos'], ...cfg.grupos.map((g) => [g.id, g.nome])], 'grupo');
  const classe = mk('Classe', 'mon-f-classe', [['', 'Todas'], ...cfg.classes.map((c) => [c.chave, c.nome])], 'classe');
  const causa = mk('Causa', 'mon-f-causa', [['', 'Todas'], ...cfg.causas.map((k) => [k, classeDe(k)?.nome ?? k])], 'causa');
  const ful = mk('Fulfillment', 'mon-f-ful', [['', 'Todas'], ['redrock', 'RedRock'], ['fullstack', 'FullStack'], ['jetstream', 'JetPack'], ['sem fulfillment', 'Sem fulfillment']], 'fulfillment');
  const plat = mk('Pagamento', 'mon-f-plat', [['', 'Todos'], ['jvzoo', 'JVZoo'], ['vupim', 'Vupim'], ['buygoods', 'BuyGoods'], ['digistore24', 'DigiStore24'], ['__sem', 'Não identificada']], 'plataforma');
  const trat = mk('Tratado', 'mon-f-tratado', [['', 'Todos'], ['sim', 'Tratados (já receberam e-mail)'], ['nao', 'Não tratados']], 'tratado');
  cx.append(b.rotulo, grupo.rotulo, classe.rotulo, causa.rotulo, ful.rotulo, plat.rotulo, trat.rotulo);
  return cx;
}

function montarClassificacao(pai) {
  const avisos = el('div', undefined, 'mon-avisos'); avisos.id = 'mon-avisos';
  const grupos = el('div', undefined, 'mon-grupos'); grupos.id = 'mon-grupos'; grupos.setAttribute('role', 'group'); grupos.setAttribute('aria-label', 'Resumo por grupo');
  const resumo = el('section', undefined, 'mon-resumo'); const rh = el('h3', 'Resumo por grupo'); rh.append(el('span', 'Total de pedidos em cada grupo e quanto representa do todo')); resumo.append(rh, grupos, avisos);
  const todo = el('details', undefined, 'mon-todo'); todo.open = true;
  const sm = el('summary'); const sh = el('h3'); const tt = el('b', '—'); tt.id = 'mon-todo-total'; sh.append('Visão do todo · ', tt, ' pedidos em aberto');
  sm.append(sh, el('span', 'Cada barra é um status, agrupado pelo seu grupo. Clique numa barra para ver os pedidos.')); todo.append(sm); const tc = el('div'); tc.id = 'mon-todo-corpo'; todo.append(tc);
  const secoes = el('div', undefined, 'mon-secoes'); secoes.id = 'mon-secoes';
  const ind = el('div'); ind.id = 'mon-indicadores';
  pai.append(resumo, todo, ind, secoes);

  const topo = el('div'); topo.id = 'mon-lista-topo'; const h = el('h3', 'Todos os pedidos em aberto'); h.id = 'mon-lista-titulo'; h.style.margin = '6px 0'; topo.append(h); pai.append(topo, montarFiltrosLista());
  const barra = el('div', undefined, 'sppl-acoes'); barra.id = 'mon-barra-sel';
  const txt = el('span', 'Nenhum pedido selecionado', 'cartao-sub'); txt.id = 'mon-sel-texto';
  const bLimpar = el('button', 'Limpar seleção', 'btn'); bLimpar.type = 'button'; bLimpar.id = 'mon-btn-limpar'; bLimpar.hidden = true; bLimpar.addEventListener('click', () => { estado.selecionados.clear(); for (const cb of raiz.querySelectorAll('#mon-corpo input[type=checkbox]')) cb.checked = false; atualizarBarraSelecao(); });
  const bReg = el('button', 'Registrar tratativa', 'btn btn-forte'); bReg.type = 'button'; bReg.id = 'mon-btn-tratativa'; bReg.hidden = true; bReg.dataset.operar = '1';
  bReg.addEventListener('click', async () => { try { const t = await modulo('tratativas'); t.abrirFormulario([...estado.selecionados], (r) => { estado.selecionados.clear(); for (const cb of raiz.querySelectorAll('#mon-corpo input[type=checkbox]')) cb.checked = false; atualizarBarraSelecao(); mensagem(msgEl, `${r.gravadas} tratativa(s) registrada(s).`); carregarLista(); modulos.tratativas?.recarregar?.(); }); } catch { mensagem(msgEl, 'Não foi possível abrir o formulário.', true); } });
  const bEmail = el('button', 'Preparar e-mail padrão', 'btn btn-forte'); bEmail.type = 'button'; bEmail.id = 'mon-btn-email'; bEmail.hidden = true; bEmail.dataset.operar = '1'; bEmail.addEventListener('click', () => abrirEmailPadrao());
  const bTodos = el('button', 'Selecionar todos do filtro', 'btn'); bTodos.type = 'button'; bTodos.addEventListener('click', selecionarTodosDoFiltro);
  const bXls = el('button', 'Baixar relatório (.xlsx)', 'btn'); bXls.type = 'button'; bXls.id = 'mon-btn-xlsx';
  bXls.addEventListener('click', async () => { try { const t = await modulo('tratativas'); await t.baixarRelatorio(parametros({ extra: { ordem: estado.lista.ordem, dir: estado.lista.dir } }), msgEl, bXls); } catch { mensagem(msgEl, 'Não foi possível gerar a planilha.', true); } });
  barra.append(txt, bTodos, bEmail, bReg, bLimpar, bXls); pai.append(barra);
  const envolve = el('div', undefined, 'tabela-envolve'); const tab = el('table', undefined, 'tabela tabela--empilha tabela--larga mon-tabela'); tab.id = 'mon-tabela';
  const thead = el('thead'); const trh = el('tr');
  const thm = el('th'); thm.scope = 'col'; const todos = document.createElement('input'); todos.type = 'checkbox'; todos.id = 'mon-marca-todos'; todos.setAttribute('aria-label', 'Selecionar todos os pedidos desta página');
  todos.addEventListener('change', () => { for (const p of estado.dados?.itens ?? []) { if (todos.checked) estado.selecionados.add(p.pedido_id); else estado.selecionados.delete(p.pedido_id); } for (const cb of raiz.querySelectorAll('#mon-corpo input[type=checkbox]')) cb.checked = todos.checked; atualizarBarraSelecao(); });
  thm.append(todos); trh.append(thm);
  for (const [rot, ordem] of COLUNAS) {
    const th = el('th', rot); th.scope = 'col';
    if (ordem) { th.dataset.ordem = ordem; th.dataset.rot = rot; th.title = 'Clique para ordenar'; th.addEventListener('click', () => { if (estado.lista.ordem === ordem) estado.lista.dir = estado.lista.dir === 'desc' ? 'asc' : 'desc'; else { estado.lista.ordem = ordem; estado.lista.dir = 'desc'; } estado.lista.pagina = 1; carregarLista(); }); }
    trh.append(th);
  }
  thead.append(trh); const tbody = el('tbody'); tbody.id = 'mon-corpo'; tbody.append(linhaVazia('carregando…'));
  tab.append(thead, tbody); envolve.append(tab); pai.append(envolve);
  const pag = el('div', undefined, 'paginacao'); pag.id = 'mon-paginacao'; pai.append(pag);
}

async function abrirAba(nome) {
  estado.aba = nome;
  for (const b of raiz.querySelectorAll('.mon-abas button')) b.setAttribute('aria-selected', String(b.dataset.aba === nome));
  for (const p of raiz.querySelectorAll('.mon-painel')) p.hidden = p.dataset.aba !== nome;
  if (nome === 'tratativas' || nome === 'prazos') { try { await modulo(nome); } catch { mensagem(msgEl, `Não foi possível carregar a aba ${nome}.`, true); } }
  modulos[nome]?.abrir?.();
}

const COR_GRUPO = { semrastreio: '#3A3F5C', logistica: '#8FA3F2', cliente: '#C2552C', devolucao: '#3A3F5C', ok: '#7FE3A0' };
const COR_BARRA = { semrastreio: '#6D75E0', logistica: '#8FA3F2', cliente: '#C2552C', devolucao: '#9AA0B8', ok: '#7FE3A0' };
const ICONES = { semrastreio: ['M21 8l-9-5-9 5v8l9 5 9-5V8z', 'M3 8l9 5 9-5', 'M12 13v8'], logistica: ['M1 6h13v10H1z', 'M14 9h5l3 3v4h-8z'], cliente: ['M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2'],
  devolucao: ['M9 14L4 9l5-5', 'M4 9h10a6 6 0 0 1 0 12h-3'], ok: ['M8 12l3 3 5-6'] };
const CIRCULOS = { cliente: [[12, 7, 4]], logistica: [[6, 18, 2], [18, 18, 2]], ok: [[12, 12, 10]] };
/** Ícone de linha do grupo (SVG montado por DOM, sem innerHTML). */
function icone(id, classe = 'mon-ico') {
  const ns = 'http://www.w3.org/2000/svg'; const svg = document.createElementNS(ns, 'svg'); svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('class', classe); svg.setAttribute('aria-hidden', 'true');
  const base = (e) => { e.setAttribute('fill', 'none'); e.setAttribute('stroke', 'currentColor'); e.setAttribute('stroke-width', '1.8'); e.setAttribute('stroke-linecap', 'round'); e.setAttribute('stroke-linejoin', 'round'); svg.append(e); };
  for (const d of ICONES[id] ?? []) { const p = document.createElementNS(ns, 'path'); p.setAttribute('d', d); base(p); }
  for (const [cx, cy, r] of CIRCULOS[id] ?? []) { const c = document.createElementNS(ns, 'circle'); c.setAttribute('cx', cx); c.setAttribute('cy', cy); c.setAttribute('r', r); base(c); }
  return svg;
}
/** Marca do cabeçalho: logotipo NorthScale (branco) + nome do painel. */
function marcaNorthScale() {
  const m = el('div', undefined, 'mon-marca'); const img = document.createElement('img'); img.src = 'src/logo_northscale_branco.png'; img.alt = 'NorthScale'; img.className = 'mon-logo';
  m.append(img, el('span', undefined, 'sep'), el('span', 'MONIT - SPPL', 'nome')); return m;
}

function montar() {
  raiz = document.getElementById('monit-raiz'); raiz.replaceChildren();
  const soLeitura = estado.cfg?.pode_operar === false; document.documentElement.classList.toggle('mon-so-leitura', soLeitura);
  if (soLeitura) raiz.append(el('p', 'Você só pode visualizar este painel. Para registrar tratativas ou enviar e-mails, peça ao administrador o acesso "MONIT-SPPL: registrar tratativas e enviar e-mails".', 'cartao-sub'));
  if (!document.getElementById('monit-css')) { const s = document.createElement('style'); s.id = 'monit-css'; s.textContent = CSS; document.head.append(s); }
  const topo = el('div', undefined, 'mon-topo'); const fil = el('div', undefined, 'sppl-filtros');
  const d = campoTexto('Criados a partir de', { tipo: 'date', valor: estado.filtros.desde }); d.input.id = 'mon-f-desde'; d.input.min = '2025-01-01';
  d.input.addEventListener('change', () => { if (!d.input.value) return; estado.filtros.desde = d.input.value; estado.lista.pagina = 1; estado.selecionados.clear(); carregarTudo(); modulos[estado.aba]?.recarregar?.(); });
  const bTodas = el('button', 'Voltar para todas as datas', 'btn'); bTodas.type = 'button'; bTodas.addEventListener('click', () => { estado.filtros.desde = '2026-01-01'; d.input.value = '2026-01-01'; estado.lista.pagina = 1; carregarTudo(); modulos[estado.aba]?.recarregar?.(); });
  const seg = el('div', undefined, 'mon-seg'); seg.setAttribute('role', 'group'); seg.setAttribute('aria-label', 'Filtro de reembolso');
  const opc = [['todos', 'Todos'], ['sem', 'Sem Reem|Charge'], ['com', 'Com Reem|Charge']];
  const pintar = () => { for (const b of seg.children) b.setAttribute('aria-pressed', String(b.dataset.v === estado.filtros.reemb)); };
  for (const [v, t] of opc) { const b = el('button', t); b.type = 'button'; b.dataset.v = v; b.addEventListener('click', () => { estado.filtros.reemb = v; estado.lista.pagina = 1; estado.selecionados.clear(); pintar(); carregarTudo(); modulos[estado.aba]?.recarregar?.(); }); seg.append(b); }
  pintar();
  const lReemb = el('label', undefined, 'campo'); lReemb.append(el('span', 'Pedidos'), seg);
  const p1 = el('div', undefined, 'mon-pilula'); p1.append(d.rotulo, bTodas); lReemb.classList.add('mon-pilula'); fil.append(p1, lReemb);
  // O SendTrace já lê em tempo real: não há botão "Atualizar dados" nem carimbo de leitura (só aparece um aviso se a última leitura falhar).
  const lido = el('div', undefined, 'mon-lido'); const ld = el('div'); ld.id = 'mon-lido'; lido.append(ld);
  msgEl = el('span', '', 'cartao-sub'); msgEl.setAttribute('role', 'status'); lido.append(msgEl);

  const abas = el('div', undefined, 'mon-abas'); abas.setAttribute('role', 'tablist');
  for (const [k, t] of [['classificacao', 'Monitoramento Logístico'], ['prazos', 'Prazos'], ['tratativas', 'Suporte Ativo']]) { const b = el('button', t); b.type = 'button'; b.dataset.aba = k; b.setAttribute('role', 'tab'); b.addEventListener('click', () => abrirAba(k)); abas.append(b); }
  const cabeca = el('header', undefined, 'mon-cabeca'); const l1 = el('div', undefined, 'mon-cab-l1'); const l2 = el('div', undefined, 'mon-cab-l2');
  l1.append(marcaNorthScale(), lido); l2.append(abas, fil); cabeca.append(l1, l2); raiz.append(cabeca);
  for (const k of ['classificacao', 'tratativas', 'prazos']) { const p = el('div', undefined, 'mon-painel'); p.dataset.aba = k; p.hidden = k !== 'classificacao'; raiz.append(p); }
  montarClassificacao(raiz.querySelector('.mon-painel[data-aba=classificacao]'));
  abas.firstChild.setAttribute('aria-selected', 'true');
}

/** Chamado quando a aba é aberta. Monta na primeira vez; com a aba visível, relê o estado a cada 60 s (o servidor recalcula a cada 10 min). */
export async function abrirMonit() {
  if (!iniciado) {
    iniciado = true;
    const r = await api(`${BASE}/config`);
    if (!r.ok) { iniciado = false; document.getElementById('monit-raiz').textContent = 'Não foi possível carregar o Monitoramento Logístico.'; return; }
    estado.cfg = r.dados; estado.filtros.desde = r.dados.desde_padrao ?? estado.filtros.desde;
    montar(); await carregarEstado(); carregarTudo();
    modulo('indicadores', raiz.querySelector('#mon-indicadores')).catch(() => {});
  }
  clearInterval(temporizador);
  temporizador = setInterval(async () => {
    if (document.hidden || document.getElementById('rst-painel-monit')?.hidden) return;
    const antes = estado.leitura?.lido_em; await carregarEstado();
    if (estado.leitura?.lido_em !== antes) { carregarResumo(); if (!estado.selecionados.size) carregarLista(); }   // só recarrega quando houve leitura nova
  }, 60_000);
}
export function fecharMonit() { clearInterval(temporizador); temporizador = null; }
