
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import { LOCK_TIMEOUT_MIN, SESSAO_HORAS, CONVITE_DIAS } from './config.js';
import { CANAIS, DESTINOS, STATUS_LABELS, ESTADOS, REGUA_FALLBACK } from './etapas.config.js';
// A régua, a fila E os usuários vêm da API: o painel não toca o Postgres. A
// gestão de contas (criar, promover, desativar, senha provisória) é proxy das
// rotas /api/usuarios/ da API, com o token de quem está logado; só o CONVITE
// por e-mail sai daqui, porque o SMTP é configuração do painel.
import {
  etapasRollup, ondaPorEtapa, ondaHoraria, entradasPorDia,
  statusBruto, alertas, listarPedidos,
  reguaDefinicao, cadenciaObservada, porCanal, semMensagem, resumoLinhas, piorCasoSms, errosSemCanal, mensagem, salvarMensagem, criarLinha, apagarLinha, editarLinha, etapasDaRegua,
  etapasTempos, salvarTempoEtapa,
  produtosDaFila, plataformasDaFila, fonteDados, suporteResumo, suporteConversas,
  catalogoProdutos, reguaInsights, visaoGeralResumo,
  rastreioResumo, rastreioLista, rastreioDetalhe, rastreioProdutos, rastreioSaude, rastreioSaudeDetalhe, rastreioSaudeSerie,
} from './dados.js';
import {
  apiConfigurada, enderecoApi, saude as saudeApi, ErroApi,
  autenticarUsuario, dadosDoToken, comCredencial, obter as obterApi, listarTudo,
  criar as criarApi, substituir as substituirApi, apagar as apagarApi,
  remendar as remendarApi, obterBinario, pedirRecuperacao, confirmarRecuperacao,
} from './api.js';
import { enviarConvite, enviarRecuperacao, emailConfigurado } from './email.js';
import {
  abrirSessao, lerSessao, fecharSessao, fecharSessoesDe, contarSessoesDe, limparVencidas,
} from './sessoes.js';
import {
  trocarLinha, linhaAtual, historicoLinha, linhaConfigurada, linhasValidas,
} from './linha.js';
// Mesma validação que a tela usa — um arquivo só, servido ao navegador e
// importado aqui. Validar só no front seria conselho, não garantia.
import { validarMensagem } from '../public/copy.js';
import { paraEsperaH, TETO_HORAS_ESPERA } from '../public/tempo.js';
import { versao } from './versao.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const PORT = Number(process.env.PORT) || 4300;
const HOST = process.env.HOST || '127.0.0.1';

const COOKIE = 'painel_sessao';

/* Só isto é servido sem sessão — o necessário para desenhar o próprio login.
   Todo o resto (o painel, os assets dele e todas as APIs) exige sessão.
   A logo entra aqui porque a tela de login (pública por definição) usa ela —
   sem isso o <img> quebraria para quem ainda não entrou, que é justamente
   quem está olhando a tela de login. */
const PUBLICOS = new Set([
  '/login', '/login.html', '/login.js',
  '/recuperar', '/recuperar.html', '/recuperar.js',
  // URL pública é /rastreio (mais natural pro lead) — o arquivo continua
  // chamando rastrear.html/.js por dentro, só pra não colidir de nome com
  // o rastreio.js da aba INTERNA do painel (arquivo diferente, mesma pasta).
  '/rastreio', '/rastrear.html', '/rastrear.js', '/i18n.js', // i18n.js: o rastrear.js importa — sem isso o /rastreio quebra para quem não está logado
  '/styles.css', '/src/logo_northscale.png',
  // PWA: o navegador busca o manifest e o service worker sem cookie de sessão.
  '/manifest.webmanifest', '/sw.js', '/offline.html', '/pwa.js',
  '/icones/icon-192.png', '/icones/icon-512.png', '/icones/icon-maskable-512.png', '/icones/apple-touch-icon.png',
  // Fontes de marca (Clash Display e Roboto Mono): a tela de login também usa o styles.css.
  '/fonts/ClashDisplay-500.woff2', '/fonts/ClashDisplay-600.woff2', '/fonts/ClashDisplay-700.woff2',
  '/fonts/RobotoMono-500.ttf', '/fonts/RobotoMono-600.ttf', '/fonts/RobotoMono-700.ttf',
]);

/* /login, /recuperar e /rastreio são as três telas públicas (arquivo .html) —
   o resto dos PUBLICOS já bate o nome do arquivo direto. */
const PAGINA_PUBLICA = { '/login': '/login.html', '/recuperar': '/recuperar.html', '/rastreio': '/rastrear.html' };

function lerCookie(req, nome) {
  const cru = req.headers.cookie;
  if (!cru) return null;
  for (const parte of cru.split(';')) {
    const i = parte.indexOf('=');
    if (i < 0) continue;
    if (parte.slice(0, i).trim() === nome) {
      return decodeURIComponent(parte.slice(i + 1).trim());
    }
  }
  return null;
}

/**
 * `Secure` só entra quando a conexão é HTTPS de fato. Marcar Secure em HTTP
 * faria o navegador descartar o cookie em silêncio e o login nunca completaria
 * no uso local, que é o caso normal deste painel.
 *
 * `SameSite=Strict` é a principal defesa de CSRF: o cookie não viaja em
 * requisição originada de outro site, então nenhum formulário externo consegue
 * agir em nome de quem está logado aqui.
 */
function porCookieSessao(req, res, token, segundos) {
  const https = req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted;
  const pedacos = [
    `${COOKIE}=${encodeURIComponent(token)}`,
    'Path=/', 'HttpOnly', 'SameSite=Strict',
    `Max-Age=${segundos}`,
  ];
  if (https) pedacos.push('Secure');
  res.setHeader('Set-Cookie', pedacos.join('; '));
}

