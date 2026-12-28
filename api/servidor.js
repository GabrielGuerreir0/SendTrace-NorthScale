/**
 * ┌──────────────────────────────────────────────────────────────────────┐
 * │  SendTrace API — o backend do painel, falando direto com o Postgres.  │
 * │                                                                      │
 * │    npm run api          →  http://127.0.0.1:4400                      │
 * │    documentação         →  http://127.0.0.1:4400/api/docs/            │
 * │    contrato OpenAPI     →  http://127.0.0.1:4400/api/schema/          │
 * │                                                                      │
 * │  Mora no mesmo repositório do painel de propósito: as duas pontas     │
 * │  mudam juntas, e um contrato que vive em outro lugar diverge sem      │
 * │  ninguém perceber.                                                    │
 * └──────────────────────────────────────────────────────────────────────┘
 *
 * Fastify por causa do Swagger: o `@fastify/swagger` gera o OpenAPI A PARTIR
 * do schema declarado em cada rota — o mesmo schema que valida a requisição em
 * tempo de execução. Não existe "arquivo de documentação" para manter em dia;
 * se a rota mudar e a documentação não, é porque não mudou nada.
 */
import crypto from 'node:crypto';

import Fastify from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import jwt from '@fastify/jwt';

import { pool } from '../server/db.js';
import { TODOS } from './esquemas.js';
import { ErroHttp } from './comum.js';
import rotasAcesso from './rotas/acesso.js';
import rotasFila from './rotas/fila.js';
import rotasUpsellDownsell from './rotas/upsellDownsell.js';
import rotasRegua from './rotas/regua.js';
import rotasMetricas from './rotas/metricas.js';
import rotasProdutos from './rotas/produtos.js';
import rotasCatalogo from './rotas/catalogo.js';
import rotasAtendimentos from './rotas/atendimentos.js';
import rotasEmailIA from './rotas/emailIA.js';
import rotasEmailIACentral from './rotas/emailIACentral.js';
import rotasSuporteEscaladoFicha from './rotas/suporteEscaladoFicha.js';
import rotasSuporteEscaladoTurnos from './rotas/suporteEscaladoTurnos.js';
import rotasSuporteEscaladoFila from './rotas/suporteEscaladoFila.js';
import rotasSuporteEscaladoKpis from './rotas/suporteEscaladoKpis.js';
import rotasSuporteEscaladoRelatorios from './rotas/suporteEscaladoRelatorios.js';
import rotasBiblioteca from './rotas/biblioteca.js';
import { invalidar as invalidarCache } from './cacheCurto.js';
import { iniciarFilaDeRespostas } from './respostasFila.js';
import rotasRespostasAgente from './rotas/respostasAgente.js';
import rotasIaConfig from './rotas/iaConfig.js';
import rotasIaConversas from './rotas/iaConversas.js';
import rotasInfoAcesso from './rotas/infoAcesso.js';
import rotasIaSugestoes from './rotas/iaSugestoes.js';
import { rodadaPeriodica as rodadaInfoAcesso, rodadaSugestoesPeriodica as rodadaSugestoesInfoAcesso } from './infoAcesso.js';
import { verificarAcessoPagina } from './acessoPaginas.js';
import rotasGaleriaExportar from './rotas/galeriaExportar.js';
import rotasRelatorio from './rotas/relatorio.js';
import rotasPixel from './rotas/pixel.js';
import rotasVisaoGeral from './rotas/visaoGeral.js';
import rotasAlertas, { verificarEEnviarAlertas } from './rotas/alertas.js';
import rotasRastreio from './rotas/rastreio.js';
import rotasRecoverly from './rotas/recoverly.js';
import rotasAcessoCompradores from './rotas/acessoCompradores.js';
import rotasPulsoVendas, { rotasPulsoEnvios } from './rotas/pulsoVendas.js';
import rotasTrack17 from './rotas/track17.js';
import { rodadaDiaria as rodadaDiariaReversaoIndireta } from './reversaoIndireta.js';
import { rodadaPeriodica as rodadaReembolsoPlataforma } from './reembolsoPlataforma.js';
import { rodadaPesquisaEstorno } from './pesquisaEstornoEnvio.js';
import { rodarInfoStripe } from './infoProduto/stripe.js';
import { rodarInfoEnvio } from './infoProduto/envio.js';
import rotasSpplRegras from './rotas/spplRegras.js';
import rotasSpplOcorrencias from './rotas/spplOcorrencias.js';
import rotasSpplNaoEncontrados from './rotas/spplNaoEncontrados.js';
import rotasSpplRelatorio from './rotas/spplRelatorio.js';
import rotasSpplLogistica from './rotas/spplLogistica.js';
import rotasSpplAtivo from './rotas/spplAtivo.js';
import rotasSuporteEscaladoNovoTicket from './rotas/suporteEscaladoNovoTicket.js';
import rotasSuporteHumanoAtivo from './rotas/suporteHumanoAtivo.js';
import { iniciarEnvioEquipe } from './novoTicketHumanoEnvios.js';
import { iniciarEnvioAtivo } from './sppl/ativoEnvios.js';
import rotasMonitSppl from './rotas/monitSppl.js';
import { iniciarMonit } from './monit/atualizar.js';
import { registrarPendentes as registrarNo17Track } from './track17/jobRegistro.js';
import { rodar as rodarMotorSppl } from './sppl/motor.js';
import { reconciliar as reconciliar17Track } from './track17/reconciliar.js';
import rotasPostmark from './rotas/postmark.js';
import rotasFormularios from './rotas/formularios.js';
import rotasDescadastro from './rotas/descadastro.js';
import rotasPesquisaEstorno from './rotas/pesquisaEstorno.js';
import rotasInfoProdutos from './rotas/infoProdutos.js';
import rotasRecorrencia from './rotas/recorrencia.js';
import rotasDash from './rotas/dash.js';
import rotasLeitura from './rotas/leitura.js';
import rotasMcp from './rotas/mcp.js';
import { ehTokenLeitura, validarChave, dentroDoLimite, auditar, LIMITE_POR_MINUTO } from './leituraChaves.js';
import { agendarSincronizacaoDash } from '../server/dash.js';

