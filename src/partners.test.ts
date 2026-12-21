import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createBilling } from './core.ts';
import { fakeProvider, memoryStore } from './memory.ts';
import { postgresStore } from './postgres.ts';
import type { BillingEvent, Plan, Store } from './types.ts';

// Revendedoras: vínculo, pagamentos, comissão e repasse, pela porta que o app usa.
// Com BILLING_TEST_PG (um banco cujo nome tem "test"), a mesma suíte roda contra o Postgres: o banco é apagado e
// recriado pelo schema.sql, e cada teste começa com as tabelas vazias.

const PG = process.env.BILLING_TEST_PG;
let sql: any = null;
if (PG) {
  if (!/test/i.test(new URL(PG).pathname)) throw new Error('BILLING_TEST_PG: o nome do banco precisa ter "test" (ele é apagado)');
  const postgres = (await import('postgres')).default;
  sql = postgres(PG, { max: 1, onnotice: () => {} });
  await sql.unsafe('DROP SCHEMA IF EXISTS billing CASCADE');
  await sql.unsafe(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'));
  after(() => sql.end());
}

async function novoStore(): Promise<Store> {
  if (!sql) return memoryStore();
  await sql.unsafe('TRUNCATE billing.commissions, billing.payouts, billing.partner_trials, billing.referrals, billing.payments, billing.coupons, billing.partners, billing.subscriptions, billing.events, billing.overrides, billing.plans CASCADE');
  return postgresStore(sql);
}

const PLANOS: Plan[] = [
  { name: 'premium', title: 'Premium', price: { amount: 1990, interval: 'month' }, freeTrial: { days: 7 } },
  { name: 'teste', title: 'Teste', price: { amount: 0, interval: 'month' }, public: false },
];
const URLS = { successUrl: 'https://app.test/ok', cancelUrl: 'https://app.test/conta' };
const DIA = 86_400_000;
const T0 = new Date('2026-12-01T12:00:00Z');

async function montar() {
  let t = T0;
  const store = await novoStore();
  const provider = fakeProvider();
  const billing = createBilling({ provider, store, plans: PLANOS, trustedOrigins: ['https://app.test'], now: () => t, partners: { trialPlan: 'teste' }, authorizeReference: () => true });
  let n = 0;
  const enviar = (event: BillingEvent, id = `evt_${++n}`) => billing.handleWebhook({ rawBody: JSON.stringify({ id, event }), headers: {}, query: {} });
  const avancar = (dias: number) => (t = new Date(t.getTime() + dias * DIA));
  const agora = () => t;

  /** Checkout pago sem teste: ativação + primeira fatura (`inv_<ref>_1`). */
  async function assinar(ref: string, buyer = `dono_${ref}`, opts: { coupon?: string; teste?: boolean; sub?: string } = {}) {
    const { subscriptionId } = await billing.upgrade({ user: { id: buyer, email: `${buyer}@x.y` }, referenceId: ref, plan: 'premium', coupon: opts.coupon, ...URLS });
    const s = (await store.byId(subscriptionId))!;
    const sub = opts.sub ?? `sub_${ref}`;
    await enviar({ type: 'subscription.activated', providerSubscriptionId: sub, providerCheckoutId: s.providerCheckoutId, providerCustomerId: `cus_${ref}`, externalId: subscriptionId, at: t, trialEnd: opts.teste ? new Date(t.getTime() + 7 * DIA) : null });
    if (!opts.teste) await enviar({ type: 'payment.succeeded', providerSubscriptionId: sub, at: t, payment: { id: `inv_${sub}_1`.replace('sub_', ''), amount: s.amount! } });
    return { subscriptionId, sub, amount: s.amount! };
  }
  const renovar = (ref: string, k: number, amount = 1990) =>
    enviar({ type: 'subscription.renewed', providerSubscriptionId: `sub_${ref}`, at: t, payment: { id: `inv_${ref}_${k}`, amount } });

  return { billing, store, provider, enviar, avancar, agora, assinar, renovar };
}

const REV = { userId: 'rev_u', name: 'Fulana', code: 'fulana', commissionBps: 3000, maxCouponPercent: 20, trialQuota: 2 };

async function comRevendedora() {
  const m = await montar();
  const p = await m.billing.admin.savePartner(REV);
  return { ...m, partner: p };
}

// ── pagamentos ──────────────────────────────────────────────────────────────────────────────────────────

test('cada cobrança entra uma vez no histórico, mesmo com o gateway mandando de novo', async () => {
  const { billing, enviar, assinar, renovar, avancar } = await montar();
  await assinar('g1');
  // mesma fatura em outra entrega (id de evento diferente)
  await enviar({ type: 'payment.succeeded', providerSubscriptionId: 'sub_g1', at: T0, payment: { id: 'inv_g1_1', amount: 1990 } });
  avancar(31);
  await renovar('g1', 2);
  const h = await billing.admin.listPayments('g1');
  assert.deepEqual(h.map((p) => [p.kind, p.providerPaymentId, p.amount]), [['payment', 'inv_g1_1', 1990], ['payment', 'inv_g1_2', 1990]]);
});

test('pagamento que chega antes da ativação acha a assinatura pelo id do app', async () => {
  const { billing, store, enviar } = await montar();
  const { subscriptionId } = await billing.upgrade({ user: { id: 'u', email: 'u@x.y' }, referenceId: 'g1', plan: 'premium', ...URLS });
  await enviar({ type: 'payment.succeeded', providerSubscriptionId: 'sub_novo', externalId: subscriptionId, at: T0, payment: { id: 'inv_1', amount: 1990 } });
  const [p] = await billing.admin.listPayments('g1');
  assert.equal(p?.subscriptionId, subscriptionId);
  assert.equal((await store.byId(subscriptionId))!.status, 'incomplete', 'registrar o pagamento não ativa nada');
});

test('cobrança de valor zero (fatura do teste) não entra', async () => {
  const { billing, enviar, assinar } = await montar();
  await assinar('g1', 'u', { teste: true });
  await enviar({ type: 'payment.succeeded', providerSubscriptionId: 'sub_g1', at: T0, payment: { id: 'inv_0', amount: 0 } });
  assert.deepEqual(await billing.admin.listPayments('g1'), []);
});

test('estorno parcial fica no histórico e não corta o acesso; o total corta', async () => {
  const { billing, enviar, assinar } = await montar();
  await assinar('g1');
  await enviar({ type: 'payment.reversed', providerCheckoutId: null, providerSubscriptionId: 'sub_g1', at: T0, reason: 'refund', partial: true, providerPaymentId: 'inv_g1_1', amount: 500 });
  assert.equal((await billing.access('g1')).active, true);
  // o gateway manda o total estornado até agora: entra só a diferença
  await enviar({ type: 'payment.reversed', providerCheckoutId: null, providerSubscriptionId: 'sub_g1', at: T0, reason: 'refund', providerPaymentId: 'inv_g1_1', amount: 1990 });
  assert.equal((await billing.access('g1')).active, false);
  const h = await billing.admin.listPayments('g1');
  assert.deepEqual(h.map((p) => [p.kind, p.amount]), [['payment', 1990], ['reversal', 500], ['reversal', 1490]]);
});

// ── cadastro ────────────────────────────────────────────────────────────────────────────────────────────

test('cadastro valida código, comissão e desconto, e o código é único', async () => {
  const { billing } = await montar();
  const p = await billing.admin.savePartner(REV);
  assert.equal(p.code, 'FULANA');
  await assert.rejects(billing.admin.savePartner({ ...REV, userId: 'outra', code: 'Fulana' }), { code: 'partner_code_taken' });
  await assert.rejects(billing.admin.savePartner({ ...REV, userId: 'outra', code: 'a b' }), { code: 'invalid_partner_code' });
  await assert.rejects(billing.admin.savePartner({ ...REV, userId: 'outra', code: 'outra', commissionBps: 10001 }), { code: 'invalid_partner_commission' });
  await assert.rejects(billing.admin.savePartner({ ...REV, userId: 'outra', code: 'outra', maxCouponPercent: 100 }), { code: 'invalid_partner_coupon' });
  await assert.rejects(billing.admin.savePartner({ ...REV, code: 'outra' }), { code: 'partner_user_taken' });
  // editar a mesma mantém o id
  const e = await billing.admin.savePartner({ ...REV, id: p.id, commissionBps: 2500 });
  assert.equal(e.id, p.id);
  assert.equal((await billing.partners.me('rev_u'))?.commissionBps, 2500);
});

// ── vínculo ─────────────────────────────────────────────────────────────────────────────────────────────

test('o link vincula uma referência que nunca pagou, com quem aceitou e quando', async () => {
  const { billing, partner } = await comRevendedora();
  const r = await billing.referrals.attach({ code: 'fulana', referenceId: 'g1', userId: 'dono' });
  assert.equal(r.partnerId, partner.id);
  assert.equal(r.source, 'link');
  assert.equal(r.acceptedBy, 'dono');
  assert.equal(r.viewAccess, false);
  assert.deepEqual((await billing.referrals.get('g1'))?.partner, { id: partner.id, name: 'Fulana' });
});

test('não vincula: código que não existe, referência que já pagou, já vinculada, a própria revendedora, revendedora desligada', async () => {
  const { billing, assinar, partner } = await comRevendedora();
  await billing.admin.savePartner({ ...REV, userId: 'rev2', code: 'beltrana' });
  await assert.rejects(billing.referrals.attach({ code: 'nada', referenceId: 'g0', userId: 'dono' }), { code: 'partner_not_found' });

  await assinar('pagou');
  await assert.rejects(billing.referrals.attach({ code: 'fulana', referenceId: 'pagou', userId: 'dono' }), { code: 'reference_already_paid' });

  await billing.referrals.attach({ code: 'fulana', referenceId: 'g1', userId: 'dono' });
  await assert.rejects(billing.referrals.attach({ code: 'beltrana', referenceId: 'g1', userId: 'dono' }), { code: 'reference_already_referred' });

  await assert.rejects(billing.referrals.attach({ code: 'fulana', referenceId: 'g2', userId: 'rev_u' }), { code: 'self_referral' });

  await billing.admin.endPartner(partner.id, { endCommissions: false });
  await assert.rejects(billing.referrals.attach({ code: 'fulana', referenceId: 'g3', userId: 'dono' }), { code: 'partner_not_found' });
});

test('teste do gateway sem pagamento, teste do app e cortesia não contam como "já pagou"', async () => {
  const { billing, assinar, enviar, avancar } = await comRevendedora();
  await assinar('emteste', 'u', { teste: true });
  await billing.referrals.attach({ code: 'fulana', referenceId: 'emteste', userId: 'dono' });

  await assinar('cancelou', 'u', { teste: true });
  await enviar({ type: 'subscription.canceled', providerSubscriptionId: 'sub_cancelou', at: T0, exhausted: false });
  avancar(8);
  await billing.referrals.attach({ code: 'fulana', referenceId: 'cancelou', userId: 'dono' });

  await billing.grant({ referenceId: 'cortesia', plan: 'premium', kind: 'courtesy', until: null });
  await billing.referrals.attach({ code: 'fulana', referenceId: 'cortesia', userId: 'dono' });
});

test('vínculo desfeito pelo admin libera a referência para outra revendedora', async () => {
  const { billing } = await comRevendedora();
  const b = await billing.admin.savePartner({ ...REV, userId: 'rev2', code: 'beltrana' });
  await billing.referrals.attach({ code: 'fulana', referenceId: 'g1', userId: 'dono' });
  await billing.admin.detachReferral('g1');
  assert.equal(await billing.referrals.get('g1'), null);
  assert.deepEqual((await billing.partners.overview('rev_u', { since: T0 }))?.clients, [], 'some da área dela');
  const r = await billing.referrals.attach({ code: 'beltrana', referenceId: 'g1', userId: 'dono' });
  assert.equal(r.partnerId, b.id);
  assert.equal((await billing.admin.listReferrals({ referenceId: 'g1' })).length, 2, 'o desfeito fica no histórico');
});

test('ver a referência: só com o aceite do dono, revogável, e acaba com a revendedora desligada', async () => {
  const { billing, partner } = await comRevendedora();
  await billing.referrals.attach({ code: 'fulana', referenceId: 'g1', userId: 'dono', viewAccess: true });
  await billing.referrals.attach({ code: 'fulana', referenceId: 'g2', userId: 'dono' });
  assert.equal(await billing.referrals.canView('rev_u', 'g1'), true);
  assert.equal(await billing.referrals.canView('rev_u', 'g2'), false);
  assert.equal(await billing.referrals.canView('outra', 'g1'), false);
  await billing.referrals.setViewAccess('g1', false);
  assert.equal(await billing.referrals.canView('rev_u', 'g1'), false);
  await billing.referrals.setViewAccess('g1', true);
  await billing.admin.endPartner(partner.id, { endCommissions: false });
  assert.equal(await billing.referrals.canView('rev_u', 'g1'), false);
});

// ── comissão ────────────────────────────────────────────────────────────────────────────────────────────

test('comissão por pagamento com a taxa do momento; libera 30 dias depois', async () => {
  const { billing, assinar, renovar, avancar, partner } = await comRevendedora();
  await billing.referrals.attach({ code: 'fulana', referenceId: 'g1', userId: 'dono' });
  await assinar('g1');
  let b = await billing.admin.balance(partner.id);
  assert.deepEqual([b.available, b.pending, b.paid], [0, 597, 0]); // 30% de 19,90
  assert.equal(b.nextReleaseAt?.toISOString(), new Date(T0.getTime() + 30 * DIA).toISOString());

  // taxa nova vale só para o próximo pagamento
  await billing.admin.savePartner({ ...REV, id: partner.id, commissionBps: 1000 });
  avancar(30);
  await renovar('g1', 2);
  b = await billing.admin.balance(partner.id);
  assert.deepEqual([b.available, b.pending], [597, 199]);
});

test('pagamento de referência sem vínculo não gera comissão para ninguém', async () => {
  const { billing, assinar, partner } = await comRevendedora();
  await assinar('g1');
  assert.equal((await billing.admin.balance(partner.id)).pending, 0);
});

test('estorno desconta a comissão na hora, na taxa do pagamento estornado', async () => {
  const { billing, assinar, enviar, partner } = await comRevendedora();
  await billing.referrals.attach({ code: 'fulana', referenceId: 'g1', userId: 'dono' });
  await assinar('g1');
  await billing.admin.savePartner({ ...REV, id: partner.id, commissionBps: 5000 });
  await enviar({ type: 'payment.reversed', providerCheckoutId: null, providerSubscriptionId: 'sub_g1', at: T0, reason: 'refund', partial: true, providerPaymentId: 'inv_g1_1', amount: 1000 });
  const b = await billing.admin.balance(partner.id);
  assert.deepEqual([b.available, b.pending], [-300, 597]);
  await enviar({ type: 'payment.reversed', providerCheckoutId: null, providerSubscriptionId: 'sub_g1', at: T0, reason: 'refund', providerPaymentId: 'inv_g1_1', amount: 1990 });
  const c = await billing.admin.balance(partner.id);
  assert.equal(c.available + c.pending, 0, 'estorno total zera a comissão, sem sobra de arredondamento');
});

test('vários estornos de centavos seguidos do total não deixam resto de comissão', async () => {
  const { billing, assinar, enviar, partner } = await comRevendedora();
  await billing.referrals.attach({ code: 'fulana', referenceId: 'g1', userId: 'dono' });
  await assinar('g1');
  const estornar = (total: number, partial: boolean) =>
    enviar({ type: 'payment.reversed', providerCheckoutId: null, providerSubscriptionId: 'sub_g1', at: T0, reason: 'refund', partial, providerPaymentId: 'inv_g1_1', amount: total });
  for (const total of [1, 2, 3]) await estornar(total, true); // 30% de 1 centavo arredonda para 0
  await estornar(1990, false);
  const b = await billing.admin.balance(partner.id);
  assert.equal(b.available + b.pending, 0);
});

test('pagamento feito antes do vínculo (webhook atrasado) não gera comissão', async () => {
  const { billing, store, enviar, partner } = await comRevendedora();
  const { subscriptionId } = await billing.upgrade({ user: { id: 'u', email: 'u@x.y' }, referenceId: 'g1', plan: 'premium', ...URLS });
  await billing.referrals.attach({ code: 'fulana', referenceId: 'g1', userId: 'dono' });
  const s = (await store.byId(subscriptionId))!;
  const antes = new Date(T0.getTime() - 3_600_000);
  await enviar({ type: 'subscription.activated', providerSubscriptionId: 'sub_g1', providerCheckoutId: s.providerCheckoutId, providerCustomerId: 'cus', externalId: subscriptionId, at: antes, trialEnd: null });
  await enviar({ type: 'payment.succeeded', providerSubscriptionId: 'sub_g1', at: antes, payment: { id: 'inv_1', amount: 1990 } });
  assert.equal((await billing.admin.balance(partner.id)).pending, 0);
});

test('repasse junta o que está disponível; o pendente e o negativo que sobra ficam para o próximo', async () => {
  const { billing, assinar, renovar, enviar, avancar, agora, partner } = await comRevendedora();
  await billing.referrals.attach({ code: 'fulana', referenceId: 'g1', userId: 'dono' });
  await assinar('g1');
  await assert.rejects(billing.admin.createPayout(partner.id, { paidAt: agora(), note: null }), { code: 'nothing_to_pay' });
  avancar(30);
  await renovar('g1', 2);
  const pg = await billing.admin.createPayout(partner.id, { paidAt: agora(), note: 'Pix 01/01' });
  assert.equal(pg.amount, 597);
  let b = await billing.admin.balance(partner.id);
  assert.deepEqual([b.available, b.pending, b.paid], [0, 597, 597]);
  await assert.rejects(billing.admin.createPayout(partner.id, { paidAt: agora(), note: null }), { code: 'nothing_to_pay' });

  // estorno do primeiro pagamento (já repassado): fica negativo até o próximo
  await enviar({ type: 'payment.reversed', providerCheckoutId: null, providerSubscriptionId: 'sub_g1', at: agora(), reason: 'refund', partial: true, providerPaymentId: 'inv_g1_1', amount: 1990 });
  b = await billing.admin.balance(partner.id);
  assert.equal(b.available, -597);
  avancar(30);
  await assert.rejects(billing.admin.createPayout(partner.id, { paidAt: agora(), note: null }), { code: 'nothing_to_pay' }, '597 - 597 = 0');
  assert.deepEqual((await billing.admin.listPayouts(partner.id)).map((x) => x.amount), [597]);
});

test('desligar com "encerrar comissões" para a comissão dos pagamentos seguintes; sem isso, continua', async () => {
  const { billing, assinar, renovar, avancar } = await montar();
  const a = await billing.admin.savePartner(REV);
  const b = await billing.admin.savePartner({ ...REV, userId: 'rev2', code: 'beltrana' });
  await billing.referrals.attach({ code: 'fulana', referenceId: 'g1', userId: 'dono' });
  await billing.referrals.attach({ code: 'beltrana', referenceId: 'g2', userId: 'dono' });
  await assinar('g1');
  await assinar('g2');
  await billing.admin.endPartner(a.id, { endCommissions: true });
  await billing.admin.endPartner(b.id, { endCommissions: false });
  avancar(31);
  await renovar('g1', 2);
  await renovar('g2', 2);
  const ba = await billing.admin.balance(a.id);
  const bb = await billing.admin.balance(b.id);
  assert.equal(ba.available + ba.pending, 597, 'só o pagamento de antes');
  assert.equal(bb.available + bb.pending, 1194);
  assert.equal(await billing.partners.me('rev_u'), null, 'desligada não tem área');
});

test('vínculo desfeito não gera comissão nos pagamentos seguintes', async () => {
  const { billing, assinar, renovar, avancar, partner } = await comRevendedora();
  await billing.referrals.attach({ code: 'fulana', referenceId: 'g1', userId: 'dono' });
  await assinar('g1');
  await billing.admin.detachReferral('g1');
  avancar(31);
  await renovar('g1', 2);
  const b = await billing.admin.balance(partner.id);
  assert.equal(b.available + b.pending, 597);
});

// ── área da revendedora ─────────────────────────────────────────────────────────────────────────────────

test('a área mostra clientes, situação, pagamentos com comissão e estatísticas, sem dizer quem pagou', async () => {
  const { billing, assinar, avancar, agora } = await comRevendedora();
  await billing.referrals.attach({ code: 'fulana', referenceId: 'pago', userId: 'dono' });
  await billing.referrals.attach({ code: 'fulana', referenceId: 'emteste', userId: 'dono' });
  await billing.referrals.attach({ code: 'fulana', referenceId: 'nada', userId: 'dono' });
  await assinar('pago', 'comprador_secreto');
  await assinar('emteste', 'comprador_secreto', { teste: true });
  avancar(1);

  const v = await billing.partners.overview('rev_u', { since: T0 });
  assert.ok(v);
  const porRef = Object.fromEntries(v.clients.map((c) => [c.referenceId, c.status]));
  assert.deepEqual(porRef, { pago: 'active', emteste: 'trialing', nada: 'none' });
  assert.deepEqual(v.payments.map((p) => [p.referenceId, p.amount, p.commission]), [['pago', 1990, 597]]);
  assert.deepEqual(v.stats, { clients: 3, active: 1, trialing: 1, newSince: 3, revenueSince: 1990, commissionSince: 597 });
  assert.equal(v.balance.pending, 597);
  assert.doesNotMatch(JSON.stringify(v), /comprador_secreto|cus_/);
  assert.equal(await billing.partners.overview('ninguem', { since: agora() }), null);
});

// ── cupom da revendedora ────────────────────────────────────────────────────────────────────────────────

test('a revendedora cria cupom em porcentagem até o teto dela', async () => {
  const { billing, partner } = await comRevendedora();
  const c = await billing.partners.saveCoupon('rev_u', { code: 'fulana10', value: 10 });
  assert.equal(c.partnerId, partner.id);
  assert.equal(c.kind, 'percent');
  await assert.rejects(billing.partners.saveCoupon('rev_u', { code: 'fulana50', value: 50 }), { code: 'coupon_above_partner_limit' });
  // não edita cupom que não é dela
  await billing.admin.saveCoupon({ code: 'GERAL', kind: 'percent', value: 5, plans: null, maxRedemptions: null, startsAt: null, expiresAt: null, active: true, notes: null });
  await assert.rejects(billing.partners.saveCoupon('rev_u', { code: 'geral', value: 10 }), { code: 'coupon_not_yours' });
  assert.deepEqual((await billing.partners.coupons('rev_u')).map((x) => [x.code, x.uses]), [['FULANA10', 0]]);
});

test('pagar com o cupom dela vincula a referência livre e gera comissão sobre o valor com desconto', async () => {
  const { billing, assinar, partner } = await comRevendedora();
  await billing.partners.saveCoupon('rev_u', { code: 'fulana10', value: 10 });
  const { amount } = await assinar('g1', 'dono', { coupon: 'fulana10' });
  assert.equal(amount, 1791);
  const r = await billing.referrals.get('g1');
  assert.equal(r?.referral.source, 'coupon');
  assert.equal(r?.referral.acceptedBy, 'dono');
  assert.equal((await billing.admin.balance(partner.id)).pending, 537);
});

test('cupom dela não toma referência de outra revendedora nem é usado por ela mesma; desligada, o cupom para', async () => {
  const { billing, assinar, enviar, partner } = await comRevendedora();
  const b = await billing.admin.savePartner({ ...REV, userId: 'rev2', code: 'beltrana' });
  await billing.partners.saveCoupon('rev_u', { code: 'fulana10', value: 10 });
  await billing.referrals.attach({ code: 'beltrana', referenceId: 'g1', userId: 'dono' });
  await assinar('g1', 'dono', { coupon: 'fulana10' });
  assert.equal((await billing.referrals.get('g1'))?.referral.partnerId, b.id);

  // quem já pagou antes não vira cliente dela por usar o cupom agora
  const { sub } = await assinar('antigo', 'dono');
  await enviar({ type: 'subscription.canceled', providerSubscriptionId: sub, at: T0, exhausted: true });
  await assinar('antigo', 'dono', { coupon: 'fulana10', sub: 'sub_antigo2' });
  assert.equal(await billing.referrals.get('antigo'), null);

  await assert.rejects(billing.upgrade({ user: { id: 'rev_u', email: 'r@x.y' }, referenceId: 'g2', plan: 'premium', coupon: 'fulana10', ...URLS }), { code: 'self_referral' });
  await billing.admin.endPartner(partner.id, { endCommissions: false });
  await assert.rejects(billing.upgrade({ user: { id: 'u', email: 'u@x.y' }, referenceId: 'g3', plan: 'premium', coupon: 'fulana10', ...URLS }), { code: 'coupon_not_found' });
});

// ── teste dado pela revendedora ─────────────────────────────────────────────────────────────────────────

test('teste de 24 h: só em cliente dela, uma vez por referência, dentro da cota de 30 dias', async () => {
  const { billing, avancar } = await comRevendedora();
  for (const g of ['g1', 'g2', 'g3']) await billing.referrals.attach({ code: 'fulana', referenceId: g, userId: 'dono' });
  await assert.rejects(billing.partners.grantTrial('rev_u', 'outro'), { code: 'not_your_client' });

  const t1 = await billing.partners.grantTrial('rev_u', 'g1');
  assert.equal(t1.provider, 'trial');
  assert.equal(t1.periodEnd!.getTime() - t1.periodStart!.getTime(), DIA);
  assert.equal((await billing.access('g1')).active, true);
  await assert.rejects(billing.partners.grantTrial('rev_u', 'g1'), { code: 'reference_has_access' });
  avancar(2);
  await assert.rejects(billing.partners.grantTrial('rev_u', 'g1'), { code: 'partner_trial_used' });

  await billing.partners.grantTrial('rev_u', 'g2');
  await assert.rejects(billing.partners.grantTrial('rev_u', 'g3'), { code: 'partner_trial_quota' });
  assert.equal((await billing.partners.overview('rev_u', { since: T0 }))?.trialsLeft, 0);
  avancar(29);
  await billing.partners.grantTrial('rev_u', 'g3');
});

test('teste dela não gasta o teste do gateway', async () => {
  const { billing, avancar, provider } = await comRevendedora();
  await billing.referrals.attach({ code: 'fulana', referenceId: 'g1', userId: 'dono' });
  await billing.partners.grantTrial('rev_u', 'g1');
  avancar(2);
  const precos: string[] = [];
  const ensure = provider.ensurePrice;
  provider.ensurePrice = async (...a) => { const r = await ensure(...a); precos.push(r); return r; };
  await billing.upgrade({ user: { id: 'u', email: 'u@x.y' }, referenceId: 'g1', plan: 'premium', ...URLS });
  assert.match(precos[0]!, /_trial7_/);
});

test('revendedora desligada entre o checkout e o pagamento: o cupom dela não vincula mais', async () => {
  const { billing, store, enviar, partner } = await comRevendedora();
  await billing.partners.saveCoupon('rev_u', { code: 'fulana10', value: 10 });
  const { subscriptionId } = await billing.upgrade({ user: { id: 'u', email: 'u@x.y' }, referenceId: 'g1', plan: 'premium', coupon: 'fulana10', ...URLS });
  await billing.admin.endPartner(partner.id, { endCommissions: false });
  const s = (await store.byId(subscriptionId))!;
  await enviar({ type: 'subscription.activated', providerSubscriptionId: 'sub_g1', providerCheckoutId: s.providerCheckoutId, providerCustomerId: 'cus', externalId: subscriptionId, at: T0, trialEnd: null });
  await enviar({ type: 'payment.succeeded', providerSubscriptionId: 'sub_g1', at: T0, payment: { id: 'inv_1', amount: 1791 } });
  assert.equal(await billing.referrals.get('g1'), null);
});
