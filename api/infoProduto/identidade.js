/**
 * Por qual caixa a resposta de um agente sai (15/12/2026, pedido do Lucas): ticket de info produto responde como support@mydigitalaccess.site,
 * nunca como support@northsupplements.online.
 *
 *   'info'   · o cliente já escreveu para a caixa dos info produtos (e-mail com destinatário @mydigitalaccess.site), OU
 *              é cliente de info produto (info_vendas) e nunca comprou produto físico (disparos_pos_venda);
 *   'padrao' · todo o resto.
 * Erro de banco cai em 'padrao' (o comportamento de sempre): quem responde produto físico não pode ficar sem resposta por causa disto.
 */
import { query } from '../../server/db.js';

export const DOMINIO_INFO = 'mydigitalaccess.site';

export async function identidadeDoCliente(email) {
  const e = String(email ?? '').trim().toLowerCase();
  if (!e) return 'padrao';
  try {
    const { rows: [r] } = await query(
      `SELECT CASE
                WHEN EXISTS (SELECT 1 FROM email_ia.emails m WHERE lower(m.remetente_email) = $1 AND m.destinatario ILIKE '%@' || $2 || '%') THEN 'info'
                WHEN EXISTS (SELECT 1 FROM info_vendas v WHERE lower(v.email) = $1)
                 AND NOT EXISTS (SELECT 1 FROM disparos_pos_venda d WHERE lower(d.email) = $1) THEN 'info'
                ELSE 'padrao'
              END AS identidade`, [e, DOMINIO_INFO]);
    return r?.identidade === 'info' ? 'info' : 'padrao';
  } catch { return 'padrao'; }
}
