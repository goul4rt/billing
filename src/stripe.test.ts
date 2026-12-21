import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { stripe, encodeForm, translateStripeEvent } from './stripe.ts';
import { createBilling } from './core.ts';
import { memoryStore } from './memory.ts';
import type { Plan } from './types.ts';

const SECRET = 'whsec_teste';
const AGORA = new Date('2026-12-17T12:00:00Z');

function assinar(body: string, t = Math.floor(AGORA.getTime() / 1000), secret = SECRET) {
  const v1 = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

type Chamada = { method: string; path: string; body: URLSearchParams; headers: Record<string, string> };

/** fetch falso: responde por "METODO /caminho" (sem query) e guarda o que recebeu. */
function falso(rotas: Record<string, (c: Chamada, query: URLSearchParams) => unknown>) {
  const chamadas: Chamada[] = [];
  const f = (async (url: string, init: RequestInit) => {
    const u = new URL(url);
    const c: Chamada = { method: init.method ?? 'GET', path: u.pathname, body: new URLSearchParams((init.body as string) ?? ''), headers: init.headers as Record<string, string> };
    chamadas.push(c);
    const rota = rotas[`${c.method} ${u.pathname}`];
    if (!rota) return new Response(JSON.stringify({ error: { message: `sem rota ${c.method} ${u.pathname}` } }), { status: 404 });
    return new Response(JSON.stringify(rota(c, u.searchParams)), { status: 200 });
  }) as unknown as typeof fetch;
  return { f, chamadas };
}

function adaptador(rotas: Parameters<typeof falso>[0] = {}) {
  const { f, chamadas } = falso(rotas);
  const p = stripe({ apiKey: 'rk_test_x', webhookSecret: SECRET, namespace: 'delfus', fetch: f, now: () => AGORA });
  return { p, chamadas };
}

function evento(type: string, object: unknown, extra: Record<string, unknown> = {}) {
  return JSON.stringify({ id: `evt_${type}`, type, created: Math.floor(AGORA.getTime() / 1000), data: { object, ...extra } });
}

const PLANO: Plan = { name: 'premium', title: 'Delfus Premium', price: { amount: 1990, interval: 'month' }, annual: { amount: 19900, interval: 'year' } };

test('encodeForm aninha objetos e listas no formato da Stripe', () => {
  const s = encodeForm({ mode: 'subscription', line_items: [{ price: 'price_1', quantity: 1 }], subscription_data: { metadata: { subscriptionId: 'abc' } }, nada: undefined });
  assert.equal(decodeURIComponent(s), 'mode=subscription&line_items[0][price]=price_1&line_items[0][quantity]=1&subscription_data[metadata][subscriptionId]=abc');
});

test('webhook: aceita assinatura válida e recusa corpo mexido, segredo errado e evento velho', async () => {
  const { p } = adaptador();
  const body = evento('customer.created', { id: 'cus_1' });
  const ok = await p.parseWebhook({ rawBody: body, headers: { 'stripe-signature': assinar(body) }, query: {} });
  assert.equal(ok.id, 'evt_customer.created');
  assert.equal(ok.event.type, 'ignored');

  await assert.rejects(async () => p.parseWebhook({ rawBody: body + ' ', headers: { 'stripe-signature': assinar(body) }, query: {} }), { code: 'invalid_webhook_signature', status: 401 });
  await assert.rejects(async () => p.parseWebhook({ rawBody: body, headers: { 'stripe-signature': assinar(body, undefined, 'whsec_outro') }, query: {} }), { code: 'invalid_webhook_signature' });
  const velho = Math.floor(AGORA.getTime() / 1000) - 301;
  await assert.rejects(async () => p.parseWebhook({ rawBody: body, headers: { 'stripe-signature': assinar(body, velho) }, query: {} }), { code: 'webhook_too_old' });
  await assert.rejects(async () => p.parseWebhook({ rawBody: body, headers: {}, query: {} }), { code: 'missing_webhook_signature' });
});

test('webhook guarda só o recibo: ids, tipo e status, sem e-mail, nome nem endereço de quem paga', async () => {
  const { p } = adaptador();
  const body = evento('customer.subscription.created', {
    id: 'sub_1', object: 'subscription', status: 'active', customer: 'cus_1', start_date: 1797940800, metadata: { subscriptionId: 'loc_1' },
    customer_email: 'pessoa@exemplo.com', billing_details: { name: 'Fulana', address: { line1: 'Rua X' } },
  });
  const r = await p.parseWebhook({ rawBody: body, headers: { 'stripe-signature': assinar(body) }, query: {} });
  assert.deepEqual(r.payload, { id: 'evt_customer.subscription.created', type: 'customer.subscription.created', created: Math.floor(AGORA.getTime() / 1000), object: { id: 'sub_1', object: 'subscription', status: 'active' } });
  assert.ok(!JSON.stringify(r.payload).includes('pessoa@exemplo.com'));
  assert.equal(r.event.type, 'subscription.activated', 'a tradução continua lendo o objeto inteiro');
});

test('assinatura criada ativa (ou em teste) ativa; criada incompleta espera o pagamento', () => {
  const sub = { id: 'sub_1', customer: 'cus_1', status: 'trialing', trial_end: 1798545600, start_date: 1797940800, metadata: { subscriptionId: 'loc_1' } };
  const ev = translateStripeEvent('customer.subscription.created', sub, undefined, AGORA);
  assert.deepEqual(ev, {
    type: 'subscription.activated', providerSubscriptionId: 'sub_1', providerCheckoutId: null, providerCustomerId: 'cus_1', externalId: 'loc_1',
    at: new Date(1797940800 * 1000), trialEnd: new Date(1798545600 * 1000),
  });
  assert.equal(translateStripeEvent('customer.subscription.created', { ...sub, status: 'incomplete' }, undefined, AGORA).type, 'ignored');
});

test('boleto/Pix pago depois: updated de incomplete para active ativa; trialing para active não', () => {
  const sub = { id: 'sub_2', customer: 'cus_1', status: 'active', trial_end: null, start_date: 1797940800, metadata: { subscriptionId: 'loc_2' } };
  const ev = translateStripeEvent('customer.subscription.updated', sub, { status: 'incomplete' }, AGORA);
  assert.equal(ev.type, 'subscription.activated');
  assert.equal(ev.type === 'subscription.activated' && ev.at.getTime(), AGORA.getTime(), 'o acesso conta de quando pagou, não de quando abriu o checkout');
  assert.equal(translateStripeEvent('customer.subscription.updated', sub, { status: 'trialing' }, AGORA).type, 'ignored');
});

test('cancelar ou desfazer pelo portal (cancel_at_period_end ou cancel_at) vira cancelamento agendado', () => {
  const sub = { id: 'sub_2', customer: 'cus_1', status: 'active', cancel_at_period_end: true, cancel_at: null, metadata: {} };
  assert.deepEqual(translateStripeEvent('customer.subscription.updated', sub, { cancel_at_period_end: false }, AGORA), { type: 'subscription.cancel_scheduled', providerSubscriptionId: 'sub_2', cancelAtPeriodEnd: true, at: AGORA });
  const porData = translateStripeEvent('customer.subscription.updated', { ...sub, cancel_at_period_end: false, cancel_at: 1800000000 }, { cancel_at: null }, AGORA);
  assert.equal(porData.type === 'subscription.cancel_scheduled' && porData.cancelAtPeriodEnd, true);
  const desfeito = translateStripeEvent('customer.subscription.updated', { ...sub, cancel_at_period_end: false }, { cancel_at_period_end: true }, AGORA);
  assert.equal(desfeito.type === 'subscription.cancel_scheduled' && desfeito.cancelAtPeriodEnd, false);
  assert.equal(translateStripeEvent('customer.subscription.updated', sub, { default_payment_method: 'pm_1' }, AGORA).type, 'ignored', 'trocar cartão não mexe no cancelamento');
});

test('fatura de ciclo paga renova até o fim do período que a Stripe cobrou e leva o valor; a primeira fatura só registra o pagamento', () => {
  const inv = {
    id: 'in_1', billing_reason: 'subscription_cycle', amount_paid: 1990, status_transitions: { paid_at: 1800000000 },
    parent: { type: 'subscription_details', subscription_details: { subscription: 'sub_1' } },
    lines: { data: [{ period: { start: 1800000000, end: 1802592000 } }] },
  };
  assert.deepEqual(translateStripeEvent('invoice.paid', inv, undefined, AGORA), { type: 'subscription.renewed', providerSubscriptionId: 'sub_1', at: new Date(1800000000 * 1000), periodEnd: new Date(1802592000 * 1000), payment: { id: 'in_1', amount: 1990 } });
  // a primeira fatura chega às vezes antes da assinatura: leva o id do app (metadata da assinatura copiada na fatura)
  const primeira = { ...inv, billing_reason: 'subscription_create', parent: { type: 'subscription_details', subscription_details: { subscription: 'sub_1', metadata: { subscriptionId: 'uuid-app' } } } };
  assert.deepEqual(translateStripeEvent('invoice.paid', primeira, undefined, AGORA), { type: 'payment.succeeded', providerSubscriptionId: 'sub_1', externalId: 'uuid-app', at: new Date(1800000000 * 1000), payment: { id: 'in_1', amount: 1990 } });
  assert.equal(translateStripeEvent('invoice.paid', { ...primeira, amount_paid: 0 }, undefined, AGORA).type, 'ignored', 'fatura do teste (zero) não é pagamento');
  assert.equal(translateStripeEvent('invoice.paid', { ...inv, parent: null }, undefined, AGORA).type, 'ignored', 'fatura avulsa não é da assinatura');
  // teste encerrado antes da hora (portal ou trial_end=now): a cobrança vem como subscription_update
  const fimDoTeste = translateStripeEvent('invoice.paid', { ...inv, billing_reason: 'subscription_update' }, undefined, AGORA);
  assert.equal(fimDoTeste.type, 'subscription.renewed');
  assert.equal(translateStripeEvent('invoice.paid', { ...inv, billing_reason: 'subscription_update', amount_paid: 0 }, undefined, AGORA).type, 'ignored', 'ajuste sem cobrança não renova');
});

test('cobrança falhou e assinatura encerrada (fim das tentativas = acesso acaba já)', () => {
  const inv = { id: 'in_2', attempt_count: 2, parent: { type: 'subscription_details', subscription_details: { subscription: 'sub_1' } } };
  assert.deepEqual(translateStripeEvent('invoice.payment_failed', inv, undefined, AGORA), { type: 'subscription.payment_failed', providerSubscriptionId: 'sub_1', attempt: 2 });
  const sub = { id: 'sub_1', ended_at: 1800000000, cancellation_details: { reason: 'payment_failed' } };
  assert.deepEqual(translateStripeEvent('customer.subscription.deleted', sub, undefined, AGORA), { type: 'subscription.canceled', providerSubscriptionId: 'sub_1', at: new Date(1800000000 * 1000), exhausted: true });
  const ev = translateStripeEvent('customer.subscription.deleted', { ...sub, cancellation_details: { reason: 'cancellation_requested' } }, undefined, AGORA);
  assert.equal(ev.type === 'subscription.canceled' && ev.exhausted, false);
});

test('reembolso e contestação perdida acham a assinatura e a fatura pelo PaymentIntent, com o valor; parcial não corta; ganha é ignorada', async () => {
  const rotas = {
    'GET /v1/invoice_payments': (_c: Chamada, q: URLSearchParams) => {
      assert.equal(q.get('payment[type]'), 'payment_intent');
      assert.equal(q.get('payment[payment_intent]'), 'pi_1');
      assert.equal(q.get('status'), 'paid');
      return { data: [{ invoice: 'in_9' }], has_more: false };
    },
    'GET /v1/invoices/in_9': () => ({ id: 'in_9', parent: { type: 'subscription_details', subscription_details: { subscription: 'sub_9' } } }),
    'GET /v1/charges/ch_2': () => ({ id: 'ch_2', payment_intent: 'pi_1' }),
  };
  const { p } = adaptador(rotas);
  const total = evento('charge.refunded', { id: 'ch_1', amount: 1990, amount_refunded: 1990, refunded: true, payment_intent: 'pi_1' });
  const r = await p.parseWebhook({ rawBody: total, headers: { 'stripe-signature': assinar(total) }, query: {} });
  assert.deepEqual(r.event, { type: 'payment.reversed', providerCheckoutId: null, providerSubscriptionId: 'sub_9', at: AGORA, reason: 'refund', partial: false, providerPaymentId: 'in_9', amount: 1990 });

  const parcial = evento('charge.refunded', { id: 'ch_1', amount: 1990, amount_refunded: 500, refunded: false, payment_intent: 'pi_1' });
  assert.deepEqual((await p.parseWebhook({ rawBody: parcial, headers: { 'stripe-signature': assinar(parcial) }, query: {} })).event, { type: 'payment.reversed', providerCheckoutId: null, providerSubscriptionId: 'sub_9', at: AGORA, reason: 'refund', partial: true, providerPaymentId: 'in_9', amount: 500 });

  const perdida = evento('charge.dispute.closed', { id: 'dp_1', status: 'lost', amount: 1990, charge: 'ch_2', payment_intent: null });
  const d = await p.parseWebhook({ rawBody: perdida, headers: { 'stripe-signature': assinar(perdida) }, query: {} });
  assert.deepEqual(d.event, { type: 'payment.reversed', providerCheckoutId: null, providerSubscriptionId: 'sub_9', at: AGORA, reason: 'dispute', partial: false, providerPaymentId: 'in_9', amount: 1990 });

  const ganha = evento('charge.dispute.closed', { id: 'dp_1', status: 'won', charge: 'ch_2', payment_intent: 'pi_1' });
  assert.equal((await p.parseWebhook({ rawBody: ganha, headers: { 'stripe-signature': assinar(ganha) }, query: {} })).event.type, 'ignored');
});

test('ensurePrice reusa o preço pela lookup_key e cria produto + preço quando falta', async () => {
  const criados: URLSearchParams[] = [];
  let existe = false;
  const { p, chamadas } = adaptador({
    'GET /v1/prices': (_c, q) => {
      assert.equal(q.get('lookup_keys[0]'), 'delfus:premium-year-19900');
      return { data: existe ? [{ id: 'price_velho' }] : [] };
    },
    'GET /v1/products/delfus_premium': () => ({ id: 'delfus_premium' }),
    'POST /v1/prices': (c) => (criados.push(c.body), { id: 'price_novo' }),
  });
  assert.equal(await p.ensurePrice(PLANO, PLANO.annual!, true, null), 'price_novo');
  const b = criados[0];
  assert.equal(b.get('product'), 'delfus_premium');
  assert.equal(b.get('unit_amount'), '19900');
  assert.equal(b.get('currency'), 'brl');
  assert.equal(b.get('recurring[interval]'), 'year');
  assert.equal(b.get('lookup_key'), 'delfus:premium-year-19900');
  assert.ok(chamadas.find((c) => c.method === 'POST')!.headers['idempotency-key'], 'criação idempotente');
  // segunda chamada: cache do processo, sem ir à Stripe
  const n = chamadas.length;
  assert.equal(await p.ensurePrice(PLANO, PLANO.annual!, true, null), 'price_novo');
  assert.equal(chamadas.length, n);

  existe = true;
  const outro = adaptador({ 'GET /v1/prices': () => ({ data: [{ id: 'price_velho' }] }) });
  assert.equal(await outro.p.ensurePrice(PLANO, PLANO.annual!, true, null), 'price_velho');
});

test('trimestre e semestre viram mês com interval_count; produto novo nasce com o nome do plano', async () => {
  const corpos: Record<string, URLSearchParams> = {};
  const { p } = adaptador({
    'GET /v1/prices': () => ({ data: [] }),
    'POST /v1/products': (c) => ((corpos.prod = c.body), { id: 'delfus_premium' }),
    'POST /v1/prices': (c) => ((corpos.price = c.body), { id: 'price_q' }),
  });
  await p.ensurePrice(PLANO, { amount: 5000, interval: 'quarter' }, false, null);
  assert.equal(corpos.prod.get('id'), 'delfus_premium');
  assert.equal(corpos.prod.get('name'), 'Delfus Premium');
  assert.equal(corpos.price.get('recurring[interval]'), 'month');
  assert.equal(corpos.price.get('recurring[interval_count]'), '3');
});

test('checkout: assinatura, sem payment_method_types, liga a sessão à linha local e leva o teste', async () => {
  let corpo!: URLSearchParams;
  const { p } = adaptador({ 'POST /v1/checkout/sessions': (c) => ((corpo = c.body), { id: 'cs_1', url: 'https://checkout.stripe.com/c/cs_1' }) });
  const r = await p.createCheckout({ subscriptionId: 'loc_1', referenceId: 'guild_1', priceId: 'price_1', customerId: 'cus_1', trialDays: 7, successUrl: 'https://admin.delfus.app/ok', cancelUrl: 'https://admin.delfus.app/premium' });
  assert.deepEqual(r, { checkoutId: 'cs_1', url: 'https://checkout.stripe.com/c/cs_1' });
  assert.equal(corpo.get('mode'), 'subscription');
  assert.equal(corpo.get('customer'), 'cus_1');
  assert.equal(corpo.get('client_reference_id'), 'loc_1');
  assert.equal(corpo.get('line_items[0][price]'), 'price_1');
  assert.equal(corpo.get('subscription_data[metadata][subscriptionId]'), 'loc_1');
  assert.equal(corpo.get('subscription_data[metadata][referenceId]'), 'guild_1');
  assert.equal(corpo.get('subscription_data[trial_period_days]'), '7');
  assert.equal(corpo.get('locale'), 'pt-BR');
  assert.match(corpo.get('integration_identifier')!, /^delfus_premium_[a-z]{8}$/);
  assert.ok(![...corpo.keys()].some((k) => k.startsWith('payment_method_types')), 'métodos dinâmicos pelo Dashboard');

  const sem = adaptador({ 'POST /v1/checkout/sessions': (c) => ((corpo = c.body), { id: 'cs_2', url: 'u' }) });
  await sem.p.createCheckout({ subscriptionId: 'loc_2', referenceId: 'g', priceId: 'price_1', customerId: 'cus_1', trialDays: null, successUrl: 'a', cancelUrl: 'b' });
  assert.equal(corpo.get('subscription_data[trial_period_days]'), null);
});

test('cancelar pela pessoa para no fim do período; o resto (troca, estorno) encerra já', async () => {
  const { p, chamadas } = adaptador({ 'POST /v1/subscriptions/sub_1': () => ({ id: 'sub_1' }), 'DELETE /v1/subscriptions/sub_1': () => ({ id: 'sub_1' }) });
  await p.cancel('sub_1', { atPeriodEnd: true });
  assert.equal(chamadas[0].method, 'POST');
  assert.equal(chamadas[0].body.get('cancel_at_period_end'), 'true');
  await p.cancel('sub_1');
  assert.equal(chamadas[1].method, 'DELETE');
});

test('erro da Stripe vira BillingError sem vazar a chave', async () => {
  const { f } = falso({});
  const p = stripe({ apiKey: 'rk_test_segredo', webhookSecret: SECRET, fetch: f });
  await assert.rejects(p.portal({ customerId: 'cus_1', checkoutId: 'cs_1', returnUrl: 'https://x' }), (e: Error & { code: string }) => {
    assert.equal(e.code, 'provider_error');
    assert.ok(!e.message.includes('rk_test_segredo'));
    return true;
  });
});

test('core: cancelar pede fim do período ao gateway; estorno achado pela assinatura corta o acesso', async () => {
  const calls: string[] = [];
  const provider = {
    id: 'stripe',
    capabilities: { cancelAtPeriodEnd: true, portal: true },
    ensurePrice: async () => 'price_1',
    ensureCustomer: async () => 'cus_1',
    createCheckout: async (i: { trialDays: number | null }) => (calls.push(`checkout:trial=${i.trialDays}`), { checkoutId: 'cs_1', url: 'https://app.test/ok' }),
    cancel: async (id: string, o?: { atPeriodEnd?: boolean }) => void calls.push(`cancel:${id}:${o?.atPeriodEnd ? 'fim' : 'ja'}`),
    portal: async () => ({ url: 'x' }),
    parseWebhook: async (w: { rawBody: string }) => {
      const j = JSON.parse(w.rawBody, (_k, v) => (typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v) ? new Date(v) : v));
      return { id: j.id, name: j.event.type, payload: j, event: j.event };
    },
  };
  const billing = createBilling({ provider, store: memoryStore(), plans: [{ ...PLANO, freeTrial: { days: 7 } }], trustedOrigins: ['https://app.test'], now: () => AGORA });
  const user = { id: 'u1', email: 'a@b.c' };
  const { subscriptionId } = await billing.upgrade({ user, referenceId: 'u1', plan: 'premium', successUrl: 'https://app.test/ok', cancelUrl: 'https://app.test/x' });
  assert.deepEqual(calls, ['checkout:trial=7'], 'o teste vai para o checkout');
  const enviar = (id: string, event: unknown) => billing.handleWebhook({ rawBody: JSON.stringify({ id, event }), headers: {}, query: {} });
  await enviar('e1', { type: 'subscription.activated', providerSubscriptionId: 'sub_1', providerCheckoutId: null, providerCustomerId: 'cus_1', externalId: subscriptionId, at: AGORA, trialEnd: null });
  assert.equal((await billing.entitlements('u1')).active, true);

  await billing.cancel({ user });
  assert.ok(calls.includes('cancel:sub_1:fim'));
  assert.equal((await billing.entitlements('u1')).active, true, 'pagou, usa até o fim');

  await enviar('e2', { type: 'payment.reversed', providerCheckoutId: null, providerSubscriptionId: 'sub_1', at: AGORA, reason: 'refund' });
  assert.equal((await billing.entitlements('u1')).active, false, 'estorno corta na hora');
  assert.ok(calls.includes('cancel:sub_1:ja'));
});

