/**
 * Info produtos — funções puras (testáveis sem banco): acha o produto, escolhe a assinatura e transforma a cobrança do Stripe em linha de info_vendas.
 * Como a Kashpay monta as cobranças está descrito em stripe.js.
 */
/** Acha o slug do produto num texto (descrição "Fulano - MindRenew - …" ou nome do produto). `produtos`: linhas de info_produtos. */
export function achaProduto(texto, produtos) {
  const t = String(texto || '');
  for (const p of produtos) {
    try { if (new RegExp(p.palavra_chave, 'i').test(t)) return p.slug; } catch { /* regex inválida no cadastro: ignora */ }
  }
  return null;
}

/** Entre as assinaturas do cliente, a que tem item com o mesmo valor da cobrança (a mais próxima da data). Devolve { subscriptionId, produtoStripeId } ou null. */
export function escolheAssinatura(assinaturas, valorCents, quandoSeg) {
  let melhor = null;
  for (const s of assinaturas || []) {
    for (const i of s.items?.data || []) {
      if (i.price?.unit_amount !== valorCents) continue;
      const dist = Math.abs((s.created ?? 0) - quandoSeg);
      if (!melhor || dist < melhor.dist) melhor = { dist, subscriptionId: s.id, produtoStripeId: i.price.product };
    }
  }
  return melhor ? { subscriptionId: melhor.subscriptionId, produtoStripeId: melhor.produtoStripeId } : null;
}

/**
 * Charge do Stripe (com `customer` expandido) → linha de info_vendas. `produtos`: info_produtos; `nomesProduto`: { prod_id: nome };
 * `assinaturaDoCliente`: resultado de escolheAssinatura (só consultado quando a descrição não traz o produto).
 */
export function normalizaCobranca(c, { produtos, nomesProduto = {}, assinaturaDoCliente = null }) {
  const cli = typeof c.customer === 'object' && c.customer ? c.customer : {};
  const email = String(cli.email || c.billing_details?.email || c.receipt_email || '').trim().toLowerCase();
  const nome = cli.name || c.billing_details?.name || null;
  const telefone = cli.phone || c.billing_details?.phone || null;
  const descr = String(c.description || '');
  const resto = descr.includes(' - ') ? descr.split(' - ').slice(1).join(' - ') : '';   // tira o nome do cliente do começo
  let produtoSlug = achaProduto(resto, produtos);
  let produtoNome = resto || null;
  let tipo = 'avulsa';
  let subscriptionId = null;
  if (!produtoSlug) {
    tipo = /^cria[cç]/i.test(descr) ? 'assinatura' : 'renovacao';
    if (assinaturaDoCliente) {
      subscriptionId = assinaturaDoCliente.subscriptionId;
      produtoNome = nomesProduto[assinaturaDoCliente.produtoStripeId] || null;
      produtoSlug = achaProduto(produtoNome, produtos);
    }
  }
  let status = 'pago';
  if (c.status === 'failed') status = 'falhou';
  else if (c.disputed) status = 'disputa';
  else if (c.refunded) status = 'reembolsado';
  else if ((c.amount_refunded || 0) > 0) status = 'reembolso_parcial';
  return {
    stripe_charge_id: c.id,
    stripe_customer_id: cli.id || (typeof c.customer === 'string' ? c.customer : null),
    stripe_payment_intent_id: typeof c.payment_intent === 'string' ? c.payment_intent : null,
    stripe_subscription_id: subscriptionId,
    email, nome, telefone,
    produto_slug: produtoSlug, produto_nome_stripe: produtoNome,
    tipo, valor_cents: c.amount, moeda: c.currency || 'usd',
    status, erro: status === 'falhou' ? String(c.failure_message || c.failure_code || '').slice(0, 300) || null : null,
    pago_em: new Date((c.created || 0) * 1000).toISOString(),
  };
}
