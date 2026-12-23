import test from 'node:test';
import assert from 'node:assert/strict';
process.env.DATABASE_URL ??= 'postgres://teste:teste@127.0.0.1:1/teste';   // db.js exige; nenhum teste abre conexão (o banco é falso)
const { estadoDaConversa, listarConversas, situacaoDaIA, conversaDoCliente } = await import('./iaConversas.js');

const h = (horasAtras) => new Date(Date.now() - horasAtras * 3600 * 1000).toISOString();
const linha = (o = {}) => ({ email: 'a@x.com', nome: null, emails: 2, respostas_ia: 1, primeira_ia_em: h(10), ultima_ia_em: h(10), ultimo_pedido_cliente_em: h(11), ultimo_email_em: h(11),
  ticket_status: 'em_aberto', resolvido_em: null, card_id: null, ...o });

test('estadoDaConversa: a IA respondeu por último → esperando o cliente', () => assert.equal(estadoDaConversa(linha()), 'aguardando_cliente'));
test('estadoDaConversa: o cliente escreveu depois da última resposta → esperando a IA', () =>
  assert.equal(estadoDaConversa(linha({ ultimo_pedido_cliente_em: h(2), ultimo_email_em: h(2) })), 'aguardando_ia'));
test('estadoDaConversa: e-mail do cliente que não pede resposta (obrigado) não deixa a IA devendo', () =>
  assert.equal(estadoDaConversa(linha({ ultimo_email_em: h(1) })), 'aguardando_cliente'));
test('estadoDaConversa: card criado depois da 1ª resposta da IA → escalada (mesmo se o cliente escreveu de novo)', () =>
  assert.equal(estadoDaConversa(linha({ card_id: 7, card_criado_em: h(5), ultimo_pedido_cliente_em: h(1) })), 'escalada'));
test('estadoDaConversa: card antigo, anterior à IA, não conta como escalada', () =>
  assert.equal(estadoDaConversa(linha({ card_id: 7, card_criado_em: h(500) })), 'aguardando_cliente'));
test('estadoDaConversa: ticket resolvido depois da última resposta → resolvida; reaberto depois não', () => {
  assert.equal(estadoDaConversa(linha({ ticket_status: 'resolvido', resolvido_em: h(3) })), 'resolvida');
  assert.equal(estadoDaConversa(linha({ ticket_status: 'resolvido', resolvido_em: h(20) })), 'aguardando_cliente');
});

const bancoCom = (rows, extra = {}) => ({ query: async (sql, params) => (extra.espiar?.(sql, params), { rows }) });

test('listarConversas: conta por estado, filtra, busca e ordena (esperando a IA primeiro)', async () => {
  const rows = [
    linha({ email: 'ok@x.com', ultima_ia_em: h(1) }),
    linha({ email: 'espera@x.com', nome: 'Maria Souza', ultimo_pedido_cliente_em: h(1), ultimo_email_em: h(1), ultima_ia_em: h(30), primeira_ia_em: h(30) }),
    linha({ email: 'card@x.com', card_id: 3, card_criado_em: h(4), board_nome: 'Késsia', card_status: 'pendente' }),
    linha({ email: 'fim@x.com', ticket_status: 'resolvido', resolvido_em: h(2) }),
  ];
  const r = await listarConversas(bancoCom(rows), { dias: 30 });
  assert.deepEqual(r.contagens, { total: 4, aguardando_ia: 1, aguardando_cliente: 1, escalada: 1, resolvida: 1 });
  assert.equal(r.itens[0].email, 'espera@x.com');
  assert.equal(r.itens.find((i) => i.email === 'card@x.com').card.board, 'Késsia');
  assert.equal((await listarConversas(bancoCom(rows), { estado: 'escalada' })).itens.length, 1);
  assert.equal((await listarConversas(bancoCom(rows), { q: 'maria' })).itens[0].email, 'espera@x.com');
  assert.equal((await listarConversas(bancoCom(rows), { estado: 'escalada' })).contagens.total, 4);   // chips contam o período todo
  assert.equal((await listarConversas(bancoCom(rows), { limite: 2 })).cortado, true);
});

test('listarConversas: limita o período (1–365) e passa só inteiros para o SQL', async () => {
  let visto;
  await listarConversas(bancoCom([], { espiar: (sql, p) => { visto = p; } }), { dias: '9999' });
  assert.deepEqual(visto, [365]);
  await listarConversas(bancoCom([], { espiar: (sql, p) => { visto = p; } }), { dias: 'abc' });
  assert.deepEqual(visto, [30]);
});

test('situacaoDaIA: só "respondendo" com V2 fora do ar E chave da página ligada', async () => {
  const banco = (esc, ativo) => ({ query: async (sql) => ({ rows: /escalonamento_total/.test(sql) ? [{ valor: esc }] : /ia_agentes/.test(sql) ? [{ ativo }] : [{ ultima: null }] }) });
  assert.equal((await situacaoDaIA(banco('true', true))).respondendo, false);
  assert.equal((await situacaoDaIA(banco('false', false))).respondendo, false);
  assert.equal((await situacaoDaIA(banco('false', true))).respondendo, true);
});
test('situacaoDaIA: sem a migração 157 não quebra', async () => {
  const banco = { query: async (sql) => { if (/ia_agentes/.test(sql)) throw new Error('relation does not exist'); return { rows: /escalonamento/.test(sql) ? [{ valor: 'true' }] : [{ ultima: null }] }; } };
  const s = await situacaoDaIA(banco);
  assert.equal(s.chave_da_pagina, null); assert.equal(s.respondendo, false);
});

test('conversaDoCliente: e-mail inválido ou sem mensagens → null', async () => {
  assert.equal(await conversaDoCliente(bancoCom([]), 'sem-arroba'), null);
  assert.equal(await conversaDoCliente(bancoCom([]), 'a@x.com'), null);
  assert.equal(await conversaDoCliente(bancoCom([]), 'a'.repeat(300) + '@x.com'), null);
});