const PORTA = Number(process.env.API_PORT) || 4400;
const HOST = process.env.API_HOST || '127.0.0.1';

/*
 * O segredo que assina os tokens.
 *
 * Sem valor definido o processo NÃO sobe. Um padrão embutido seria pior que a
 * ausência: todo mundo que já leu este arquivo saberia forjar um token de
 * administrador, e nada na tela denunciaria isso.
 */
const SEGREDO = process.env.API_JWT_SEGREDO || '';
if (!SEGREDO || SEGREDO.length < 32) {
  console.error('\n  ✖ API_JWT_SEGREDO ausente ou curto demais (mínimo 32 caracteres).');
  console.error('    Gere um com:  node -e "console.log(require(\'crypto\').randomBytes(48).toString(\'base64url\'))"\n');
  process.exit(1);
}

const ACCESS_MIN = Number(process.env.API_ACCESS_MIN) || 60;
const REFRESH_H = Number(process.env.API_REFRESH_H) || 12;

/*
 * Token de SERVIÇO — a chave fixa que integrações (o chatbot de suporte)
 * mandam em `Authorization: Bearer`, sem login e sem expiração.
 *
 * É opcional: vazio = desligado, e a API só aceita JWT. Quando definido,
 * exige o mesmo mínimo do segredo JWT — um token de 8 letras seria
 * adivinhável por força bruta, e este dá LEITURA da fila inteira.
 *
 * Quem entra por ele NÃO é administrador: lê tudo e grava o resumo de chat,
 * mas não altera régua, mensagens, linhas nem readmes. Se a chave vazar, o
 * estrago para em leitura — e trocar a chave é trocar uma linha do .env.
 */
const TOKEN_SERVICO = process.env.API_TOKEN_SERVICO || '';
if (TOKEN_SERVICO && TOKEN_SERVICO.length < 32) {
  console.error('\n  ✖ API_TOKEN_SERVICO curto demais (mínimo 32 caracteres).');
  console.error('    Gere um com:  node -e "console.log(require(\'crypto\').randomBytes(48).toString(\'base64url\'))"');
  console.error('    Ou deixe vazio para desligar o acesso por token de serviço.\n');
  process.exit(1);
}

