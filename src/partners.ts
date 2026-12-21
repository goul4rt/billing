import { randomUUID } from 'node:crypto';
import {
  BillingError,
  type Commission,
  type Coupon,
  type Partner,
  type PartnerStore,
  type Payment,
  type PaymentInfo,
  type Referral,
  type Store,
  type Subscription,
} from './types.ts';

// Revendedoras: vínculo de referências, pagamentos, comissão e repasse. O pacote garante as regras; quem manda
// na referência (no Delfus, Gerenciar Servidor) e o que "ver a referência" mostra são do app.

export type PartnerOptions = {
  /** Dias entre o pagamento e a comissão entrar num repasse (prazo de estorno). Padrão: 30. */
  holdDays?: number;
  /** Plano da concessão `trial` que a revendedora dá. Sem ele, ela não dá teste. */
  trialPlan?: string;
  /** Duração do teste dado pela revendedora. Padrão: 24. */
  trialHours?: number;
};

export type PartnerInput = { id?: string; userId: string; name: string; code: string; commissionBps: number; maxCouponPercent: number; trialQuota: number };

export type ClientStatus = 'active' | 'trialing' | 'past_due' | 'canceled' | 'expired' | 'none';

const CODE = /^[A-Z0-9_-]{3,32}$/;
const DIA = 86_400_000;
export const normalizePartnerCode = (code: string) => code.trim().toUpperCase();

/** A parte da revendedora que pode aparecer para ela mesma e para o app. */
const publica = (p: Partner) => ({ id: p.id, userId: p.userId, name: p.name, code: p.code, commissionBps: p.commissionBps, maxCouponPercent: p.maxCouponPercent, trialQuota: p.trialQuota, active: p.active });

type Deps = {
  store: Store;
  now: () => Date;
  options: PartnerOptions;
  hasAccess: (s: Subscription, now: Date) => boolean;
  isGrant: (provider: string) => boolean;
  /** Concessão sem gateway, dentro da transação de quem chama. */
  insertGrant: (store: Store, input: { referenceId: string; plan: string; kind: 'trial'; until: Date }) => Promise<Subscription>;
  planExists: (name: string) => Promise<boolean>;
  saveCoupon: (c: Omit<Coupon, 'createdAt'>) => Promise<Omit<Coupon, 'createdAt'>>;
};

