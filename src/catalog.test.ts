import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBilling, hasAccess } from './core.ts';
import { fakeProvider, memoryStore } from './memory.ts';
import { accessSql } from './sql.ts';
import type { BillingEvent, FeatureRegistry } from './types.ts';

const GATES: FeatureRegistry = {
  crm: { type: 'flag', default: false },
  sign: { type: 'flag', default: false },
  usuarios: { type: 'limit', default: 1 },
};
const user = { id: 'ws1', email: 'dono@x.test', taxId: '123.456.789-09' };
const URLS = { successUrl: 'https://app.test/ok', cancelUrl: 'https://app.test/plano' };

async function montar(inicio = new Date('2026-03-01T12:00:00Z')) {
  let t = inicio;
  const store = memoryStore();
  const provider = fakeProvider();
  const billing = createBilling({ provider, store, features: GATES, trustedOrigins: ['https://app.test'], now: () => t });
  await billing.admin.savePlan({ name: 'essencial', title: 'Essencial', price: { amount: 19900, interval: 'month' }, features: { crm: true, usuarios: 3 } });
  await billing.admin.savePlan({ name: 'completo', title: 'Completo', price: { amount: 39900, interval: 'month' }, features: { crm: true, sign: true, usuarios: 10 }, sort: 1 });
  await billing.admin.savePlan({ name: 'teste', title: 'Teste', price: { amount: 0, interval: 'month' }, features: { crm: true, sign: true, usuarios: 3 }, public: false });
  let n = 0;
  const enviar = (event: BillingEvent) => billing.handleWebhook({ rawBody: JSON.stringify({ id: `evt_${++n}`, event }), headers: {}, query: {} });
  const ativar = async (subscriptionId: string, sub: string, at = t) =>
    enviar({ type: 'subscription.activated', providerSubscriptionId: sub, providerCheckoutId: null, providerCustomerId: null, externalId: subscriptionId, at, trialEnd: null });
  return { billing, store, provider, enviar, ativar, ir: (d: Date) => (t = d) };
}

test('vitrine: só público, à venda; gates sem plano caem no padrão', async () => {
  const { billing } = await montar();
  assert.deepEqual((await billing.publicPlans()).map((p) => p.name), ['essencial', 'completo']);
  const e = await billing.entitlements('ws1');
  assert.equal(e.status, 'none');
  assert.deepEqual(e.features, { crm: false, sign: false, usuarios: 1 });
});

test('teste do app: gates do plano até o fim, depois expira mantendo o formato', async () => {
  const { billing, ir } = await montar();
  await billing.grant({ referenceId: 'ws1', plan: 'teste', kind: 'trial', until: new Date('2026-03-08T12:00:00Z') });
  let e = await billing.entitlements('ws1');
  assert.equal(e.active, true);
  assert.equal(e.status, 'trialing');
  assert.deepEqual(e.features, { crm: true, sign: true, usuarios: 3 });
  ir(new Date('2026-03-08T12:00:01Z'));
  e = await billing.entitlements('ws1');
  assert.equal(e.active, false);
  assert.equal(e.status, 'expired');
  assert.equal(e.plan, 'teste', 'sem acesso, o app ainda sabe o que a pessoa tinha');
});

test('override por cima do plano, com validade', async () => {
  const { billing, ativar, ir } = await montar();
  const r = await billing.upgrade({ user, plan: 'essencial', ...URLS });
  await ativar(r.subscriptionId, 'sub_1');
  await billing.admin.setOverride({ referenceId: 'ws1', feature: 'sign', value: true, expiresAt: new Date('2026-03-10T00:00:00Z'), note: 'degustação' });
  await billing.admin.setOverride({ referenceId: 'ws1', feature: 'usuarios', value: null });
  let e = await billing.entitlements('ws1');
  assert.deepEqual(e.features, { crm: true, sign: true, usuarios: null });
  ir(new Date('2026-03-10T00:00:01Z'));
  e = await billing.entitlements('ws1');
  assert.equal(e.features.sign, false, 'override vencido não vale');
  await assert.rejects(billing.admin.setOverride({ referenceId: 'ws1', feature: 'usuarios', value: true }), { code: 'invalid_feature_value' });
  await assert.rejects(billing.admin.setOverride({ referenceId: 'ws1', feature: 'nao-existe', value: 1 }), { code: 'unknown_feature' });
});

