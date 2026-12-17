// node --test api/acessoPaginas.test.js — MONIT-SPPL: quem só visualiza × quem opera (13.7 do PDF da Késsia).
import { test } from 'node:test';
import assert from 'node:assert/strict';
process.env.DATABASE_URL ??= 'postgres://teste:teste@127.0.0.1:5432/teste';   // server/db.js exige a variável ao carregar; o pool só conecta na 1ª consulta (estes testes não consultam)
const { PAGINAS, CHAVES, podeOperarMonit, MSG_MONIT_SO_LEITURA, paginasDaRota } = await import('./acessoPaginas.js');

test('a página de acesso "monitoperar" existe e aparece na lista de acessos', () => {
  assert.ok(CHAVES.includes('monitoperar'));
  assert.match(PAGINAS.find((p) => p.chave === 'monitoperar').rotulo, /MONIT-SPPL/);
});

test('administrador, token de serviço e quem tem monitoperar operam', () => {
  assert.equal(podeOperarMonit({ admin: true }), true);
  assert.equal(podeOperarMonit({ servico: true }), true);
  assert.equal(podeOperarMonit({ paginas: ['rastreio', 'monitoperar'] }), true);
});

test('quem só tem Rastreio (ou nada) só visualiza', () => {
  assert.equal(podeOperarMonit({ paginas: ['rastreio'] }), false);
  assert.equal(podeOperarMonit({ paginas: [] }), false);
  assert.equal(podeOperarMonit({}), false);
  assert.equal(podeOperarMonit(undefined), false);
  assert.equal(podeOperarMonit({ papeis: { rastreio: 'gestor' }, paginas: ['rastreio'] }), false);   // gestor do Suporte Escalado não vira operador do MONIT
});

test('a mensagem de só leitura diz o que pedir e a quem, e NÃO contém "acesso a esta página" (o proxy trataria como outro caso)', () => {
  assert.match(MSG_MONIT_SO_LEITURA, /administrador/);
  assert.match(MSG_MONIT_SO_LEITURA, /MONIT-SPPL/);
  assert.doesNotMatch(MSG_MONIT_SO_LEITURA, /acesso a esta página/);
});

test('as rotas do MONIT continuam exigindo a página Rastreio para qualquer leitura', () => {
  assert.deepEqual(paginasDaRota('/api/rastreio/monit/lista'), ['rastreio']);
  assert.deepEqual(paginasDaRota('/api/rastreio/sppl/ativo/modelos'), ['rastreio']);
});

test('Info produtos: editar o fluxo exige a página + a permissão; administrador e serviço editam', async () => {
  const { podeEditarInfoProduto } = await import('./acessoPaginas.js');
  assert.ok(CHAVES.includes('infoprodutoseditar'));
  assert.equal(podeEditarInfoProduto({ admin: true }), true);
  assert.equal(podeEditarInfoProduto({ servico: true }), true);
  assert.equal(podeEditarInfoProduto({ paginas: ['infoprodutos', 'infoprodutoseditar'] }), true);
  assert.equal(podeEditarInfoProduto({ paginas: ['infoprodutos'] }), false);
  assert.equal(podeEditarInfoProduto({ paginas: ['infoprodutoseditar'] }), false);
  assert.equal(podeEditarInfoProduto(null), false);
});
