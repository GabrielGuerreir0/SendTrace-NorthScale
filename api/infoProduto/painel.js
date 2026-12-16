/**
 * Aba "Info produtos" — funções puras (sem banco): os insights e a lista "Precisa de atenção" da Visão geral. Testado em painel.test.js.
 * `k`: indicadores de api/rotas/infoProdutos.js (›/painel/).
 */
const n = (v) => new Intl.NumberFormat('pt-BR').format(Number(v) || 0);
const usd = (cents) => `US$ ${(Number(cents || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const plural = (q, um, varios) => (Number(q) === 1 ? um : varios);

/** Frases da Visão geral, no mesmo formato do Suporte IA (`nivel`: info · atencao · alerta). Sempre devolve pelo menos uma. */
export function insightsDoPainel({ k, cfg = {}, semProduto = 0, etapasAtivas = 0, filaEmEtapaDesativada = 0, falhasEnvio = 0 }) {
  const out = [];
  const stripeLigado = cfg.info_stripe_ativo === 'true';
  const envioLigado = cfg.info_envio_ativo === 'true';
  if (!stripeLigado) out.push({ nivel: 'atencao', texto: 'A leitura do Stripe está desligada: as vendas novas não entram aqui. Ligue na aba Configuração.' });

  if (stripeLigado) {
    const ant = k.pagas_24h_ant || 0;
    const hoje = k.pagas_24h || 0;
    if (hoje || ant) out.push({ nivel: 'info', texto: `${n(hoje)} ${plural(hoje, 'venda', 'vendas')} nas últimas 24 h, contra ${n(ant)} nas 24 h anteriores.` });
    else out.push({ nivel: 'info', texto: 'Nenhuma venda nas últimas 48 h.' });
  }

  const tentativas = (k.pagas_7d || 0) + (k.recusadas_7d || 0);
  if (tentativas >= 10) {
    const taxa = Math.round(((k.recusadas_7d || 0) / tentativas) * 100);
    if (taxa >= 40) out.push({ nivel: 'atencao', texto: `${taxa}% das tentativas de cobrança dos últimos 7 dias foram recusadas (${n(k.recusadas_7d)} de ${n(tentativas)}). Vale ligar o e-mail de pagamento recusado.` });
  }
  if ((k.reembolsos_30d || 0) > 0) out.push({ nivel: 'atencao', texto: `${n(k.reembolsos_30d)} ${plural(k.reembolsos_30d, 'reembolso', 'reembolsos')} nos últimos 30 dias.` });
  if ((k.disputas_30d || 0) > 0) out.push({ nivel: 'alerta', texto: `${n(k.disputas_30d)} ${plural(k.disputas_30d, 'disputa aberta', 'disputas abertas')} no banco nos últimos 30 dias.` });
  if (semProduto > 0) out.push({ nivel: 'atencao', texto: `${n(semProduto)} ${plural(semProduto, 'venda lida', 'vendas lidas')} do Stripe sem produto reconhecido — veja na aba Vendas.` });
  if (falhasEnvio > 0) out.push({ nivel: 'alerta', texto: `${n(falhasEnvio)} ${plural(falhasEnvio, 'e-mail do pós-venda falhou', 'e-mails do pós-venda falharam')} no envio.` });
  if (!envioLigado) out.push({ nivel: 'info', texto: etapasAtivas ? 'O envio do pós-venda está desligado: nenhuma venda recebe e-mail por aqui ainda.' : 'O pós-venda ainda não está ativo: as etapas são rascunho até o CS aprovar os textos.' });
  if (filaEmEtapaDesativada > 0) out.push({ nivel: 'info', texto: `${n(filaEmEtapaDesativada)} ${plural(filaEmEtapaDesativada, 'e-mail está parado', 'e-mails estão parados')} na fila porque a etapa foi desativada.` });
  return out.length ? out : [{ nivel: 'info', texto: 'Sem mudanças relevantes — a operação está estável.' }];
}

/**
 * Lista "Precisa de atenção": resumo com números (some se for zero) + as últimas cobranças recusadas.
 * `recusadas`: [{ nome, email, erro, pago_em, produto }] (até 5).
 */
export function atencaoDoPainel({ k, semProduto = 0, falhasEnvio = 0, recusadas = [] }) {
  const resumo = [
    { tom: 'travado', ico: '■', txt: 'Disputas abertas (30 dias)', val: k.disputas_30d },
    { tom: 'travado', ico: '▲', txt: 'E-mails com falha no envio', val: falhasEnvio },
    { tom: 'atrasado', ico: '▲', txt: 'Vendas sem produto reconhecido', val: semProduto },
    { tom: 'atrasado', ico: '↻', txt: 'Cobranças recusadas (7 dias)', val: k.recusadas_7d },
    { tom: 'atrasado', ico: '↩', txt: 'Reembolsos (30 dias)', val: k.reembolsos_30d },
  ].filter((r) => Number(r.val) > 0).map((r) => ({ ...r, val: Number(r.val) }));
  const detalhes = recusadas.map((r) => ({
    tom: 'atrasado', ico: '✕', txt: r.nome || r.email || 'Cliente', sub: `${r.produto || 'sem produto'} · ${r.erro || 'cobrança recusada'}`, quando: r.pago_em, val: null,
  }));
  return { resumo, detalhes };
}

export { usd };