test('portal usa configuração própria (cancelar no fim do período, trocar cartão, faturas; sem suspender nem trocar plano), criada uma vez e reaproveitada', async () => {
  let criadas = 0;
  const { p, chamadas } = adaptador({
    'GET /v1/billing_portal/configurations': () => ({ data: criadas ? [{ id: 'bpc_1', active: true, metadata: { billing_ns: 'delfus', billing_portal: 'v1' } }] : [{ id: 'bpc_outra', active: true, metadata: {} }] }),
    'POST /v1/billing_portal/configurations': () => (criadas++, { id: 'bpc_1' }),
    'POST /v1/billing_portal/sessions': () => ({ url: 'https://portal' }),
  });
  assert.equal((await p.portal({ customerId: 'cus_1', checkoutId: 'cs_1', returnUrl: 'https://x' })).url, 'https://portal');
  const cfg = chamadas.find((c) => c.method === 'POST' && c.path === '/v1/billing_portal/configurations')!.body;
  assert.equal(cfg.get('features[subscription_cancel][enabled]'), 'true');
  assert.equal(cfg.get('features[subscription_cancel][mode]'), 'at_period_end');
  assert.equal(cfg.get('features[payment_method_update][enabled]'), 'true');
  assert.equal(cfg.get('features[invoice_history][enabled]'), 'true');
  assert.equal(cfg.get('features[subscription_update][enabled]'), 'false');
  assert.equal(cfg.get('metadata[billing_ns]'), 'delfus');
  const sessao = chamadas.find((c) => c.path === '/v1/billing_portal/sessions')!.body;
  assert.equal(sessao.get('configuration'), 'bpc_1');
  await p.portal({ customerId: 'cus_1', checkoutId: 'cs_1', returnUrl: 'https://x' });
  assert.equal(criadas, 1, 'a segunda sessão reaproveita a configuração');
});

test('assinatura que a Stripe deixa aberta sem pagamento (unpaid, paused) encerra o acesso e pede cancelamento', () => {
  for (const status of ['unpaid', 'paused']) {
    assert.deepEqual(
      translateStripeEvent('customer.subscription.updated', { id: 'sub_1', status }, { status: 'past_due' }, AGORA),
      { type: 'subscription.canceled', providerSubscriptionId: 'sub_1', at: AGORA, exhausted: true, stillOpen: true },
    );
  }
  // past_due continua com acesso (retentativas em curso): quem avisa é invoice.payment_failed
  assert.deepEqual(translateStripeEvent('customer.subscription.updated', { id: 'sub_1', status: 'past_due' }, { status: 'active' }, AGORA), { type: 'ignored' });
});

test('expirar o checkout antigo chama a sessão certa na Stripe', async () => {
  const { p, chamadas } = adaptador({ 'POST /v1/checkout/sessions/cs_1/expire': () => ({ id: 'cs_1', status: 'expired' }) });
  await p.expireCheckout!('cs_1');
  assert.equal(chamadas[0].method, 'POST');
  assert.equal(chamadas[0].path, '/v1/checkout/sessions/cs_1/expire');
});
