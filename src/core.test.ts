import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBilling, addInterval, hasAccess } from './core.ts';
import { fakeProvider, memoryStore } from './memory.ts';
import type { BillingEvent, Plan } from './types.ts';

const PLANOS: Plan[] = [{ name: 'mensal', title: 'Mensal', price: { amount: 2990, interval: 'month' }, limits: { simulados: 99 }, freeTrial: { days: 7 } }];
const user = { id: 'u1', email: 'a@b.c' };
const URLS = { successUrl: 'https://app.test/ok', cancelUrl: 'https://app.test/conta' };

function montar(agora = new Date('2026-01-31T12:00:00Z')) {
  let t = agora;
  const store = memoryStore();
  const provider = fakeProvider();
  const billing = createBilling({ provider, store, plans: PLANOS, trustedOrigins: ['https://app.test'], now: () => t });
  let n = 0;
  const enviar = (event: BillingEvent, id = `evt_${++n}`) => billing.handleWebhook({ rawBody: JSON.stringify({ id, event }), headers: {}, query: {} });
  return { billing, store, provider, enviar, avancar: (d: Date) => (t = d) };
}

test('addInterval não pula mês curto', () => {
  assert.equal(addInterval(new Date('2026-01-31T12:00:00Z'), 'month').toISOString(), '2026-02-28T12:00:00.000Z');
  assert.equal(addInterval(new Date('2028-01-31T12:00:00Z'), 'month').toISOString(), '2028-02-29T12:00:00.000Z');
  assert.equal(addInterval(new Date('2026-03-10T00:00:00Z'), 'year').toISOString(), '2027-03-10T00:00:00.000Z');
});

