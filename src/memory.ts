import type { BillingEvent, CatalogStore, Coupon, Override, Plan, Provider, Store, Subscription } from './types.ts';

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
  const store: Store & { rows: Subscription[] } = {
    rows,
    catalog,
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
    transaction: (fn) => fn(store),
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
