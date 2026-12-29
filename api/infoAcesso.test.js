import test from 'node:test';
import assert from 'node:assert/strict';
process.env.DATABASE_URL ??= 'postgres://teste:teste@127.0.0.1:1/teste';   // db.js exige; nenhum teste abre conexão
const { primeiroNome, blocoDeAcessos, montarResposta, decidir, classificar, TEXTO_PADRAO } = await import('./infoAcesso.js');

const mind = { slug: 'mindrenew', nome: 'MindRenew', acesso_url: 'https://access.appmindrenew.com/', acesso: 'ativo' };
const lung = { slug: 'lungnew', nome: 'NewLung', acesso_url: 'https://access.appnewlung.com/', acesso: 'ativo' };

test('primeiroNome: nome usável vira "Ana"; vazio ou estranho vira "there"', () => {
  assert.equal(primeiroNome('ana maria silva'), 'Ana');
  assert.equal(primeiroNome("  JOHN o'neil "), 'John');
  assert.equal(primeiroNome(''), 'there');
  assert.equal(primeiroNome(null), 'there');
  assert.equal(primeiroNome('<script>'), 'there');
  assert.equal(primeiroNome('a@b.com'), 'there');
});

test('blocoDeAcessos: um link por produto, só https', () => {
  assert.equal(blocoDeAcessos([lung]), '- **NewLung**: https://access.appnewlung.com/?src=ia');
  assert.equal(blocoDeAcessos([mind, lung]).split('\n').length, 2);
  assert.equal(blocoDeAcessos([{ nome: 'X', acesso_url: 'javascript:alert(1)' }, { nome: 'Y', acesso_url: 'http://inseguro' }]), '');
});