/** Comparação em tempo constante: o tempo de resposta não pode soletrar a chave. */
function tokenServicoValido(bruto) {
  if (!TOKEN_SERVICO || !bruto) return false;
  const a = Buffer.from(bruto);
  const b = Buffer.from(TOKEN_SERVICO);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const app = Fastify({
  logger: {
    level: process.env.API_LOG || 'info',
    // O corpo das requisições não entra no log: passa senha por ali.
    serializers: { req: (r) => ({ metodo: r.method, url: r.url.replace(/^\/mcp\/[^/?]+/, '/mcp/<chave>'), ip: r.ip }) },
  },
  // Corpo grande é o corpo_html de um e-mail; acima disso é abuso.
  bodyLimit: 512 * 1024,
});

/* ═════════════════════════════  segurança  ═════════════════════════════ */

await app.register(jwt, { secret: SEGREDO });

/**
 * Emite o par de tokens.
 *
 * O `access` carrega o que as rotas precisam saber sem ir ao banco (quem é, se
 * é admin). O `refresh` carrega o MÍNIMO: só o id e o tipo. Se ele guardasse o
 * `admin`, alguém rebaixado continuaria renovando como administrador até o
 * token vencer.
 */
app.decorate('emitirTokens', (u) => ({
  access: app.jwt.sign(
    { user_id: u.id, email: u.email, nome: u.nome ?? null, admin: !!u.admin, tipo: 'access' },
    { expiresIn: `${ACCESS_MIN}m` },
  ),
  refresh: app.jwt.sign({ user_id: u.id, tipo: 'refresh' }, { expiresIn: `${REFRESH_H}h` }),
}));

/**
 * Exige credencial válida e deixa quem é em `req.usuario`.
 *
 * Dois caminhos pelo MESMO cabeçalho `Authorization: Bearer`:
 *   · o token de SERVIÇO fixo (integrações como o chatbot) — sem expiração,
 *     sem login, nunca admin;
 *   · o JWT de access de uma pessoa, emitido em /api/auth/token/.
 * A chave de serviço é testada primeiro porque é uma comparação barata; o
 * que não casar com ela cai na verificação normal de JWT.
 */
app.decorate('exigirSessao', async (req) => {
  const bruto = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');

  /*
   * Chave de LEITURA (`str_ro_…`, migração 115): lê tudo e não escreve nada. Só GET passa — a única exceção é o POST de /api/leitura/sql,
   * que roda numa transação READ ONLY com outro usuário do banco. Como vale para QUALQUER rota, as telas (GET) respondem à chave sem
   * restrição de página; por isso a chave se apresenta como administrador/gestor (para os GET não esconderem nada), e quem ADMINISTRA
   * chaves e lê a auditoria confere `req.usuario.leitura` e recusa (api/rotas/leitura.js).
   */
  if (ehTokenLeitura(bruto)) {
    const chave = await validarChave(bruto);
    if (!chave) throw new ErroHttp(401, 'Chave de leitura inválida ou revogada.');
    const caminho = req.url.split('?')[0].replace(/\/+$/, '');
    // Única exceção de escrita (migração 122): chave marcada `edita_propriedades` pode PUT na ficha do ticket; a rota confere que só vão campos de Propriedades.
    const ehEdicaoPropriedades = req.method === 'PUT' && chave.edita_propriedades && /^\/api\/suporte-escalado\/\d+\/ficha$/.test(caminho);
    if (req.method !== 'GET' && !(req.method === 'POST' && caminho === '/api/leitura/sql') && !ehEdicaoPropriedades) {
      throw new ErroHttp(403, 'Esta chave é somente de leitura.');
    }
    if (!dentroDoLimite(chave.id)) throw new ErroHttp(429, `Muitas consultas por minuto (limite ${LIMITE_POR_MINUTO}). Espere um pouco.`);
    req.usuario = {
      user_id: null, email: `leitura-${chave.id}@api`, nome: chave.dono, admin: true, gestorEscalado: true, gestorHumano: true, tipo: 'access',
      leitura: true, chaveId: chave.id, mascararPii: chave.mascarar_pii, editaPropriedades: Boolean(chave.edita_propriedades),
    };
    req.auditoria = {};
    return;
  }

  if (tokenServicoValido(bruto)) {
    req.usuario = {
      user_id: null,
      email: 'token-servico@api',
      nome: 'Integração (token de serviço)',
      admin: false,
      tipo: 'access',
      servico: true,
    };
    return;
  }

  try {
    req.usuario = await req.jwtVerify();
  } catch {
    throw new ErroHttp(401, 'Token ausente, inválido ou vencido.');
  }
  if (req.usuario.tipo !== 'access') {
    throw new ErroHttp(401, 'Use o token de access, não o de refresh.');
  }
  await verificarAcessoPagina(req);   // páginas do usuário (072); recusa com 403 quem não tem a página da rota
});

/**
 * Exige administrador.
 *
 * Tudo que escreve passa por aqui: mensagem, linha, etapa e fila mudam o que
 * sai para clientes reais. Leitura é liberada a qualquer conta ativa.
 */
app.decorate('exigirAdmin', async (req) => {
  await app.exigirSessao(req);
  if (!req.usuario.admin) throw new ErroHttp(403, 'Só administradores podem alterar isto.');
});

/* ══════════════════════════════  swagger  ══════════════════════════════ */

await app.register(swagger, {
  openapi: {
    info: {
      title: 'SendTrace API',
      version: '2.0.0',
      description: [
        'API do painel da régua de pós-venda, direto sobre o banco do SendTrace.',
        '',
        '## Como usar',
        '',
        '1. `POST /api/auth/token/` com `{"email": "...", "password": "..."}` — a conta é a',
        '   MESMA do painel.',
        '2. Mande o `access` em `Authorization: Bearer <access>`.',
        '3. Quando ele vencer, `POST /api/auth/token/refresh/` com o `refresh`.',
        '',
        'INTEGRAÇÕES (ex.: o chatbot de suporte) podem usar o TOKEN DE SERVIÇO fixo',
        '(`API_TOKEN_SERVICO` no .env do servidor) direto em `Authorization: Bearer`,',
        'sem login e sem expiração. Esse token lê tudo e grava o resumo de chat,',
        'mas nunca é administrador.',
        '',
        'No botão **Authorize** aqui em cima, cole só o access — o `Bearer` é posto para você.',
        '',
        '## O que é leitura e o que é escrita',
        '',
        'Qualquer conta ativa LÊ. Só administradores ESCREVEM: mensagem, etapa, linha e',
        'fila mudam o que sai para clientes reais.',
        '',
        '## Métricas',
        '',
        'As rotas em **Métricas** respondem perguntas agregadas sem trafegar a fila.',
        'Contar 100 mil pedidos por lá custa dezenas de bytes; pela rota `/api/disparos/`',
        'custaria 100 mil registros.',
      ].join('\n'),
    },
    // Relativo de propósito. Dentro do container o HOST é 0.0.0.0 — um
    // endereço de ESCUTA, não de chamada: o Swagger UI montaria requisições
    // para http://0.0.0.0:4400 e o navegador falharia com "Failed to fetch".
    // Com '/', as chamadas saem para a mesma origem em que a página foi
    // aberta, seja 127.0.0.1, seja um domínio atrás de proxy.
    servers: [{ url: '/', description: 'esta instância' }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http', scheme: 'bearer', bearerFormat: 'JWT',
          description: 'O `access` devolvido por /api/auth/token/.',
        },
      },
    },
    tags: [
      { name: 'Acesso', description: 'Login e renovação de token.' },
      { name: 'Fila', description: 'Os pedidos em `disparos_pos_venda`.' },
      { name: 'Régua', description: 'Quando cada etapa dispara e o que ela diz.' },
      { name: 'Linhas', description: 'Variações de copy e qual está no ar.' },
      { name: 'Configuração', description: 'Chave/valor que o robô lê.' },
      { name: 'Usuários', description: 'Contas do painel. Qualquer conta lê a própria; só administradores listam, criam e alteram.' },
      { name: 'Métricas', description: 'Perguntas agregadas, respondidas pelo banco.' },
      { name: 'Produtos', description: 'Readmes de produto — o conhecimento que a IA de suporte recebe.' },
      { name: 'Catálogo', description: "O catálogo canônico de produtos (slug, nomes, e-book, suporte) e os aliases. '*' é o padrão da cascata de copy." },
      { name: 'Suporte', description: 'Histórico de atendimentos do chatbot — a memória do suporte por cliente.' },
      { name: 'Central de E-mail IA', description: 'Chat com o banco e geração de rascunho de resposta, os dois recursos que chamam Claude.' },
      { name: 'Rastreio', description: 'Onde cada pedido está de verdade (Red Rock) — snapshot, linha do tempo e a rota pública `/rastrear/:transacao_id`, sem login.' },
      { name: 'Dash', description: 'Integração com o dash: sincronização de pedidos (leitura), metas, indicadores e o endpoint de retenção que o dash consome.' },
      { name: 'Recoverly', description: 'Consulta de rastreio para o atendimento 0800 da Recoverly (X-Api-Key, só leitura).' },
      { name: 'Acesso', description: 'Lista de compradores (e-mail e situação) de um produto para o app de membros (Bearer exclusivo, só leitura).' },
      { name: 'Saúde', description: 'A API está de pé?' },
    ],
  },
});

