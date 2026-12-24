import { test } from 'node:test';
import assert from 'node:assert/strict';
import { situacaoDoAcessoInfo } from './pedidoDoCliente.js';

test('acesso ativo (cobrança aprovada e vigente)', () => {
  assert.deepEqual(situacaoDoAcessoInfo({ acesso_ativo: true, ultimo_status: 'pago', ultimo_tipo: 'avulsa', cancelada: false }), { acesso: 'ativo', motivo: null, cancelada: false });
});

test('assinatura cancelada mas ainda dentro dos 31 dias segue com acesso, marcada como cancelada', () => {
  assert.deepEqual(situacaoDoAcessoInfo({ acesso_ativo: true, ultimo_status: 'pago', ultimo_tipo: 'assinatura', cancelada: true }), { acesso: 'ativo', motivo: null, cancelada: true });
});

test('sem acesso: motivo vem da última cobrança', () => {
  const base = { acesso_ativo: false, cancelada: false };
  assert.equal(situacaoDoAcessoInfo({ ...base, ultimo_status: 'reembolsado', ultimo_tipo: 'avulsa' }).motivo, 'reembolsado');
  assert.equal(situacaoDoAcessoInfo({ ...base, ultimo_status: 'disputa', ultimo_tipo: 'assinatura' }).motivo, 'disputa');
  assert.equal(situacaoDoAcessoInfo({ ...base, ultimo_status: 'falhou', ultimo_tipo: 'avulsa' }).motivo, 'recusado');
  assert.equal(situacaoDoAcessoInfo({ ...base, ultimo_status: 'pago', ultimo_tipo: 'renovacao' }).motivo, 'vencido');
  assert.equal(situacaoDoAcessoInfo({ ...base, ultimo_status: 'pago', ultimo_tipo: 'avulsa' }).motivo, 'sem_compra_aprovada');
  assert.equal(situacaoDoAcessoInfo({ ...base, ultimo_status: 'reembolsado', ultimo_tipo: 'avulsa' }).acesso, 'sem_acesso');
});