export function createPartners(d: Deps) {
  const hold = (d.options.holdDays ?? 30) * DIA;

  function ps(store: Store = d.store): PartnerStore {
    if (!store.partners) throw new BillingError('partners_not_supported', 501);
    return store.partners;
  }

  /**
   * Já pagou: pagamento registrado ou assinatura do gateway que passou do teste. Concedidas (teste do app,
   * cortesia) e teste do gateway não pago não contam. `exceto`: a assinatura que está pagando agora.
   */
  async function jaPagou(store: Store, ref: string, exceto?: string) {
    if ((await ps(store).listPayments({ referenceIds: [ref] })).some((p) => p.kind === 'payment' && p.subscriptionId !== exceto)) return true;
    return (await store.list(ref)).some((s) =>
      s.id !== exceto && !d.isGrant(s.provider) && s.periodStart !== null && !s.status.startsWith('incomplete') && !(s.trialEnd && s.periodEnd && s.periodEnd <= s.trialEnd));
  }

  async function revendedoraAtiva(store: Store, code: string) {
    const p = await ps(store).partnerByCode(normalizePartnerCode(code));
    if (!p || !p.active) throw new BillingError('partner_not_found', 404);
    return p;
  }

  async function daUsuaria(userId: string) {
    const p = await ps().partnerByUser(userId);
    if (!p) throw new BillingError('not_a_partner', 403);
    return p;
  }

  async function vincular(store: Store, p: Partner, input: { referenceId: string; acceptedBy: string; source: Referral['source']; viewAccess?: boolean }) {
    if (input.source !== 'admin' && p.userId === input.acceptedBy) throw new BillingError('self_referral', 400);
    if (await ps(store).activeReferral(input.referenceId)) throw new BillingError('reference_already_referred', 409);
    if (await jaPagou(store, input.referenceId)) throw new BillingError('reference_already_paid', 409);
    const t = d.now();
    const r: Referral = {
      id: randomUUID(), referenceId: input.referenceId, partnerId: p.id, source: input.source, acceptedBy: input.acceptedBy, acceptedAt: t,
      viewAccess: Boolean(input.viewAccess), viewAccessChangedAt: input.viewAccess ? t : null, endedAt: null,
    };
    await ps(store).insertReferral(r);
    return r;
  }

  /** Comissão gera para a revendedora do vínculo vivo, se ela não teve as comissões encerradas antes do pagamento. */
  async function comissionar(store: Store, pg: Payment) {
    const r = await ps(store).activeReferral(pg.referenceId);
    if (!r || pg.at < r.acceptedAt) return;
    const p = await ps(store).getPartner(r.partnerId);
    if (!p || (p.commissionsEndedAt && pg.at >= p.commissionsEndedAt)) return;
    await ps(store).insertCommission({
      id: randomUUID(), partnerId: p.id, referenceId: pg.referenceId, paymentId: pg.id,
      amount: Math.round((pg.amount * p.commissionBps) / 10_000), bps: p.commissionBps, availableAt: new Date(pg.at.getTime() + hold), payoutId: null,
    });
  }

  async function saldo(partnerId: string) {
    const t = d.now();
    const abertas = (await ps().listCommissions({ partnerId })).filter((c) => !c.payoutId);
    const soma = (l: Commission[]) => l.reduce((a, c) => a + c.amount, 0);
    const futuras = abertas.filter((c) => c.availableAt > t);
    return {
      available: soma(abertas.filter((c) => c.availableAt <= t)),
      pending: soma(futuras),
      paid: (await ps().listPayouts(partnerId)).reduce((a, p) => a + p.amount, 0),
      nextReleaseAt: futuras.length ? new Date(Math.min(...futuras.map((c) => c.availableAt.getTime()))) : null,
    };
  }

  function situacao(subs: Subscription[]): { status: ClientStatus; s: Subscription | null } {
    const t = d.now();
    const viva = subs.find((s) => d.hasAccess(s, t));
    if (viva) return { status: viva.status === 'canceled' || viva.cancelAtPeriodEnd ? 'canceled' : (viva.status as ClientStatus), s: viva };
    const ultima = subs.find((s) => !s.status.startsWith('incomplete'));
    return { status: ultima ? 'expired' : 'none', s: ultima ?? null };
  }

  return {
    /** Chamado no webhook, dentro da transação, depois de achar a assinatura. Idempotente pelo id do gateway. */
    async recordPayment(store: Store, s: Subscription, info: PaymentInfo, at: Date) {
      if (!store.partners || !(info.amount > 0)) return;
      const repetido = (await store.partners.listPayments({ provider: s.provider, providerPaymentId: info.id })).some((p) => p.kind === 'payment');
      if (repetido) return;
      // cupom de revendedora no primeiro pagamento de uma referência que nunca pagou e nunca teve vínculo: vira
      // cliente dela. Renovação não vincula (o admin pode ter desfeito o vínculo; o cupom pode ter ganho dona depois).
      const primeiro = !(await store.partners.listPayments({ referenceIds: [s.referenceId] })).some((p) => p.kind === 'payment' && p.subscriptionId === s.id);
      if (s.coupon && store.catalog && primeiro && !(await store.partners.listReferrals({ referenceId: s.referenceId })).length) {
        const c = await store.catalog.getCoupon(s.coupon);
        const p = c?.partnerId ? await store.partners.getPartner(c.partnerId) : null;
        if (p?.active && s.buyerId && p.userId !== s.buyerId && !(await jaPagou(store, s.referenceId, s.id))) {
          await store.partners.insertReferral({
            id: randomUUID(), referenceId: s.referenceId, partnerId: p.id, source: 'coupon', acceptedBy: s.buyerId, acceptedAt: at,
            viewAccess: false, viewAccessChangedAt: null, endedAt: null,
          });
        }
      }
      const pg: Payment = { id: randomUUID(), referenceId: s.referenceId, subscriptionId: s.id, provider: s.provider, providerPaymentId: info.id, kind: 'payment', amount: info.amount, at, createdAt: at };
      await store.partners.insertPayment(pg);
      await comissionar(store, pg);
    },

    /**
     * Estorno: `total` é o estornado daquele pagamento até agora; entra só a diferença. `null`: estorno do que
     * sobrou (contestação perdida, que traz só o valor contestado). Chame com a referência travada.
     */
    async recordReversal(store: Store, provider: string, providerPaymentId: string, total: number | null, at: Date) {
      if (!store.partners) return;
      const lista = await store.partners.listPayments({ provider, providerPaymentId });
      const pago = lista.find((p) => p.kind === 'payment');
      if (!pago) return; // pagamento de antes do registro
      const estornos = lista.filter((p) => p.kind === 'reversal');
      const ja = estornos.reduce((a, p) => a + p.amount, 0);
      const delta = Math.min(total ?? pago.amount, pago.amount) - ja;
      if (delta <= 0) return;
      const rev: Payment = { id: randomUUID(), referenceId: pago.referenceId, subscriptionId: pago.subscriptionId, provider, providerPaymentId, kind: 'reversal', amount: delta, at, createdAt: at };
      await store.partners.insertPayment(rev);
      // desconta na taxa do pagamento original; o estorno total zera o que sobrou (sem resto de arredondamento)
      for (const c of await store.partners.listCommissions({ paymentId: pago.id })) {
        const ids = new Set(estornos.map((e) => e.id));
        const descontado = (await store.partners.listCommissions({ partnerId: c.partnerId })).filter((x) => ids.has(x.paymentId)).reduce((a, x) => a - x.amount, 0);
        const resta = c.amount - descontado;
        const valor = ja + delta >= pago.amount ? resta : Math.min(resta, Math.round((delta * c.bps) / 10_000));
        if (valor <= 0) continue;
        // o desconto libera junto com a comissão que ele abate: o disponível não fica negativo por uma pendente
        const availableAt = c.availableAt > at ? c.availableAt : at;
        await store.partners.insertCommission({ id: randomUUID(), partnerId: c.partnerId, referenceId: c.referenceId, paymentId: rev.id, amount: -valor, bps: c.bps, availableAt, payoutId: null });
      }
    },

    /** Cupom de revendedora no checkout: desligada, não vale; a própria revendedora não usa. */
    async checkCoupon(c: Coupon, buyerId: string | null) {
      if (!c.partnerId) return;
      const p = d.store.partners ? await d.store.partners.getPartner(c.partnerId) : null;
      if (!p?.active) throw new BillingError('coupon_not_found', 404);
      if (buyerId && p.userId === buyerId) throw new BillingError('self_referral', 400);
    },

    /** Vínculo, do lado do dono da referência. O app confere antes que `userId` manda na referência. */
    referrals: {
      async attach(input: { code: string; referenceId: string; userId: string; viewAccess?: boolean }) {
        return d.store.transaction(async (store) => {
          await store.lockReference(input.referenceId);
          const p = await revendedoraAtiva(store, input.code);
          return vincular(store, p, { referenceId: input.referenceId, acceptedBy: input.userId, source: 'link', viewAccess: input.viewAccess });
        });
      },
      /** A revendedora de um código (para a página do link), sem dados internos. */
      async partnerByCode(code: string) {
        const p = await ps().partnerByCode(normalizePartnerCode(code));
        return p?.active ? { id: p.id, name: p.name, code: p.code } : null;
      },
      async get(referenceId: string) {
        const r = await ps().activeReferral(referenceId);
        if (!r) return null;
        const p = await ps().getPartner(r.partnerId);
        return { referral: r, partner: { id: r.partnerId, name: p?.name ?? '' } };
      },
      async setViewAccess(referenceId: string, value: boolean) {
        const r = await ps().activeReferral(referenceId);
        if (!r) throw new BillingError('referral_not_found', 404);
        await ps().updateReferral(r.id, { viewAccess: value, viewAccessChangedAt: d.now() });
      },
      /** A revendedora (`userId`) pode ver a referência agora: ativa, vínculo vivo e aceite do dono. */
      async canView(userId: string, referenceId: string) {
        const p = await ps().partnerByUser(userId);
        const r = p ? await ps().activeReferral(referenceId) : null;
        return Boolean(p && r && r.partnerId === p.id && r.viewAccess);
      },
    },

    /** Do lado da revendedora: `userId` é o dela no app. */
    partners: {
      async me(userId: string) {
        const p = await ps().partnerByUser(userId);
        return p ? publica(p) : null;
      },

      /** Clientes, pagamentos com comissão, saldos, repasses e números desde `since` (o app diz o início do mês). */
      async overview(userId: string, opts: { since: Date }) {
        const p = await ps().partnerByUser(userId);
        if (!p) return null;
        const vinculos = (await ps().listReferrals({ partnerId: p.id })).filter((r) => !r.endedAt);
        const clients = [];
        for (const r of vinculos) {
          const { status, s } = situacao(await d.store.list(r.referenceId));
          clients.push({
            referenceId: r.referenceId, source: r.source, acceptedAt: r.acceptedAt, viewAccess: r.viewAccess, status,
            plan: s?.plan ?? null, periodEnd: s?.periodEnd ?? null, coupon: s?.coupon ?? null,
          });
        }
        // extrato: pagamentos de cada vínculo dela, inclusive os desfeitos, enquanto valiam (fecha com o saldo)
        const todos = await ps().listReferrals({ partnerId: p.id });
        const janelas = new Map<string, Referral[]>();
        for (const r of todos) janelas.set(r.referenceId, [...(janelas.get(r.referenceId) ?? []), r]);
        const valia = (ref: string, at: Date) => (janelas.get(ref) ?? []).some((r) => at >= r.acceptedAt && (!r.endedAt || at < r.endedAt));
        const comissoes = await ps().listCommissions({ partnerId: p.id });
        const porPagamento = new Map<string, number>();
        for (const c of comissoes) porPagamento.set(c.paymentId, (porPagamento.get(c.paymentId) ?? 0) + c.amount);
        const payments = (janelas.size ? await ps().listPayments({ referenceIds: [...janelas.keys()] }) : [])
          .filter((x) => valia(x.referenceId, x.at) || porPagamento.has(x.id))
          .map((x) => ({ id: x.id, referenceId: x.referenceId, kind: x.kind, amount: x.amount, at: x.at, commission: porPagamento.get(x.id) ?? 0 }));
        const recentes = payments.filter((x) => x.at >= opts.since);
        const t = d.now();
        const usados = await ps().countPartnerTrials(p.id, new Date(t.getTime() - 30 * DIA));
        return {
          partner: publica(p),
          clients,
          payments,
          balance: await saldo(p.id),
          payouts: (await ps().listPayouts(p.id)).map((x) => ({ id: x.id, amount: x.amount, paidAt: x.paidAt, note: x.note })),
          trialsLeft: d.options.trialPlan ? Math.max(0, p.trialQuota - usados) : 0,
          stats: {
            clients: clients.length,
            active: clients.filter((c) => c.status === 'active' || c.status === 'past_due').length,
            trialing: clients.filter((c) => c.status === 'trialing').length,
            newSince: vinculos.filter((r) => r.acceptedAt >= opts.since).length,
            revenueSince: recentes.reduce((a, x) => a + (x.kind === 'payment' ? x.amount : -x.amount), 0),
            commissionSince: recentes.reduce((a, x) => a + x.commission, 0),
          },
        };
      },

      /** Cupom dela: porcentagem até o teto, vitalício na assinatura como os outros. */
      async saveCoupon(userId: string, input: { code: string; value: number; maxRedemptions?: number | null; expiresAt?: Date | null; active?: boolean }) {
        const p = await daUsuaria(userId);
        const cat = d.store.catalog;
        if (!cat) throw new BillingError('catalog_not_supported', 501);
        const code = input.code.trim().toUpperCase();
        const antes = await cat.getCoupon(code);
        if (antes && antes.partnerId !== p.id) throw new BillingError('coupon_not_yours', 409);
        if (!Number.isInteger(input.value) || input.value > p.maxCouponPercent) throw new BillingError('coupon_above_partner_limit', 400);
        return d.saveCoupon({
          code, kind: 'percent', value: input.value, plans: null, maxRedemptions: input.maxRedemptions ?? null, startsAt: null,
          expiresAt: input.expiresAt ?? null, active: input.active ?? true, notes: null, partnerId: p.id,
        });
      },
      async coupons(userId: string) {
        const p = await daUsuaria(userId);
        const cat = d.store.catalog;
        if (!cat) return [];
        const meus = (await cat.listCoupons()).filter((c) => c.partnerId === p.id);
        return Promise.all(meus.map(async (c) => ({ code: c.code, value: c.value, maxRedemptions: c.maxRedemptions, expiresAt: c.expiresAt, active: c.active, uses: await cat.couponUses(c.code) })));
      },

      /** Teste sem cartão: cliente dela, sem acesso agora, um por referência para sempre, dentro da cota de 30 dias. */
      async grantTrial(userId: string, referenceId: string) {
        const p = await daUsuaria(userId);
        const plan = d.options.trialPlan;
        if (!plan || !(await d.planExists(plan))) throw new BillingError('partner_trials_disabled', 501);
        return d.store.transaction(async (store) => {
          await store.lockReference(referenceId);
          await store.lockReference(`partner:${p.id}`); // a cota é dela, não da referência
          const r = await ps(store).activeReferral(referenceId);
          if (!r || r.partnerId !== p.id) throw new BillingError('not_your_client', 403);
          const t = d.now();
          if ((await store.list(referenceId)).some((s) => d.hasAccess(s, t))) throw new BillingError('reference_has_access', 409);
          if (await ps(store).partnerTrial(referenceId)) throw new BillingError('partner_trial_used', 409);
          if ((await ps(store).countPartnerTrials(p.id, new Date(t.getTime() - 30 * DIA))) >= p.trialQuota) throw new BillingError('partner_trial_quota', 429);
          const s = await d.insertGrant(store, { referenceId, plan, kind: 'trial', until: new Date(t.getTime() + (d.options.trialHours ?? 24) * 3_600_000) });
          await ps(store).insertPartnerTrial({ referenceId, partnerId: p.id, subscriptionId: s.id, at: t });
          return s;
        });
      },
    },

    /** Do admin do app. Autorize antes de chamar. */
    admin: {
      async savePartner(input: PartnerInput) {
        const code = normalizePartnerCode(input.code ?? '');
        if (!CODE.test(code)) throw new BillingError('invalid_partner_code', 400, 'código: 3 a 32 de A-Z, 0-9, _ e -');
        if (!input.userId?.trim()) throw new BillingError('invalid_partner_user', 400);
        if (!input.name?.trim()) throw new BillingError('invalid_partner_name', 400);
        if (!Number.isInteger(input.commissionBps) || input.commissionBps < 0 || input.commissionBps > 10_000) throw new BillingError('invalid_partner_commission', 400);
        if (!Number.isInteger(input.maxCouponPercent) || input.maxCouponPercent < 0 || input.maxCouponPercent > 99) throw new BillingError('invalid_partner_coupon', 400);
        if (!Number.isInteger(input.trialQuota) || input.trialQuota < 0) throw new BillingError('invalid_partner_trials', 400);
        return d.store.transaction(async (store) => {
          await store.lockReference('partners:admin');
          const antes = input.id ? await ps(store).getPartner(input.id) : null;
          if (input.id && !antes) throw new BillingError('partner_not_found', 404);
          const doCodigo = await ps(store).partnerByCode(code);
          if (doCodigo && doCodigo.id !== antes?.id) throw new BillingError('partner_code_taken', 409);
          const daPessoa = await ps(store).partnerByUser(input.userId.trim());
          if (daPessoa && daPessoa.id !== antes?.id) throw new BillingError('partner_user_taken', 409);
          const id = antes?.id ?? randomUUID();
          await ps(store).savePartner({
            id, userId: input.userId.trim(), name: input.name.trim(), code, commissionBps: input.commissionBps, maxCouponPercent: input.maxCouponPercent, trialQuota: input.trialQuota,
            active: antes?.active ?? true, endedAt: antes?.endedAt ?? null, commissionsEndedAt: antes?.commissionsEndedAt ?? null,
          });
          return (await ps(store).getPartner(id))!;
        });
      },

      /** Com clientes vivos e saldos. */
      async listPartners() {
        const todas = await ps().listPartners();
        return Promise.all(todas.map(async (p) => ({
          ...p,
          clients: (await ps().listReferrals({ partnerId: p.id })).filter((r) => !r.endedAt).length,
          balance: await saldo(p.id),
        })));
      },

      /** Desliga: sem área, link e cupons. Comissão segue, a menos de `endCommissions`. */
      async endPartner(id: string, opts: { endCommissions: boolean }) {
        const p = await ps().getPartner(id);
        if (!p) throw new BillingError('partner_not_found', 404);
        const t = d.now();
        await ps().savePartner({ ...p, active: false, endedAt: p.endedAt ?? t, commissionsEndedAt: opts.endCommissions ? (p.commissionsEndedAt ?? t) : p.commissionsEndedAt });
        return (await ps().getPartner(id))!;
      },

      /** Vínculo feito pelo admin (venda combinada por fora). Mesmas regras, menos a de autoindicação. */
      async attachReferral(input: { partnerId: string; referenceId: string; adminId: string }) {
        return d.store.transaction(async (store) => {
          await store.lockReference(input.referenceId);
          const p = await ps(store).getPartner(input.partnerId);
          if (!p?.active) throw new BillingError('partner_not_found', 404);
          return vincular(store, p, { referenceId: input.referenceId, acceptedBy: input.adminId, source: 'admin' });
        });
      },

      async detachReferral(referenceId: string) {
        const r = await ps().activeReferral(referenceId);
        if (!r) throw new BillingError('referral_not_found', 404);
        await ps().updateReferral(r.id, { endedAt: d.now() });
      },

      getPartner: (id: string) => ps().getPartner(id),
      listReferrals: (f: { partnerId?: string; referenceId?: string }) => ps().listReferrals(f),
      balance: saldo,
      listCommissions: (partnerId: string) => ps().listCommissions({ partnerId }),

      /** Repasse: junta o disponível (pendente e o que já foi repassado ficam fora). Exige saldo positivo. */
      async createPayout(partnerId: string, input: { paidAt: Date; note: string | null }) {
        if (!(await ps().getPartner(partnerId))) throw new BillingError('partner_not_found', 404);
        return d.store.transaction(async (store) => {
          await store.lockReference(`partner:${partnerId}`);
          const t = d.now();
          const entram = (await ps(store).listCommissions({ partnerId })).filter((c) => !c.payoutId && c.availableAt <= t);
          const amount = entram.reduce((a, c) => a + c.amount, 0);
          if (amount <= 0) throw new BillingError('nothing_to_pay', 409);
          const payout = { id: randomUUID(), partnerId, amount, paidAt: input.paidAt, note: input.note?.trim() || null };
          await ps(store).insertPayout(payout, entram.map((c) => c.id));
          return payout;
        });
      },
      listPayouts: (partnerId: string) => ps().listPayouts(partnerId),

      /** Pagamentos e estornos de uma referência (com ou sem revendedora). */
      listPayments: (referenceId: string) => ps().listPayments({ referenceIds: [referenceId] }),
    },
  };
}