test('cupom: valor congelado na assinatura, uso único por referência, limite total', async () => {
  const { billing, provider, ativar } = await montar();
  await billing.admin.saveCoupon({ code: 'lancamento', kind: 'percent', value: 30, plans: ['completo'], maxRedemptions: 1, startsAt: null, expiresAt: null, active: true, notes: null });
  await assert.rejects(billing.quote({ referenceId: 'ws1', plan: 'essencial', coupon: 'LANCAMENTO' }), { code: 'coupon_not_for_plan' });
  const q = await billing.quote({ referenceId: 'ws1', plan: 'completo', coupon: ' lancamento ' });
  assert.deepEqual([q.amount, q.original, q.coupon?.code], [27930, 39900, 'LANCAMENTO']);

  const precos: string[] = [];
  const original = provider.ensurePrice;
  provider.ensurePrice = async (...a) => { const id = await original(...a); precos.push(id); return id; };
  const r = await billing.upgrade({ user, plan: 'completo', coupon: 'lancamento', ...URLS });
  assert.deepEqual(precos, ['price_completo_month_27930'], 'cupom vira um produto com o valor já descontado');
  await ativar(r.subscriptionId, 'sub_1');
  const e = await billing.entitlements('ws1');
  assert.equal(e.subscription?.amount, 27930);
  assert.equal(e.subscription?.coupon, 'LANCAMENTO');

  // mudar o preço do plano não mexe em quem já assina
  await billing.admin.savePlan({ name: 'completo', title: 'Completo', price: { amount: 49900, interval: 'month' }, features: { crm: true, sign: true, usuarios: 10 } });
  assert.equal((await billing.entitlements('ws1')).subscription?.amount, 27930);

  await assert.rejects(billing.quote({ referenceId: 'ws2', plan: 'completo', coupon: 'LANCAMENTO' }), { code: 'coupon_exhausted' });
  await billing.admin.saveCoupon({ code: 'TUDO', kind: 'fixed', value: 19850, plans: null, maxRedemptions: null, startsAt: null, expiresAt: null, active: true, notes: null });
  await assert.rejects(billing.quote({ referenceId: 'ws2', plan: 'essencial', coupon: 'TUDO' }), { code: 'coupon_too_large' });
  await assert.rejects(billing.admin.saveCoupon({ code: 'x', kind: 'percent', value: 100, plans: null, maxRedemptions: null, startsAt: null, expiresAt: null, active: true, notes: null }), { code: 'invalid_coupon_code' });
});

test('troca de plano: a antiga só encerra quando a nova é paga, e os dias pagos passam para a nova', async () => {
  const { billing, provider, enviar, ativar, ir } = await montar();
  const r1 = await billing.upgrade({ user, plan: 'essencial', ...URLS });
  await ativar(r1.subscriptionId, 'sub_1', new Date('2026-03-01T12:00:00Z')); // pago até 01/04
  await assert.rejects(billing.upgrade({ user, plan: 'essencial', ...URLS }), { code: 'already_subscribed' });

  ir(new Date('2026-03-21T12:00:00Z')); // sobram 11 dias
  const r2 = await billing.upgrade({ user, plan: 'completo', ...URLS });
  assert.equal(r2.change, true);
  assert.equal((await billing.entitlements('ws1')).plan, 'essencial', 'checkout aberto não troca nada');

  await ativar(r2.subscriptionId, 'sub_2', new Date('2026-03-21T12:00:00Z'));
  const e = await billing.entitlements('ws1');
  assert.equal(e.plan, 'completo');
  assert.equal(e.subscription!.periodEnd!.toISOString(), '2026-05-02T12:00:00.000Z', '21/04 + 11 dias');
  assert.ok(provider.calls.includes('cancel:sub_1'), 'a antiga para de cobrar');

  // o gateway cobra a antiga mesmo assim: não reabre, e cancela de novo
  provider.calls.length = 0;
  await enviar({ type: 'subscription.renewed', providerSubscriptionId: 'sub_1', at: new Date('2026-04-01T12:00:00Z') });
  assert.ok(provider.calls.includes('cancel:sub_1'));
  assert.equal((await billing.entitlements('ws1')).plan, 'completo');
});

test('assinar durante o teste: o teste encerra sem virar crédito', async () => {
  const { billing, ativar } = await montar();
  await billing.grant({ referenceId: 'ws1', plan: 'teste', kind: 'trial', until: new Date('2026-03-08T12:00:00Z') });
  const r = await billing.upgrade({ user, plan: 'essencial', ...URLS });
  assert.equal(r.change, false);
  await ativar(r.subscriptionId, 'sub_1');
  const e = await billing.entitlements('ws1');
  assert.equal(e.plan, 'essencial');
  assert.equal(e.subscription!.periodEnd!.toISOString(), '2026-04-01T12:00:00.000Z');
});

