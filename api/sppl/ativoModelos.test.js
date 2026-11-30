// node --test api/sppl/ativoModelos.test.js — marcadores dos modelos de e-mail: nomes do sistema e apelidos do PDF da Késsia ({first_name}, {order}…).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizarMarcadores, personalizar, marcadorInvalido, validarModelo } from './ativoModelos.js';
import { MARCADORES, ALIAS_MARCADORES } from './ativoConstantes.js';

const ticket = { nome: 'ana souza', numero_pedido: 'A-100', produto: 'ProstaVive', rastreio_original: 'TRK1', link_rastreio: 'https://t.17track.net/pt#nums=TRK1', transportadora: 'USPS', endereco_entrega: '1 Main St', assinatura: 'Customer Care Team' };

test('todo apelido do PDF aponta para um marcador que existe', () => {
  for (const [alias, canonico] of Object.entries(ALIAS_MARCADORES)) assert.ok(MARCADORES.includes(canonico), `${alias} -> ${canonico}`);
  assert.equal(Object.keys(ALIAS_MARCADORES).length, 8);
});

test('apelidos do PDF viram os marcadores do sistema; o resto fica como está', () => {
  assert.equal(normalizarMarcadores('Hi {first_name}, order {order} ({product}) {tracking} {tracking_link} {carrier} {address} {signature}'),
    'Hi {nome}, order {pedido} ({produto}) {rastreio} {link_rastreio} {transportadora} {endereco} {assinatura}');
  assert.equal(normalizarMarcadores('Oi {nome} {xyz}'), 'Oi {nome} {xyz}');
  assert.equal(normalizarMarcadores(null), '');
  assert.equal(normalizarMarcadores('{constructor} {toString}'), '{constructor} {toString}');   // nada de herdar propriedade de Object
});

test('personalizar aceita os dois conjuntos de nomes e dá o mesmo texto', () => {
  const pdf = personalizar('Hi {first_name}, order {order}: {tracking} via {carrier}\n{signature}', ticket);
  const sis = personalizar('Hi {nome}, order {pedido}: {rastreio} via {transportadora}\n{assinatura}', ticket);
  assert.equal(pdf, sis);
  assert.match(pdf, /^Hi Ana, order A-100: TRK1 via USPS\nCustomer Care Team$/);
});

test('marcador desconhecido continua recusado, apelido do PDF não', () => {
  assert.equal(marcadorInvalido('Hi {first_name} {order}', 'ok {tracking_link}'), null);
  assert.match(marcadorInvalido('Hi {primeiro_nome}'), /Marcador desconhecido: \{primeiro_nome\}/);
});

test('modelo salvo com apelidos do PDF é gravado com os nomes do sistema', () => {
  const r = validarModelo({ nome: 'Teste', assunto_en: 'Order {order}', corpo_en: 'Hi {first_name}, track it: {tracking_link}', assunto_pt: 'Pedido {order}', corpo_pt: 'Oi {first_name}' });
  assert.ok(!r.erro, r.erro);
  assert.equal(r.valor.assunto_en, 'Order {pedido}');
  assert.equal(r.valor.corpo_en, 'Hi {nome}, track it: {link_rastreio}');
  assert.equal(r.valor.corpo_pt, 'Oi {nome}');
});
