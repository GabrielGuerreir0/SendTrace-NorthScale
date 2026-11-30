// node --test api/sppl/ativoPostmark.test.js — envio do Suporte Ativo pelo Postmark: montagem da mensagem e tratamento dos erros (fetch simulado, sem rede).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { montarMensagem, enviarPostmark, REMETENTE, TAG } from './ativoPostmark.js';

const base = { para: 'cliente@exemplo.com', assunto: 'Confirm your address (Order 123)', texto: 'Hi Ana,\n\nPlease reply with your address.\n\nThank you,\nCustomer Care Team', lote: 'L1' };
const resp = (status, corpo) => async () => ({ ok: status >= 200 && status < 300, status, json: async () => corpo });

test('a mensagem sai do support@, com Reply-To na mesma caixa, um destinatário, tag e stream', () => {
  const m = montarMensagem(base);
  assert.equal(m.From, REMETENTE);
  assert.match(m.From, /support@northsupplements\.online/);
  assert.equal(m.ReplyTo, 'support@northsupplements.online');
  assert.equal(m.To, 'cliente@exemplo.com');
  assert.equal(m.Subject, base.assunto);
  assert.equal(m.MessageStream, 'outbound');
  assert.equal(m.Tag, TAG);
  assert.deepEqual(m.Metadata, { lote: 'L1' });
  assert.ok(m.TextBody.includes('Please reply with your address.'));
  assert.ok(m.HtmlBody.includes('Please reply with your address.'));
});

test('lista de destinatários é recusada (nunca expor outros clientes) e não deve ser repetida', () => {
  for (const para of ['a@x.com, b@y.com', 'a@x.com;b@y.com', 'a@x.com b@y.com', '', null]) {
    assert.throws(() => montarMensagem({ ...base, para }), (e) => e.definitivo === true, String(para));
  }
});

test('sem token: não configurado, sem chamar a rede', async () => {
  let chamou = false;
  await assert.rejects(enviarPostmark(base, { token: '', fetchFn: async () => { chamou = true; } }), (e) => e.naoConfigurado === true);
  assert.equal(chamou, false);
});

test('sucesso: devolve o MessageID e a hora do Postmark; manda o token no cabeçalho', async () => {
  let visto;
  const fetchFn = async (url, init) => { visto = { url, init }; return { ok: true, status: 200, json: async () => ({ ErrorCode: 0, MessageID: 'abc-123', SubmittedAt: '2026-11-30T12:00:00.000-03:00' }) }; };
  const r = await enviarPostmark(base, { token: 'tok-teste', fetchFn });
  assert.equal(r.messageId, 'abc-123');
  assert.equal(r.enviadoEm.toISOString(), '2026-11-30T15:00:00.000Z');
  assert.equal(visto.url, 'https://api.postmarkapp.com/email');
  assert.equal(visto.init.headers['X-Postmark-Server-Token'], 'tok-teste');
  assert.equal(JSON.parse(visto.init.body).To, 'cliente@exemplo.com');
});

test('erro 406 (destinatário inativo no Postmark): marca inativo para não repetir', async () => {
  await assert.rejects(enviarPostmark(base, { token: 't', fetchFn: resp(422, { ErrorCode: 406, Message: 'Inactive recipient' }) }), (e) => e.inativo === true && e.codigo === 406 && /inativo/.test(e.message));
});

test('outro erro do Postmark: não é definitivo (a fila tenta de novo), mensagem sem vazar o token', async () => {
  await assert.rejects(enviarPostmark(base, { token: 'segredo-xyz', fetchFn: resp(500, { ErrorCode: 0, Message: 'Server error' }) }),
    (e) => !e.inativo && !e.definitivo && !e.naoConfigurado && !/segredo-xyz/.test(e.message) && /500/.test(e.message));
});