await app.register(swaggerUi, {
  routePrefix: '/api/docs',
  uiConfig: { docExpansion: 'list', deepLinking: true, persistAuthorization: true },
});

/**
 * O contrato em JSON, num endereço estável.
 *
 * O plugin da interface já publica um em `/api/docs/json`, mas esse endereço é
 * detalhe de implementação dela. `/api/schema/` é o que se coloca num
 * gerador de cliente ou num teste de contrato, e não muda se a UI mudar.
 */
app.get('/api/schema/', {
  schema: {
    tags: ['Saúde'],
    summary: 'O contrato OpenAPI desta API, em JSON',
    description: 'Serve para gerar cliente, validar contrato em CI ou abrir noutro '
      + 'visualizador. É gerado a partir das rotas — não existe cópia para manter.',
  },
}, async () => app.swagger());

/* ══════════════════════════════  esquemas  ═════════════════════════════ */

for (const esquema of TODOS) app.addSchema(esquema);

/* ═══════════════════════════════  rotas  ═══════════════════════════════ */

app.get('/api/health/', {
  schema: {
    tags: ['Saúde'],
    summary: 'A API responde e o banco também?',
    description: 'Rota pública: um healthcheck que exigisse token não serviria para '
      + 'orquestrador nenhum.',
    response: {
      200: {
        type: 'object',
        properties: {
          status: { type: 'string' },
          database: { type: 'boolean' },
          latencia_ms: { type: 'integer' },
        },
      },
      503: { $ref: 'Erro#' },
    },
  },
}, async (_req, resposta) => {
  const inicio = Date.now();
  try {
    await pool.query('SELECT 1');
    return { status: 'ok', database: true, latencia_ms: Date.now() - inicio };
  } catch (err) {
    resposta.code(503);
    return { detail: `banco indisponível: ${err.message}` };
  }
});

/*
 * O tratamento de erro vem ANTES das rotas de propósito.
 *
 * Um `setErrorHandler` registrado depois de um `register` não vale para as
 * rotas daquele plugin: elas já capturaram o tratador padrão. O sintoma é
 * cruel — a resposta sai com o status certo e o CORPO VAZIO, porque o schema
 * de erro só declara `detail` e o tratador padrão manda `message`.
 */
