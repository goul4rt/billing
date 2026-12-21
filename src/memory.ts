import type { BillingEvent, CatalogStore, Commission, Coupon, Override, Partner, PartnerStore, PartnerTrial, Payment, Payout, Plan, Provider, Referral, Store, Subscription } from './types.ts';

/** Store em memória, para testes e protótipo. Sem rollback de verdade. */
export function memoryStore(): Store & { rows: Subscription[] } {
  const rows: Subscription[] = [];
  const eventos = new Set<string>();
  const planos = new Map<string, Plan>();
  const cupons = new Map<string, Coupon>();
  const overrides = new Map<string, Override>();
  const copia = <T>(x: T): T => structuredClone(x);
  const catalog: CatalogStore = {
    listPlans: async () => [...planos.values()].map(copia),
    getPlan: async (n) => (planos.has(n) ? copia(planos.get(n)!) : null),
    savePlan: async (p) => void planos.set(p.name, copia(p)),
    listCoupons: async () => [...cupons.values()].map(copia),
    getCoupon: async (c) => (cupons.has(c) ? copia(cupons.get(c)!) : null),
    saveCoupon: async (c) => void cupons.set(c.code, { ...copia(c), createdAt: cupons.get(c.code)?.createdAt ?? new Date() }),
    couponUses: async (code, ref) => rows.filter((s) => s.coupon === code && !s.status.startsWith('incomplete') && (!ref || s.referenceId === ref)).length,
    listOverrides: async (ref) => [...overrides.values()].filter((x) => x.referenceId === ref).map(copia),
    setOverride: async (x) => void overrides.set(`${x.referenceId}\0${x.feature}`, { ...copia(x), createdAt: new Date() }),
    deleteOverride: async (ref, f) => void overrides.delete(`${ref}\0${f}`),
    listSubscriptions: async (f) =>
      rows
        .filter((s) => (!f.status?.length || f.status.includes(s.status)) && (!f.referenceId || s.referenceId === f.referenceId) && (!f.plan || s.plan === f.plan) && (!f.buyerId || s.buyerId === f.buyerId))
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .slice(f.offset ?? 0, (f.offset ?? 0) + (f.limit ?? 50))
        .map((x) => ({ ...x })),
  };
  const pagamentos: Payment[] = [];
  const revendedoras = new Map<string, Partner>();
  const vinculos: Referral[] = [];
  const comissoes: Commission[] = [];
  const repasses: Payout[] = [];
  const testes: PartnerTrial[] = [];
  let seq = 0;
  const travas = new Map<string, Promise<void>>();
  // ordem de criação estável mesmo com o relógio parado
  const criado = () => new Date(Date.now() + ++seq);
  const partners: PartnerStore = {
    async insertPayment(p) {
      if (p.kind === 'payment' && pagamentos.some((x) => x.kind === 'payment' && x.provider === p.provider && x.providerPaymentId === p.providerPaymentId)) throw new Error('billing_payments_once');
      pagamentos.push({ ...copia(p), createdAt: criado() });
    },
    listPayments: async (f) =>
      pagamentos
        .filter((p) => (!f.referenceIds || f.referenceIds.includes(p.referenceId)) && (!f.providerPaymentId || p.providerPaymentId === f.providerPaymentId) && (!f.provider || p.provider === f.provider))
        .sort((a, b) => a.at.getTime() - b.at.getTime() || a.createdAt.getTime() - b.createdAt.getTime())
        .map(copia),
    async savePartner(p) {
      const outras = [...revendedoras.values()].filter((x) => x.id !== p.id);
      if (outras.some((x) => x.code === p.code)) throw new Error('partners_code_key');
      if (p.active && outras.some((x) => x.active && x.userId === p.userId)) throw new Error('billing_partners_user_active');
      revendedoras.set(p.id, { ...copia(p), createdAt: revendedoras.get(p.id)?.createdAt ?? criado() });
    },
    getPartner: async (id) => (revendedoras.has(id) ? copia(revendedoras.get(id)!) : null),
    partnerByCode: async (c) => copia([...revendedoras.values()].find((p) => p.code === c) ?? null),
    partnerByUser: async (u) => copia([...revendedoras.values()].find((p) => p.userId === u && p.active) ?? null),
    listPartners: async () => [...revendedoras.values()].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()).map(copia),
    async insertReferral(r) {
      if (vinculos.some((x) => x.referenceId === r.referenceId && !x.endedAt)) throw new Error('billing_referrals_live');
      vinculos.push(copia(r));
    },
    async updateReferral(id, patch) {
      const r = vinculos.find((x) => x.id === id);
      if (r) Object.assign(r, copia(patch));
    },
    activeReferral: async (ref) => copia(vinculos.find((x) => x.referenceId === ref && !x.endedAt) ?? null),
    listReferrals: async (f) =>
      vinculos
        .filter((x) => (!f.partnerId || x.partnerId === f.partnerId) && (!f.referenceId || x.referenceId === f.referenceId))
        .sort((a, b) => b.acceptedAt.getTime() - a.acceptedAt.getTime())
        .map(copia),
    insertCommission: async (c) => void comissoes.push({ ...copia(c), createdAt: criado() }),
    listCommissions: async (f) => comissoes.filter((c) => (!f.partnerId || c.partnerId === f.partnerId) && (!f.paymentId || c.paymentId === f.paymentId)).map(copia),
    async insertPayout(p, ids) {
      repasses.push({ ...copia(p), createdAt: criado() });
      for (const c of comissoes) if (ids.includes(c.id) && !c.payoutId) c.payoutId = p.id;
    },
    listPayouts: async (id) => repasses.filter((p) => p.partnerId === id).sort((a, b) => b.paidAt.getTime() - a.paidAt.getTime()).map(copia),
    async insertPartnerTrial(t) {
      if (testes.some((x) => x.referenceId === t.referenceId)) throw new Error('partner_trials_pkey');
      testes.push(copia(t));
    },
    partnerTrial: async (ref) => copia(testes.find((t) => t.referenceId === ref) ?? null),
    countPartnerTrials: async (id, since) => testes.filter((t) => t.partnerId === id && t.at > since).length,
  };

  const store: Store & { rows: Subscription[] } = {
    rows,
    catalog,
    partners,
    async insert(s) {
      const t = new Date();
      const r = { ...s, createdAt: new Date(t.getTime() + rows.length), updatedAt: t };
      rows.push(r);
      return { ...r };
    },
    async update(id, patch) {
      const r = rows.find((x) => x.id === id);
      if (!r) throw new Error(`billing: assinatura ${id} não existe`);
      for (const [k, v] of Object.entries(patch)) if (v !== undefined) (r as any)[k] = v;
      r.updatedAt = new Date();
      return { ...r };
    },
    byId: async (id) => { const r = rows.find((x) => x.id === id); return r ? { ...r } : null; },
    byProviderSubscription: async (p, id) => { const r = rows.find((x) => x.provider === p && x.providerSubscriptionId === id); return r ? { ...r } : null; },
    byProviderCheckout: async (p, id) => { const r = rows.find((x) => x.provider === p && x.providerCheckoutId === id); return r ? { ...r } : null; },
    list: async (ref) => rows.filter((x) => x.referenceId === ref).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).map((x) => ({ ...x })),
    async recordEvent(p, id) {
      const k = `${p}:${id}`;
      if (eventos.has(k)) return false;
      eventos.add(k);
      return true;
    },
    lockReference: async () => {},
    // Trava como a do Postgres: dentro da transação, segura a chave até ela acabar (fora, não trava nada).
    async transaction(fn) {
      const minhas = new Map<string, () => void>();
      const tx: Store = {
        ...store,
        async lockReference(ref) {
          if (minhas.has(ref)) return;
          const antes = travas.get(ref) ?? Promise.resolve();
          let soltar!: () => void;
          const minha = new Promise<void>((r) => (soltar = r));
          const fila = antes.then(() => minha);
          travas.set(ref, fila);
          minhas.set(ref, () => { soltar(); if (travas.get(ref) === fila) travas.delete(ref); });
          await antes;
        },
        transaction: (f) => f(tx),
      };
      try {
        return await fn(tx);
      } finally {
        for (const s of minhas.values()) s();
      }
    },
  };
  return store;
}

