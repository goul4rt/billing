import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { abacatepay, ABACATEPAY_WEBHOOK_PUBLIC_KEY, traduzir } from './abacatepay.ts';

// payload do exemplo da doc (subscription.completed, cartão)
const COMPLETED = {
  id: 'log_taQArRTApemxwcbw5EJeF3hS',
  event: 'subscription.completed',
  apiVersion: 2,
  devMode: false,
  data: {
    subscription: { id: 'subs_tAF', amount: 2990, status: 'ACTIVE', method: 'CARD', frequency: 'MONTHLY', createdAt: '2024-12-06T20:00:00.000Z', updatedAt: '2024-12-06T20:00:05.000Z', canceledAt: null, cancelledDueTo: null },
    customer: { id: 'cust_def456' },
    payment: { id: 'char_xyz789', status: 'PAID', updatedAt: '2024-12-06T20:00:05.000Z' },
    checkout: { id: 'bill_jskd', externalId: null },
  },
};

const assinar = (corpo: string) => createHmac('sha256', ABACATEPAY_WEBHOOK_PUBLIC_KEY).update(corpo).digest('base64');
const p = abacatepay({ apiKey: 'k', webhookSecret: 'segredo-do-webhook' });

test('webhook válido vira evento normalizado', async () => {
  const raw = JSON.stringify(COMPLETED);
  const w = await p.parseWebhook({ rawBody: raw, headers: { 'x-webhook-signature': assinar(raw) }, query: { webhookSecret: 'segredo-do-webhook' } });
  assert.equal(w.id, 'log_taQArRTApemxwcbw5EJeF3hS');
  assert.deepEqual(w.event, {
    type: 'subscription.activated', providerSubscriptionId: 'subs_tAF', providerCheckoutId: 'bill_jskd', providerCustomerId: 'cust_def456', externalId: null,
    at: new Date('2024-12-06T20:00:05.000Z'), trialEnd: null,
  });
});

test('segredo errado, assinatura ausente ou corpo alterado: recusa', () => {
  const raw = JSON.stringify(COMPLETED);
  assert.throws(() => p.parseWebhook({ rawBody: raw, headers: { 'x-webhook-signature': assinar(raw) }, query: { webhookSecret: 'outro' } }), { code: 'invalid_webhook_secret', status: 401 });
  assert.throws(() => p.parseWebhook({ rawBody: raw, headers: {}, query: { webhookSecret: 'segredo-do-webhook' } }), { code: 'missing_webhook_signature' });
  const alterado = raw.replace('2990', '1');
  assert.throws(() => p.parseWebhook({ rawBody: alterado, headers: { 'x-webhook-signature': assinar(raw) }, query: { webhookSecret: 'segredo-do-webhook' } }), { code: 'invalid_webhook_signature' });
});

test('tradução dos outros eventos', () => {
  const agora = new Date('2026-01-01T00:00:00Z');
  assert.deepEqual(traduzir('subscription.cancelled', { subscription: { id: 's', canceledAt: '2026-01-02T00:00:00Z', cancelledDueTo: 'max_payment_retries_exceeded' } }, agora), {
    type: 'subscription.canceled', providerSubscriptionId: 's', at: new Date('2026-01-02T00:00:00Z'), exhausted: true,
  });
  assert.deepEqual(traduzir('subscription.payment_failed', { subscription: { id: 's' }, retryNumber: 2 }, agora), { type: 'subscription.payment_failed', providerSubscriptionId: 's', attempt: 2 });
  assert.deepEqual(traduzir('checkout.refunded', { checkout: { id: 'bill_1' } }, agora), { type: 'payment.reversed', providerCheckoutId: 'bill_1', at: agora, reason: 'refund' });
  assert.deepEqual(traduzir('checkout.disputed', { checkout: { id: 'bill_1' } }, agora), { type: 'ignored' });
  assert.deepEqual(traduzir('payout.completed', {}, agora), { type: 'ignored' });
  const trial = traduzir('subscription.trial_started', { subscription: { id: 's', createdAt: '2026-01-01T00:00:00Z', trialEndsAt: '2026-01-08T23:59:59.999Z' } }, agora);
  assert.equal(trial.type === 'subscription.activated' && trial.trialEnd?.toISOString(), '2026-01-08T23:59:59.999Z');
});

test('produto: acha pelo externalId antes de criar, e cacheia', async () => {
  const chamadas: string[] = [];
  const fake = (async (url: string, init: RequestInit) => {
    chamadas.push(`${init.method} ${url.replace('https://api.abacatepay.com/v2', '')}`);
    const lista = url.includes('/products/list');
    return new Response(JSON.stringify({ success: true, error: null, data: lista ? [] : { id: 'prod_novo' } }), { status: 200 });
  }) as typeof fetch;
  const g = abacatepay({ apiKey: 'k', webhookSecret: 's', fetch: fake });
  const plano = { name: 'mensal', title: 'App Mensal', price: { amount: 2990, interval: 'month' as const } };
  assert.equal(await g.ensurePrice(plano, plano.price, false, null), 'prod_novo');
  assert.equal(await g.ensurePrice(plano, plano.price, false, null), 'prod_novo');
  assert.deepEqual(chamadas, ['GET /products/list?externalId=mensal-month-2990', 'POST /products/create']);
});