/* ════════════════════════════════  erros  ══════════════════════════════ */

/**
 * Toda falha sai como `{detail}`, em português.
 *
 * O erro cru do Postgres carrega nome de coluna e trecho de consulta: ajuda a
 * diagnosticar e ajuda um atacante na mesma medida. Ele vai para o log, não
 * para a resposta — a não ser que você peça com API_ERROS_DETALHADOS.
 */
app.setErrorHandler((err, req, resposta) => {
  if (err instanceof ErroHttp) {
    if (req.usuario?.leitura) req.auditoria = { ...req.auditoria, erro: err.detalhe };
    return resposta.code(err.statusCode).send({ detail: err.detalhe });
  }
  // consulta de leitura que falhou (SQL inválido, sem permissão, tempo esgotado): quem consulta precisa ler a mensagem para corrigir
  if (err.leitura) {
    if (req.usuario?.leitura) req.auditoria = { ...req.auditoria, erro: err.message };
    return resposta.code(err.statusCode).send({ detail: err.message });
  }

  // Erro de validação do próprio Fastify: o schema já diz o que faltou.
  if (err.validation) {
    return resposta.code(400).send({ detail: `Corpo ou parâmetro inválido: ${err.message}` });
  }

  // Os códigos do Postgres vão entre aspas: '22P02' tem letra no meio e, sem
  // elas, o arquivo inteiro deixa de compilar.
  const pg = {
    23505: 'Já existe um registro com essa chave.',
    23503: 'Depende de um registro que não existe — cadastre-o antes.',
    23514: 'Valor fora do que a coluna aceita.',
    '22P02': 'Formato inválido para um dos campos.',
    '42P01': 'A tabela não existe neste banco.',
  }[err.code];
  if (pg) return resposta.code(409).send({ detail: pg });

  req.log.error({ err }, 'falha não prevista');
  const detalhe = process.env.API_ERROS_DETALHADOS === 'true' ? err.message : undefined;
  return resposta.code(500).send({ detail: 'Falha ao processar a requisição.', ...(detalhe && { erro: detalhe }) });
});

app.setNotFoundHandler((req, resposta) => {
  resposta.code(404).send({ detail: `Rota não encontrada: ${req.method} ${req.url}` });
});

await app.register(rotasAcesso);
await app.register(rotasFila);
await app.register(rotasUpsellDownsell);
await app.register(rotasRegua);
await app.register(rotasMetricas);
await app.register(rotasProdutos);
await app.register(rotasCatalogo);
await app.register(rotasAtendimentos);
await app.register(rotasEmailIA);
await app.register(rotasEmailIACentral);
await app.register(rotasSuporteEscaladoFicha);
await app.register(rotasSuporteEscaladoTurnos);
await app.register(rotasSuporteEscaladoFila);
await app.register(rotasSuporteEscaladoKpis);
await app.register(rotasSuporteEscaladoRelatorios);
await app.register(rotasBiblioteca);
await app.register(rotasRespostasAgente);
await app.register(rotasIaConfig);
await app.register(rotasIaConversas);
await app.register(rotasInfoAcesso);
await app.register(rotasIaSugestoes);
await app.register(rotasGaleriaExportar);
await app.register(rotasRelatorio);
await app.register(rotasPixel);
await app.register(rotasVisaoGeral);
await app.register(rotasAlertas);
await app.register(rotasRastreio);
await app.register(rotasRecoverly);
await app.register(rotasAcessoCompradores);
await app.register(rotasPulsoVendas);
await app.register(rotasPulsoEnvios);
await app.register(rotasTrack17);
await app.register(rotasSpplRegras);
await app.register(rotasSpplOcorrencias);
await app.register(rotasSpplNaoEncontrados);
await app.register(rotasSpplRelatorio);
await app.register(rotasSpplLogistica);
await app.register(rotasSpplAtivo);
await app.register(rotasSuporteEscaladoNovoTicket);   // Suporte Humano: "Novo ticket" iniciado pela equipe (143)
await app.register(rotasSuporteHumanoAtivo);   // Suporte Humano: respostas do Suporte Ativo para a gestora distribuir (152)
await app.register(rotasMonitSppl);   // MONIT-SPPL (142): Monitoramento Logístico da Késsia
await app.register(rotasPostmark);
await app.register(rotasFormularios);
await app.register(rotasDescadastro);
await app.register(rotasInfoProdutos);   // aba Info produtos (155/156): vendas do Stripe, etapas do pós-venda, chaves
await app.register(rotasPesquisaEstorno);   // pesquisa de motivo de estorno (129): página pública /pesquisa + perguntas no painel
await app.register(rotasRecorrencia);
await app.register(rotasDash);
await app.register(rotasLeitura);
await app.register(rotasMcp);