test('montarResposta: cada cliente recebe o link do que comprou, com o e-mail da compra', () => {
  const t = montarResposta(TEXTO_PADRAO, { nome: 'ana lima', produtos: [lung], email: 'ana@x.com' });
  assert.match(t, /^Hi Ana,/);
  assert.match(t, /https:\/\/access\.appnewlung\.com\//);
  assert.doesNotMatch(t, /appmindrenew/);
  assert.match(t, /\*\*ana@x\.com\*\*/);
  assert.match(t, /no password and no code/);
  assert.doesNotMatch(t, /\{\{/);
  const dois = montarResposta(TEXTO_PADRAO, { nome: '', produtos: [mind, lung], email: 'b@x.com' });
  assert.match(dois, /^Hi there,/);
  assert.match(dois, /appmindrenew\.com\/\?src=ia/); assert.match(dois, /appnewlung\.com\/\?src=ia/);
});

test('montarResposta: marcador desconhecido fica como está (aparece na prévia)', () => {
  assert.match(montarResposta('Oi {{nome}} {{xyz}}', { nome: 'Ana', produtos: [], email: 'a@x.com' }), /Oi Ana \{\{xyz\}\}/);
});

test('decidir: só responde com acesso ativo + pedido de acesso + confiança alta + inglês', () => {
  const ok = { sem_acesso: true, confianca: 'alta', idioma: 'en', motivo: 'não consegue entrar' };
  assert.equal(decidir({ classe: ok, produtosAtivos: [mind] }).decisao, 'responder');
  assert.equal(decidir({ classe: ok, produtosAtivos: [] }).decisao, 'sem_compra_ativa');
  assert.equal(decidir({ classe: { ...ok, sem_acesso: false }, produtosAtivos: [mind] }).decisao, 'escalar');
  assert.equal(decidir({ classe: { ...ok, confianca: 'media' }, produtosAtivos: [mind] }).decisao, 'escalar');
  assert.equal(decidir({ classe: { ...ok, idioma: 'pt' }, produtosAtivos: [mind] }).decisao, 'escalar');
  assert.equal(decidir({ classe: { falhou: true, motivo: 'x' }, produtosAtivos: [mind] }).decisao, 'falhou');
});

const apiFalsa = (texto, parou = 'end_turn') => ({ messages: { create: async () => ({ content: [{ type: 'text', text: texto }], stop_reason: parou }) } });
const cfg = { ativo: true, modelo: 'm', max_tokens: 300, temperatura: 0, prompt: 'p' };

test('classificar: lê o JSON, normaliza campos e nunca derruba', async () => {
  const r = await classificar({ assunto: 'a', corpo: 'b' }, { api: apiFalsa('ok {"sem_acesso":true,"confianca":"alta","idioma":"en","motivo":"não entra"} fim'), config: cfg });
  assert.deepEqual([r.sem_acesso, r.confianca, r.idioma], [true, 'alta', 'en']);
  const estranho = await classificar({ corpo: 'b' }, { api: apiFalsa('{"sem_acesso":true,"confianca":"certeza","idioma":"fr"}'), config: cfg });
  assert.deepEqual([estranho.confianca, estranho.idioma], ['baixa', 'en']);
  assert.equal((await classificar({ corpo: 'b' }, { api: apiFalsa('sem json'), config: cfg })).falhou, true);
  assert.equal((await classificar({ corpo: 'b' }, { api: apiFalsa('{"outro":1}'), config: cfg })).falhou, true);
  assert.equal((await classificar({ corpo: 'b' }, { api: { messages: { create: async () => { throw new Error('rede'); } } }, config: cfg })).falhou, true);
  assert.equal((await classificar({ corpo: 'b' }, { api: null, config: cfg })).falhou, true);
});

test('sugestaoDe (card): pedido de acesso com compra ativa sugere o link do app certo', async () => {
  const { sugestaoDe } = await import('./infoAcesso.js');
  const s = sugestaoDe({ classe: { sem_acesso: true, confianca: 'alta', idioma: 'en' }, produtosAtivos: [lung], nome: 'ana', email: 'ana@x.com', textoModelo: TEXTO_PADRAO });
  assert.equal(s.destino, 'ia');
  assert.equal(s.codigo, 'Acesso ao app');
  assert.match(s.texto, /access\.appnewlung\.com/);
  assert.doesNotMatch(s.texto, /appmindrenew/);
});

test('sugestaoDe (card): confiança baixa ou outro idioma ainda sugere o texto, mas para o agente', async () => {
  const { sugestaoDe } = await import('./infoAcesso.js');
  const baixa = sugestaoDe({ classe: { sem_acesso: true, confianca: 'media', idioma: 'en' }, produtosAtivos: [mind], email: 'a@x.com', textoModelo: TEXTO_PADRAO });
  assert.equal(baixa.destino, 'humano'); assert.ok(baixa.texto); assert.match(baixa.motivo, /confiança media/);
  const pt = sugestaoDe({ classe: { sem_acesso: true, confianca: 'alta', idioma: 'pt' }, produtosAtivos: [mind], email: 'a@x.com', textoModelo: TEXTO_PADRAO });
  assert.equal(pt.destino, 'humano'); assert.ok(pt.texto);
});

test('sugestaoDe (card): sem acesso ativo, não é pedido de acesso ou falha da IA não geram texto', async () => {
  const { sugestaoDe } = await import('./infoAcesso.js');
  const vencida = sugestaoDe({ classe: { sem_acesso: true, confianca: 'alta', idioma: 'en' }, produtosAtivos: [], compras: [{ ...lung, acesso: 'vencido' }], email: 'a@x.com', textoModelo: TEXTO_PADRAO });
  assert.equal(vencida.texto, undefined); assert.equal(vencida.destino, 'humano'); assert.match(vencida.motivo, /não está com acesso ativo/);
  const semCompra = sugestaoDe({ classe: { sem_acesso: true, confianca: 'alta', idioma: 'en' }, produtosAtivos: [], compras: [], email: 'a@x.com', textoModelo: TEXTO_PADRAO });
  assert.match(semCompra.motivo, /qual e-mail/);
  const outro = sugestaoDe({ classe: { sem_acesso: false, confianca: 'alta', idioma: 'en', motivo: 'pede reembolso' }, produtosAtivos: [lung], email: 'a@x.com', textoModelo: TEXTO_PADRAO });
  assert.equal(outro.texto, undefined); assert.match(outro.motivo, /Não é pedido de acesso ao app: pede reembolso/);
  const falha = sugestaoDe({ classe: { falhou: true, motivo: 'sem chave' }, produtosAtivos: [lung], email: 'a@x.com', textoModelo: TEXTO_PADRAO });
  assert.equal(falha.erro, 'sem chave');
});
