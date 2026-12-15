import test from 'node:test';
import assert from 'node:assert/strict';
import { achaProduto, escolheAssinatura, normalizaCobranca } from './normaliza.js';

const PRODUTOS = [{ slug: 'mindrenew', palavra_chave: 'mindrenew' }, { slug: 'lungnew', palavra_chave: 'newlung|lungnew' }];
const base = { id: 'ch_1', amount: 9700, currency: 'usd', created: 1797368848, status: 'succeeded', refunded: false, disputed: false, amount_refunded: 0, payment_intent: 'pi_1',
  customer: { id: 'cus_1', email: ' Ana@Example.COM ', name: 'Ana', phone: '+1555' } };

test('acha o produto pelo nome, sem confundir com o nome do cliente', () => {
  assert.equal(achaProduto('MindRenew - Memory & Everyday Wellness', PRODUTOS), 'mindrenew');
  assert.equal(achaProduto('NewLung Digital Environment', PRODUTOS), 'lungnew');
  assert.equal(achaProduto('Outra coisa', PRODUTOS), null);
  assert.equal(achaProduto(null, PRODUTOS), null);
});

test('venda avulsa: produto vem da descrição "Cliente - Produto", e-mail em minúsculas', () => {
  const v = normalizaCobranca({ ...base, description: 'Ana Lung - MindRenew - Memory & Everyday Wellness', amount: 4400 }, { produtos: PRODUTOS });
  assert.equal(v.produto_slug, 'mindrenew'); assert.equal(v.tipo, 'avulsa'); assert.equal(v.email, 'ana@example.com');
  assert.equal(v.valor_cents, 4400); assert.equal(v.status, 'pago'); assert.equal(v.pago_em, '2026-12-15T21:07:28.000Z');
});

test('o nome do cliente não decide o produto (cliente chamado NewLung não vira lungnew)', () => {
  const v = normalizaCobranca({ ...base, description: 'NewLung Silva - MindRenew - Memory' }, { produtos: PRODUTOS });
  assert.equal(v.produto_slug, 'mindrenew');
});

test('"Criação de assinatura": produto vem da assinatura do cliente com o mesmo valor', () => {
  const assin = escolheAssinatura([{ id: 'sub_1', created: 1797368840, items: { data: [{ price: { unit_amount: 9700, product: 'prod_nl' } }] } },
    { id: 'sub_2', created: 1790000000, items: { data: [{ price: { unit_amount: 2900, product: 'prod_mr' } }] } }], 9700, 1797368848);
  assert.deepEqual(assin, { subscriptionId: 'sub_1', produtoStripeId: 'prod_nl' });
  const v = normalizaCobranca({ ...base, description: 'Criação de assinatura' }, { produtos: PRODUTOS, nomesProduto: { prod_nl: 'NewLung Digital Environment' }, assinaturaDoCliente: assin });
  assert.equal(v.produto_slug, 'lungnew'); assert.equal(v.tipo, 'assinatura'); assert.equal(v.stripe_subscription_id, 'sub_1');
});

test('sem assinatura achada: fica sem produto (não some) e escolheAssinatura devolve null sem valor igual', () => {
  assert.equal(escolheAssinatura([{ id: 's', created: 1, items: { data: [{ price: { unit_amount: 1, product: 'p' } }] } }], 9700, 1), null);
  assert.equal(escolheAssinatura(null, 9700, 1), null);
  const v = normalizaCobranca({ ...base, description: 'Criação de assinatura' }, { produtos: PRODUTOS });
  assert.equal(v.produto_slug, null); assert.equal(v.tipo, 'assinatura');
});

test('status: falhou, reembolsado, parcial e disputa', () => {
  const n = (x) => normalizaCobranca({ ...base, description: 'A - MindRenew', ...x }, { produtos: PRODUTOS });
  assert.equal(n({ status: 'failed', failure_message: 'Your card was declined.' }).status, 'falhou');
  assert.equal(n({ status: 'failed', failure_message: 'Your card was declined.' }).erro, 'Your card was declined.');
  assert.equal(n({ refunded: true }).status, 'reembolsado');
  assert.equal(n({ amount_refunded: 100 }).status, 'reembolso_parcial');
  assert.equal(n({ disputed: true, refunded: true }).status, 'disputa');
});

test('cliente sem e-mail no objeto: usa billing_details e depois receipt_email', () => {
  assert.equal(normalizaCobranca({ ...base, customer: 'cus_9', billing_details: { email: 'B@x.com' }, description: 'A - MindRenew' }, { produtos: PRODUTOS }).email, 'b@x.com');
  assert.equal(normalizaCobranca({ ...base, customer: 'cus_9', receipt_email: 'c@x.com', description: 'A - MindRenew' }, { produtos: PRODUTOS }).email, 'c@x.com');
  assert.equal(normalizaCobranca({ ...base, customer: null, description: 'A - MindRenew' }, { produtos: PRODUTOS }).email, '');
});