/*
 * Qualquer escrita no Suporte Escalado/Humano (mover card, transferir, ficha, nota, resposta…) limpa o cache curto da fila e do painel da equipe,
 * para quem acabou de agir ver o efeito na hora (api/cacheCurto.js). Erro (4xx/5xx) não limpa.
 */
/* Toda chamada feita com chave de leitura vira uma linha em `leitura_auditoria` (quem, o quê, quanto tempo, quantas linhas). */
app.addHook('onResponse', async (req, resposta) => {
  if (!req.usuario?.leitura) return;
  const [caminho, consulta] = req.url.split('?');
  await auditar({
    chaveId: req.usuario.chaveId, dono: req.usuario.nome, metodo: req.method, rota: caminho, consulta: consulta ?? null,
    sql: req.auditoria?.sql ?? null, status: resposta.statusCode, ms: Math.round(resposta.elapsedTime), linhas: req.auditoria?.linhas ?? null,
    ip: String(req.headers['x-forwarded-for'] ?? req.ip).split(',')[0].trim(), erro: req.auditoria?.erro ?? null,
  });
});

app.addHook('onResponse', async (req, resposta) => {
  if (req.method !== 'GET' && req.url.startsWith('/api/suporte-escalado') && resposta.statusCode < 400) invalidarCache();
});

/* ═══════════════════════════════  subida  ══════════════════════════════ */

try {
  await app.listen({ port: PORTA, host: HOST });
  console.log(`\n  ◗ SendTrace API`);
  console.log(`    http://${HOST}:${PORTA}`);
  console.log(`    documentação: http://${HOST}:${PORTA}/api/docs/`);
  console.log(`    access vale ${ACCESS_MIN} min · refresh vale ${REFRESH_H} h\n`);
} catch (err) {
  app.log.error(err);
  process.exit(1);
}

/*
 * Checagem de alertas — a cada 5 min (decisão do usuário, 11/09/2026).
 * `verificarEEnviarAlertas` nunca lança (try/catch interno), então um erro
 * aqui vira só um log, nunca derruba a API. Roda uma vez já na subida
 * (`.catch` redundante por segurança) pra não esperar o primeiro intervalo
 * inteiro depois de um deploy.
 */
const ALERTAS_INTERVALO_MS = 5 * 60 * 1000;
verificarEEnviarAlertas().catch((err) => app.log.error(err, 'falha na checagem inicial de alertas'));
const intervaloAlertas = setInterval(() => {
  verificarEEnviarAlertas().catch((err) => app.log.error(err, 'falha na checagem periódica de alertas'));
}, ALERTAS_INTERVALO_MS);

/*
 * Risco dos tickets (migração 043) — a cada 10 min. O trigger já recalcula o cliente quando chega
 * e-mail novo; isto cobre o que depende do relógio ("pedido parado", "sem resposta há 24 h") e a
 * janela de 30 dias que anda. Roda em ~2 s. Erro vira só log.
 */
/*
 * SPPL — registro dos pedidos abertos no 17TRACK (migração 091), a cada 5 min. Nasce DESLIGADO (`sppl_17track_ativo = 'false'` em config_disparos)
 * e sem a chave SEVENTEEN_TRACK_API_KEY não faz nada. Respeita a reserva de cota. Erro vira só log, nunca derruba a API.
 */
const REGISTRO_17TRACK_INTERVALO_MS = 5 * 60 * 1000;
const rodarRegistro17Track = () => registrarNo17Track({ log: (m) => app.log.info(m) })
  .then((r) => { if (r.rodou && r.candidatos) app.log.info(r, 'registro no 17TRACK'); })
  .catch((err) => app.log.error(err, 'falha no registro no 17TRACK'));
setTimeout(rodarRegistro17Track, 60_000);
const intervaloRegistro17Track = setInterval(rodarRegistro17Track, REGISTRO_17TRACK_INTERVALO_MS);

/*
 * SPPL — motor de etapas e prazos (migração 091), a cada 10 min. Nasce DESLIGADO (`sppl_motor_ativo = 'false'`). Abre ocorrências que venceram,
 * respeita o teto `sppl_motor_max_novas_por_rodada` e fecha as de pedido entregue/cancelado/reembolsado. Erro vira só log.
 */
const MOTOR_SPPL_INTERVALO_MS = 10 * 60 * 1000;
const rodarMotor = () => rodarMotorSppl({ log: (m) => app.log.info(m) }).catch((err) => app.log.error(err, 'falha no motor do SPPL'));
setTimeout(rodarMotor, 90_000);
const intervaloMotorSppl = setInterval(rodarMotor, MOTOR_SPPL_INTERVALO_MS);

/*
 * SPPL — reconciliação do 17TRACK (migração 093), de hora em hora: reconsulta (sem gastar cota) os códigos sem atualização há 24 h. Liga/desliga em
 * `sppl_17track_reconciliar_ativo`; sem a chave do 17TRACK não faz nada. Erro vira só log.
 */