test('ciclo completo: checkout, ativação, renovação, cancelamento com acesso até o fim', async () => {
  const { billing, store, provider, enviar, avancar } = montar();
  const { subscriptionId, url } = await billing.upgrade({ user, plan: 'mensal', ...URLS });
  assert.match(url, /^https:\/\/app\.test\/ok#fake-/);
  assert.equal((await billing.access('u1')).active, false, 'checkout aberto não dá acesso');

  const s0 = await store.byId(subscriptionId);
  await enviar({ type: 'subscription.activated', providerSubscriptionId: 'sub_1', providerCheckoutId: s0!.providerCheckoutId, providerCustomerId: 'cus_u1', externalId: subscriptionId, at: new Date('2026-01-31T12:00:00Z'), trialEnd: null });
  let a = await billing.access('u1');
  assert.equal(a.active, true);
  assert.deepEqual(a.limits, { simulados: 99 });
  assert.equal(a.subscription!.periodEnd!.toISOString(), '2026-02-28T12:00:00.000Z');

  // renovação: conta a partir do fim do período, não da data do pagamento
  await enviar({ type: 'subscription.renewed', providerSubscriptionId: 'sub_1', at: new Date('2026-02-28T11:00:00Z') });
  a = await billing.access('u1');
  assert.equal(a.subscription!.periodEnd!.toISOString(), '2026-03-28T12:00:00.000Z');

  await assert.rejects(billing.upgrade({ user, plan: 'mensal', ...URLS }), { code: 'already_subscribed' });

  avancar(new Date('2026-03-01T00:00:00Z'));
  await billing.cancel({ user });
  assert.ok(provider.calls.includes('cancel:sub_1'), 'para de cobrar no gateway');
  assert.equal((await billing.access('u1')).active, true, 'acesso continua até o fim do pago');
  // o gateway confirma o cancelamento: continua valendo até o fim
  await enviar({ type: 'subscription.canceled', providerSubscriptionId: 'sub_1', at: new Date('2026-03-01T00:00:01Z'), exhausted: false });
  assert.equal((await billing.access('u1')).active, true);
  avancar(new Date('2026-03-28T12:00:01Z'));
  assert.equal((await billing.access('u1')).active, false);
});

test('renovação com o fim do período dito pelo gateway usa a data dele (teste encerrado antes da hora)', async () => {
  const { billing, store, enviar } = montar();
  const { subscriptionId } = await billing.upgrade({ user, plan: 'mensal', ...URLS });
  const s0 = await store.byId(subscriptionId);
  await enviar({ type: 'subscription.activated', providerSubscriptionId: 'sub_t', providerCheckoutId: s0!.providerCheckoutId, providerCustomerId: 'cus_u1', externalId: subscriptionId, at: new Date('2026-01-31T12:00:00Z'), trialEnd: new Date('2026-02-07T12:00:00Z') });
  assert.equal((await billing.access('u1')).subscription!.status, 'trialing');
  await enviar({ type: 'subscription.renewed', providerSubscriptionId: 'sub_t', at: new Date('2026-02-01T09:00:00Z'), periodEnd: new Date('2026-03-01T09:00:00Z') });
  const s = (await billing.access('u1')).subscription!;
  assert.equal(s.status, 'active');
  assert.equal(s.periodEnd!.toISOString(), '2026-03-01T09:00:00.000Z');
});

test('webhook repetido é no-op', async () => {
  const { billing, store, enviar } = montar();
  const { subscriptionId } = await billing.upgrade({ user, plan: 'mensal', ...URLS });
  const ev: BillingEvent = { type: 'subscription.activated', providerSubscriptionId: 'sub_1', providerCheckoutId: null, providerCustomerId: null, externalId: subscriptionId, at: new Date('2026-01-31T12:00:00Z'), trialEnd: null };
  assert.equal((await enviar(ev, 'evt_x')).duplicate, false);
  await enviar({ type: 'subscription.renewed', providerSubscriptionId: 'sub_1', at: new Date('2026-02-28T12:00:00Z') }, 'evt_r');
  const depois = (await store.byId(subscriptionId))!.periodEnd!.getTime();
  assert.equal((await enviar({ type: 'subscription.renewed', providerSubscriptionId: 'sub_1', at: new Date('2026-02-28T12:00:00Z') }, 'evt_r')).duplicate, true);
  assert.equal((await store.byId(subscriptionId))!.periodEnd!.getTime(), depois, 'retentativa não empurra o período de novo');
});

test('teste grátis só uma vez por pessoa', async () => {
  const { billing, store, enviar, avancar } = montar();
  const r1 = await billing.upgrade({ user, plan: 'mensal', ...URLS });
  await enviar({ type: 'subscription.activated', providerSubscriptionId: 'sub_t', providerCheckoutId: null, providerCustomerId: null, externalId: r1.subscriptionId, at: new Date('2026-01-31T12:00:00Z'), trialEnd: new Date('2026-02-07T12:00:00Z') });
  const a = await billing.access('u1');
  assert.equal(a.subscription!.status, 'trialing');
  assert.equal(a.subscription!.periodEnd!.toISOString(), '2026-02-07T12:00:00.000Z');
  await enviar({ type: 'subscription.canceled', providerSubscriptionId: 'sub_t', at: new Date('2026-02-01T12:00:00Z'), exhausted: false });
  avancar(new Date('2026-02-08T00:00:00Z'));
  assert.equal((await billing.access('u1')).active, false);
  const precos: string[] = [];
  const original = billing.provider.ensurePrice;
  billing.provider.ensurePrice = async (...args) => { const id = await original(...args); precos.push(id); return id; };
  await billing.upgrade({ user, plan: 'mensal', ...URLS });
  assert.deepEqual(precos, ['price_mensal_month_2990'], 'segunda vez vai para o preço sem teste');
});

test('teste dado pelo admin (grant) não gasta o teste grátis do gateway', async () => {
  const { billing } = montar();
  await billing.grant({ referenceId: 'u1', plan: 'mensal', kind: 'trial', until: new Date('2026-02-07T12:00:00Z') });
  const precos: string[] = [];
  const original = billing.provider.ensurePrice;
  billing.provider.ensurePrice = async (...args) => { const id = await original(...args); precos.push(id); return id; };
  await billing.upgrade({ user, plan: 'mensal', ...URLS });
  assert.deepEqual(precos, ['price_mensal_month_trial7_2990'], 'o checkout ainda leva os 7 dias');
});

test('falha de cobrança mantém acesso; esgotar retentativas corta na hora', async () => {
  const { billing, enviar } = montar();
  const { subscriptionId } = await billing.upgrade({ user, plan: 'mensal', ...URLS });
  await enviar({ type: 'subscription.activated', providerSubscriptionId: 'sub_1', providerCheckoutId: null, providerCustomerId: null, externalId: subscriptionId, at: new Date('2026-01-01T12:00:00Z'), trialEnd: null });
  await enviar({ type: 'subscription.payment_failed', providerSubscriptionId: 'sub_1', attempt: 1 });
  let a = await billing.access('u1');
  assert.equal(a.active, true);
  assert.equal(a.subscription!.status, 'past_due');
  await enviar({ type: 'subscription.canceled', providerSubscriptionId: 'sub_1', at: new Date('2026-01-31T11:00:00Z'), exhausted: true });
  a = await billing.access('u1');
  assert.equal(a.active, false);
});

test('estorno corta o acesso e cancela no gateway', async () => {
  const { billing, store, provider, enviar } = montar();
  const { subscriptionId } = await billing.upgrade({ user, plan: 'mensal', ...URLS });
  const chk = (await store.byId(subscriptionId))!.providerCheckoutId!;
  await enviar({ type: 'subscription.activated', providerSubscriptionId: 'sub_1', providerCheckoutId: chk, providerCustomerId: null, externalId: null, at: new Date('2026-01-31T12:00:00Z'), trialEnd: null });
  assert.equal((await billing.access('u1')).active, true);
  await enviar({ type: 'payment.reversed', providerCheckoutId: chk, at: new Date('2026-01-31T12:00:00Z'), reason: 'refund' });
  assert.equal((await billing.access('u1')).active, false);
  assert.ok(provider.calls.includes('cancel:sub_1'));
});

test('segurança: URL de volta de outra origem e referência alheia', async () => {
  const { billing } = montar();
  await assert.rejects(billing.upgrade({ user, plan: 'mensal', successUrl: 'https://evil.test/x', cancelUrl: URLS.cancelUrl }), { code: 'untrusted_success_url' });
  await assert.rejects(billing.upgrade({ user, referenceId: 'org_9', plan: 'mensal', ...URLS }), { code: 'unauthorized_reference' });
  await assert.rejects(billing.upgrade({ user, plan: 'nao-existe', ...URLS }), { code: 'plan_not_found' });
});

test('conta apagada: cancelAll para tudo no gateway', async () => {
  const { billing, provider, enviar } = montar();
  const { subscriptionId } = await billing.upgrade({ user, plan: 'mensal', ...URLS });
  await enviar({ type: 'subscription.activated', providerSubscriptionId: 'sub_1', providerCheckoutId: null, providerCustomerId: null, externalId: subscriptionId, at: new Date('2026-01-31T12:00:00Z'), trialEnd: null });
  assert.deepEqual(await billing.cancelAll('u1'), { failed: [] });
  assert.ok(provider.calls.includes('cancel:sub_1'));
  assert.equal((await billing.access('u1')).active, false);
});

test('hasAccess: incompleta nunca dá acesso', () => {
  const base = { id: 'x', referenceId: 'u', plan: 'mensal', annual: false, provider: 'fake', providerCustomerId: null, providerSubscriptionId: null, providerCheckoutId: null, periodStart: null, periodEnd: new Date('2099-01-01'), cancelAtPeriodEnd: false, canceledAt: null, endedAt: null, trialStart: null, trialEnd: null, amount: null, interval: null, coupon: null, buyerId: null, createdAt: new Date(), updatedAt: new Date() };
  assert.equal(hasAccess({ ...base, status: 'incomplete' }, new Date()), false);
  assert.equal(hasAccess({ ...base, status: 'canceled' }, new Date()), true);
});

test('a assinatura é de quem pagou: outro admin do mesmo servidor não abre o portal nem cancela, e não herda o cliente', async () => {
  const store = memoryStore();
  const customers: string[] = [];
  const provider = { ...fakeProvider(), ensureCustomer: async (c: { referenceId: string; email: string }) => (customers.push(c.email), `cus_${customers.length}`) };
  const t = new Date('2026-01-31T12:00:00Z');
  const billing = createBilling({ provider, store, plans: PLANOS, trustedOrigins: ['https://app.test'], now: () => t, authorizeReference: () => true });
  const dono = { id: 'dono', email: 'dono@x.y' };
  const mod = { id: 'mod', email: 'mod@x.y' };
  const { subscriptionId } = await billing.upgrade({ user: dono, referenceId: 'g1', plan: 'mensal', ...URLS });
  const s0 = await store.byId(subscriptionId);
  assert.equal(s0!.buyerId, 'dono');
  await billing.handleWebhook({ rawBody: JSON.stringify({ id: 'e1', event: { type: 'subscription.activated', providerSubscriptionId: 'sub_1', providerCheckoutId: s0!.providerCheckoutId, providerCustomerId: s0!.providerCustomerId, externalId: subscriptionId, at: t, trialEnd: null } }), headers: {}, query: {} });

  await assert.rejects(billing.portal({ user: mod, referenceId: 'g1', returnUrl: 'https://app.test/x' }), { code: 'not_the_buyer', status: 403 });
  await assert.rejects(billing.cancel({ user: mod, referenceId: 'g1' }), { code: 'not_the_buyer', status: 403 });
  assert.equal((await billing.portal({ user: dono, referenceId: 'g1', returnUrl: 'https://app.test/x' })).url, 'https://fake.portal/');

  // depois que a do dono acaba, outro admin assina com cliente próprio (não vê o cartão nem o e-mail do dono)
  await billing.admin.endSubscription(subscriptionId);
  await billing.upgrade({ user: mod, referenceId: 'g1', plan: 'mensal', ...URLS });
  assert.deepEqual(customers, ['dono@x.y', 'mod@x.y']);
});

test('cancelamento agendado pelo portal do gateway aparece; desfazer volta a renovar', async () => {
  const { billing, store, enviar } = montar();
  const { subscriptionId } = await billing.upgrade({ user, plan: 'mensal', ...URLS });
  const s0 = await store.byId(subscriptionId);
  await enviar({ type: 'subscription.activated', providerSubscriptionId: 'sub_p', providerCheckoutId: s0!.providerCheckoutId, providerCustomerId: 'cus_u1', externalId: subscriptionId, at: new Date('2026-01-31T12:00:00Z'), trialEnd: null });
  await enviar({ type: 'subscription.cancel_scheduled', providerSubscriptionId: 'sub_p', cancelAtPeriodEnd: true, at: new Date('2026-02-02T00:00:00Z') } as never);
  let s = (await billing.access('u1')).subscription!;
  assert.equal(s.cancelAtPeriodEnd, true);
  assert.equal(s.endedAt!.toISOString(), s.periodEnd!.toISOString());
  assert.equal((await billing.access('u1')).active, true, 'pagou, usa até o fim');
  await enviar({ type: 'subscription.cancel_scheduled', providerSubscriptionId: 'sub_p', cancelAtPeriodEnd: false, at: new Date('2026-02-03T00:00:00Z') } as never);
  s = (await billing.access('u1')).subscription!;
  assert.equal(s.cancelAtPeriodEnd, false);
  assert.equal(s.endedAt, null);
});

// --- checkout antigo continua pagável no gateway (auditoria de 17/12/2026) ---

const ativada = (sub: string, externalId: string, trialEnd: Date | null = null, at = new Date('2026-01-31T12:00:00Z')): BillingEvent =>
  ({ type: 'subscription.activated', providerSubscriptionId: sub, providerCheckoutId: null, providerCustomerId: null, externalId, at, trialEnd });

test('abrir outro checkout expira o anterior no gateway', async () => {
  const { billing, store, provider } = montar();
  const r1 = await billing.upgrade({ user, plan: 'mensal', ...URLS });
  const chk1 = (await store.byId(r1.subscriptionId))!.providerCheckoutId;
  await billing.upgrade({ user, plan: 'mensal', ...URLS });
  assert.ok(provider.calls.includes(`expire:${chk1}`), 'o link antigo deixa de ser pagável');
  assert.equal((await store.byId(r1.subscriptionId))!.status, 'incomplete_expired');
});

test('gateway que falha ao expirar o checkout antigo não trava o novo', async () => {
  const { billing, provider } = montar();
  provider.expireCheckout = async () => { throw new Error('sessão já concluída'); };
  await billing.upgrade({ user, plan: 'mensal', ...URLS });
  const r2 = await billing.upgrade({ user, plan: 'mensal', ...URLS });
  assert.match(r2.url, /^https:\/\/app\.test\/ok#fake-/);
});

test('pagar o checkout antigo com outra assinatura em vigor não ativa nem cobra em dobro', async () => {
  const { billing, store, provider, enviar } = montar();
  const antigo = await billing.upgrade({ user, plan: 'mensal', ...URLS });
  const novo = await billing.upgrade({ user, plan: 'mensal', ...URLS });
  await enviar(ativada('sub_novo', novo.subscriptionId));
  provider.calls.length = 0;

  const r = await enviar(ativada('sub_antigo', antigo.subscriptionId));
  assert.equal(r.subscriptionId, null);
  assert.deepEqual(provider.calls, ['cancel:sub_antigo'], 'a segunda para de cobrar na hora');
  assert.equal((await store.byId(antigo.subscriptionId))!.status, 'incomplete_expired');
  const vivas = (await store.list('u1')).filter((s) => hasAccess(s, new Date('2026-01-31T12:00:00Z')));
  assert.deepEqual(vivas.map((s) => s.providerSubscriptionId), ['sub_novo']);
});

test('vários checkouts com teste, todos pagos: o teste não soma', async () => {
  const { billing, provider, enviar } = montar();
  const fimDoTeste = new Date('2026-02-07T12:00:00Z');
  const a = await billing.upgrade({ user, plan: 'mensal', ...URLS });
  const b = await billing.upgrade({ user, plan: 'mensal', ...URLS });
  const c = await billing.upgrade({ user, plan: 'mensal', ...URLS });
  await enviar(ativada('sub_a', a.subscriptionId, fimDoTeste));
  await enviar(ativada('sub_b', b.subscriptionId, fimDoTeste));
  await enviar(ativada('sub_c', c.subscriptionId, fimDoTeste));
  const s = (await billing.access('u1')).subscription!;
  assert.equal(s.providerSubscriptionId, 'sub_c');
  assert.equal(s.periodEnd!.toISOString(), fimDoTeste.toISOString(), '7 dias, não 14 nem 21');
  assert.ok(provider.calls.includes('cancel:sub_a') && provider.calls.includes('cancel:sub_b'), 'as outras param no gateway');
});

test('checkout antigo pago sem nenhuma outra em vigor vale: a pessoa pagou', async () => {
  const { billing, provider, enviar } = montar();
  const antigo = await billing.upgrade({ user, plan: 'mensal', ...URLS });
  await billing.upgrade({ user, plan: 'mensal', ...URLS }); // aberto e abandonado
  await enviar(ativada('sub_antigo', antigo.subscriptionId));
  const a = await billing.access('u1');
  assert.equal(a.active, true);
  assert.equal(a.subscription!.providerSubscriptionId, 'sub_antigo');
  assert.ok(!provider.calls.includes('cancel:sub_antigo'));
});

test('assinatura encerrada pelo admin antes do pagamento não reabre', async () => {
  const { billing, provider, enviar } = montar();
  const r = await billing.upgrade({ user, plan: 'mensal', ...URLS });
  await billing.admin.endSubscription(r.subscriptionId);
  await enviar(ativada('sub_1', r.subscriptionId));
  assert.equal((await billing.access('u1')).active, false);
  assert.ok(provider.calls.includes('cancel:sub_1'));
});

test('ativação repetida da mesma assinatura (dois eventos do gateway) não derruba nem cancela', async () => {
  const { billing, provider, enviar } = montar();
  const r = await billing.upgrade({ user, plan: 'mensal', ...URLS });
  await enviar(ativada('sub_1', r.subscriptionId));
  await enviar(ativada('sub_1', r.subscriptionId));
  assert.equal((await billing.access('u1')).active, true);
  assert.ok(!provider.calls.includes('cancel:sub_1'));
});

test('cancelada pela pessoa e ainda no período pago: ativação atrasada da mesma assinatura não cancela no gateway', async () => {
  const { billing, provider, enviar } = montar();
  const r = await billing.upgrade({ user, plan: 'mensal', ...URLS });
  await enviar(ativada('sub_1', r.subscriptionId));
  await enviar({ type: 'subscription.canceled', providerSubscriptionId: 'sub_1', at: new Date('2026-02-01T00:00:00Z'), exhausted: false });
  provider.calls.length = 0;
  await enviar(ativada('sub_1', r.subscriptionId));
  assert.deepEqual(provider.calls, []);
  assert.equal((await billing.access('u1')).subscription!.status, 'canceled');
});

test('assinatura não paga que o gateway mantém aberta (unpaid, pausada): corta o acesso e cancela no gateway', async () => {
  const { billing, provider, enviar, avancar } = montar();
  const r = await billing.upgrade({ user, plan: 'mensal', ...URLS });
  await enviar(ativada('sub_1', r.subscriptionId));
  await enviar({ type: 'subscription.payment_failed', providerSubscriptionId: 'sub_1', attempt: 4 });
  avancar(new Date('2026-02-20T00:00:01Z'));
  assert.equal((await billing.access('u1')).active, true, 'vencida, mas o gateway ainda tenta cobrar');
  provider.calls.length = 0;
  await enviar({ type: 'subscription.canceled', providerSubscriptionId: 'sub_1', at: new Date('2026-02-20T00:00:00Z'), exhausted: true, stillOpen: true });
  assert.equal((await billing.access('u1')).active, false);
  assert.deepEqual(provider.calls, ['cancel:sub_1'], 'não fica para cobrar depois de cortado');
});

test('quem pagou abre o portal mesmo depois de perder o acesso à referência; um estranho não', async () => {
  const store = memoryStore();
  let acesso = true;
  const t = new Date('2026-01-31T12:00:00Z');
  const billing = createBilling({ provider: fakeProvider(), store, plans: PLANOS, trustedOrigins: ['https://app.test'], now: () => t, authorizeReference: () => acesso });
  const dono = { id: 'dono', email: 'dono@x.y' };
  const { subscriptionId } = await billing.upgrade({ user: dono, referenceId: 'g1', plan: 'mensal', ...URLS });
  await billing.handleWebhook({ rawBody: JSON.stringify({ id: 'e1', event: ativada('sub_1', subscriptionId) }), headers: {}, query: {} });

  acesso = false; // rebaixado, saiu do servidor
  assert.equal((await billing.portal({ user: dono, referenceId: 'g1', returnUrl: 'https://app.test/x' })).url, 'https://fake.portal/');
  await assert.rejects(billing.portal({ user: { id: 'estranho', email: 'e@x.y' }, referenceId: 'g1', returnUrl: 'https://app.test/x' }), { code: 'unauthorized_reference', status: 403 });
  // sem acesso, só o que é dele: não assina de novo nem lista
  await assert.rejects(billing.upgrade({ user: dono, referenceId: 'g1', plan: 'mensal', ...URLS }), { code: 'unauthorized_reference' });
  await assert.rejects(billing.list({ user: dono, referenceId: 'g1' }), { code: 'unauthorized_reference' });
});

test('preço anual abaixo do mínimo não vende', async () => {
  const store = memoryStore();
  const billing = createBilling({
    provider: fakeProvider(), store, trustedOrigins: ['https://app.test'],
    plans: [{ name: 'p', title: 'P', price: { amount: 1990, interval: 'month' }, annual: { amount: 0, interval: 'year' } }],
  });
  await assert.rejects(billing.upgrade({ user, plan: 'p', annual: true, ...URLS }), { code: 'plan_not_for_sale' });
  await billing.upgrade({ user, plan: 'p', ...URLS }); // o mensal continua à venda
});