test('plano interno ou arquivado não vende', async () => {
  const { billing } = await montar();
  await assert.rejects(billing.upgrade({ user, plan: 'teste', ...URLS }), { code: 'plan_not_for_sale' });
  await billing.admin.savePlan({ name: 'essencial', title: 'Essencial', price: { amount: 19900, interval: 'month' }, archived: true });
  await assert.rejects(billing.upgrade({ user, plan: 'essencial', ...URLS }), { code: 'plan_not_for_sale' });
  await assert.rejects(billing.admin.savePlan({ name: 'X Y', title: 'a', price: { amount: 100, interval: 'month' } }), { code: 'invalid_plan_name' });
});

test('cortesia sem fim e accessSql cobre as concedidas', () => {
  const base = { id: 'x', referenceId: 'u', plan: 'p', annual: false, providerCustomerId: null, providerSubscriptionId: null, providerCheckoutId: null, periodStart: null, cancelAtPeriodEnd: false, canceledAt: null, endedAt: null, trialStart: null, trialEnd: null, amount: 0, interval: null, coupon: null, buyerId: null, createdAt: new Date(), updatedAt: new Date() };
  const t = new Date('2026-01-01');
  assert.equal(hasAccess({ ...base, status: 'active', provider: 'courtesy', periodEnd: null }, t), true);
  assert.equal(hasAccess({ ...base, status: 'trialing', provider: 'trial', periodEnd: new Date('2025-12-31') }, t), false);
  assert.equal(hasAccess({ ...base, status: 'active', provider: 'abacatepay', periodEnd: new Date('2025-12-31') }, t), true, 'paga: quem encerra é o gateway');
  assert.match(accessSql('w.id'), /provider NOT IN \('trial', 'courtesy', 'cortesia'\)/);
});

test('plano com anual abaixo do mínimo cobrável não é salvo', async () => {
  const { billing } = await montar();
  const base = { name: 'x', title: 'X', price: { amount: 1990, interval: 'month' as const } };
  await assert.rejects(billing.admin.savePlan({ ...base, annual: { amount: 0, interval: 'year' } }), { code: 'invalid_price' });
  await assert.rejects(billing.admin.savePlan({ ...base, annual: { amount: 90, interval: 'year' } }), { code: 'invalid_price' });
  await billing.admin.savePlan({ ...base, annual: { amount: 100, interval: 'year' } });
  // o mensal pode ser zero (plano grátis ou interno)
  await billing.admin.savePlan({ name: 'gratis', title: 'Grátis', price: { amount: 0, interval: 'month' } });
});

test('troca de plano durante o teste do gateway: os dias de teste não viram crédito', async () => {
  const { billing, enviar, ativar, ir } = await montar();
  const r1 = await billing.upgrade({ user, plan: 'essencial', ...URLS });
  await enviar({ type: 'subscription.activated', providerSubscriptionId: 'sub_1', providerCheckoutId: null, providerCustomerId: null, externalId: r1.subscriptionId, at: new Date('2026-03-01T12:00:00Z'), trialEnd: new Date('2026-03-08T12:00:00Z') });
  ir(new Date('2026-03-02T12:00:00Z'));
  const r2 = await billing.upgrade({ user, plan: 'completo', ...URLS });
  await ativar(r2.subscriptionId, 'sub_2', new Date('2026-03-02T12:00:00Z'));
  assert.equal((await billing.entitlements('ws1')).subscription!.periodEnd!.toISOString(), '2026-04-02T12:00:00.000Z', 'um mês, sem os 6 dias de teste que sobravam');
});

test('assinaturas de quem pagou: o filtro por comprador não traz as dos outros', async () => {
  const { billing, ativar } = await montar();
  const outro = { id: 'ws2', email: 'outro@x.test' };
  const r1 = await billing.upgrade({ user, plan: 'essencial', ...URLS });
  const r2 = await billing.upgrade({ user: outro, plan: 'completo', ...URLS });
  await ativar(r1.subscriptionId, 'sub_1');
  await ativar(r2.subscriptionId, 'sub_2');
  const minhas = await billing.admin.listSubscriptions({ buyerId: 'ws1', status: ['active'] });
  assert.deepEqual(minhas.map((s) => s.id), [r1.subscriptionId]);
  assert.equal((await billing.admin.listSubscriptions({ buyerId: 'ninguem' })).length, 0);
});
