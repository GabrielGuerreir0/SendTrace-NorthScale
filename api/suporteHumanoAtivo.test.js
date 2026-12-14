import test from 'node:test';
import assert from 'node:assert/strict';
import { resumoDaResposta, validarDistribuicao, MAX_DISTRIBUIR } from './suporteHumanoAtivo.js';

test('distribuição: aceita ids únicos e inteiros positivos e um board válido', () => {
  const v = validarDistribuicao({ ticket_ids: [5, 5, '7', 0, -1, 'x', 1.5], board_id: '3' });
  assert.deepEqual(v, { ids: [5, 7], boardId: 3 });
});

test('distribuição: recusa lista vazia, board inválido e lote grande demais', () => {
  assert.match(validarDistribuicao({ ticket_ids: [], board_id: 1 }).erro, /pelo menos uma/);
  assert.match(validarDistribuicao({ board_id: 1 }).erro, /pelo menos uma/);
  assert.match(validarDistribuicao({ ticket_ids: [1], board_id: 0 }).erro, /Escolha/);
  assert.match(validarDistribuicao({ ticket_ids: [1], board_id: 'abc' }).erro, /Escolha/);
  const grande = Array.from({ length: MAX_DISTRIBUIR + 1 }, (_, i) => i + 1);
  assert.match(validarDistribuicao({ ticket_ids: grande, board_id: 1 }).erro, /No máximo/);
});

test('resumo do card: diz que veio do Suporte Ativo, traz assunto e trecho enxuto e respeita o limite', () => {
  const r = resumoDaResposta({ assunto: 'Re: Your order', trecho: 'Hello,\n\n  where   is my package?', enviados: 2 });
  assert.match(r, /respondeu a e-mail do Suporte Ativo \(2 e-mails enviados a ele\)/);
  assert.match(r, /Assunto da resposta: Re: Your order/);
  assert.match(r, /Trecho: Hello, where is my package\?/);
  assert.ok(!r.includes('\n'));
  assert.ok(resumoDaResposta({ assunto: 'a', trecho: 'x'.repeat(5000), enviados: 1 }).length <= 1000);
  assert.equal(resumoDaResposta({ enviados: 1 }), 'Cliente respondeu a e-mail do Suporte Ativo.');
});