const RECONCILIACAO_17TRACK_INTERVALO_MS = 60 * 60 * 1000;
const rodarReconciliacao17Track = () => reconciliar17Track({ log: (m) => app.log.info(m) }).catch((err) => app.log.error(err, 'falha na reconciliação do 17TRACK'));
setTimeout(rodarReconciliacao17Track, 120_000);
const intervaloReconciliacao17Track = setInterval(rodarReconciliacao17Track, RECONCILIACAO_17TRACK_INTERVALO_MS);

const RISCO_INTERVALO_MS = 10 * 60 * 1000;
const recalcularRisco = () => pool.query('SELECT email_ia.recalcular_risco()')
  .catch((err) => app.log.error(err, 'falha no recálculo de risco dos tickets'));
recalcularRisco();
const intervaloRisco = setInterval(recalcularRisco, RISCO_INTERVALO_MS);

/*
 * Fechamento automático dos tickets do Suporte Humano (migração 085) — a cada 15 min, só com `fechamento_automatico_ativo = 'true'` em
 * email_ia.config (nasce 'false'). Resolvido há mais de 7 dias e Aberto sem resposta do cliente há mais de 10 dias viram Fechado.
 * Erro vira só log.
 */
/* Envio em segundo plano das respostas do agente (migração 087): reenvia o que falhou e o que sobrou de um reinício. */
const desligarFilaDeRespostas = iniciarFilaDeRespostas(app.log);
/* SPPL Suporte Ativo (migração 101): envio em massa individual em segundo plano, espaçado e com teto por hora. */
const intervaloEnvioAtivo = iniciarEnvioAtivo((m) => app.log.info(m));
/* Suporte Humano, "Novo ticket" (migração 143): envio em segundo plano do e-mail da equipe e criação do ticket; mesmo teto por hora da caixa support@. */
const intervaloEnvioEquipe = iniciarEnvioEquipe((m) => app.log.info(m));
/* MONIT-SPPL (migração 142): refaz a classificação dos pedidos em aberto a cada 10 min (api/monit/atualizar.js). Erro vira só log. */
const intervaloMonit = iniciarMonit((m) => app.log.info(m));

const FECHAMENTO_INTERVALO_MS = 15 * 60 * 1000;
const fecharTicketsAutomatico = async () => {
  try {
    const { rows } = await pool.query("SELECT valor FROM email_ia.config WHERE chave = 'fechamento_automatico_ativo'");
    if (rows[0]?.valor !== 'true') return;
    const { rows: [r] } = await pool.query('SELECT * FROM email_ia.fechar_tickets_automatico(false)');
    if (r && (r.resolvidos_fechados || r.abertos_fechados)) app.log.info(r, 'tickets fechados automaticamente');
  } catch (err) { app.log.error(err, 'falha no fechamento automático de tickets'); }
};
fecharTicketsAutomatico();
const intervaloFechamento = setInterval(fecharTicketsAutomatico, FECHAMENTO_INTERVALO_MS);

/* Reversão indireta (migração 116, pedido da Késsia): confere de hora em hora e só roda 1x por dia, depois das 6h de São Paulo, com `reversao_indireta_ativo = 'true'`. Nasce DESLIGADA. */
const intervaloReversaoIndireta = setInterval(async () => {
  try { await rodadaDiariaReversaoIndireta((m) => app.log.info(m)); } catch (err) { app.log.error(err, 'falha na rotina de reversão indireta'); }
}, 60 * 60 * 1000);

/* Reembolso pela plataforma (migração 118, pedido da Késsia): reavalia a cada 30 min só o que mudou (e-mail novo, resposta nova, datas). Nasce DESLIGADA (`reembolso_plataforma_ativo = 'false'`). */
const intervaloReembolsoPlataforma = setInterval(async () => {
  try { await rodadaReembolsoPlataforma((m) => app.log.info(m)); } catch (err) { app.log.error(err, 'falha na classificação de reembolso pela plataforma'); }
}, 30 * 60 * 1000);

/* IA de acesso dos info produtos (migração 158): a cada 5 min avalia e-mails novos de cliente de info produto. Nasce DESLIGADA (Suporte IA › Configurações da IA) e, ligada, só
   SIMULA até "Enviar de verdade" valer 1. Desligada, a rodada nem consulta e-mails. */
const rodarInfoAcesso = () => rodadaInfoAcesso((m) => app.log.info(m)).catch((err) => app.log.error(err, 'falha na IA de acesso dos info produtos'));
setTimeout(rodarInfoAcesso, 180_000);
const intervaloInfoAcesso = setInterval(rodarInfoAcesso, 5 * 60 * 1000);
/* Sugestão da IA de acesso no card (28/12/2026): analisa os e-mails de info produto e só grava em ia_sugestoes, NUNCA envia. Segue a chave das sugestões
   (ia_sugestoes_ativo), não a da IA de acesso. */
