import test from 'node:test';
import assert from 'node:assert/strict';
import { atencaoDoPainel, insightsDoPainel } from './painel.js';

const K = { pagas_24h: 6, pagas_24h_ant: 4, pagas_7d: 8, recusadas_7d: 14, reembolsos_30d: 0, disputas_30d: 0 };
const ligado = { info_stripe_ativo: 'true', info_envio_ativo: 'false' };

test('insights: vendas 24 h, taxa de recusa alta e pós-venda desligado', () => {
  const r = insightsDoPainel({ k: K, cfg: ligado, etapasAtivas: 0 });
  assert.match(r[0].texto, /6 vendas nas últimas 24 h, contra 4/);
  const recusa = r.find((x) => /recusadas/.test(x.texto)); assert.equal(recusa.nivel, 'atencao'); assert.match(recusa.texto, /64%/);
  assert.ok(r.some((x) => /ainda não está ativo/.test(x.texto)));
});

test('insights: leitura do Stripe desligada vira atenção e some a frase de vendas', () => {
  const r = insightsDoPainel({ k: K, cfg: { info_stripe_ativo: 'false' } });
  assert.equal(r[0].nivel, 'atencao'); assert.match(r[0].texto, /Stripe está desligada/); assert.ok(!r.some((x) => /nas últimas 24 h/.test(x.texto)));
});

test('insights: disputa é alerta, singular e plural, e nunca devolve lista vazia', () => {
  const r = insightsDoPainel({ k: { ...K, disputas_30d: 1, reembolsos_30d: 2, recusadas_7d: 0 }, cfg: { ...ligado, info_envio_ativo: 'true' }, semProduto: 1, falhasEnvio: 3, filaEmEtapaDesativada: 1 });
  assert.equal(r.find((x) => /disputa/.test(x.texto)).nivel, 'alerta'); assert.match(r.find((x) => /disputa/.test(x.texto)).texto, /1 disputa aberta/);
  assert.match(r.find((x) => /reembolso/.test(x.texto)).texto, /2 reembolsos/);
  assert.match(r.find((x) => /sem produto/.test(x.texto)).texto, /1 venda lida/);
  assert.match(r.find((x) => /falharam/.test(x.texto)).texto, /3 e-mails do pós-venda falharam/);
  assert.ok(r.some((x) => /parado na fila/.test(x.texto)));
  const vazio = insightsDoPainel({ k: {}, cfg: { info_stripe_ativo: 'true', info_envio_ativo: 'true' } });
  assert.ok(vazio.length >= 1);
});

test('atenção: some o que é zero, mantém a ordem de gravidade e traz as últimas recusas', () => {
  const a = atencaoDoPainel({ k: { ...K, reembolsos_30d: 0, disputas_30d: 2 }, semProduto: 0, falhasEnvio: 0, recusadas: [{ nome: 'Ana', erro: 'Your card was declined.', pago_em: '2026-12-15T10:00:00Z', produto: 'MindRenew' }, { email: 'x@y.com' }] });
  assert.deepEqual(a.resumo.map((r) => r.txt), ['Disputas abertas (30 dias)', 'Cobranças recusadas (7 dias)']);
  assert.equal(a.resumo[0].tom, 'travado'); assert.equal(a.resumo[0].val, 2);
  assert.equal(a.detalhes[0].txt, 'Ana'); assert.match(a.detalhes[0].sub, /MindRenew · Your card was declined/); assert.equal(a.detalhes[1].txt, 'x@y.com');
  assert.deepEqual(atencaoDoPainel({ k: {} }).resumo, []);
});