function limparCookieSessao(req, res) {
  const https = req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted;
  const pedacos = [`${COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=0'];
  if (https) pedacos.push('Secure');
  res.setHeader('Set-Cookie', pedacos.join('; '));
}

/** Corpo JSON com teto de tamanho — sem teto, um POST enorme derruba o processo. */
async function lerJson(req, limite = 8 * 1024) {
  const partes = [];
  let n = 0;
  for await (const bloco of req) {
    n += bloco.length;
    if (n > limite) throw new Error('corpo grande demais');
    partes.push(bloco);
  }
  if (!n) return {};
  return JSON.parse(Buffer.concat(partes).toString('utf8'));
}

/* Freio por IP, complementar ao bloqueio por conta que vive no banco. Este
   pega o ataque que varre MUITOS e-mails a partir de um mesmo lugar — o freio
   por conta, sozinho, não veria isso. Em memória de propósito: é uma barreira
   de curto prazo, e o freio durável é o do banco. */
const tentativasIp = new Map();
const IP_MAX = 20;
const IP_JANELA_MS = 10 * 60 * 1000;

function ipBloqueado(ip) {
  const reg = tentativasIp.get(ip);
  if (!reg) return false;
  if (Date.now() - reg.desde > IP_JANELA_MS) { tentativasIp.delete(ip); return false; }
  return reg.n >= IP_MAX;
}
function marcarFalhaIp(ip) {
  const reg = tentativasIp.get(ip);
  if (!reg || Date.now() - reg.desde > IP_JANELA_MS) {
    tentativasIp.set(ip, { n: 1, desde: Date.now() });
  } else {
    reg.n += 1;
  }
  // Sem poda, um atacante variando o IP faria o Map crescer sem limite.
  if (tentativasIp.size > 5000) {
    const corte = Date.now() - IP_JANELA_MS;
    for (const [k, v] of tentativasIp) if (v.desde < corte) tentativasIp.delete(k);
  }
}

const ipDe = (req) =>
  (req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() || req.socket.remoteAddress || '?';

/**
 * Exigência de cabeçalho próprio em tudo que muda estado. O navegador não
 * permite cabeçalho personalizado numa requisição cross-site sem preflight, e
 * preflight nenhum é autorizado aqui — então isto barra CSRF mesmo que algum
 * navegador antigo ignore o SameSite.
 */
const temCabecalhoDoPainel = (req) => req.headers['x-painel'] === '1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

// 'na_regua' é pseudo-estado: tudo que ainda circula (não-finalizado). É o que
// o clique num nó do canvas usa, para a tabela bater com o número do nó.
const ESTADO_IDS = new Set([...ESTADOS.map((e) => e.id), 'na_regua']);
const CANAL_IDS = new Set(Object.keys(CANAIS));
/* Situações que o card de alcance expõe e que a tabela sabe filtrar. */
const PROBLEMA_IDS = new Set(['com_erro', 'sem_contato', 'com_contato']);

/**
 * Nome de produto ou de plataforma vindo da query string, ou null.
 *
 * Só normaliza e limita o tamanho: a comparação é por igualdade exata, então
 * um nome desconhecido devolve lista vazia — que é a resposta correta para
 * "os pedidos de um produto (ou plataforma) que não existe".
 */
function textoOuNulo(raw) {
  const v = (raw ?? '').trim();
  return v === '' ? null : v.slice(0, 200);
}

/** Inteiro de query string, ou null. Devolve `false` quando veio lixo. */
function inteiroOuNulo(raw) {
  if (raw === null || raw === '') return null;
  const v = Number.parseInt(raw, 10);
  return Number.isInteger(v) ? v : false;
}

/**
 * Traduz o corpo de erro do Django para uma frase.
 *
 * O DRF devolve `{"linha": ["Já existe ..."], "texto": ["Obrigatório."]}`. Jogar
 * esse JSON na tela transfere ao usuário o trabalho de decifrar o formato do
 * framework; `padrao` cobre o caso de vir algo que não sabemos ler.
 */
function detalharErroApi(err, padrao) {
  const corpo = err?.corpo;
  if (!corpo || typeof corpo !== 'object') return padrao;
  const partes = [];
  for (const [campo, valor] of Object.entries(corpo)) {
    const txt = Array.isArray(valor) ? valor.join(' ') : String(valor);
    if (!txt) continue;
    partes.push(campo === 'detail' || campo === 'non_field_errors' ? txt : `${campo}: ${txt}`);
  }
  return partes.length ? partes.join(' · ').slice(0, 300) : padrao;
}

/* Devolve ATENDIDO para o roteador distinguir "esta rota respondeu" de "esta
   rota não é minha" (null). Sem isso a distinção ficaria por conta de
   `undefined !== null`, que quebra em silêncio se alguém puser um `return`. */
const ATENDIDO = Symbol('atendido');

/* Arquivos de texto do front servidos em gzip (ver o servidor de estáticos), guardados por ETag. */
const EXT_COMPRIMIVEIS = new Set(['.js', '.css', '.html', '.json', '.svg', '.txt']);
const cacheGzip = new Map();

/**
 * Resposta JSON. Comprime em gzip quando o navegador aceita e o corpo passa de 1 KB (18/09/2026):
 * a lista do Kanban chega a ~1 MB e não havia compressão em lugar nenhum (o Caddy roda só como
 * `reverse-proxy`, sem `encode`). JSON de texto comprime ~8x. `zlib.gzip` é assíncrono (não trava o
 * laço de eventos do processo, que atende todo mundo).
 */
function json(res, status, body) {
  const payload = JSON.stringify(body);
  const cabecalhos = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  };
  const aceita = String(res.req?.headers?.['accept-encoding'] ?? '');
  if (payload.length > 1024 && /\bgzip\b/.test(aceita)) {
    zlib.gzip(payload, { level: 5 }, (erro, comprimido) => {
      if (res.destroyed || res.writableEnded) return;
      if (erro) {
        res.writeHead(status, cabecalhos);
        res.end(payload);
        return;
      }
      res.writeHead(status, { ...cabecalhos, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' });
      res.end(comprimido);
    });
    return ATENDIDO;
  }
  res.writeHead(status, cabecalhos);
  res.end(payload);
  return ATENDIDO;
}

/**
 * Casa a definição da régua (etapas_regua) com os números da fila
 * (disparos_pos_venda).
 *
 * Uma etapa que aparece na fila mas não está na régua é DESCOBERTA e marcada:
 * ou o n8n avançou para uma etapa que ninguém cadastrou, ou alguém apagou a
 * linha da régua com gente parada nela. Nos dois casos é coisa para ver, então
 * o painel mostra em vez de esconder.
 */
function montarEtapas(regua, rollup, etapasConhecidas = new Set()) {
  const porId = new Map(regua.map((e) => [e.etapa, { ...e }]));

  for (const r of rollup) {
    if (porId.has(r.etapa)) continue;
    // Pedido em trânsito na régua de OUTRA linha (etapa cadastrada, só que
    // não na que está sendo exibida agora) não é "órfão" de verdade — não
    // precisa de aviso nenhum na tela, é esperado durante a transição de um
    // produto pra família nova (a régua antiga continua até o fim). Só entra
    // como "autoDetectada" quem realmente não existe em etapas_regua nenhuma.
    if (etapasConhecidas.has(r.etapa)) continue;
    porId.set(r.etapa, {
      etapa: r.etapa,
      nome: `Etapa ${r.etapa}`,
      mensagens: [],
      espera_h: null,
      offset_h: null,
      ativo: true,
      descricao: 'Existe na fila mas não está cadastrada em etapas_regua',
      autoDetectada: true,
    });
  }

  const vazio = {
    total: 0, em_dia: 0, atrasado: 0, processando: 0, travado: 0, finalizado: 0,
    cancelado: 0, com_erro: 0, com_retry: 0, novos_24h: 0, prestes: 0,
    proximo_em: null, max_tentativas: 0,
  };
  const porEtapa = new Map(rollup.map((r) => [r.etapa, r]));

  return [...porId.values()]
    .sort((a, b) => a.etapa - b.etapa)
    .map((def) => ({ ...def, ...vazio, ...(porEtapa.get(def.etapa) ?? {}) }));
}

/**
 * Espera configurada acumulada até cada etapa (soma dos espera_h anteriores),
 * para comparar com a mediana observada e expor deriva entre a régua escrita
 * e a régua que está rodando.
 */
function acumularEsperas(etapas) {
  let acc = 0;
  const mapa = new Map();
  for (const e of etapas) {
    // `offset_h` é o valor declarado: horas da compra até esta etapa disparar.
    // É mais fiel que somar as esperas, porque a etapa 0 não dispara em t=0 —
    // ela espera 30 min, e essa meia hora some de qualquer soma de espera_h.
    mapa.set(e.etapa, Number.isFinite(e.offset_h) ? e.offset_h : acc);
    // Etapa desativada é pulada pelo worker, então a espera dela não faz parte
    // do caminho — somá-la inflaria o tempo total da régua.
    if (e.ativo !== false && Number.isFinite(e.espera_h)) acc += e.espera_h;
  }
  return mapa;
}

async function snapshot(filtros = {}) {
  /*
   * Qual linha de copy o painel exibe.
   *
   * Por padrão é a ATIVA — mostrar a copy de uma linha enquanto outra está
   * valendo seria exibir mensagem que ninguém está recebendo. `filtros.linha`
   * permite espiar outra antes de ativá-la, e a tela deixa claro quando o que
   * está na tela não é o que está no ar.
   */
  const validas = await linhasValidas();
  const ativa = (await linhaAtual())?.linha ?? validas[0] ?? '1';
  const linha = validas.includes(String(filtros.linha)) ? String(filtros.linha) : ativa;
  const doFiltro = { ...filtros, linha };
  /*
   * O produto e a plataforma recortam o painel INTEIRO, ao contrário de
   * etapa/canal (que só recortam os dois gráficos temporais). É outra
   * pergunta: "como está a régua deste produto (ou desta plataforma)" — e
   * responder com os nós e os KPIs de todos juntos daria um número que não é
   * de recorte nenhum. Os dois se combinam: "NeuroMind Pro na JVZoo" é uma
   * pergunta legítima.
   */
  const produto = filtros.produto ?? null;
  const plataforma = filtros.plataforma ?? null;

  const [regua, rollup, onda, horaria, entradas, statuses, problemas, cadencia,
    canais, orfaos, linhas, piorSms, errosOrfaos, produtos, plataformas, fonte,
    catalogo, todasEtapas] = await Promise.all([
    reguaDefinicao(linha), etapasRollup(produto, plataforma), ondaPorEtapa(produto, plataforma),
    ondaHoraria(doFiltro), entradasPorDia(doFiltro), statusBruto(produto, plataforma),
    alertas(produto, plataforma), cadenciaObservada(produto, plataforma),
    porCanal(linha, produto, plataforma), semMensagem(linha, produto, plataforma), resumoLinhas(),
    piorCasoSms(produto, plataforma), errosSemCanal(produto, plataforma),
    // O catálogo de produtos obedece à plataforma: com uma escolhida, o
    // seletor só oferece o que ela vende. O de plataformas continua completo.
    produtosDaFila(plataforma), plataformasDaFila(), fonteDados(),
    // O catálogo CANÔNICO (tabela produtos): alimenta o seletor "copy do
    // produto" e a moldura da prévia. Diferente do de cima, que deriva da fila.
    catalogoProdutos(),
    // TODAS as etapas cadastradas, de TODAS as linhas (10/09/2026) — sem
    // isso, um pedido em trânsito na régua antiga (etapa 0-5) de um produto
    // que HOJE pertence à Família 1 aparecia como "etapa órfã, não
    // cadastrada" ao ver a linha 4: a etapa existe sim, só que é de outra
    // linha. Ver montarEtapas.
    etapasDaRegua(),
  ]);

  const reguaOk = regua !== null;
  const etapasConhecidas = new Set(todasEtapas.map((e) => e.etapa));
  const etapas = montarEtapas(reguaOk ? regua : REGUA_FALLBACK, rollup, etapasConhecidas);

  // Cadência: configurada (soma dos espera_h) × observada (mediana real).
  const acumulado = acumularEsperas(etapas);
  const medianas = new Map(cadencia.map((c) => [c.etapa, c]));
  for (const e of etapas) {
    const obs = medianas.get(e.etapa);
    e.espera_acumulada_h = acumulado.get(e.etapa) ?? null;
    e.observado_h = obs?.mediana_h === null || obs?.mediana_h === undefined
      ? null
      : Math.round(Number(obs.mediana_h) * 10) / 10;
    e.observado_amostra = obs?.amostra ?? 0;
  }

  // Acopla os 12 baldes de 48h a cada etapa.
  const baldes = new Map();
  for (const r of onda) {
    if (!baldes.has(r.etapa)) baldes.set(r.etapa, new Array(12).fill(0));
    if (r.balde >= 1 && r.balde <= 12) baldes.get(r.etapa)[r.balde - 1] = r.total;
  }
  for (const e of etapas) {
    e.onda48h = baldes.get(e.etapa) ?? new Array(12).fill(0);
    // O número que o nó exibe é quem AINDA está circulando na etapa. Uma linha
    // com status terminal continua carregando o etapa_atual em que parou, então
    // somá-la ao nó contaria como "nesta etapa" alguém que já saiu da régua.
    e.na_etapa = e.em_dia + e.atrasado + e.processando + e.travado;
  }

  const soma = (campo) => etapas.reduce((acc, e) => acc + (e[campo] || 0), 0);
  const totais = {
    total: soma('total'),
    em_dia: soma('em_dia'),
    atrasado: soma('atrasado'),
    processando: soma('processando'),
    travado: soma('travado'),
    finalizado: soma('finalizado'),
    cancelado: soma('cancelado'),
    com_erro: soma('com_erro'),
    com_retry: soma('com_retry'),
    novos_24h: soma('novos_24h'),
    prestes: soma('prestes'),
  };
  // "na régua" = ainda em circulação (tudo que não é terminal)
  totais.na_regua = soma('na_etapa');

  // Quem está numa etapa sem NENHUMA mensagem ativa não aparece em nenhum
  // canal — o card de alcance ficaria mudo sobre eles. Vai explícito.
  totais.sem_mensagem = orfaos;
  // Erros sem canal identificado no texto: somem do recorte por canal, então
  // a soma dos dois canais fica menor que o total. Vai explícito.
  totais.erro_sem_canal = errosOrfaos;

  return {
    geradoEm: new Date().toISOString(),
    lockTimeoutMin: LOCK_TIMEOUT_MIN,
    reguaOk,
    filtros: {
      etapa: filtros.etapa ?? null, canal: filtros.canal ?? null, produto, plataforma,
    },
    // Os catálogos dos seletores do topo, sempre completos — é deles que se escolhe.
    produtos,
    plataformas,
    // O catálogo canônico (tabela `produtos`, sem o '*'): é dele que sai o
    // seletor "de qual produto é a copy" e os dados da moldura por produto.
    catalogoProdutos: catalogo.itens,
    // A linha '*' do catálogo — os defaults globais (e-book/suporte) que todo
    // produto sem os próprios herda. Separado do array acima de propósito: não
    // é uma opção de "editar copy deste produto", é a base da cascata.
    catalogoPadrao: catalogo.padrao,
    /*
     * De onde vieram estes números.
     *
     * Sem rota de agregação na API, medir a fila é baixá-la. `truncado` diz que
     * ela passou do teto e o painel está falando de uma PARTE — a tela precisa
     * avisar, porque um total que não é total mente com aparência de dado.
     */
    fonte: { ...fonte, api: enderecoApi },
    // `exibindo` é a linha desenhada na tela; `ativa` é a que está valendo nos
    // envios. Quando divergem, a interface avisa — é o caso de quem está
    // espiando outra linha antes de trocar.
    linha: {
      exibindo: linha,
      ativa,
      configurado: linhaConfigurada,
      resumo: linhas,
    },
    etapas,
    totais,
    estados: ESTADOS,
    canais: CANAIS,
    destinos: DESTINOS,
    // O maior nome e o maior produto da fila. O painel mede o SMS por eles em
    // vez de por uma amostra confortável: é o pior caso que decide se a
    // mensagem vira dois segmentos e custa o dobro.
    piorCasoSms: piorSms,
    porCanal: canais.map((c) => ({
      ...c,
      label: CANAIS[c.canal]?.label ?? c.canal,
      faltando: CANAIS[c.canal]?.faltando ?? 'sem contato',
    })),
    statusBruto: statuses.map((s) => ({ ...s, label: STATUS_LABELS[s.status] ?? s.status })),
    ondaHoraria: horaria.map((h) => ({ hora: h.hora, total: h.total })),
    entradasPorDia: entradas,
    alertas: problemas,
  };
}

async function servirEstatico(req, res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : decodeURIComponent(urlPath).replace(/^\/+/, '');
  const alvo = path.resolve(PUBLIC_DIR, rel);

  // Trava contra path traversal: o alvo tem que continuar dentro de /public.
  if (alvo !== PUBLIC_DIR && !alvo.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403).end('Proibido');
    return;
  }

  try {
    /*
     * ETag a partir de tamanho + data do arquivo.
     *
     * `no-cache` manda revalidar, mas SEM validador o navegador não tem como
     * perguntar "mudou?" — e alguns servem a cópia antiga assim mesmo. O
     * resultado é o pior tipo de bug: o código novo está no servidor, o
     * usuário jura que não mudou nada, e os dois têm razão.
     *
     * Com ETag, um arquivo alterado sempre chega inteiro; um inalterado custa
     * um 304 vazio.
     */
    const info = await fs.stat(alvo);
    const etag = `"${info.size.toString(16)}-${info.mtimeMs.toString(16)}"`;

    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' }).end();
      return;
    }

    const conteudo = await fs.readFile(alvo);
    const extensao = path.extname(alvo).toLowerCase();
    const cabecalhos = {
      'Content-Type': MIME[extensao] ?? 'application/octet-stream',
      'Cache-Control': 'no-cache',
      ETag: etag,
      'Last-Modified': info.mtime.toUTCString(),
    };
    // Texto (js/css/html/svg/json) vai em gzip; o resultado fica em memória por ETag, então cada
    // versão de arquivo é comprimida uma vez só.
    let corpo = conteudo;
    if (EXT_COMPRIMIVEIS.has(extensao) && conteudo.length > 1024
        && /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))) {
      let gz = cacheGzip.get(etag);
      if (!gz) {
        gz = await new Promise((ok, falha) => zlib.gzip(conteudo, { level: 6 }, (e, r) => (e ? falha(e) : ok(r))));
        if (cacheGzip.size >= 200) cacheGzip.delete(cacheGzip.keys().next().value);
        cacheGzip.set(etag, gz);
      }
      corpo = gz;
      cabecalhos['Content-Encoding'] = 'gzip';
      cabecalhos.Vary = 'Accept-Encoding';
    }
    res.writeHead(200, cabecalhos);
    res.end(corpo);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Não encontrado');
  }
}

/* ─────────────────────────  rotas de acesso  ───────────────────────── */

/** Administrador, ou gestor do Suporte Escalado ou do Suporte Humano (papel por página, 072; é um papel só, vale nas duas). */
// Filtros por lista suspensa da fila do Suporte Humano (3º momento, item 1): repassados à API, que aplica no servidor.
const FILTROS_FILA = ['tag_motivo', 'motivo_contato', 'detalhamento_motivo', 'tipo_resolucao', 'status_ticket', 'motivo_reenvio', 'status_logistica', 'status_ajuda', 'responsavel_logistica_id', 'quantidade_reenvio', 'percentual_reembolso', 'ajuda_para_id', 'valor_compra_min', 'valor_compra_max', 'deducao_min', 'deducao_max', 'valor_reembolsar_min', 'valor_reembolsar_max', 'origem_ticket'];
const ehGestorEscalado = (u) => Boolean(u?.admin || (u?.acessos ?? []).some((a) => (a.pagina === 'suporteescalado' || a.pagina === 'suportehumano') && a.papel === 'gestor'));

/**
 * Quem é a pessoa por trás deste token.
 *
 * O `user_id` vem do payload do JWT; o resto (nome, se é admin) vem de
 * `/api/usuarios/{id}/`, já com o token dela. Se essa leitura falhar, a sessão
 * ainda vale — só entra sem os poderes de administrador. Recusar o login
 * inteiro porque um detalhe do perfil não carregou trocaria "entrou sem o botão
 * Usuários" por "não entrou", que é pior.
 */
async function perfilDoToken(credencial) {
  const carga = dadosDoToken(credencial.access);
  const id = carga.user_id ?? carga.id ?? null;
  const base = { id, email: carga.email ?? null, nome: null, admin: false, ativo: true };
  if (id === null) return base;

  try {
    const u = await comCredencial(credencial, () => obterApi(`/api/usuarios/${id}/`));
    return {
      id: u.id ?? id,
      email: u.email ?? base.email,
      nome: u.nome ?? null,
      admin: Boolean(u.admin),
      ativo: u.ativo !== false,
      trocar_senha: Boolean(u.trocar_senha),
      acessos: Array.isArray(u.acessos) ? u.acessos : [],
    };
  } catch (err) {
    console.error('[auth] token válido, perfil não carregou:', err.message);
    return base;
  }
}

async function rotasAuth(req, res, url, sessao) {
  const p = url.pathname;

  /*
   * Login. Quem confere a senha é a API, não o painel.
   *
   * O painel não guarda senha nem hash: manda o que foi digitado para
   * /api/auth/token/ e fica com o par access/refresh que voltar. Uma conta
   * desativada lá para de entrar aqui no mesmo instante, sem sincronização.
   */
  if (p === '/api/auth/login' && req.method === 'POST') {
    const ip = ipDe(req);
    if (ipBloqueado(ip)) {
      return json(res, 429, { erro: 'Muitas tentativas deste endereço. Aguarde alguns minutos.' });
    }
    const corpo = await lerJson(req);
    const email = String(corpo.email ?? '').trim().toLowerCase();
    const senha = corpo.senha ?? '';
    if (!email || !senha) return json(res, 400, { erro: 'Preencha e-mail e senha.' });

    let credencial;
    try {
      credencial = await autenticarUsuario(email, senha);
    } catch (err) {
      if (err instanceof ErroApi && (err.status === 400 || err.status === 401)) {
        marcarFalhaIp(ip);
        // Atraso fixo: o tempo de resposta não deve distinguir os motivos.
        await new Promise((ok) => setTimeout(ok, 260));
        return json(res, 401, { erro: 'E-mail ou senha incorretos.' });
      }
      throw err;
    }

    const usuario = await perfilDoToken(credencial);
    if (!usuario.ativo) return json(res, 403, { erro: 'Esta conta está desativada.' });

    const token = abrirSessao({ usuario, credencial });
    porCookieSessao(req, res, token, SESSAO_HORAS * 3600);
    return json(res, 200, { usuario });
  }

  if (p === '/api/auth/logout' && req.method === 'POST') {
    fecharSessao(lerCookie(req, COOKIE));
    limparCookieSessao(req, res);
    return json(res, 200, { ok: true });
  }

  if (p === '/api/auth/eu') {
    if (!sessao) return json(res, 401, { erro: 'sem sessão' });
    // Ao abrir o painel, as páginas e o admin vêm frescos da API (o menu depende deles).
    if (sessao.usuario.id != null) {
      try {
        const fresco = await obterApi('/api/usuarios/eu/');
        sessao.usuario.admin = Boolean(fresco.admin);
        sessao.usuario.acessos = Array.isArray(fresco.acessos) ? fresco.acessos : [];
        sessao.acessosEm = Date.now();
      } catch { /* segue com o que a sessão já tem */ }
    }
    return json(res, 200, { usuario: sessao.usuario });
  }

  /*
   * Trocar a própria senha. Quem confere a atual e grava a nova é a API
   * (`POST /api/auth/senha/`), com o token desta pessoa. É este caminho que
   * transforma a senha provisória de um convite em definitiva.
   */
  if (p === '/api/auth/senha' && req.method === 'POST') {
    if (!sessao) return json(res, 401, { erro: 'sem sessão' });
    const corpo = await lerJson(req);
    try {
      await criarApi('/api/auth/senha/', {
        atual: String(corpo.atual ?? ''),
        nova: String(corpo.nova ?? ''),
      });
    } catch (err) {
      // O 400 da API é veredito ("senha atual incorreta", "curta demais"),
      // não sessão morta — sem este catch ele cairia no tratador global, que
      // derrubaria a sessão ou responderia 502.
      if (err instanceof ErroApi && (err.status === 400 || err.status === 403)) {
        return json(res, 400, { erro: detalharErroApi(err, 'Não foi possível trocar a senha.') });
      }
      throw err;
    }
    // A troca zera a pendência; o objeto da sessão é o mesmo que as próximas
    // requisições leem, então o painel abre sem exigir novo login.
    sessao.usuario.trocar_senha = false;
    return json(res, 200, { ok: true });
  }

  /*
   * Esqueci minha senha — pede o link. Sempre responde a MESMA mensagem,
   * gerado ou não (e-mail inexistente, conta desativada e cooldown de 1 min
   * são indistinguíveis de propósito) — o freio de IP é o mesmo do login,
   * pra não virar vetor de spam de caixa de entrada de terceiros.
   */
  if (p === '/api/auth/esqueci' && req.method === 'POST') {
    const ip = ipDe(req);
    if (ipBloqueado(ip)) {
      return json(res, 429, { erro: 'Muitas tentativas deste endereço. Aguarde alguns minutos.' });
    }
    const corpo = await lerJson(req);
    const email = String(corpo.email ?? '').trim().toLowerCase();

    let r = { gerado: false };
    if (email) {
      try {
        r = await pedirRecuperacao(email);
      } catch {
        r = { gerado: false }; // falha da API também não pode vazar diferença
      }
    }
    if (r.gerado) await enviarRecuperacao({ para: r.email, token: r.token, req });

    // Atraso fixo, gerado ou não — a demora não pode revelar se o e-mail existe.
    await new Promise((ok) => setTimeout(ok, 260));
    return json(res, 200, {
      ok: true,
      mensagem: 'Se esse e-mail tiver uma conta ativa, você recebe um link em instantes.',
    });
  }

  /*
   * Redefinir com o token do e-mail. Aqui já não tem mais o que esconder —
   * quem tem o token no e-mail já sabe que a conta existe — então o erro da
   * API (token inválido/vencido/já usado, senha fraca) vai direto pra tela.
   */
  if (p === '/api/auth/redefinir' && req.method === 'POST') {
    const corpo = await lerJson(req);
    let resultado;
    try {
      resultado = await confirmarRecuperacao(String(corpo.token ?? ''), String(corpo.senha ?? ''));
    } catch (err) {
      if (err instanceof ErroApi && err.status === 400) {
        return json(res, 400, { erro: detalharErroApi(err, 'Não foi possível redefinir a senha.') });
      }
      throw err;
    }
    // Deriva a sessão antiga de verdade — ver server/sessoes.js.
    fecharSessoesDe(resultado.email);
    return json(res, 200, { ok: true });
  }

  return null;   // não é rota de acesso
}

/**
 * Usuários — gestão completa, por proxy.
 *
 * Quem escreve de verdade é a API (`POST`/`PATCH /api/usuarios/`), com o token
 * do administrador logado — as travas (último admin, auto-rebaixamento, regra
 * de senha) moram lá. O painel só acrescenta o que é dele: a contagem de
 * sessões e o CONVITE por e-mail, porque o SMTP é configuração daqui.
 */
async function rotasUsuarios(req, res, url, sessao) {
  if (!url.pathname.startsWith('/api/usuarios')) return null;
  if (!sessao.usuario.admin) {
    return json(res, 403, { erro: 'Só administradores gerenciam usuários.' });
  }

  const cargaUsuarios = async () => {
    const { itens } = await listarTudo('/api/usuarios/');
    return {
      usuarios: itens.map((u) => ({
        ...u,
        // A contagem é das sessões DESTE painel, que é o que ele sabe de fato.
        sessoes: contarSessoesDe(u.email),
      })),
      eu: sessao.usuario.id,
      // A interface esconde a opção de enviar e-mail quando não há SMTP —
      // oferecer um botão que nunca funciona é pior que não oferecer.
      emailConfigurado,
      conviteDias: CONVITE_DIAS,
    };
  };

  if (url.pathname === '/api/usuarios' && req.method === 'GET') {
    return json(res, 200, await cargaUsuarios());
  }

  if (url.pathname === '/api/usuarios' && req.method === 'POST') {
    const corpo = await lerJson(req);
    let novo;
    try {
      novo = await criarApi('/api/usuarios/', {
        email: String(corpo.email ?? ''),
        nome: String(corpo.nome ?? '').trim().slice(0, 120),
        senha: String(corpo.senha ?? ''),
        admin: !!corpo.admin,
      });
    } catch (err) {
      // 400/409 da API é veredito de validação (e-mail inválido, senha fraca,
      // duplicata) — vai para a tela como está, sem virar 502 nem derrubar
      // a sessão no tratador global.
      if (err instanceof ErroApi && (err.status === 400 || err.status === 409)) {
        return json(res, err.status, {
          erro: detalharErroApi(err, 'A API recusou a criação do usuário.'),
        });
      }
      throw err;
    }

    // O e-mail é acessório: a conta já existe e a senha aparece na tela de
    // quem criou. Uma falha de SMTP informa, mas não desfaz nada.
    let envio = { enviado: false, motivo: 'não solicitado' };
    if (corpo.enviarEmail !== false) {
      envio = await enviarConvite({
        para: novo.email, senha: corpo.senha, admin: !!corpo.admin,
        quemConvidou: sessao.usuario.email, dias: CONVITE_DIAS, req,
      });
    }
    return json(res, 201, { usuario: novo, email: envio, conviteDias: CONVITE_DIAS });
  }

  const mAcessos = /^\/api\/usuarios\/(\d+)\/acessos$/.exec(url.pathname);
  if (mAcessos && req.method === 'PUT') {
    const corpo = await lerJson(req);
    try {
      await substituirApi(`/api/usuarios/${mAcessos[1]}/acessos/`, { acessos: Array.isArray(corpo.acessos) ? corpo.acessos : [] });
    } catch (err) {
      if (err instanceof ErroApi && (err.status === 400 || err.status === 404)) {
        return json(res, err.status, { erro: detalharErroApi(err, 'Não consegui salvar os acessos.') });
      }
      throw err;
    }
    return json(res, 200, await cargaUsuarios());
  }

  const m = /^\/api\/usuarios\/(\d+)$/.exec(url.pathname);
  if (m && req.method === 'PATCH') {
    const corpo = await lerJson(req);
    // Só o que a API conhece segue adiante — `enviarEmail` é assunto do painel.
    const mudanca = {};
    for (const campo of ['admin', 'ativo', 'senha']) {
      if (campo in corpo) mudanca[campo] = corpo[campo];
    }

    let alterado;
    try {
      alterado = await remendarApi(`/api/usuarios/${m[1]}/`, mudanca);
    } catch (err) {
      if (err instanceof ErroApi && (err.status === 400 || err.status === 404 || err.status === 409)) {
        return json(res, err.status, {
          erro: detalharErroApi(err, 'A API recusou a mudança.'),
        });
      }
      throw err;
    }

    // Desativar ou emitir senha nova têm que derrubar a sessão aberta AGORA —
    // sem isto a pessoa continuava dentro do painel até o cookie vencer
    // sozinho. É este DELETE em memória que faz efeito de verdade (o
    // `encerrarSessoesDe` chamado lá dentro da API mexe numa tabela morta).
    if (corpo.ativo === false || corpo.senha !== undefined) {
      fecharSessoesDe(alterado.email);
    }

    // Senha provisória nova: o convite sai daqui, como na criação.
    let envio = null;
    if (corpo.senha && corpo.enviarEmail !== false) {
      envio = await enviarConvite({
        para: alterado.email, senha: corpo.senha, admin: !!alterado.admin,
        quemConvidou: sessao.usuario.email, dias: CONVITE_DIAS, req,
      });
    }

    return json(res, 200, {
      ...(await cargaUsuarios()),
      ...(envio ? { email: envio } : {}),
    });
  }

  return json(res, 404, { erro: 'rota não encontrada' });
}

/**
 * O miolo de toda requisição autenticada.
 *
 * Roda SEMPRE dentro de `comCredencial`, então qualquer chamada à API daqui
 * para baixo já sai com o token de quem está logado — sem precisar carregar a
 * credencial de parâmetro em parâmetro até o fundo de dados.js.
 */
async function atender(req, res, url, sessao) {
  const usuario = sessao?.usuario ?? null;
  res.setHeader('Vary', 'Cookie');

  if (req.method !== 'GET' && !temCabecalhoDoPainel(req)) {
    return json(res, 403, { erro: 'requisição não reconhecida' });
  }

  const respostaAuth = await rotasAuth(req, res, url, sessao);
  if (respostaAuth !== null) return respostaAuth;

  if (!usuario) {
    if (url.pathname.startsWith('/api/')) return json(res, 401, { erro: 'sem sessão' });
    if (PUBLICOS.has(url.pathname)) {
      await servirEstatico(req, res, PAGINA_PUBLICA[url.pathname] ?? url.pathname);
      return ATENDIDO;
    }
    // Guarda para onde a pessoa queria ir, para voltar depois do login.
    const destino = url.pathname + url.search;
    res.writeHead(302, {
      Location: `/login?ir=${encodeURIComponent(destino === '/' ? '/' : destino)}`,
    }).end();
    return ATENDIDO;
  }

  // Já logado não tem o que fazer na tela de login — EXCETO quem ainda deve
  // trocar a senha provisória: a tela de definir senha própria mora lá, e
  // redirecionar viraria um pingue-pongue entre / e /login.
  if (url.pathname === '/login' || url.pathname === '/login.html') {
    if (!usuario.trocar_senha) {
      res.writeHead(302, { Location: '/' }).end();
      return ATENDIDO;
    }
    await servirEstatico(req, res, '/login.html');
    return ATENDIDO;
  }

  // Páginas e papel do usuário: relidos da API a cada 60 s (o admin pode ter mudado o acesso; vale sem precisar sair e entrar de novo).
  if (usuario.id != null && !(url.pathname.startsWith('/api/auth/')) && Date.now() - (sessao.acessosEm ?? 0) > 60_000) {
    sessao.acessosEm = Date.now();
    try {
      const fresco = await obterApi('/api/usuarios/eu/');
      usuario.admin = Boolean(fresco.admin);
      usuario.acessos = Array.isArray(fresco.acessos) ? fresco.acessos : [];
    } catch { /* mantém o que já tinha: a API é quem barra de verdade */ }
  }

  // Senha provisória: o painel fica fechado até ela ser trocada. Só as rotas
  // de acesso respondem — é o que a tela de troca precisa.
  if (usuario.trocar_senha && url.pathname.startsWith('/api/')
      && !url.pathname.startsWith('/api/auth/')) {
    return json(res, 403, { erro: 'troca de senha pendente', trocarSenha: true });
  }

  const respostaUsuarios = await rotasUsuarios(req, res, url, sessao);
  if (respostaUsuarios !== null) return respostaUsuarios;

  /* ── meu perfil: dados completos da PRÓPRIA conta (tela "Meu Perfil") ──
     `sessao.usuario` (de /api/auth/eu) só tem o que o JWT carrega — sem
     `criado_em`. Esta rota busca a linha completa direto na API. */
  if (url.pathname === '/api/perfil' && req.method === 'GET') {
    return json(res, 200, await obterApi('/api/usuarios/eu/'));
  }

  /* ── minhas preferências de alerta por e-mail (tela "Meu Perfil") ──
     Proxy fino, sem lógica própria do painel — a API já valida os 5 tipos
     e recorta pelo dono do token (ninguém edita a preferência de outro
     usuário, nem precisa: não existe rota pra isso). */
  if (url.pathname === '/api/alertas/preferencias' && req.method === 'GET') {
    return json(res, 200, await obterApi('/api/alertas/preferencias/'));
  }
  if (url.pathname === '/api/alertas/preferencias' && req.method === 'PATCH') {
    const corpo = await lerJson(req);
    return json(res, 200, await remendarApi('/api/alertas/preferencias/', corpo));
  }

  /* ── readmes de produto: o conhecimento da IA de suporte ──
     O texto mora no banco (produto_readmes, via API). Quem escreve aqui está
     literalmente ensinando o chatbot sobre o produto: ele baixa os readmes
     ativos e os injeta no próprio prompt a cada conversa. */
  if (url.pathname === '/api/produtos-ia' && req.method === 'GET') {
    // A tela "Produtos IA" é só de administrador (o botão já some para os outros): a leitura também.
    if (!usuario.admin) return json(res, 403, { erro: 'Só administradores veem os readmes dos produtos.' });
    const r = await obterApi('/api/produto-readmes/', { page_size: 200 });
    return json(res, 200, { readmes: r.results ?? [] });
  }

  /* ── histórico de atendimentos do chatbot (o modal do duplo clique) ── */
  if (url.pathname === '/api/atendimentos' && req.method === 'GET') {
    const transacao = String(url.searchParams.get('transacao_id') ?? '').trim();
    const email = String(url.searchParams.get('email') ?? '').trim();
    if (!transacao && !email) return json(res, 400, { erro: 'Informe ?transacao_id= ou ?email=.' });
    // Com os dois, a API casa qualquer um (OR) — o histórico novo por
    // transação e o antigo por e-mail chegam juntos.
    const r = await obterApi('/api/atendimentos/', {
      ...(transacao ? { transacao_id: transacao } : {}),
      ...(email ? { email } : {}),
      page_size: 10,
    });
    return json(res, 200, { atendimentos: r.results ?? [] });
  }

  const rotaReadme = /^\/api\/produtos-ia\/(.+)$/.exec(url.pathname);
  if (rotaReadme && (req.method === 'PUT' || req.method === 'DELETE')) {
    if (!usuario.admin) {
      return json(res, 403, { erro: 'Só administradores editam os readmes de produto.' });
    }
    const produto = decodeURIComponent(rotaReadme[1]).trim().slice(0, 300);
    if (!produto) return json(res, 400, { erro: 'Produto sem nome.' });
    const rotaApi = `/api/produto-readmes/${encodeURIComponent(produto)}/`;

    if (req.method === 'DELETE') {
      try {
        await apagarApi(rotaApi);
      } catch (err) {
        // Apagar o que não existe já é o estado desejado — não é erro.
        if (!(err instanceof ErroApi && err.status === 404)) throw err;
      }
      return json(res, 200, { ok: true });
    }

    const corpo = await lerJson(req, 256 * 1024);
    const readme = String(corpo.readme ?? '').trim();
    if (!readme) return json(res, 400, { erro: 'Escreva o readme antes de salvar.' });

    const dados = {
      produto,
      readme,
      ativo: corpo.ativo !== false,
      // Fica registrado quem ensinou a IA por último — sai da sessão, não do
      // corpo, para o navegador não assinar como outra pessoa.
      atualizado_por: usuario.email ?? null,
    };
    let salvo;
    try {
      salvo = await substituirApi(rotaApi, dados);
    } catch (err) {
      // PUT em produto novo dá 404 na API: é a primeira vez — cria.
      if (err instanceof ErroApi && err.status === 404) {
        salvo = await criarApi('/api/produto-readmes/', dados);
      } else if (err instanceof ErroApi && err.status === 400) {
        return json(res, 400, { erro: 'A API recusou o readme — confira o tamanho do texto.' });
      } else {
        throw err;
      }
    }
    return json(res, 200, { readme: salvo });
  }

  /* ── linhas de copy: criar e apagar ── */
  if (url.pathname === '/api/linhas' && req.method === 'POST') {
    if (!usuario.admin) {
      return json(res, 403, { erro: 'Só administradores criam linhas de copy.' });
    }
    const corpo = await lerJson(req);
    const nova = String(corpo.linha ?? '').trim();

    // Mesmo formato que o CHECK do banco aceita — recusar aqui dá uma
    // mensagem legível em vez do erro cru da constraint.
    if (!/^\d{1,4}$/.test(nova)) {
      return json(res, 400, { erro: 'O número da linha deve ter de 1 a 4 dígitos.' });
    }
    const nome = String(corpo.nome ?? '').trim().slice(0, 60);
    if (!nome) return json(res, 400, { erro: 'A linha precisa de um nome.' });

    const existentes = await linhasValidas();
    if (existentes.includes(nova)) {
      return json(res, 409, { erro: `A linha ${nova} já existe.` });
    }
    const copiarDe = corpo.copiarDe ? String(corpo.copiarDe) : null;
    if (copiarDe && !existentes.includes(copiarDe)) {
      return json(res, 400, { erro: `Não existe linha ${copiarDe} para copiar.` });
    }

    const ordem = Number.isInteger(corpo.ordem)
      ? corpo.ordem
      : (Number.parseInt(nova, 10) || existentes.length + 1);

    try {
      const r = await criarLinha({
        linha: nova, nome, intuito: String(corpo.intuito ?? '').trim().slice(0, 600),
        ordem, copiarDe,
      });
      return json(res, 201, { ...r, linhas: await resumoLinhas() });
    } catch (err) {
      // A API recusa duplicata com 400/409 e um corpo por campo. Sem
      // traduzir, a tela mostraria o JSON cru do Django.
      if (err instanceof ErroApi && (err.status === 400 || err.status === 409)) {
        return json(res, 409, { erro: detalharErroApi(err, `A linha ${nova} já existe.`) });
      }
      throw err;
    }
  }

  const rotaLinha = /^\/api\/linhas\/(\d{1,4})$/.exec(url.pathname);
  if (rotaLinha && req.method === 'PATCH') {
    if (!usuario.admin) {
      return json(res, 403, { erro: 'Só administradores editam linhas de copy.' });
    }
    const corpo = await lerJson(req);
    const nome = corpo.nome === undefined ? undefined : String(corpo.nome).trim().slice(0, 60);
    if (nome !== undefined && !nome) {
      return json(res, 400, { erro: 'A linha precisa de um nome.' });
    }
    const r = await editarLinha(rotaLinha[1], {
      nome,
      intuito: corpo.intuito === undefined ? undefined : String(corpo.intuito).trim().slice(0, 600),
      ordem: Number.isInteger(corpo.ordem) ? corpo.ordem : undefined,
    });
    if (!r) return json(res, 404, { erro: 'Linha não encontrada.' });
    return json(res, 200, { linha: r, linhas: await resumoLinhas() });
  }

  if (rotaLinha && req.method === 'DELETE') {
    if (!usuario.admin) {
      return json(res, 403, { erro: 'Só administradores apagam linhas de copy.' });
    }
    const r = await apagarLinha(rotaLinha[1]);
    if (!r.ok) return json(res, 400, { erro: r.erro });
    return json(res, 200, { ok: true, linhas: await resumoLinhas() });
  }

  /* ── edição de copy ── */
  // /api/mensagem/:linha/:etapa/:canal[/:produto] — sem o produto, vale o
  // padrão '*': é o formato antigo, que continua funcionando.
  // Etapa aceita sinal de menos: a etapa -1 (recibo, ver /api/etapas/) tem
  // copy própria em mensagens_regua igual às outras, e sem o `-?` aqui a
  // edição dela pelo painel batia 404 mesmo com a rota de etapas já pronta.
  const rotaMsg = /^\/api\/mensagem\/(\d{1,4})\/(-?\d{1,2})\/(email|sms)(?:\/([^/]+))?$/.exec(url.pathname);
  if (rotaMsg) {
    const [, linhaM, etapaM, canalM, produtoBruto] = rotaMsg;
    const etapaNum = Number(etapaM);
    const produtoM = produtoBruto === undefined ? '*' : decodeURIComponent(produtoBruto);
    if (!/^(\*|[a-z0-9]{2,40})$/.test(produtoM)) {
      return json(res, 400, { erro: "Produto inválido: use o slug canônico (ex.: neuromindpro) ou '*'." });
    }

    if (req.method === 'GET') {
      const m = await mensagem(linhaM, etapaNum, canalM, produtoM);
      if (!m) return json(res, 404, { erro: 'Mensagem não encontrada.' });
      return json(res, 200, { mensagem: m, ...validarMensagem(m) });
    }

    if (req.method === 'PUT') {
      // Editar a copy muda o que sai para os clientes no próximo disparo.
      if (!usuario.admin) {
        return json(res, 403, { erro: 'Só administradores editam a copy.' });
      }
      const corpo = await lerJson(req, 128 * 1024);
      /*
       * O produto é da URL, sempre — nunca do corpo. Um `produto` no corpo que
       * diverge da URL não pode ser silenciosamente descartado: foi assim que
       * uma copy pensada para um produto acabou gravada no padrão '*', com
       * resposta 200 e nenhum aviso. Divergência vira 400 explícito.
       */
      if (corpo.produto !== undefined && String(corpo.produto) !== produtoM) {
        return json(res, 400, {
          erro: `O corpo diz produto '${corpo.produto}' mas a URL diz '${produtoM}'. `
            + 'O produto vai na URL (/api/mensagem/.../{produto}) — remova-o do corpo '
            + 'ou corrija a URL.',
        });
      }
      const proposta = {
        linha: linhaM, etapa: etapaNum, canal: canalM, produto: produtoM,
        assunto: corpo.assunto, corpo_html: corpo.corpo_html,
        botao: corpo.botao, destino: corpo.destino || null,
        texto: corpo.texto, ativo: corpo.ativo,
      };

      const { erros, avisos } = validarMensagem(proposta);
      if (erros.length) return json(res, 400, { erro: erros[0], erros, avisos });

      try {
        const salva = await salvarMensagem(proposta);
        return json(res, 200, { mensagem: salva, avisos });
      } catch (err) {
        // A causa comum é a linha não estar registrada — a ordem que o
        // contrato exige. A API devolve 400 com o erro por campo.
        if (err instanceof ErroApi && err.status === 400) {
          return json(res, 400, {
            erro: detalharErroApi(
              err,
              `A linha ${linhaM} não está registrada. Cadastre-a antes de salvar mensagens nela.`,
            ),
          });
        }
        throw err;
      }
    }
    return json(res, 405, { erro: 'método não permitido' });
  }

  /* ── linha de copy ativa ── */
  if (url.pathname === '/api/linha') {
    if (req.method === 'GET') {
      return json(res, 200, {
        configurado: linhaConfigurada,
        atual: await linhaAtual(),
        historico: usuario.admin ? await historicoLinha() : [],
        podeTrocar: usuario.admin,
      });
    }
    if (req.method === 'POST') {
      // Trocar a linha muda a copy de TODA a operação. Não é leitura, é
      // disparo — fica com quem administra.
      if (!usuario.admin) {
        return json(res, 403, { erro: 'Só administradores trocam a linha de mensagens.' });
      }
      const corpo = await lerJson(req);
      const r = await trocarLinha(String(corpo.linha ?? ''), usuario.id);
      if (!r.ok) return json(res, 400, { erro: r.erro });
      return json(res, 200, {
        atual: await linhaAtual(), historico: await historicoLinha(), configurado: true,
      });
    }
    return json(res, 405, { erro: 'método não permitido' });
  }

  /* ── tempo entre etapas da régua ── */
  if (url.pathname === '/api/etapas') {
    if (req.method !== 'GET') return json(res, 405, { erro: 'método não permitido' });
    return json(res, 200, { etapas: await etapasTempos() });
  }

  const rotaEtapa = /^\/api\/etapas\/(-?\d{1,2})$/.exec(url.pathname);
  if (rotaEtapa) {
    if (req.method !== 'PATCH') return json(res, 405, { erro: 'método não permitido' });
    // Mudar o tempo entre etapas muda quando o robô dispara a próxima
    // mensagem — fica com quem administra, como o resto da régua.
    if (!usuario.admin) {
      return json(res, 403, { erro: 'Só administradores alteram o tempo entre etapas.' });
    }

    const corpo = await lerJson(req);
    let esperaH;
    try {
      esperaH = corpo.valor !== undefined
        ? paraEsperaH(corpo.valor, corpo.unidade)
        : Number(corpo.espera_h);
    } catch (err) {
      return json(res, 400, { erro: err.message });
    }
    if (!Number.isFinite(esperaH) || esperaH < 0 || esperaH > TETO_HORAS_ESPERA) {
      return json(res, 400, { erro: `O tempo precisa estar entre 0 e ${TETO_HORAS_ESPERA} horas.` });
    }

    const r = await salvarTempoEtapa(Number(rotaEtapa[1]), esperaH);
    if (r === null) return json(res, 404, { erro: 'Etapa não encontrada.' });
    if (!r.ok) return json(res, 400, { erro: r.erro });
    return json(res, 200, r);
  }

  /* ── liga/desliga do SMS da régua (config_disparos.sms_regua_ativo) ──
     Não confundir com o SMS de confirmação de compra, que sai sempre no
     webhook de venda (fluxos "Reporting"), fora da régua e fora desta chave. */
  if (url.pathname === '/api/config/sms_regua_ativo/') {
    if (req.method === 'GET') {
      try {
        return json(res, 200, await obterApi('/api/config/sms_regua_ativo/'));
      } catch (err) {
        if (err instanceof ErroApi && err.status === 404) {
          return json(res, 404, { erro: 'Ainda não configurado — a migração 020 ainda não rodou aqui.' });
        }
        throw err;
      }
    }
    if (req.method === 'PATCH') {
      // Liga/desliga o SMS de TODA a régua — mesma régua de sempre.
      if (!usuario.admin) {
        return json(res, 403, { erro: 'Só administradores ligam/desligam o SMS da régua.' });
      }
      const corpo = await lerJson(req);
      const valor = corpo.valor === true || corpo.valor === 'true' ? 'true' : 'false';
      return json(res, 200, await remendarApi('/api/config/sms_regua_ativo/', { valor }));
    }
    return json(res, 405, { erro: 'método não permitido' });
  }

  if (url.pathname === '/api/snapshot') {
    const q = url.searchParams;

    // Os filtros só recortam os DOIS gráficos temporais. Os nós, os KPIs e o
    // alcance por canal continuam mostrando a régua inteira: filtrar o painel
    // todo esconderia justamente o contexto que dá sentido ao recorte.
    const etapa = inteiroOuNulo(q.get('etapa'));
    if (etapa === false) return json(res, 400, { erro: 'etapa inválida' });

    const canalRaw = q.get('canal');
    const canal = canalRaw && CANAL_IDS.has(canalRaw) ? canalRaw : null;

    // Qual linha de copy desenhar. Vazio (ou desconhecida) = a que está ativa;
    // quem resolve isso é o snapshot, que já consulta as linhas do banco.
    const linhaRaw = q.get('linha');
    const linha = /^\d{1,4}$/.test(linhaRaw ?? '') ? linhaRaw : null;

    // Produto e plataforma são a exceção: recortam o painel inteiro, não só
    // os gráficos.
    const produto = textoOuNulo(q.get('produto'));
    const plataforma = textoOuNulo(q.get('plataforma'));

    return json(res, 200, await snapshot({ etapa, canal, linha, produto, plataforma }));
  }

  /* ── "Insights automáticos" da régua — mesmo formato do suporte IA, com
     menos sinais (só entrada e reembolso têm timestamp confiável). ── */
  if (url.pathname === '/api/regua/insights') {
    const q = url.searchParams;
    return json(res, 200, await reguaInsights(
      textoOuNulo(q.get('produto')),
      textoOuNulo(q.get('plataforma')),
    ));
  }

  /* ── dashboard do suporte IA — a aba principal ──
     Os números saem da rota agregada da API; as frases de insight e os
     rótulos nascem em dados.js. `dias` recorta a janela dos KPIs; produto
     e plataforma são os MESMOS recortes do topo que valem para a régua. */
  if (url.pathname === '/api/suporte') {
    const dias = inteiroOuNulo(url.searchParams.get('dias'));
    if (dias === false) return json(res, 400, { erro: 'dias inválido' });
    return json(res, 200, await suporteResumo(
      dias ?? 30,
      textoOuNulo(url.searchParams.get('produto')),
      textoOuNulo(url.searchParams.get('plataforma')),
    ));
  }

  /* ── as conversas por trás dos KPIs/motivos — a tabela da aba de suporte ── */
  if (url.pathname === '/api/suporte/conversas') {
    const q = url.searchParams;
    const dias = inteiroOuNulo(q.get('dias'));
    if (dias === false) return json(res, 400, { erro: 'dias inválido' });
    const resolvidoRaw = q.get('resolvido');
    const reembolsoRaw = q.get('reembolso');
    return json(res, 200, await suporteConversas({
      dias: dias ?? 30,
      motivo: textoOuNulo(q.get('motivo')),
      resolvido: ['sim', 'nao'].includes(resolvidoRaw) ? resolvidoRaw : null,
      reembolso: ['pedido', 'consumado', 'evitado'].includes(reembolsoRaw) ? reembolsoRaw : null,
      com_csat: q.get('com_csat') === '1' ? true : null,
      produto: textoOuNulo(q.get('produto')),
      plataforma: textoOuNulo(q.get('plataforma')),
      page_size: 50,
    }));
  }

  if (url.pathname === '/api/pedidos') {
    const q = url.searchParams;

    const etapa = inteiroOuNulo(q.get('etapa'));
    if (etapa === false) return json(res, 400, { erro: 'etapa inválida' });

    const estadoRaw = q.get('estado');
    const estado = estadoRaw && ESTADO_IDS.has(estadoRaw) ? estadoRaw : null;

    const canalRaw = q.get('canal');
    const canal = canalRaw && CANAL_IDS.has(canalRaw) ? canalRaw : null;

    const problemaRaw = q.get('problema');
    const problema = problemaRaw && PROBLEMA_IDS.has(problemaRaw) ? problemaRaw : null;

    const buscaRaw = (q.get('q') ?? '').trim();
    const busca = buscaRaw === '' ? null : buscaRaw.slice(0, 120);

    const limit = Math.min(Math.max(Number.parseInt(q.get('limit') ?? '25', 10) || 25, 1), 200);
    const offset = Math.max(Number.parseInt(q.get('offset') ?? '0', 10) || 0, 0);

    // O filtro por canal depende de qual linha tem mensagem cadastrada, então
    // a tabela precisa saber a mesma linha que a tela está mostrando.
    const linhaRaw = q.get('linha');
    const linha = (await linhasValidas()).includes(linhaRaw)
      ? linhaRaw
      : ((await linhaAtual())?.linha ?? '1');

    return json(res, 200, await listarPedidos({
      etapa, estado, canal, problema, busca, limit, offset, ordem: q.get('ordem'), linha,
      produto: textoOuNulo(q.get('produto')),
      plataforma: textoOuNulo(q.get('plataforma')),
    }));
  }

  /* ═══════════════════════  Central de E-mail IA  ════════════════════════
     Proxy fino: todo o dataset (schema email_ia) e a lógica das duas rotas
     que chamam Claude moram na API (api/rotas/emailIA.js e
     emailIACentral.js) — aqui é só repassar querystring/corpo com o token
     de quem está logado, igual ao resto deste roteador. */

  if (url.pathname === '/api/dados') {
    const q = url.searchParams;
    return json(res, 200, await obterApi('/api/dados', {
      dias: q.get('dias'), data_de: q.get('data_de'), data_ate: q.get('data_ate'),
      q: q.get('q'), tq: q.get('tq'), cat: q.get('cat'),
      sent: q.get('sent'), urg: q.get('urg'), pede: q.get('pede'), area: q.get('area'),
      resp: q.get('resp'), pgto: q.get('pgto'), plat: q.get('plat'), motivo: q.get('motivo'),
      produto: q.get('produto'), loja: q.get('loja'),
    }));
  }

  if (url.pathname === '/api/emails') {
    const q = url.searchParams;
    return json(res, 200, await obterApi('/api/emails', {
      dias: q.get('dias'), data_de: q.get('data_de'), data_ate: q.get('data_ate'),
      q: q.get('q'), email: q.get('email'), cat: q.get('cat'), sent: q.get('sent'), urg: q.get('urg'), pede: q.get('pede'),
      area: q.get('area'), resp: q.get('resp'), pgto: q.get('pgto'), plat: q.get('plat'),
      motivo: q.get('motivo'), produto: q.get('produto'), loja: q.get('loja'),
    }));
  }

  if (url.pathname === '/api/respostas-agente' && req.method === 'GET') {
    try {
      return json(res, 200, await obterApi('/api/respostas-agente', { email: url.searchParams.get('email') }));
    } catch (err) {
      if (err instanceof ErroApi) return json(res, err.status || 400, { erro: detalharErroApi(err, 'Não consegui carregar as respostas dos agentes.') });
      throw err;
    }
  }

  if (url.pathname === '/api/automacao') {
    return json(res, 200, await obterApi('/api/automacao'));
  }

  if (url.pathname === '/api/ticket' && req.method === 'POST') {
    const corpo = await lerJson(req);
    const email = String(corpo.email ?? '').trim();
    if (!email) return json(res, 400, { erro: 'Informe o e-mail do cliente.' });
    if (!['nao_iniciado', 'em_aberto', 'resolvido'].includes(corpo.status)) {
      return json(res, 400, { erro: 'Status inválido.' });
    }
    try {
      return json(res, 200, await criarApi('/api/ticket', { email, status: corpo.status }));
    } catch (err) {
      if (err instanceof ErroApi && err.status === 404) {
        return json(res, 404, { erro: 'Ticket não encontrado para este e-mail.' });
      }
      throw err;
    }
  }

  // O chat roda um loop de tool-use de até 30 idas e vindas ao Claude — bem
  // mais do que o corte padrão (API_TIMEOUT_MS) das outras chamadas à API.
  // Arquivo (CSV/Excel/PDF/gráfico) que o chat gerou — vale por 2 h na API; aqui só repassa o download.
  const rotaArquivoChat = /^\/api\/chat\/arquivo\/([0-9a-f]{32})$/.exec(url.pathname);
  if (rotaArquivoChat && req.method === 'GET') {
    try {
      const { buffer, mimeType } = await obterBinario(`/api/chat/arquivo/${rotaArquivoChat[1]}`);
      const nome = String(url.searchParams.get('nome') || 'arquivo').replace(/[^\w.\- ()]/g, '_').slice(0, 120);
      res.writeHead(200, {
        'Content-Type': mimeType,
        'Content-Disposition': `attachment; filename="${nome}"`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, no-store',
      });
      res.end(buffer);
      return ATENDIDO;
    } catch (err) {
      if (err instanceof ErroApi && err.status === 404) return json(res, 404, { erro: 'Arquivo expirado — peça de novo ao chat.' });
      throw err;
    }
  }

  if (url.pathname === '/api/chat' && req.method === 'POST') {
    const corpo = await lerJson(req, 1024 * 1024);
    if (!Array.isArray(corpo.mensagens) || !corpo.mensagens.length) {
      return json(res, 400, { erro: 'Envie ao menos uma mensagem.' });
    }
    try {
      return json(res, 200, await criarApi('/api/chat', corpo, { timeoutMs: 280_000 }));
    } catch (err) {
      if (err instanceof ErroApi) {
        return json(res, 200, { erro: detalharErroApi(err, 'Não consegui falar com a IA agora.') });
      }
      throw err;
    }
  }

  if (url.pathname === '/api/resposta' && req.method === 'POST') {
    const corpo = await lerJson(req);
    if (!Number.isInteger(corpo.id)) return json(res, 400, { erro: 'Informe o id do e-mail.' });
    try {
      return json(res, 200, await criarApi(
        '/api/resposta',
        { id: corpo.id, forcar: Boolean(corpo.forcar) },
        { timeoutMs: 60_000 },
      ));
    } catch (err) {
      if (err instanceof ErroApi && err.status === 404) return json(res, 404, { erro: 'E-mail não encontrado.' });
      if (err instanceof ErroApi) {
        return json(res, 200, { erro: detalharErroApi(err, 'Não consegui gerar a resposta agora.') });
      }
      throw err;
    }
  }

  if (url.pathname === '/api/galeria') {
    const q = url.searchParams;
    return json(res, 200, await obterApi('/api/galeria', {
      pagina: q.get('pagina'), por_pagina: q.get('por_pagina'), tipo: q.get('tipo'), defeito: q.get('defeito'), q: q.get('q'),
      dias: q.get('dias'), data_de: q.get('data_de'), data_ate: q.get('data_ate'),
      produto: q.get('produto'), loja: q.get('loja'),
    }));
  }

  // PDF em si: bytes crus, não JSON — mesmo padrão de /api/relatorio/pdf logo
  // abaixo (não pode passar por obterApi(), que sempre decodifica como JSON).
  if (url.pathname === '/api/galeria/exportar/pdf') {
    const q = url.searchParams;
    const params = new URLSearchParams();
    for (const chave of ['tipo', 'defeito', 'q', 'dias', 'data_de', 'data_ate', 'produto', 'loja']) {
      const v = q.get(chave);
      if (v !== null && v !== '') params.set(chave, v);
    }
    const { buffer } = await obterBinario(`/api/galeria/exportar/pdf?${params}`);
    res.writeHead(200, {
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'attachment; filename="galeria-sendtrace.pdf"',
    });
    res.end(buffer);
    return ATENDIDO;
  }

  /* ── boards do kanban de suporte escalado: um por responsável ──
     Criar/vincular/ativar-desativar é só admin (mesmo padrão inline de
     rotasUsuarios, linha ~653) — a API já recusa com 403 se tentarem sem
     ser admin, mas checar aqui também evita a viagem de rede à toa. */
  if (url.pathname === '/api/suporte-escalado/boards' && req.method === 'GET') {
    return json(res, 200, await obterApi('/api/suporte-escalado/boards'));
  }
  if (url.pathname === '/api/suporte-escalado/usuarios' && req.method === 'GET') {
    if (!ehGestorEscalado(usuario)) return json(res, 403, { erro: 'Só administradores e gestores.' });
    return json(res, 200, await obterApi('/api/suporte-escalado/usuarios'));
  }
  if (url.pathname === '/api/suporte-escalado/boards' && req.method === 'POST') {
    if (!ehGestorEscalado(usuario)) return json(res, 403, { erro: 'Só administradores e gestores criam boards.' });
    const corpo = await lerJson(req);
    const nome = String(corpo.nome ?? '').trim();
    if (!nome) return json(res, 400, { erro: 'Dê um nome para o board.' });
    try {
      return json(res, 200, await criarApi('/api/suporte-escalado/boards', {
        nome, usuario_id: corpo.usuario_id ?? null,
      }));
    } catch (err) {
      if (err instanceof ErroApi) {
        return json(res, err.status || 400, { erro: detalharErroApi(err, 'Não consegui criar o board.') });
      }
      throw err;
    }
  }
  const rotaBoardEscalado = /^\/api\/suporte-escalado\/boards\/(\d+)$/.exec(url.pathname);
  if (rotaBoardEscalado && req.method === 'PATCH') {
    if (!ehGestorEscalado(usuario)) return json(res, 403, { erro: 'Só administradores e gestores alteram boards.' });
    const corpo = await lerJson(req);
    const alteracoes = {};
    if (corpo.nome !== undefined) alteracoes.nome = String(corpo.nome ?? '').trim();
    if (corpo.usuario_id !== undefined) alteracoes.usuario_id = corpo.usuario_id;
    if (corpo.ativo !== undefined) alteracoes.ativo = Boolean(corpo.ativo);

    try {
      return json(res, 200, await remendarApi(`/api/suporte-escalado/boards/${rotaBoardEscalado[1]}`, alteracoes));
    } catch (err) {
      if (err instanceof ErroApi && err.status === 404) {
        return json(res, 404, { erro: 'Board não encontrado.' });
      }
      if (err instanceof ErroApi) {
        return json(res, err.status || 400, { erro: detalharErroApi(err, 'Não consegui alterar o board.') });
      }
      throw err;
    }
  }

  if (url.pathname === '/api/suporte-escalado/insights') {
    return json(res, 200, await obterApi('/api/suporte-escalado/insights'));
  }

  if (url.pathname === '/api/suporte-escalado') {
    const q = url.searchParams;
    if (!q.get('board_id')) return json(res, 400, { erro: 'Informe o board.' });
    try {
      return json(res, 200, await obterApi('/api/suporte-escalado', {
        board_id: q.get('board_id'), q: q.get('q'), dias: q.get('dias'), plataforma: q.get('plataforma'), ordem: q.get('ordem'),
      }));
    } catch (err) {
      if (err instanceof ErroApi && (err.status === 403 || err.status === 404)) {
        return json(res, err.status, { erro: detalharErroApi(err, 'Board não encontrado.') });
      }
      throw err;
    }
  }

  if (url.pathname === '/api/suporte-escalado/status' && req.method === 'POST') {
    const corpo = await lerJson(req);
    if (!Number.isInteger(corpo.id)) return json(res, 400, { erro: 'Informe o id do caso escalado.' });
    const status = String(corpo.status ?? '').trim();
    if (!status) return json(res, 400, { erro: 'Informe a coluna de destino.' });
    try {
      return json(res, 200, await criarApi('/api/suporte-escalado/status', { id: corpo.id, status }));
    } catch (err) {
      if (err instanceof ErroApi && err.status === 404) {
        return json(res, 404, { erro: 'Caso escalado não encontrado.' });
      }
      if (err instanceof ErroApi && err.status === 403) {
        return json(res, 403, { erro: 'Este caso não é de um board seu.' });
      }
      if (err instanceof ErroApi) {
        return json(res, err.status || 400, { erro: detalharErroApi(err, 'Status inválido.') });
      }
      throw err;
    }
  }

  /* ── transferir um caso pro board de outro responsável (administrador ou gestor) ── */
  if (url.pathname === '/api/suporte-escalado/transferir' && req.method === 'POST') {
    if (!ehGestorEscalado(usuario)) return json(res, 403, { erro: 'Só administradores e gestores transferem casos entre boards.' });
    const corpo = await lerJson(req);
    if (!Number.isInteger(corpo.id)) return json(res, 400, { erro: 'Informe o id do caso escalado.' });
    if (!Number.isInteger(corpo.board_id)) return json(res, 400, { erro: 'Informe o board de destino.' });
    try {
      return json(res, 200, await criarApi('/api/suporte-escalado/transferir', { id: corpo.id, board_id: corpo.board_id }));
    } catch (err) {
      if (err instanceof ErroApi && err.status === 404) {
        return json(res, 404, { erro: detalharErroApi(err, 'Caso ou board não encontrado.') });
      }
      if (err instanceof ErroApi) {
        return json(res, err.status || 400, { erro: detalharErroApi(err, 'Não consegui transferir o caso.') });
      }
      throw err;
    }
  }

  /* ── ficha de compra (cliente/pedido/produto/status) + data de entrega ── */
  const rotaContexto = /^\/api\/suporte-escalado\/(\d+)\/contexto$/.exec(url.pathname);
  if (rotaContexto && req.method === 'GET') {
    try {
      return json(res, 200, await obterApi(`/api/suporte-escalado/${rotaContexto[1]}/contexto`));
    } catch (err) {
      if (err instanceof ErroApi && err.status === 404) {
        return json(res, 404, { erro: 'Caso escalado não encontrado.' });
      }
      if (err instanceof ErroApi && err.status === 403) {
        return json(res, 403, { erro: 'Este caso não é de um board seu.' });
      }
      throw err;
    }
  }

  const rotaDataEntrega = /^\/api\/suporte-escalado\/(\d+)\/data-entrega$/.exec(url.pathname);
  if (rotaDataEntrega && req.method === 'PUT') {
    const corpo = await lerJson(req);
    const dataEntrega = corpo.data_entrega === undefined || corpo.data_entrega === '' ? null : corpo.data_entrega;
    try {
      return json(res, 200, await substituirApi(`/api/suporte-escalado/${rotaDataEntrega[1]}/data-entrega`, { data_entrega: dataEntrega }));
    } catch (err) {
      if (err instanceof ErroApi && err.status === 404) {
        return json(res, 404, { erro: 'Caso escalado não encontrado.' });
      }
      if (err instanceof ErroApi && err.status === 403) {
        return json(res, 403, { erro: 'Este caso não é de um board seu.' });
      }
      if (err instanceof ErroApi) {
        return json(res, err.status || 400, { erro: detalharErroApi(err, 'Não consegui salvar a data de entrega.') });
      }
      throw err;
    }
  }

  /* ── vincular a compra certa ao ticket (121, 23/10/2026): prévia (GET), vincular (PUT) e desfazer (DELETE) ── */
  const rotaVinculo = /^\/api\/suporte-escalado\/(\d+)\/vinculo-compra$/.exec(url.pathname);
  if (rotaVinculo) {
    const base = `/api/suporte-escalado/${rotaVinculo[1]}/vinculo-compra`;
    const tratar = (err) => {
      if (err instanceof ErroApi && err.status === 404) return json(res, 404, { erro: 'Caso escalado não encontrado.' });
      if (err instanceof ErroApi && err.status === 403) return json(res, 403, { erro: 'Este caso não é de um board seu.' });
      if (err instanceof ErroApi) return json(res, err.status || 400, { erro: detalharErroApi(err, 'Não consegui vincular a compra.') });
      throw err;
    };
    try {
      if (req.method === 'GET') return json(res, 200, await obterApi(`${base}?busca=${encodeURIComponent(String(url.searchParams.get('busca') ?? '').slice(0, 120))}`));
      if (req.method === 'PUT') { const corpo = await lerJson(req); return json(res, 200, await substituirApi(base, { busca: String(corpo.busca ?? '').slice(0, 120) })); }
      if (req.method === 'DELETE') { await apagarApi(base); return json(res, 200, { ok: true }); }
    } catch (err) { return tratar(err); }
  }

  /* ── retenção (P10): oferta feita pelo CS registrada no caso ── */
  const rotaRetencao = /^\/api\/suporte-escalado\/(\d+)\/retencao(?:\/([\w-]+))?$/.exec(url.pathname);
  if (rotaRetencao) {
    const [, casoId, ofertaId] = rotaRetencao;
    const tratar = (err) => {
      if (err instanceof ErroApi && err.status === 404) return json(res, 404, { erro: detalharErroApi(err, 'Caso ou oferta não encontrado.') });
      if (err instanceof ErroApi && err.status === 403) return json(res, 403, { erro: 'Este caso não é de um board seu.' });
      if (err instanceof ErroApi) return json(res, err.status || 400, { erro: detalharErroApi(err, 'Não consegui registrar a oferta.') });
      throw err;
    };
    try {
      if (req.method === 'GET' && !ofertaId) return json(res, 200, await obterApi(`/api/suporte-escalado/${casoId}/retencao`));
      if (req.method === 'POST' && !ofertaId) return json(res, 201, await criarApi(`/api/suporte-escalado/${casoId}/retencao`, await lerJson(req)));
      if (req.method === 'PUT' && ofertaId) return json(res, 200, await substituirApi(`/api/suporte-escalado/${casoId}/retencao/${ofertaId}`, await lerJson(req)));
    } catch (err) { return tratar(err); }
  }

  /* ── campos do agente (Propriedades/Logística) e pedidos de ajuda (066) ──
     Tudo repassa à API, que valida as listas fechadas, quem é dono do caso e quem pode responder. */
  const erroFicha = (err, padrao) => {
    if (err instanceof ErroApi && err.status === 404) return json(res, 404, { erro: detalharErroApi(err, 'Caso ou pedido não encontrado.') });
    if (err instanceof ErroApi && err.status === 403) return json(res, 403, { erro: detalharErroApi(err, 'Você não tem acesso a este caso.') });
    if (err instanceof ErroApi) return json(res, err.status || 400, { erro: detalharErroApi(err, padrao) });
    throw err;
  };
  if (url.pathname === '/api/suporte-escalado/opcoes' && req.method === 'GET') {
    try { return json(res, 200, await obterApi('/api/suporte-escalado/opcoes')); } catch (err) { return erroFicha(err, 'Não consegui carregar as opções.'); }
  }
  if (url.pathname === '/api/suporte-escalado/ajuda/para-mim' && req.method === 'GET') {
    try { return json(res, 200, await obterApi('/api/suporte-escalado/ajuda/para-mim')); } catch (err) { return erroFicha(err, 'Não consegui carregar os pedidos de ajuda.'); }
  }
  const rotaAjudaResponder = /^\/api\/suporte-escalado\/ajuda\/(\d+)\/responder$/.exec(url.pathname);
  if (rotaAjudaResponder && req.method === 'POST') {
    try {
      return json(res, 200, await criarApi(`/api/suporte-escalado/ajuda/${rotaAjudaResponder[1]}/responder`, await lerJson(req)));
    } catch (err) { return erroFicha(err, 'Não consegui registrar a resposta.'); }
  }
  const rotaFichaAjuda = /^\/api\/suporte-escalado\/(\d+)\/(ficha|ajuda)$/.exec(url.pathname);
  if (rotaFichaAjuda) {
    const [, casoId, parte] = rotaFichaAjuda;
    try {
      if (parte === 'ficha' && req.method === 'GET') return json(res, 200, await obterApi(`/api/suporte-escalado/${casoId}/ficha`));
      if (parte === 'ficha' && req.method === 'PUT') return json(res, 200, await substituirApi(`/api/suporte-escalado/${casoId}/ficha`, await lerJson(req)));
      if (parte === 'ajuda' && req.method === 'POST') return json(res, 201, await criarApi(`/api/suporte-escalado/${casoId}/ajuda`, await lerJson(req)));
    } catch (err) { return erroFicha(err, 'Não consegui salvar.'); }
  }

  /* ── painel de KPIs da equipe (item 7 do PDF da Késsia): só leitura; a API recusa quem não é admin/gestor (403) ── */
  if (url.pathname === '/api/suporte-escalado/kpis-equipe' && req.method === 'GET') {
    try {
      return json(res, 200, await obterApi('/api/suporte-escalado/kpis-equipe', { dias: url.searchParams.get('dias'), de: url.searchParams.get('de'), ate: url.searchParams.get('ate') }));
    } catch (err) { return erroFicha(err, 'Não consegui carregar o painel da equipe.'); }
  }

  /* ── fila do agente em lista (pedido da Késsia, item 8): só leitura; a API valida o board (403/404) ── */
  if (url.pathname === '/api/suporte-escalado/fila' && req.method === 'GET') {
    const boardFila = url.searchParams.get('board_id');
    if (!boardFila) return json(res, 400, { erro: 'Informe o board.' });
    try {
      return json(res, 200, await obterApi('/api/suporte-escalado/fila', { board_id: boardFila, q: url.searchParams.get('q'), dias: url.searchParams.get('dias'), de: url.searchParams.get('de'), ate: url.searchParams.get('ate'),
        ...Object.fromEntries(FILTROS_FILA.map((k) => [k, url.searchParams.get(k)])) }));
    } catch (err) { return erroFicha(err, 'Não consegui carregar a fila.'); }
  }

  /* ── Suporte Humano, "Novo ticket" iniciado pela equipe (migração 143): tudo repassa à API, que valida o board e quem pode (400/403/404/503). A lista de e-mails/pedidos vai no corpo (até ~50 KB). ── */
  if (url.pathname === '/api/suporte-escalado/novo-ticket/modelos' && req.method === 'GET') {
    try { return json(res, 200, await obterApi('/api/suporte-escalado/novo-ticket/modelos')); } catch (err) { return erroFicha(err, 'Não consegui carregar os modelos.'); }
  }
  if (url.pathname === '/api/suporte-escalado/novo-ticket' && req.method === 'POST') {
    try { return json(res, 200, await criarApi('/api/suporte-escalado/novo-ticket', await lerJson(req, 128 * 1024))); } catch (err) { return erroFicha(err, 'Não consegui abrir o ticket.'); }
  }
  if (url.pathname === '/api/suporte-escalado/novo-ticket/lote' && req.method === 'GET') {
    const lote = url.searchParams.get('lote');
    if (!lote) return json(res, 400, { erro: 'Informe o lote.' });
    try { return json(res, 200, await obterApi('/api/suporte-escalado/novo-ticket/lote', { lote })); } catch (err) { return erroFicha(err, 'Não consegui ver o andamento do envio.'); }
  }
  if (url.pathname === '/api/suporte-escalado/novo-ticket/lote/reenviar' && req.method === 'POST') {
    try { return json(res, 200, await criarApi('/api/suporte-escalado/novo-ticket/lote/reenviar', await lerJson(req))); } catch (err) { return erroFicha(err, 'Não consegui tentar de novo.'); }
  }

  /* ── Suporte Humano, 2º momento da solicitação da Késsia (PDF de 07/10/2026): tudo repassa à API, que valida quem pode (403/404/422) ── */
  if (url.pathname === '/api/suporte-escalado/pendencias-internas' && req.method === 'GET') {
    const b = url.searchParams.get('board_id');
    if (!b) return json(res, 400, { erro: 'Informe o board.' });
    try { return json(res, 200, await obterApi('/api/suporte-escalado/pendencias-internas', { board_id: b })); } catch (err) { return erroFicha(err, 'Não consegui carregar as pendências internas.'); }
  }
  if (url.pathname === '/api/suporte-escalado/buscar' && req.method === 'GET') {
    try { return json(res, 200, await obterApi('/api/suporte-escalado/buscar', { q: url.searchParams.get('q') })); } catch (err) { return erroFicha(err, 'Não consegui buscar.'); }
  }
  if (url.pathname === '/api/suporte-escalado/relatorio' && req.method === 'GET') {
    try {
      return json(res, 200, await obterApi('/api/suporte-escalado/relatorio', {
        board_id: url.searchParams.get('board_id'), de: url.searchParams.get('de'), ate: url.searchParams.get('ate'),
      }));
    } catch (err) { return erroFicha(err, 'Não consegui gerar o relatório.'); }
  }
  if (url.pathname === '/api/suporte-escalado/efetividade' && req.method === 'GET') {
    try { return json(res, 200, await obterApi('/api/suporte-escalado/efetividade', { dias: url.searchParams.get('dias'), de: url.searchParams.get('de'), ate: url.searchParams.get('ate') })); } catch (err) { return erroFicha(err, 'Não consegui carregar a efetividade.'); }
  }
  if (url.pathname === '/api/suporte-escalado/dashboard-propriedades' && req.method === 'GET') {
    try { return json(res, 200, await obterApi('/api/suporte-escalado/dashboard-propriedades', { dias: url.searchParams.get('dias'), de: url.searchParams.get('de'), ate: url.searchParams.get('ate'), board_id: url.searchParams.get('board_id') })); } catch (err) { return erroFicha(err, 'Não consegui carregar os dashboards.'); }
  }
  if (url.pathname === '/api/suporte-escalado/ativo-respostas' && req.method === 'GET') {   // 152: respostas do Suporte Ativo (só gestor; a API recusa os demais com 403)
    try { return json(res, 200, await obterApi('/api/suporte-escalado/ativo-respostas')); } catch (err) { return erroFicha(err, 'Não consegui carregar as respostas do Suporte Ativo.'); }
  }
  if (url.pathname === '/api/suporte-escalado/ativo-respostas/distribuir' && req.method === 'POST') {
    try { return json(res, 200, await criarApi('/api/suporte-escalado/ativo-respostas/distribuir', await lerJson(req))); } catch (err) { return erroFicha(err, 'Não consegui distribuir as respostas.'); }
  }
  if (url.pathname === '/api/suporte-escalado/transferir-em-massa' && req.method === 'POST') {
    try { return json(res, 200, await criarApi('/api/suporte-escalado/transferir-em-massa', await lerJson(req))); } catch (err) { return erroFicha(err, 'Não consegui transferir os tickets.'); }
  }
  const rotaReenviar = /^\/api\/suporte-escalado\/(\d+)\/envios\/(\d+)\/reenviar$/.exec(url.pathname);
  if (rotaReenviar && req.method === 'POST') {
    try { return json(res, 200, await criarApi(`/api/suporte-escalado/${rotaReenviar[1]}/envios/${rotaReenviar[2]}/reenviar`, {})); } catch (err) { return erroFicha(err, 'Não consegui reenviar.'); }
  }
  /* ── Biblioteca de materiais (13/10/2026): lista e arquivos para todos; cadastro, edição e exclusão só admin (a API recusa com 403). ── */
  if (url.pathname === '/api/biblioteca') {
    try {
      if (req.method === 'GET') return json(res, 200, await obterApi('/api/biblioteca'));
      if (req.method === 'POST') return json(res, 201, await criarApi('/api/biblioteca', await lerJson(req, 60 * 1024 * 1024)));
    } catch (err) { return erroFicha(err, 'Não consegui concluir a ação na biblioteca.'); }
  }
  const rotaBiblioteca = /^\/api\/biblioteca\/(\d+)(\/arquivo)?$/.exec(url.pathname);
  if (rotaBiblioteca) {
    const [, bibId, arquivo] = rotaBiblioteca;
    try {
      if (arquivo && req.method === 'GET') {
        const baixar = url.searchParams.get('baixar') ? '?baixar=1' : '';
        const { buffer, mimeType } = await obterBinario(`/api/biblioteca/${bibId}/arquivo${baixar}`);
        const nome = String(url.searchParams.get('nome') || 'arquivo').replace(/[^\w.\- ()\[\]]/g, '_').slice(0, 150);
        res.writeHead(200, { 'Content-Type': mimeType, 'Content-Disposition': `${baixar ? 'attachment' : 'inline'}; filename="${nome}"`, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=300' });
        res.end(buffer);
        return ATENDIDO;
      }
      if (!arquivo && req.method === 'PUT') return json(res, 200, await substituirApi(`/api/biblioteca/${bibId}`, await lerJson(req, 60 * 1024 * 1024)));
      if (!arquivo && req.method === 'DELETE') { await apagarApi(`/api/biblioteca/${bibId}`); return json(res, 200, { ok: true }); }
    } catch (err) { return erroFicha(err, 'Não consegui concluir a ação na biblioteca.'); }
  }

  // Anexo da resposta (4º momento, item 2): o arquivo chega em base64 dentro do JSON, por isso o limite maior (10 MB de arquivo ≈ 13,4 MB).
  const rotaAnexoEnvio = /^\/api\/suporte-escalado\/(\d+)\/anexos-envio$/.exec(url.pathname);
  if (rotaAnexoEnvio && req.method === 'POST') {
    try { return json(res, 201, await criarApi(`/api/suporte-escalado/${rotaAnexoEnvio[1]}/anexos-envio`, await lerJson(req, 16 * 1024 * 1024))); } catch (err) { return erroFicha(err, 'Não consegui subir o anexo.'); }
  }
  const rotaTicketHumano = /^\/api\/suporte-escalado\/(\d+)\/(atividades|mesclar|responder|envios)$/.exec(url.pathname);
  if (rotaTicketHumano) {
    const [, casoId, parte] = rotaTicketHumano;
    try {
      if (parte === 'atividades' && req.method === 'GET') return json(res, 200, await obterApi(`/api/suporte-escalado/${casoId}/atividades`));
      if (parte === 'mesclar' && req.method === 'POST') return json(res, 200, await criarApi(`/api/suporte-escalado/${casoId}/mesclar`, await lerJson(req)));
      if (parte === 'responder' && req.method === 'POST') return json(res, 202, await criarApi(`/api/suporte-escalado/${casoId}/responder`, await lerJson(req, 64 * 1024)));
      if (parte === 'envios' && req.method === 'GET') return json(res, 200, await obterApi(`/api/suporte-escalado/${casoId}/envios`));
    } catch (err) { return erroFicha(err, 'Não consegui concluir a ação.'); }
  }

  /* ── turnos e disponibilidade dos agentes (067): leitura para todos, escrita só admin (a API recusa com 403) ── */
  const rotaTurnos = /^\/api\/suporte-escalado\/turnos(?:\/(\d+)(\/agentes)?)?$/.exec(url.pathname);
  if (rotaTurnos) {
    const [, turnoId, agentes] = rotaTurnos;
    try {
      if (!turnoId && req.method === 'GET') return json(res, 200, await obterApi('/api/suporte-escalado/turnos'));
      if (!turnoId && req.method === 'POST') return json(res, 200, await criarApi('/api/suporte-escalado/turnos', await lerJson(req)));
      if (turnoId && !agentes && req.method === 'PUT') return json(res, 200, await substituirApi(`/api/suporte-escalado/turnos/${turnoId}`, await lerJson(req)));
      if (turnoId && !agentes && req.method === 'DELETE') {
        await apagarApi(`/api/suporte-escalado/turnos/${turnoId}`);
        return json(res, 200, await obterApi('/api/suporte-escalado/turnos'));
      }
      if (turnoId && agentes && req.method === 'PUT') return json(res, 200, await substituirApi(`/api/suporte-escalado/turnos/${turnoId}/agentes`, await lerJson(req)));
    } catch (err) { return erroFicha(err, 'Não consegui salvar os turnos.'); }
  }

  /* ── Configurações da IA (157): modelo, tokens e prompt por etapas. Só administrador (a API recusa com 403). ── */
  const rotaIaConfig = /^\/api\/ia-config(?:\/([a-z][a-z0-9_]{2,40})(?:\/(rascunho|publicar|historico|restaurar|testar))?)?$/.exec(url.pathname);
  if (rotaIaConfig) {
    const [, chaveIa, parteIa] = rotaIaConfig;
    const baseIa = chaveIa ? `/api/ia-config/${chaveIa}` : '/api/ia-config';
    try {
      if (!chaveIa && req.method === 'GET') return json(res, 200, await obterApi(baseIa));
      if (chaveIa === 'previa' && !parteIa && req.method === 'POST') return json(res, 200, await criarApi(baseIa, await lerJson(req, 2 * 1024 * 1024)));
      if (chaveIa && !parteIa && req.method === 'GET') return json(res, 200, await obterApi(baseIa));
      if (parteIa === 'rascunho' && req.method === 'PUT') return json(res, 200, await substituirApi(`${baseIa}/rascunho`, await lerJson(req, 2 * 1024 * 1024)));
      if (parteIa === 'rascunho' && req.method === 'DELETE') { await apagarApi(`${baseIa}/rascunho`); return json(res, 200, { ok: true }); }
      if (parteIa === 'historico' && req.method === 'GET') return json(res, 200, await obterApi(`${baseIa}/historico`));
      if (['publicar', 'restaurar', 'testar'].includes(parteIa) && req.method === 'POST') return json(res, 200, await criarApi(`${baseIa}/${parteIa}`, await lerJson(req, 64 * 1024)));
    } catch (err) {
      if (err instanceof ErroApi) return json(res, err.status || 400, { erro: detalharErroApi(err, 'Não consegui concluir a ação na configuração da IA.') });
      throw err;
    }
  }

  /* ── IA de acesso dos info produtos (158): decisões e simulação. Só administrador (a API recusa com 403). ── */
  /* 159: resposta sugerida pela IA no card (só sugere; nunca envia). Leitura e avaliação abertas a quem vê o caso. */
  if (url.pathname === '/api/suporte-escalado/sugestao-ia/prontidao' && req.method === 'GET') {
    try { return json(res, 200, await obterApi(url.pathname + url.search)); } catch (err) { return erroFicha(err, 'Não consegui carregar o painel da IA.'); }
  }
  const rotaSugestaoIa = /^\/api\/suporte-escalado\/(\d+)\/sugestao-ia$/.exec(url.pathname);
  if (rotaSugestaoIa && req.method === 'GET') {
    try { return json(res, 200, await obterApi(`/api/suporte-escalado/${rotaSugestaoIa[1]}/sugestao-ia`)); } catch (err) { return erroFicha(err, 'Não consegui carregar a resposta sugerida.'); }
  }
  const rotaAvaliarSugestao = /^\/api\/suporte-escalado\/sugestao-ia\/(\d+)\/avaliar$/.exec(url.pathname);
  if (rotaAvaliarSugestao && req.method === 'POST') {
    try { return json(res, 200, await criarApi(`/api/suporte-escalado/sugestao-ia/${rotaAvaliarSugestao[1]}/avaliar`, await lerJson(req, 16 * 1024))); } catch (err) { return erroFicha(err, 'Não consegui salvar a avaliação.'); }
  }
  if (url.pathname === '/api/info-acesso/execucoes' && req.method === 'GET') {
    try {
      return json(res, 200, await obterApi(url.pathname + url.search));
    } catch (err) {
      if (err instanceof ErroApi) return json(res, err.status || 400, { erro: detalharErroApi(err, 'Não consegui carregar as decisões da IA de acesso.') });
      throw err;
    }
  }
  if (url.pathname === '/api/info-acesso/simular' && req.method === 'POST') {
    try {
      return json(res, 200, await criarApi(url.pathname, await lerJson(req, 64 * 1024)));
    } catch (err) {
      if (err instanceof ErroApi) return json(res, err.status || 400, { erro: detalharErroApi(err, 'Não consegui simular a IA de acesso.') });
      throw err;
    }
  }

  /* ── Suporte IA › IA em conversa: só leitura; a API valida os parâmetros e confere o acesso à página. ── */
  if ((url.pathname === '/api/ia-conversas' || url.pathname === '/api/ia-conversas/conversa') && req.method === 'GET') {
    try {
      return json(res, 200, await obterApi(url.pathname + url.search));
    } catch (err) {
      if (err instanceof ErroApi) return json(res, err.status || 400, { erro: detalharErroApi(err, 'Não consegui carregar as conversas da IA.') });
      throw err;
    }
  }

  /* ── colunas do kanban de suporte escalado: criar/renomear/apagar ──
     Só apaga se a coluna estiver vazia — a API já recusa com 409 e uma
     mensagem legível (quantos casos tem, ou "é a coluna Pendente"); aqui só
     repassa. Só o dono do board (+ admin) mexe nas colunas dele — a API
     recusa com 403 quem tentar noutro board. */
  if (url.pathname === '/api/suporte-escalado/colunas' && req.method === 'POST') {
    const corpo = await lerJson(req);
    if (!Number.isInteger(corpo.board_id)) return json(res, 400, { erro: 'Informe o board.' });
    const rotulo = String(corpo.rotulo ?? '').trim();
    if (!rotulo) return json(res, 400, { erro: 'Dê um nome para a coluna.' });
    const descricao = String(corpo.descricao ?? '').trim();
    try {
      return json(res, 200, await criarApi('/api/suporte-escalado/colunas', { board_id: corpo.board_id, rotulo, descricao }));
    } catch (err) {
      if (err instanceof ErroApi && err.status === 403) {
        return json(res, 403, { erro: 'Este board não é seu.' });
      }
      if (err instanceof ErroApi) {
        return json(res, err.status || 400, { erro: detalharErroApi(err, 'Não consegui criar a coluna.') });
      }
      throw err;
    }
  }

  const rotaColunaEscalado = /^\/api\/suporte-escalado\/colunas\/(\d+)$/.exec(url.pathname);
  if (rotaColunaEscalado && req.method === 'PUT') {
    const corpo = await lerJson(req);
    const rotulo = String(corpo.rotulo ?? '').trim();
    if (!rotulo) return json(res, 400, { erro: 'Dê um nome para a coluna.' });
    const descricao = String(corpo.descricao ?? '').trim();
    try {
      return json(res, 200, await substituirApi(`/api/suporte-escalado/colunas/${rotaColunaEscalado[1]}`, { rotulo, descricao }));
    } catch (err) {
      if (err instanceof ErroApi && err.status === 404) {
        return json(res, 404, { erro: 'Coluna não encontrada.' });
      }
      if (err instanceof ErroApi && err.status === 403) {
        return json(res, 403, { erro: 'Este board não é seu.' });
      }
      if (err instanceof ErroApi) {
        return json(res, err.status || 400, { erro: detalharErroApi(err, 'Não consegui renomear a coluna.') });
      }
      throw err;
    }
  }
  if (rotaColunaEscalado && req.method === 'DELETE') {
    try {
      await apagarApi(`/api/suporte-escalado/colunas/${rotaColunaEscalado[1]}`);
      return json(res, 200, { ok: true });
    } catch (err) {
      if (err instanceof ErroApi && err.status === 404) {
        return json(res, 404, { erro: 'Coluna não encontrada.' });
      }
      if (err instanceof ErroApi && err.status === 403) {
        return json(res, 403, { erro: 'Este board não é seu.' });
      }
      if (err instanceof ErroApi) {
        return json(res, err.status || 400, { erro: detalharErroApi(err, 'Não consegui apagar a coluna.') });
      }
      throw err;
    }
  }

  if (url.pathname === '/api/suporte-escalado/reativar' && req.method === 'POST') {
    const corpo = await lerJson(req);
    if (!Number.isInteger(corpo.id)) return json(res, 400, { erro: 'Informe o id do caso escalado.' });
    try {
      await criarApi('/api/suporte-escalado/reativar', { id: corpo.id });
      return json(res, 200, { ok: true });
    } catch (err) {
      if (err instanceof ErroApi && err.status === 404) {
        return json(res, 404, { erro: 'Caso escalado não encontrado.' });
      }
      if (err instanceof ErroApi && err.status === 403) {
        return json(res, 403, { erro: 'Este caso não é de um board seu.' });
      }
      throw err;
    }
  }

  // Notas internas de um caso escalado — o autor não vem daqui: a API extrai
  // de quem está autenticado (token desta sessão), não dá pra assinar em
  // nome de outra pessoa passando um campo no corpo.
  const rotaNotasCaso = /^\/api\/suporte-escalado\/(\d+)\/notas$/.exec(url.pathname);
  if (rotaNotasCaso) {
    const id = rotaNotasCaso[1];
    if (req.method === 'GET') {
      try {
        return json(res, 200, await obterApi(`/api/suporte-escalado/${id}/notas`));
      } catch (err) {
        if (err instanceof ErroApi && err.status === 403) {
          return json(res, 403, { erro: 'Este caso não é de um board seu.' });
        }
        if (err instanceof ErroApi && err.status === 404) {
          return json(res, 404, { erro: 'Caso escalado não encontrado.' });
        }
        throw err;
      }
    }
    if (req.method === 'POST') {
      const corpo = await lerJson(req);
      if (!String(corpo.nota ?? '').trim()) return json(res, 400, { erro: 'Informe o texto da nota.' });
      try {
        return json(res, 200, await criarApi(`/api/suporte-escalado/${id}/notas`, { nota: corpo.nota }));
      } catch (err) {
        if (err instanceof ErroApi && err.status === 404) {
          return json(res, 404, { erro: 'Caso escalado não encontrado.' });
        }
        if (err instanceof ErroApi && err.status === 403) {
          return json(res, 403, { erro: 'Este caso não é de um board seu.' });
        }
        throw err;
      }
    }
  }

  const rotaNotaEditar = /^\/api\/suporte-escalado\/notas\/(\d+)$/.exec(url.pathname);
  if (rotaNotaEditar && req.method === 'PUT') {
    const corpo = await lerJson(req);
    if (!String(corpo.nota ?? '').trim()) return json(res, 400, { erro: 'Informe o texto da nota.' });
    try {
      return json(res, 200, await substituirApi(`/api/suporte-escalado/notas/${rotaNotaEditar[1]}`, { nota: corpo.nota }));
    } catch (err) {
      if (err instanceof ErroApi && err.status === 404) {
        return json(res, 404, { erro: 'Nota não encontrada.' });
      }
      if (err instanceof ErroApi && err.status === 403) {
        return json(res, 403, { erro: 'Este caso não é de um board seu.' });
      }
      throw err;
    }
  }

  // Anexos do cliente na caixa (PDF etc., 4º momento da Késsia): lista em JSON e arquivo em bytes crus (não passa por obterApi).
  const rotaAnexosCaixa = /^\/api\/emails\/(\d+)\/anexos-caixa(?:\/([0-9.]{1,20}))?$/.exec(url.pathname);
  if (rotaAnexosCaixa && req.method === 'GET') {
    const [, emailId, parte] = rotaAnexosCaixa;
    try {
      if (!parte) return json(res, 200, await obterApi(`/api/emails/${emailId}/anexos-caixa`, {}, { timeoutMs: 25_000 }));
      const { buffer, mimeType } = await obterBinario(`/api/emails/${emailId}/anexos-caixa/${parte}`);
      const nome = String(url.searchParams.get('nome') || 'anexo').replace(/[^\w.\- ()]/g, '_').slice(0, 120);
      res.writeHead(200, { 'Content-Type': mimeType, 'Content-Disposition': `inline; filename="${nome}"`, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=600' });
      res.end(buffer);
      return ATENDIDO;
    } catch (err) {
      if (err instanceof ErroApi && [404, 413, 502, 503].includes(err.status)) return json(res, err.status, { erro: detalharErroApi(err, 'Não consegui buscar o anexo na caixa.') });
      throw err;
    }
  }

  // Busca ao vivo no IMAP (não é consulta ao Postgres) — folga a mais no
  // corte de paciência, no mesmo espírito do /api/resposta acima.
  const rotaWebmail = /^\/api\/emails\/(\d+)\/webmail$/.exec(url.pathname);
  if (rotaWebmail) {
    try {
      return json(res, 200, await obterApi(`/api/emails/${rotaWebmail[1]}/webmail`, {}, { timeoutMs: 25_000 }));
    } catch (err) {
      if (err instanceof ErroApi && (err.status === 404 || err.status === 502 || err.status === 503)) {
        return json(res, err.status, { erro: detalharErroApi(err, 'Não consegui achar este e-mail na caixa.') });
      }
      throw err;
    }
  }

  // Ficha de um anexo — o modal de detalhe da galeria (e-mail, pedido e os
  // outros anexos do mesmo e-mail).
  const rotaAnexo = /^\/api\/anexo\/(\d+)$/.exec(url.pathname);
  if (rotaAnexo) {
    try {
      return json(res, 200, await obterApi(`/api/anexo/${rotaAnexo[1]}`));
    } catch (err) {
      if (err instanceof ErroApi && err.status === 404) {
        return json(res, 404, { erro: 'Anexo não encontrado.' });
      }
      throw err;
    }
  }

  // Imagem em si: bytes crus, não JSON — não pode passar por obterApi().
  const rotaImagem = /^\/api\/imagem\/(\d+)$/.exec(url.pathname);
  if (rotaImagem) {
    try {
      // `?w=` pede a miniatura (a API devolve WebP redimensionado); sem ele, o original. O anexo de um id nunca muda: cache longo no navegador.
      const largura = Math.round(Number(url.searchParams.get('w')));
      const sufixo = largura >= 64 && largura <= 1600 ? `?w=${largura}` : '';
      const { buffer, mimeType } = await obterBinario(`/api/imagem/${rotaImagem[1]}${sufixo}`);
      res.writeHead(200, { 'Content-Type': mimeType, 'Cache-Control': 'private, max-age=604800, immutable' });
      res.end(buffer);
      return ATENDIDO;
    } catch (err) {
      if (err instanceof ErroApi && err.status === 404) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Imagem não encontrada');
        return ATENDIDO;
      }
      throw err;
    }
  }

  if (url.pathname === '/api/relatorio/metricas') {
    return json(res, 200, await obterApi('/api/relatorio/metricas/', { dias: url.searchParams.get('dias') }));
  }

  // PDF em si: bytes crus, não JSON — não pode passar por obterApi(). A API
  // já dispara o e-mail para quem está logado ao gerar o PDF (mesmo clique);
  // aqui só repassa os bytes para o navegador baixar.
  if (url.pathname === '/api/relatorio/pdf') {
    const dias = url.searchParams.get('dias') || '30';
    const { buffer } = await obterBinario(`/api/relatorio/pdf/?dias=${encodeURIComponent(dias)}`);
    res.writeHead(200, {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="relatorio-metricas-${dias}d.pdf"`,
    });
    res.end(buffer);
    return ATENDIDO;
  }

  /* ── Visão Geral — a Home (9ª aba, a primeira que abre) ──
     Números agregados vêm de /api/visao-geral/ (Postgres direto); a faixa de
     status reaproveita os insights que já existem em régua/suporte/tickets/
     suporte escalado — ver visaoGeralResumo em server/dados.js. */
  /* ── Suporte Escalado → respostas dos formulários (19/09/2026) — thin proxy, só leitura ── */
  if (url.pathname === '/api/formularios/grupos') {
    return json(res, 200, await obterApi('/api/formularios/grupos/', {
      formulario: textoOuNulo(url.searchParams.get('formulario')),
      board_id: textoOuNulo(url.searchParams.get('board_id')),
    }));
  }
  if (url.pathname === '/api/formularios/respostas') {
    const perfil = textoOuNulo(url.searchParams.get('perfil'));
    if (!perfil) return json(res, 400, { erro: 'Informe o perfil.' });
    return json(res, 200, await obterApi('/api/formularios/respostas/', {
      perfil, formulario: textoOuNulo(url.searchParams.get('formulario')),
      board_id: textoOuNulo(url.searchParams.get('board_id')),
    }));
  }
  const rotaFormulario = /^\/api\/formularios\/(\d+)$/.exec(url.pathname);
  if (rotaFormulario) {
    try {
      return json(res, 200, await obterApi(`/api/formularios/${rotaFormulario[1]}/`, {}));
    } catch (err) {
      if (err instanceof ErroApi && err.status === 404) return json(res, 404, { erro: 'Resposta não encontrada.' });
      throw err;
    }
  }
  /* ── Suporte Escalado → relatório de métricas da recorrência (25/09/2026) — thin proxy, só leitura ── */
  if (url.pathname === '/api/recorrencia/relatorio') {
    return json(res, 200, await obterApi('/api/recorrencia/relatorio/', {}));
  }

  /* ── aba "Postmark" (18/09/2026): saúde do envio de e-mail — thin proxy, só leitura ── */
  if (url.pathname === '/api/postmark') {
    const dias = inteiroOuNulo(url.searchParams.get('dias'));
    if (dias === false) return json(res, 400, { erro: 'dias inválido' });
    return json(res, 200, await obterApi('/api/postmark/resumo/', { dias: dias ?? 7 }));
  }

  /* ── aba "Pesquisa de estorno" (migrações 129/130): repasse para a API. Escrever exige administrador — quem confere é a API. ── */
  if (url.pathname.startsWith('/api/pesquisa-estorno/')) {
    const resto = url.pathname.slice('/api/pesquisa-estorno/'.length).replace(/\/+$/, '');
    const versoes = resto.match(/^perguntas\/([a-z][a-z0-9_]{1,39})\/versoes$/);
    if (req.method === 'GET' && resto === 'perguntas') return json(res, 200, await obterApi('/api/pesquisa-estorno/perguntas/'));
    if (req.method === 'GET' && versoes) return json(res, 200, await obterApi(`/api/pesquisa-estorno/perguntas/${versoes[1]}/versoes/`));
    if (req.method === 'GET' && resto === 'resumo') {
      const dias = inteiroOuNulo(url.searchParams.get('dias'));
      if (dias === false) return json(res, 400, { erro: 'dias inválido' });
      return json(res, 200, await obterApi('/api/pesquisa-estorno/resumo/', { dias: dias ?? 30 }));
    }
    if (req.method === 'POST' && resto === 'perguntas') return json(res, 200, await criarApi('/api/pesquisa-estorno/perguntas/', await lerJson(req, 32 * 1024)));
    if (req.method === 'POST' && resto === 'config') return json(res, 200, await criarApi('/api/pesquisa-estorno/config/', await lerJson(req)));
    return json(res, 404, { erro: 'Rota não encontrada.' });
  }

  /* ── aba "Info produtos" (migrações 155/156): repasse para a API. Escrever exige administrador — quem confere é a API. ── */
  if (url.pathname.startsWith('/api/info-produtos/')) {
    const resto = url.pathname.slice('/api/info-produtos/'.length).replace(/\/+$/, '');
    if (req.method === 'GET' && resto === 'resumo') return json(res, 200, await obterApi('/api/info-produtos/resumo/'));
    if (req.method === 'GET' && resto === 'etapas') return json(res, 200, await obterApi('/api/info-produtos/etapas/'));
    if (req.method === 'GET' && resto === 'painel') return json(res, 200, await obterApi('/api/info-produtos/painel/'));
    if (req.method === 'GET' && resto === 'envios') {
      const limite = inteiroOuNulo(url.searchParams.get('limite'));
      if (limite === false) return json(res, 400, { erro: 'limite inválido' });
      return json(res, 200, await obterApi('/api/info-produtos/envios/', { limite: limite ?? 100, status: textoOuNulo(url.searchParams.get('status')) ?? '', etapa_id: inteiroOuNulo(url.searchParams.get('etapa_id')) || '' }));
    }
    if (req.method === 'POST' && resto === 'previa') return json(res, 200, await criarApi('/api/info-produtos/previa/', await lerJson(req, 32 * 1024)));
    if (req.method === 'GET' && resto === 'vendas') {
      const limite = inteiroOuNulo(url.searchParams.get('limite'));
      if (limite === false) return json(res, 400, { erro: 'limite inválido' });
      return json(res, 200, await obterApi('/api/info-produtos/vendas/', { limite: limite ?? 100, produto: textoOuNulo(url.searchParams.get('produto')) ?? '' }));
    }
    if (req.method === 'POST' && resto === 'etapas') return json(res, 200, await criarApi('/api/info-produtos/etapas/', await lerJson(req, 32 * 1024)));
    if (req.method === 'POST' && resto === 'config') return json(res, 200, await criarApi('/api/info-produtos/config/', await lerJson(req)));
    if (req.method === 'POST' && resto === 'teste') return json(res, 200, await criarApi('/api/info-produtos/teste/', await lerJson(req)));
    return json(res, 404, { erro: 'Rota não encontrada.' });
  }

  if (url.pathname === '/api/visao-geral') {
    const q = url.searchParams;
    const dias = inteiroOuNulo(q.get('dias'));
    if (dias === false) return json(res, 400, { erro: 'dias inválido' });
    const periodo = textoOuNulo(q.get('periodo'));
    if (periodo && !['hoje', '7d', '30d', 'custom'].includes(periodo)) {
      return json(res, 400, { erro: 'periodo inválido' });
    }
    const data = (raw) => { const v = textoOuNulo(raw); return v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null; };
    return json(res, 200, await visaoGeralResumo({
      periodo, de: data(q.get('de')), ate: data(q.get('ate')),
      dias: dias ?? undefined, comparar: q.get('comparar') === '0' ? 0 : 1,
    }));
  }

  /* ── aba interna "Rastreio" (Red Rock) — thin proxy, mesmo padrão de
     /api/suporte e /api/suporte/conversas acima ── */
  if (url.pathname === '/api/rastreio') {
    const q = url.searchParams;
    return json(res, 200, await rastreioLista({
      status: textoOuNulo(q.get('status')),
      provedor: textoOuNulo(q.get('provedor')),
      transferido: textoOuNulo(q.get('transferido')),   // 117: sub-aba "Transferidos RedRock → FullStack"
      produto: textoOuNulo(q.get('produto')),
      produto_grupo: textoOuNulo(q.get('produto_grupo')),
      plataforma: textoOuNulo(q.get('plataforma')),
      search: textoOuNulo(q.get('search')),
      ordering: textoOuNulo(q.get('ordering')),
      dias: textoOuNulo(q.get('dias')), data_de: textoOuNulo(q.get('data_de')), data_ate: textoOuNulo(q.get('data_ate')),   // 12/11: o período da aba chegava só nos KPIs, não na tabela
      page: q.get('page') ?? undefined,
      page_size: q.get('page_size') ?? undefined,
    }));
  }

  // 12/11: exportação dos pedidos (CSV ou Excel) com os MESMOS filtros da tabela — bytes crus, não JSON (mesmo padrão de /api/galeria/exportar/pdf).
  if (url.pathname === '/api/rastreio/exportar') {
    const q = url.searchParams;
    const params = new URLSearchParams();
    for (const chave of ['status', 'provedor', 'transferido', 'produto', 'produto_grupo', 'plataforma', 'search', 'dias', 'data_de', 'data_ate', 'formato', 'dados_cliente']) {
      const v = q.get(chave);
      if (v !== null && v !== '') params.set(chave, v);
    }
    const xlsx = q.get('formato') === 'xlsx';
    const { buffer } = await obterBinario(`/api/rastreio/exportar/?${params}`);
    const dia = new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
    res.writeHead(200, {
      'Content-Type': xlsx ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="rastreio-pedidos_${dia}.${xlsx ? 'xlsx' : 'csv'}"`,
      'Cache-Control': 'no-store',
    });
    res.end(buffer);
    return ATENDIDO;
  }

  if (url.pathname === '/api/metricas/rastreio') {
    const q = url.searchParams;
    // dias/data_de/data_ate faltavam aqui — o filtro de período da aba nunca
    // chegava na API pra esta rota (nem pra /saude abaixo), então os KPIs
    // ignoravam silenciosamente o período escolhido. Corrigido junto com as
    // 2 rotas novas de drill-down/série porque são o mesmo bug de origem:
    // este proxy manual exige um `if` por rota, e cada rota nova na API
    // (ou parâmetro novo numa rota existente) precisa ser replicada aqui à
    // mão — não tem catch-all. `provedor` (18/09/2026, sub-abas Todos/Red
    // Rock/FullStack) caiu na MESMA armadilha: só tinha sido adicionado em
    // /saude/detalhe, faltava aqui, em /saude e em /saude/serie — os 3
    // ficaram sempre mostrando a mistura de todos os provedores, mesmo com
    // a sub-aba certa selecionada. Ao adicionar QUALQUER parâmetro novo numa
    // rota de rastreio na API, sempre conferir TODOS os `if`s aqui embaixo.
    return json(res, 200, await rastreioResumo({
      produto: textoOuNulo(q.get('produto')),
      produto_grupo: textoOuNulo(q.get('produto_grupo')),
      plataforma: textoOuNulo(q.get('plataforma')),
      provedor: textoOuNulo(q.get('provedor')),
      transferido: textoOuNulo(q.get('transferido')),   // 117: sub-aba "Transferidos RedRock → FullStack"
      dias: q.get('dias'), data_de: q.get('data_de'), data_ate: q.get('data_ate'),
    }));
  }

  // Produtos agrupados do filtro da aba Rastreio (ver api/rotas/rastreio.js).
  if (url.pathname === '/api/metricas/rastreio/produtos') {
    const q = url.searchParams;
    return json(res, 200, await rastreioProdutos({
      plataforma: textoOuNulo(q.get('plataforma')),
      provedor: textoOuNulo(q.get('provedor')),
      transferido: textoOuNulo(q.get('transferido')),
      dias: q.get('dias'), data_de: q.get('data_de'), data_ate: q.get('data_ate'),
    }));
  }

  if (url.pathname === '/api/metricas/rastreio/saude') {
    const q = url.searchParams;
    return json(res, 200, await rastreioSaude({
      produto: textoOuNulo(q.get('produto')),
      produto_grupo: textoOuNulo(q.get('produto_grupo')),
      plataforma: textoOuNulo(q.get('plataforma')),
      provedor: textoOuNulo(q.get('provedor')),
      transferido: textoOuNulo(q.get('transferido')),   // 117: sub-aba "Transferidos RedRock → FullStack"
      dias: q.get('dias'), data_de: q.get('data_de'), data_ate: q.get('data_ate'),
    }));
  }

  // Drill-down (clique numa linha de Saúde do rastreio) e a série diária do
  // gráfico "Evolução no tempo" — thin proxy pras 2 rotas que api/rotas/
  // rastreio.js já expõe, espelhando os mesmos parâmetros do schema Fastify.
  if (url.pathname === '/api/metricas/rastreio/saude/detalhe') {
    const q = url.searchParams;
    return json(res, 200, await rastreioSaudeDetalhe({
      produto: textoOuNulo(q.get('produto')),
      produto_grupo: textoOuNulo(q.get('produto_grupo')),
      plataforma: textoOuNulo(q.get('plataforma')),
      dias: q.get('dias'), data_de: q.get('data_de'), data_ate: q.get('data_ate'),
      metrica: q.get('metrica'), dia: q.get('dia'),
      duracao_dias_min: q.get('duracao_dias_min'), duracao_dias_max: q.get('duracao_dias_max'),
      status_anterior: q.get('status_anterior'), status_novo: q.get('status_novo'),
      status_interno: q.get('status_interno'), provedor: q.get('provedor'),
      transferido: textoOuNulo(q.get('transferido')),   // 117
      sem_codigo: q.get('sem_codigo'),
      page: q.get('page') ?? undefined, page_size: q.get('page_size') ?? undefined,
    }));
  }

  if (url.pathname === '/api/metricas/rastreio/saude/serie') {
    const q = url.searchParams;
    return json(res, 200, await rastreioSaudeSerie({
      produto: textoOuNulo(q.get('produto')),
      produto_grupo: textoOuNulo(q.get('produto_grupo')),
      plataforma: textoOuNulo(q.get('plataforma')),
      provedor: textoOuNulo(q.get('provedor')),
      transferido: textoOuNulo(q.get('transferido')),   // 117: sub-aba "Transferidos RedRock → FullStack"
      dias: q.get('dias'), data_de: q.get('data_de'), data_ate: q.get('data_ate'),
      metrica: q.get('metrica'),
      status_anterior: q.get('status_anterior'), status_novo: q.get('status_novo'),
    }));
  }

  /* Prazo de envio por fulfillment (migração 131) — ANTES do detalhe `/api/rastreio/:id`. Gravar: só administrador (a API confere). */
  if (url.pathname === '/api/rastreio/prazos-envio' || url.pathname === '/api/rastreio/prazos-envio/') {
    if (req.method === 'GET') return json(res, 200, await obterApi('/api/rastreio/prazos-envio/'));
    if (req.method === 'PUT') return json(res, 200, await substituirApi('/api/rastreio/prazos-envio/', await lerJson(req)));
    return json(res, 405, { erro: 'Método não permitido.' });
  }

  /*
   * Monitoramento Logístico MONIT-SPPL (migração 142) — repasse direto à API, que valida tudo. ANTES do detalhe `/api/rastreio/:id`, que senão
   * trataria "monit/config" como um transacao_id. O .xlsx é binário (nome do arquivo vem no cabeçalho X-Nome-Arquivo da API).
   */
  if (url.pathname.startsWith('/api/rastreio/monit/')) {
    const caminho = url.pathname.replace(/\/$/, '');
    try {
      if (req.method === 'GET' && caminho === '/api/rastreio/monit/pedidos.xlsx') {
        const { buffer, nomeArquivo } = await obterBinario(`${caminho}?${url.searchParams}`);
        res.writeHead(200, {
          'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'Content-Disposition': 'attachment; filename="pedidos.xlsx"',
          'X-Nome-Arquivo': nomeArquivo || 'pedidos.xlsx',
          'Cache-Control': 'no-store',
        });
        res.end(buffer);
        return ATENDIDO;
      }
      if (req.method === 'GET') return json(res, 200, await obterApi(caminho, Object.fromEntries(url.searchParams)));
      if (req.method === 'POST') return json(res, 200, await criarApi(caminho, await lerJson(req, 256 * 1024)));
      if (req.method === 'DELETE') return json(res, 200, await apagarApi(caminho));
    } catch (err) {
      if (err instanceof ErroApi) return json(res, err.status || 400, { erro: detalharErroApi(err, 'A API recusou a operação.') });
      throw err;
    }
    return json(res, 404, { erro: 'Rota do Monitoramento não encontrada.' });
  }

  /*
   * SPPL (migração 090) — regras editáveis e feriados, dentro do Rastreio de Pedidos. ANTES do detalhe `/api/rastreio/:id`, que senão
   * trataria "sppl/regras" como um transacao_id. Leitura: qualquer conta com a página; escrita: só administrador (a API também confere).
   */
  if (url.pathname.startsWith('/api/rastreio/sppl/')) {
    const resto = url.pathname.slice('/api/rastreio/sppl/'.length).replace(/\/$/, '');
    const escrita = req.method !== 'GET';
    // Ocorrências e cobranças são o trabalho do dia a dia do time (qualquer conta com a página Rastreio); regras e feriados só administrador.
    const operacional = /^(ocorrencias|cobrancas|logistica|ativo)(\/|$)/.test(resto);
    if (escrita && !operacional && !usuario.admin) return json(res, 403, { erro: 'Só administradores alteram as regras do SPPL.' });
    const rotaRegra = /^regras\/(\d+)$/.exec(resto);
    const rotaFeriado = /^feriados\/(\d{4}-\d{2}-\d{2})$/.exec(resto);
    try {
      if (resto === 'regras' && req.method === 'GET') return json(res, 200, await obterApi('/api/rastreio/sppl/regras'));
      if (resto === 'regras' && req.method === 'POST') return json(res, 200, await criarApi('/api/rastreio/sppl/regras', await lerJson(req, 16 * 1024)));
      if (rotaRegra && req.method === 'PATCH') return json(res, 200, await remendarApi(`/api/rastreio/sppl/regras/${rotaRegra[1]}`, await lerJson(req, 16 * 1024)));
      // ── ocorrências (alertas de logística) e cobranças ──
      const rotaOc = /^ocorrencias\/(\d+)$/.exec(resto);
      const rotaOcCob = /^ocorrencias\/(\d+)\/cobrancas$/.exec(resto);
      const rotaCob = /^cobrancas\/(\d+)$/.exec(resto);
      if (resto === 'ocorrencias' && req.method === 'GET') {
        const q = url.searchParams;
        return json(res, 200, await obterApi('/api/rastreio/sppl/ocorrencias', {
          situacao: q.get('situacao'), prioridade: q.get('prioridade'), categoria: q.get('categoria'), vencidas: q.get('vencidas'), busca: q.get('busca'), page: q.get('page'), page_size: q.get('page_size'),
        }));
      }
      if (resto === 'ocorrencias/resumo' && req.method === 'GET') return json(res, 200, await obterApi('/api/rastreio/sppl/ocorrencias/resumo'));
      if (rotaOc && req.method === 'GET') return json(res, 200, await obterApi(`/api/rastreio/sppl/ocorrencias/${rotaOc[1]}`));
      if (rotaOc && req.method === 'PATCH') return json(res, 200, await remendarApi(`/api/rastreio/sppl/ocorrencias/${rotaOc[1]}`, await lerJson(req, 16 * 1024)));
      if (rotaOcCob && req.method === 'POST') return json(res, 200, await criarApi(`/api/rastreio/sppl/ocorrencias/${rotaOcCob[1]}/cobrancas`, await lerJson(req, 16 * 1024)));
      if (rotaCob && req.method === 'PATCH') return json(res, 200, await remendarApi(`/api/rastreio/sppl/cobrancas/${rotaCob[1]}`, await lerJson(req, 16 * 1024)));
      if (resto === 'nao-encontrados' && req.method === 'GET') {
        const q = url.searchParams;
        return json(res, 200, await obterApi('/api/rastreio/sppl/nao-encontrados', { faixa: q.get('faixa'), plataforma: q.get('plataforma'), busca: q.get('busca'), page: q.get('page'), page_size: q.get('page_size'), todos: q.get('todos') }));
      }
      // ── Monitoramento Logístico (5 quadros + relatório) e Suporte Ativo (2º momento da Késsia, migração 101). Repasse direto: a API valida tudo. ──
      if (resto.startsWith('logistica/') || resto.startsWith('ativo/')) {
        const caminho = `/api/rastreio/sppl/${resto}`;
        if (req.method === 'GET') return json(res, 200, await obterApi(caminho, Object.fromEntries(url.searchParams)));
        if (req.method === 'POST') return json(res, 200, await criarApi(caminho, await lerJson(req, 256 * 1024)));
        if (req.method === 'PATCH') return json(res, 200, await remendarApi(caminho, await lerJson(req, 64 * 1024)));
        // modelos de e-mail e assinatura (140/141) são gravados com PUT
        if (req.method === 'PUT') return json(res, 200, await substituirApi(caminho, await lerJson(req, 256 * 1024)));
      }
      if (resto === 'saude' && req.method === 'GET') return json(res, 200, await obterApi('/api/rastreio/sppl/saude'));
      if (resto === 'relatorio' && req.method === 'GET') return json(res, 200, await obterApi('/api/rastreio/sppl/relatorio', { dias: url.searchParams.get('dias') }));
      const rotaAgente = /^agentes\/(\d+)$/.exec(resto);
      if (resto === 'agentes' && req.method === 'GET') return json(res, 200, await obterApi('/api/rastreio/sppl/agentes'));
      if (rotaAgente && req.method === 'PATCH') return json(res, 200, await remendarApi(`/api/rastreio/sppl/agentes/${rotaAgente[1]}`, await lerJson(req)));
      if (resto === 'motor' && req.method === 'GET') return json(res, 200, await obterApi('/api/rastreio/sppl/motor'));
      if (resto === 'feriados' && req.method === 'GET') return json(res, 200, await obterApi('/api/rastreio/sppl/feriados'));
      if (resto === 'feriados' && req.method === 'POST') return json(res, 200, await criarApi('/api/rastreio/sppl/feriados', await lerJson(req)));
      if (rotaFeriado && req.method === 'DELETE') return json(res, 200, await apagarApi(`/api/rastreio/sppl/feriados/${rotaFeriado[1]}`));
    } catch (err) {
      if (err instanceof ErroApi) return json(res, err.status || 400, { erro: detalharErroApi(err, 'A API recusou a alteração.') });
      throw err;
    }
    return json(res, 404, { erro: 'Rota do SPPL não encontrada.' });
  }

  if (url.pathname.startsWith('/api/rastreio/')) {
    const id = decodeURIComponent(url.pathname.slice('/api/rastreio/'.length).replace(/\/$/, ''));
    if (!id) return json(res, 404, { erro: 'transacao_id ausente' });
    return json(res, 200, await rastreioDetalhe(id));
  }

  // A API é a única dependência do painel agora. `/api/health/` dela é rota
  // pública, então este teste não depende de o token de ninguém estar válido.
  if (url.pathname === '/api/health') {
    const inicio = Date.now();
    try {
      const api = await saudeApi();
      return json(res, 200, { ok: true, latenciaMs: Date.now() - inicio, api: { ok: true, endereco: enderecoApi, ...api } });
    } catch (err) {
      return json(res, 503, {
        ok: false,
        latenciaMs: Date.now() - inicio,
        api: { ok: false, endereco: enderecoApi, erro: err.message },
      });
    }
  }

  if (req.method !== 'GET') {
    return json(res, 405, { erro: 'método não permitido' });
  }

  return await servirEstatico(req, res, url.pathname);
}

const servidor = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);

  try {
    /*
     * Sinal de vida, ANTES da guarda de sessão.
     *
     * O orquestrador precisa saber se o processo responde, e ele não tem
     * sessão. Não toca no banco e não devolve nada além de "estou de pé":
     * um healthcheck que consulta o Postgres derruba o container quando o
     * banco pisca, e reiniciar não conserta banco nenhum.
     */
    if (url.pathname === '/api/vivo') {
      // A digital do código vai aqui: dá para comparar container e local com
      // um curl em cada, sem precisar abrir as duas telas e olhar.
      return json(res, 200, {
        ok: true, desde: Math.round(process.uptime()), ...(await versao()),
      });
    }

    /*
     * Pixel de rastreamento de abertura — a mesma rota pública da API,
     * só repassada por aqui para sair com HTTPS e o domínio de verdade
     * (é o endereço que vai dentro do <img> dos e-mails). ANTES da guarda
     * de sessão: quem bate aqui é o cliente de e-mail de quem abriu a
     * mensagem, sem cookie nenhum. Repassa cru para não duplicar a lógica
     * de validação de token (que já mora só em api/rotas/pixel.js).
     */
    if (url.pathname.startsWith('/pixel/')) {
      try {
        // Sem isto, a API grava o IP/user-agent DESTE fetch (o proxy do
        // painel) em vez dos de quem abriu o e-mail de verdade — foi
        // exatamente o que aconteceu em produção (todas as aberturas
        // registradas como IP interno do container, user-agent "node", o
        // padrão do fetch() do próprio Node). O Caddy já popula
        // x-forwarded-for com o IP real de quem chegou até aqui.
        const alvo = await fetch(`${enderecoApi}${url.pathname}`, {
          signal: AbortSignal.timeout(5000),
          headers: {
            'X-Forwarded-For': req.headers['x-forwarded-for'] || req.socket.remoteAddress || '',
            'User-Agent': req.headers['user-agent'] || '',
          },
        });
        const buffer = Buffer.from(await alvo.arrayBuffer());
        res.writeHead(200, {
          'Content-Type': alvo.headers.get('content-type') || 'image/gif',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
        });
        return res.end(buffer);
      } catch {
        // Mesma regra do lado da API: nunca falhar visivelmente para o
        // cliente de e-mail — devolve o pixel mesmo se a API estiver fora.
        res.writeHead(200, { 'Content-Type': 'image/gif', 'Cache-Control': 'no-store' });
        return res.end(Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBTAA7', 'base64'));
      }
    }

    /*
     * Link curto do SMS do código de rastreio (23/10/2026): /r/<pedido> → /rastreio?pedido=<pedido>. Mais curto que o link da página (56 × 70
     * caracteres), para o SMS caber em 1 segmento. Pública (o lead não tem sessão), ANTES da guarda de sessão; só redireciona, nunca consulta nada.
     */
    if (url.pathname.startsWith('/r/') && (req.method === 'GET' || req.method === 'HEAD')) {
      let id = '';
      try { id = decodeURIComponent(url.pathname.slice(3)); } catch { /* link quebrado: cai na página sem pedido */ }
      res.writeHead(302, { Location: /^[\w.\-]{3,80}$/.test(id) ? '/rastreio?pedido=' + encodeURIComponent(id) : '/rastreio', 'Cache-Control': 'no-store' });
      return res.end();
    }

    /*
     * Rastreio público de pedido — o lead consulta o próprio pedido sem
     * login. Mesma rota pública da API (api/rotas/rastreio.js), só
     * repassada por aqui para sair com HTTPS/domínio de verdade e para o
     * rate-limit por IP da API enxergar o IP de quem chegou, não o do
     * proxy — mesmo motivo do bloco /pixel/ acima. ANTES da guarda de
     * sessão: quem bate aqui pode nunca ter feito login.
     */
    if (url.pathname.startsWith('/rastrear/')) {
      try {
        const alvo = await fetch(`${enderecoApi}${url.pathname}`, {
          signal: AbortSignal.timeout(8000),
          headers: {
            Accept: 'application/json',
            'X-Forwarded-For': req.headers['x-forwarded-for'] || req.socket.remoteAddress || '',
          },
        });
        const corpo = await alvo.text();
        res.writeHead(alvo.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(corpo);
      } catch {
        return json(res, 502, { erro: 'sem conexão com o servidor' });
      }
    }

    /*
     * Consulta de rastreio da Recoverly (0800) — `X-Api-Key` exclusivo; a chave é conferida na API
     * (api/rotas/recoverly.js). Só GET; repassa a chave e o IP de quem chegou. ANTES da guarda de sessão.
     */
    if (url.pathname === '/api/v1/recoverly/rastreio' && req.method === 'GET') {
      try {
        const alvo = await fetch(`${enderecoApi}/api/v1/recoverly/rastreio${url.search}`, {
          signal: AbortSignal.timeout(15000),
          headers: {
            Accept: 'application/json',
            'X-Api-Key': String(req.headers['x-api-key'] ?? ''),
            'X-Forwarded-For': req.headers['x-forwarded-for'] || req.socket.remoteAddress || '',
          },
        });
        const corpo = await alvo.text();
        res.writeHead(alvo.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(corpo);
      } catch {
        return json(res, 502, { erro: 'sem conexão com o servidor' });
      }
    }

    /*
     * Lista de compradores para o app de membros (api/rotas/acessoCompradores.js) — `Authorization: Bearer` com chave exclusiva,
     * conferida na API (não é a str_ro_, que lê tudo). Só GET; repassa a chave e o IP. ANTES da guarda de sessão.
     */
    if (url.pathname === '/api/acesso/compradores' && req.method === 'GET') {
      try {
        const alvo = await fetch(`${enderecoApi}/api/acesso/compradores${url.search}`, {
          signal: AbortSignal.timeout(30000),
          headers: {
            Accept: 'application/json',
            Authorization: String(req.headers.authorization ?? ''),
            'X-Forwarded-For': req.headers['x-forwarded-for'] || req.socket.remoteAddress || '',
          },
        });
        const corpo = await alvo.text();
        res.writeHead(alvo.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(corpo);
      } catch {
        return json(res, 502, { erro: 'sem conexão com o servidor' });
      }
    }

    // Vendas dos info produtos para o Pulso (chave exclusiva, só leitura): mesmo repasse da rota de compradores.
    if (url.pathname === '/api/pulso/info-vendas' && req.method === 'GET') {
      try {
        const alvo = await fetch(`${enderecoApi}/api/pulso/info-vendas${url.search}`, {
          signal: AbortSignal.timeout(30000),
          headers: {
            Accept: 'application/json',
            Authorization: String(req.headers.authorization ?? ''),
            'X-Forwarded-For': req.headers['x-forwarded-for'] || req.socket.remoteAddress || '',
          },
        });
        const corpo = await alvo.text();
        res.writeHead(alvo.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(corpo);
      } catch {
        return json(res, 502, { erro: 'sem conexão com o servidor' });
      }
    }

    // E-mails do pós-venda dos info produtos para o Pulso (mesma chave, só leitura).
    if (url.pathname === '/api/pulso/info-envios' && req.method === 'GET') {
      try {
        const alvo = await fetch(`${enderecoApi}/api/pulso/info-envios${url.search}`, {
          signal: AbortSignal.timeout(30000),
          headers: {
            Accept: 'application/json',
            Authorization: String(req.headers.authorization ?? ''),
            'X-Forwarded-For': req.headers['x-forwarded-for'] || req.socket.remoteAddress || '',
          },
        });
        const corpo = await alvo.text();
        res.writeHead(alvo.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(corpo);
      } catch {
        return json(res, 502, { erro: 'sem conexão com o servidor' });
      }
    }

    /*
     * Webhook do 17TRACK (SPPL) — o 17TRACK chama aqui quando um rastreio muda. Repassa o corpo BRUTO (a assinatura é conferida
     * na API, sobre os bytes originais) e o cabeçalho `sign`. ANTES da guarda de sessão: o 17TRACK não tem cookie. Só POST.
     */
    if (url.pathname === '/api/v1/17track/webhook' && req.method === 'POST') {
      try {
        const partes = []; let n = 0;
        for await (const bloco of req) { n += bloco.length; if (n > 2 * 1024 * 1024) throw new Error('corpo grande demais'); partes.push(bloco); }
        const alvo = await fetch(`${enderecoApi}/api/v1/17track/webhook`, {
          method: 'POST',
          signal: AbortSignal.timeout(15000),
          headers: { 'Content-Type': 'application/json', Accept: 'application/json', sign: String(req.headers.sign ?? '') },
          body: Buffer.concat(partes),
        });
        const corpo = await alvo.text();
        res.writeHead(alvo.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(corpo);
      } catch {
        return json(res, 502, { erro: 'sem conexão com o servidor' });
      }
    }

    /*
     * Retenção (P10/R4) — o DASH lê daqui (pull incremental, `X-Api-Key` = RETENCAO_API_KEY). Mesma rota da API
     * (api/rotas/dash.js), só repassada por aqui para sair com HTTPS/domínio de verdade. A chave é conferida
     * na API (sem chave configurada, ela responde 503). ANTES da guarda de sessão: o dash não tem cookie.
     * Só GET; repassa a chave e o IP de quem chegou (o rate-limit da API é por IP).
     */
    if ((url.pathname === '/api/retencao' || url.pathname === '/api/retencao/') && req.method === 'GET') {
      try {
        const alvo = await fetch(`${enderecoApi}/api/retencao/${url.search}`, {
          signal: AbortSignal.timeout(8000),
          headers: {
            Accept: 'application/json',
            'X-Api-Key': String(req.headers['x-api-key'] ?? ''),
            'X-Forwarded-For': req.headers['x-forwarded-for'] || req.socket.remoteAddress || '',
          },
        });
        const corpo = await alvo.text();
        res.writeHead(alvo.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(corpo);
      } catch {
        return json(res, 502, { erro: 'sem conexão com o servidor' });
      }
    }

    /*
     * Pesquisa de motivo de estorno (migração 129): página pública do link do e-mail, uma pergunta por vez. Pública e com token
     * (api/rotas/pesquisaEstorno.js); passa por aqui pra sair com HTTPS/domínio de verdade. ANTES da guarda de sessão.
     * O POST grava a resposta e devolve 303 para o GET: o redirecionamento é repassado ao navegador (fetch com redirect 'manual').
     */
    if ((url.pathname === '/pesquisa' || url.pathname === '/pesquisa/') && (req.method === 'GET' || req.method === 'POST')) {
      try {
        let corpoPost = '';
        if (req.method === 'POST') { // formulário de uma pergunta: no máximo 8 KB
          for await (const pedaco of req) { if (corpoPost.length < 8192) corpoPost += pedaco; }
          corpoPost = corpoPost.slice(0, 8192);
        }
        const alvo = await fetch(`${enderecoApi}/pesquisa/${url.search}`, {
          method: req.method,
          redirect: 'manual',
          signal: AbortSignal.timeout(8000),
          headers: {
            'Content-Type': req.method === 'POST' ? 'application/x-www-form-urlencoded' : 'text/html',
            'X-Forwarded-For': req.headers['x-forwarded-for'] || req.socket.remoteAddress || '',
          },
          body: req.method === 'POST' ? corpoPost : undefined,
        });
        if (alvo.status === 303) {
          res.writeHead(303, { Location: alvo.headers.get('location') || '/pesquisa', 'Cache-Control': 'no-store' });
          return res.end();
        }
        const corpo = await alvo.text();
        res.writeHead(alvo.status, {
          'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'",
        });
        return res.end(corpo);
      } catch {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Service unavailable. Please try again in a few minutes.');
      }
    }

    /*
     * Descadastro dos e-mails de pós-venda (link do rodapé e one-click do List-Unsubscribe-Post).
     * Pública e assinada (api/rotas/descadastro.js); passa por aqui pra sair com HTTPS/domínio de verdade.
     * O GET só mostra a página; quem descadastra é o POST. ANTES da guarda de sessão.
     */
    if (url.pathname === '/descadastrar' && (req.method === 'GET' || req.method === 'POST')) {
      try {
        let corpoPost = '';
        if (req.method === 'POST') { // só o rótulo "List-Unsubscribe=One-Click" interessa; lê no máximo 2 KB
          for await (const pedaco of req) { if (corpoPost.length < 2048) corpoPost += pedaco; }
          corpoPost = corpoPost.slice(0, 2048);
        }
        const alvo = await fetch(`${enderecoApi}/descadastro/${url.search}`, {
          method: req.method,
          signal: AbortSignal.timeout(8000),
          headers: {
            'Content-Type': req.method === 'POST' ? 'application/x-www-form-urlencoded' : 'text/html',
            'X-Forwarded-For': req.headers['x-forwarded-for'] || req.socket.remoteAddress || '',
          },
          body: req.method === 'POST' ? corpoPost : undefined,
        });
        const corpo = await alvo.text();
        res.writeHead(alvo.status, {
          'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'",
        });
        return res.end(corpo);
      } catch {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Service unavailable. Please try again in a few minutes.');
      }
    }

    /*
     * Chave de LEITURA (`Authorization: Bearer str_ro_…`, migração 115) — a Késsia/Claude consulta o SendTrace inteiro daqui, sem cookie.
     * Repassa para a API: qualquer GET de /api/… (as telas) e o POST de /api/leitura/sql. A chave é conferida na API, que recusa tudo
     * que não seja leitura, limita a 600 chamadas/min (LEITURA_MAX_POR_MINUTO) e grava a auditoria (leitura_auditoria). Resposta repassada como veio (JSON ou arquivo).
     * ANTES da guarda de sessão. Repassa o IP de quem chegou para a auditoria.
     */
    if (/^Bearer str_ro_/i.test(String(req.headers.authorization ?? '')) && url.pathname.startsWith('/api/')) {
      const ehSql = req.method === 'POST' && url.pathname.replace(/\/+$/, '') === '/api/leitura/sql';
      if (req.method !== 'GET' && !ehSql) return json(res, 403, { detail: 'Esta chave é somente de leitura.' });
      try {
        let corpoSql;
        if (ehSql) {
          const partes = []; let n = 0;
          for await (const bloco of req) { n += bloco.length; if (n > 128 * 1024) throw new Error('corpo grande demais'); partes.push(bloco); }
          corpoSql = Buffer.concat(partes);
        }
        const alvo = await fetch(`${enderecoApi}${url.pathname}${url.search}`, {
          method: req.method,
          signal: AbortSignal.timeout(60000),
          headers: {
            Accept: 'application/json, */*',
            Authorization: req.headers.authorization,
            ...(ehSql && { 'Content-Type': 'application/json' }),
            'X-Forwarded-For': req.headers['x-forwarded-for'] || req.socket.remoteAddress || '',
          },
          body: corpoSql,
        });
        const dados = Buffer.from(await alvo.arrayBuffer());
        const cab = { 'Content-Type': alvo.headers.get('content-type') ?? 'application/json', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' };
        const disp = alvo.headers.get('content-disposition');
        if (disp) cab['Content-Disposition'] = disp;
        res.writeHead(alvo.status, cab);
        return res.end(dados);
      } catch {
        return json(res, 502, { erro: 'sem conexão com o servidor' });
      }
    }

    /*
     * MCP do SendTrace (api/rotas/mcp.js) — o Claude Desktop e o claude.ai (navegador) conectam em https://…/mcp/<chave str_ro_…>.
     * A chave é o próprio endereço, então NADA aqui a registra. Só POST/GET/DELETE em /mcp/<chave>; a chave é conferida na API. ANTES da guarda de sessão.
     */
    if (/^\/mcp\/[^/]+\/?$/.test(url.pathname)) {
      // O claude.ai pode verificar o endereço pelo navegador (preflight CORS). Sem isto, o OPTIONS cairia na guarda de sessão e voltaria 403.
      const cors = {
        'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Accept, Authorization, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID',
        'Access-Control-Expose-Headers': 'Mcp-Session-Id', 'Access-Control-Max-Age': '86400',
      };
      if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
      // chave com formato errado (colada pela metade, com espaço): a API responde 401 claro em vez do 403 genérico da guarda de sessão
      Object.entries(cors).forEach(([k, v]) => res.setHeader(k, v));
    }
    if (/^\/mcp\/[^/]+\/?$/.test(url.pathname) && ['POST', 'GET', 'DELETE', 'HEAD'].includes(req.method)) {
      try {
        let corpoMcp;
        if (req.method === 'POST') {
          const partes = []; let n = 0;
          for await (const bloco of req) { n += bloco.length; if (n > 256 * 1024) throw new Error('corpo grande demais'); partes.push(bloco); }
          corpoMcp = Buffer.concat(partes);
        }
        const alvo = await fetch(`${enderecoApi}${url.pathname.replace(/\/$/, '')}`, {
          method: req.method === 'HEAD' ? 'GET' : req.method,
          signal: AbortSignal.timeout(90000),
          headers: {
            Accept: 'application/json',
            ...(req.method === 'POST' && { 'Content-Type': 'application/json' }),
            'X-Forwarded-For': req.headers['x-forwarded-for'] || req.socket.remoteAddress || '',
          },
          body: corpoMcp,
        });
        const dados = Buffer.from(await alvo.arrayBuffer());
        res.writeHead(alvo.status, { 'Content-Type': alvo.headers.get('content-type') ?? 'application/json', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });
        return res.end(req.method === 'HEAD' ? undefined : dados);
      } catch {
        return json(res, 502, { erro: 'sem conexão com o servidor' });
      }
    }

    const sessao = lerSessao(lerCookie(req, COOKIE));

    // Tudo daqui em diante fala com a API usando o token DESTA pessoa. Sem
    // sessão a credencial é nula: as rotas públicas (login e os arquivos da
    // tela de entrada) não precisam de token.
    return await comCredencial(sessao?.credencial ?? null, () => atender(req, res, url, sessao));
  } catch (err) {
    console.error(`[api] ${url.pathname.replace(/^\/mcp\/[^/]+/, '/mcp/<chave>')}:`, err.message);
    // A mensagem crua pode carregar nome de coluna, rota interna e trecho de
    // consulta. Isso ajuda no diagnóstico local e ajuda um atacante em
    // produção, então só sai quando você pedir.
    const detalhe = process.env.ERROS_DETALHADOS === 'true' ? err.message : undefined;

    if (err instanceof ErroApi) {
      if (!apiConfigurada) {
        return json(res, 502, {
          erro: 'a API não está configurada — defina API_URL no .env e reinicie o painel',
          detalhe,
        });
      }
      /*
       * 401 da API = a credencial DESTA pessoa morreu (access vencido com
       * refresh também vencido, conta desativada, token revogado). Isso é
       * sessão perdida, não API fora do ar: devolver 502 deixaria a tela
       * piscando "sem conexão" para sempre, quando o conserto é entrar de
       * novo. O cookie some junto, senão o navegador insistiria com ele.
       */
      // Sem acesso a ESTA página (072) não é sessão perdida: a pessoa está logada, só não tem a página. Devolve 403 e segue logada.
      if (err.status === 403 && String(err.corpo?.detail ?? '').includes('acesso a esta página')) {
        return json(res, 403, { erro: 'Você não tem acesso a esta página.' });
      }
      if (err.status === 401 || err.status === 403) {
        limparCookieSessao(req, res);
        fecharSessao(lerCookie(req, COOKIE));
        return json(res, 401, { erro: 'Sua sessão expirou. Entre de novo.' });
      }
      // A API fora do ar não é defeito do painel: 502 diz de quem é o problema.
      return json(res, 502, {
        erro: `não consegui falar com a API em ${enderecoApi}`, detalhe,
      });
    }
    return json(res, 500, { erro: 'falha ao processar a requisição', detalhe });
  }
});

/* Uma sessão vencida deixa de casar no `lerSessao`, mas continua ocupando
   memória. Sem esta varrida o mapa só cresce. */
limparVencidas();
const faxina = setInterval(limparVencidas, 60 * 60 * 1000);
faxina.unref();

servidor.listen(PORT, HOST, () => {
  console.log(`\n  ◗ SendTrace · régua de pós-venda`);
  console.log(`    http://${HOST}:${PORT}`);
  // Sem isto, um .env pela metade só apareceria como "sem conexão" na tela —
  // erro de rede aparente para um problema de configuração.
  console.log(apiConfigurada
    ? `    dados e acesso: API ${enderecoApi}`
    : '    dados: API NÃO CONFIGURADA — defina API_URL no .env');
  console.log(`    travado = 'processando' há mais de ${LOCK_TIMEOUT_MIN} min`);
  console.log(`    cada pessoa entra com a própria conta da API · sessão de ${SESSAO_HORAS} h\n`);
});

for (const sinal of ['SIGINT', 'SIGTERM']) {
  process.on(sinal, () => {
    servidor.close(() => process.exit(0));
  });
}