const rodarSugestoesInfoAcesso = () => rodadaSugestoesInfoAcesso((m) => app.log.info(m)).catch((err) => app.log.error(err, 'falha na sugestão da IA de acesso'));
setTimeout(rodarSugestoesInfoAcesso, 200_000);
const intervaloSugestoesInfoAcesso = setInterval(rodarSugestoesInfoAcesso, 5 * 60 * 1000);

/* Pesquisa de estorno (migração 130): convite 12 h depois do estorno + lembrete em 4 dias, a cada 10 min. Nasce DESLIGADA (`pesquisa_estorno_ativo = 'false'`). */
const rodarPesquisaEstorno = () => rodadaPesquisaEstorno((m) => app.log.info(m)).catch((err) => app.log.error(err, 'falha no envio da pesquisa de estorno'));
setTimeout(rodarPesquisaEstorno, 150_000);
const intervaloPesquisaEstorno = setInterval(rodarPesquisaEstorno, 10 * 60 * 1000);

/* Info produtos (migração 155): vendas do MindRenew e do NewLung lidas do Stripe, a cada 5 min. Nasce DESLIGADA (`info_stripe_ativo = 'false'`) e sem STRIPE_API_KEY não faz nada. */
const rodarInfoStripeAgora = () => rodarInfoStripe({ log: (m) => app.log.info(m) }).then((r) => { if (r.rodou) app.log.info(r, 'info produtos: Stripe lido'); }).catch((err) => app.log.error(err, 'falha ao ler o Stripe dos info produtos'));
setTimeout(rodarInfoStripeAgora, 120_000);
const intervaloInfoStripe = setInterval(rodarInfoStripeAgora, 5 * 60 * 1000);

/* Pós-venda dos info produtos (migração 156): agenda e envia as etapas, a cada 5 min. Nasce DESLIGADO (`info_envio_ativo = 'false'`). */
const rodarInfoEnvioAgora = () => rodarInfoEnvio({ log: (m) => app.log.info(m) }).then((r) => { if (r.rodou && (r.agendadas || r.enviados || r.ignorados || r.falhas)) app.log.info(r, 'info produtos: pós-venda'); }).catch((err) => app.log.error(err, 'falha no pós-venda dos info produtos'));
setTimeout(rodarInfoEnvioAgora, 150_000);
const intervaloInfoEnvio = setInterval(rodarInfoEnvioAgora, 5 * 60 * 1000);

/* Indicadores gerenciais (migração 110): Reembolso total / Chargeback após o 1º e-mail, preenchidos sozinhos (só campos vazios), a cada 30 min. */
const INDICADORES_INTERVALO_MS = 30 * 60 * 1000;
const atualizarIndicadoresGerenciais = async () => {
  try {
    const { rows: [r] } = await pool.query('SELECT * FROM email_ia.atualizar_indicadores_gerenciais(false)');
    if (r && (r.reembolsos || r.chargebacks)) app.log.info(r, 'indicadores de reembolso/chargeback atualizados');
  } catch (err) { app.log.error(err, 'falha ao atualizar os indicadores gerenciais'); }
  /* Migração 114: ticket que a plataforma reembolsa depois recebe as Propriedades do Reembolsado (só ficha vazia). */
  try {
    const { rows: [p] } = await pool.query('SELECT email_ia.preencher_propriedades_reembolso_plataforma(false) AS preenchidos');
    if (p && p.preenchidos) app.log.info(p, 'propriedades de reembolso da plataforma preenchidas');
  } catch (err) { app.log.error(err, 'falha ao preencher as propriedades de reembolso da plataforma'); }
};
setTimeout(atualizarIndicadoresGerenciais, 60_000);
const intervaloIndicadores = setInterval(atualizarIndicadoresGerenciais, INDICADORES_INTERVALO_MS);

/*
 * Sincronização com o dash (só leitura) — de hora em hora + varredura semanal de 90 dias. Só liga com
 * DASH_API_KEY no .env; sem a chave é um no-op e a API sobe igual. Erro vira só log.
 */
const desligarDash = agendarSincronizacaoDash(app.log);

for (const sinal of ['SIGINT', 'SIGTERM']) {
  process.on(sinal, async () => {
    desligarDash();
    clearInterval(intervaloAlertas);
    clearInterval(intervaloRisco);
    clearInterval(intervaloReversaoIndireta);
    clearInterval(intervaloReembolsoPlataforma);
    clearInterval(intervaloInfoAcesso);
    clearInterval(intervaloSugestoesInfoAcesso);
    clearInterval(intervaloPesquisaEstorno);
    clearInterval(intervaloInfoStripe);
    clearInterval(intervaloInfoEnvio);
    clearInterval(intervaloFechamento);
    clearInterval(intervaloIndicadores);
    clearInterval(intervaloRegistro17Track);
    clearInterval(intervaloMotorSppl);
    clearInterval(intervaloEnvioAtivo);
    clearInterval(intervaloEnvioEquipe);
    clearInterval(intervaloMonit);
    clearInterval(intervaloReconciliacao17Track);
    desligarFilaDeRespostas();
    await app.close();
    await pool.end();
    process.exit(0);
  });
}