/**
 * Gateway falso: checkout vira URL local e os eventos são injetados pelo teste (ou por uma tela de dev).
 * `parseWebhook` aceita `{ id, event: BillingEvent }` em JSON.
 */
export function fakeProvider(): Provider & { calls: string[] } {
  const calls: string[] = [];
  let n = 0;
  return {
    id: 'fake',
    calls,
    capabilities: { cancelAtPeriodEnd: false, portal: true },
    ensurePrice: async (p, price, annual, trial) => `price_${p.name}_${price.interval}${annual ? '_annual' : ''}${trial ? `_trial${trial}` : ''}_${price.amount}`,
    ensureCustomer: async (c) => `cus_${c.referenceId}`,
    async createCheckout(i) {
      calls.push(`checkout:${i.subscriptionId}`);
      return { checkoutId: `chk_${++n}`, url: `${i.successUrl}#fake-${n}` };
    },
    async cancel(id) {
      calls.push(`cancel:${id}`);
    },
    async expireCheckout(id) {
      calls.push(`expire:${id}`);
    },
    portal: async () => ({ url: 'https://fake.portal/' }),
    parseWebhook(w) {
      const j = JSON.parse(w.rawBody, (k, v) => (typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v) ? new Date(v) : v)) as { id: string; event: BillingEvent };
      return { id: j.id, name: j.event.type, payload: j, event: j.event };
    },
  };
}
