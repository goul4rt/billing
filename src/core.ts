import { randomUUID } from 'node:crypto';
import {
  BillingError,
  type Action,
  type BillingEvent,
  type CatalogStore,
  type Coupon,
  type FeatureRegistry,
  type FeatureValue,
  type Hooks,
  type Interval,
  type Override,
  type Plan,
  type Price,
  type Provider,
  type Store,
  type Subscription,
  type SubscriptionFilter,
  type WebhookInput,
} from './types.ts';
import { createPartners, type PartnerOptions } from './partners.ts';

export type User = { id: string; email: string; name?: string | null; taxId?: string | null; cellphone?: string | null };

export type BillingOptions = {
  provider: Provider;
  store: Store;
  /** Planos no código. Sem eles, o catálogo vem de `store.catalog` (editável no painel). */
  plans?: Plan[];
  /** Gates do app: tipo e valor padrão (o de quem não tem plano). */
  features?: FeatureRegistry;
  /** Origens aceitas em successUrl/cancelUrl/returnUrl (evita redirecionamento aberto). Função para subdomínios por cliente. */
  trustedOrigins: string[] | ((origin: string) => boolean);
  hooks?: Hooks;
  /** Padrão: só a própria pessoa (referenceId = user.id). Para organização, decida aqui. */
  authorizeReference?(ctx: { user: User; referenceId: string; action: Action }): Promise<boolean> | boolean;
  now?: () => Date;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
  /** Revendedoras (vínculo, comissão, teste dado por elas). Os pagamentos são registrados com ou sem isto, se o store tiver `partners`. */
  partners?: PartnerOptions;
};

/** Concedidas pelo app, sem gateway: o acesso termina em `periodEnd` (sem ele, não termina). */
export const GRANT_PROVIDERS = new Set(['trial', 'courtesy', 'cortesia']);

/** Estados em que há acesso (para as do gateway, independente da data: quem avisa o fim é o gateway). */
const VIVAS = new Set(['active', 'trialing', 'past_due']);

/** Menor valor que o gateway cobra por ciclo (R$ 1,00). */
export const MIN_AMOUNT = 100;

const PLAN_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const COUPON_CODE = /^[A-Z0-9_-]{3,32}$/;
const INTERVALS = new Set<Interval>(['week', 'month', 'quarter', 'semester', 'year']);

export function addInterval(d: Date, interval: Interval): Date {
  const r = new Date(d);
  const meses = { week: 0, month: 1, quarter: 3, semester: 6, year: 12 }[interval];
  if (interval === 'week') r.setUTCDate(r.getUTCDate() + 7);
  else {
    // 31/jan + 1 mês = 28 ou 29/fev, não 3/mar
    const dia = r.getUTCDate();
    r.setUTCDate(1);
    r.setUTCMonth(r.getUTCMonth() + meses);
    const ultimo = new Date(Date.UTC(r.getUTCFullYear(), r.getUTCMonth() + 1, 0)).getUTCDate();
    r.setUTCDate(Math.min(dia, ultimo));
  }
  return r;
}

/** Já teve o teste grátis do gateway (o teste dado pelo app, provider 'trial', não conta). */
export function hadGatewayTrial(todas: Pick<Subscription, 'trialStart' | 'provider'>[], providerId: string): boolean {
  return todas.some((s) => s.trialStart && s.provider === providerId);
}

/** A regra de acesso inteira mora aqui (e em `accessSql`, que espelha esta). */
export function hasAccess(s: Subscription, now: Date): boolean {
  if (VIVAS.has(s.status)) return !GRANT_PROVIDERS.has(s.provider) || s.periodEnd === null || s.periodEnd > now;
  // cancelada (pela pessoa ou pelo gateway) mantém o que já foi pago
  return s.status === 'canceled' && s.periodEnd !== null && s.periodEnd > now && (s.endedAt === null || s.endedAt > now);
}

export const normalizeCouponCode = (code: string) => code.trim().toUpperCase();

/** Valor com o cupom aplicado (centavos). Não valida vigência nem plano: isso é do `quote`. */
export function applyCoupon(amount: number, c: Pick<Coupon, 'kind' | 'value'>): number {
  return c.kind === 'percent' ? Math.round((amount * (100 - c.value)) / 100) : amount - c.value;
}

function sameOrigin(url: string, trusted: string[] | ((origin: string) => boolean)) {
  try {
    const origin = new URL(url).origin;
    return typeof trusted === 'function' ? trusted(origin) : trusted.includes(origin);
  } catch {
    return false;
  }
}

function validarValor(registry: FeatureRegistry, key: string, v: unknown): FeatureValue {
  const def = registry[key];
  if (!def) throw new BillingError('unknown_feature', 400, `gate desconhecido: ${key}`);
  if (def.type === 'flag') {
    if (typeof v !== 'boolean') throw new BillingError('invalid_feature_value', 400, `${key}: esperado sim/não`);
    return v;
  }
  if (v === null) return null;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw new BillingError('invalid_feature_value', 400, `${key}: esperado inteiro >= 0 ou sem limite`);
  return v;
}

export function createBilling(o: BillingOptions) {
  const now = o.now ?? (() => new Date());
  const log = o.log ?? (() => {});
  const registry = o.features ?? {};
  const estaticos = o.plans ? new Map(o.plans.map((p) => [p.name.toLowerCase(), p])) : null;
  if (!estaticos && !o.store.catalog) throw new Error('billing: passe `plans` ou um store com `catalog`');

  function catalogo(): CatalogStore {
    if (!o.store.catalog) throw new BillingError('catalog_not_supported', 501);
    return o.store.catalog;
  }

  async function achar(name: string): Promise<Plan | null> {
    if (estaticos) return estaticos.get(name.toLowerCase()) ?? null;
    return catalogo().getPlan(name.toLowerCase());
  }
  async function plano(name: string): Promise<Plan> {
    const p = await achar(name);
    if (!p) throw new BillingError('plan_not_found', 404);
    return p;
  }
  async function todosPlanos(): Promise<Plan[]> {
    const l = estaticos ? [...estaticos.values()] : await catalogo().listPlans();
    return l.sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0) || a.price.amount - b.price.amount);
  }

  async function temAcesso(user: User, ref: string, action: Action) {
    return ref === user.id || Boolean(o.authorizeReference && (await o.authorizeReference({ user, referenceId: ref, action })));
  }

  async function autorizar(user: User, referenceId: string | undefined, action: Action) {
    const ref = referenceId ?? user.id;
    if (!(await temAcesso(user, ref, action))) throw new BillingError('unauthorized_reference', 403);
    return ref;
  }

  function url(u: string, campo: string) {
    if (!sameOrigin(u, o.trustedOrigins)) throw new BillingError(`untrusted_${campo}`, 400);
    return u;
  }

  /** Assinatura que dá acesso agora (a mais nova, se houver mais de uma). */
  async function vigente(store: Store, referenceId: string) {
    const t = now();
    return (await store.list(referenceId)).find((s) => hasAccess(s, t)) ?? null;
  }

  /** Intervalo do ciclo: o congelado na assinatura; o do catálogo só para linhas antigas. */
  async function intervalo(s: Subscription): Promise<Interval> {
    if (s.interval) return s.interval;
    const pl = await plano(s.plan);
    return s.annual && pl.annual ? pl.annual.interval : pl.price.interval;
  }

  /** Preço final de `plan` para `referenceId`, com o cupom validado. Lança o motivo se o cupom não vale. */
  async function cotar(referenceId: string, pl: Plan, annual: boolean, code: string | null | undefined, buyerId: string | null = null) {
    const base: Price = annual && pl.annual ? pl.annual : pl.price;
    if (!code) return { price: base, original: base, coupon: null as Coupon | null };
    const c = await catalogo().getCoupon(normalizeCouponCode(code));
    const t = now();
    if (!c || !c.active) throw new BillingError('coupon_not_found', 404);
    if (c.startsAt && c.startsAt > t) throw new BillingError('coupon_not_started', 400);
    if (c.expiresAt && c.expiresAt <= t) throw new BillingError('coupon_expired', 400);
    if (c.plans && !c.plans.includes(pl.name)) throw new BillingError('coupon_not_for_plan', 400);
    if (c.maxRedemptions !== null && (await catalogo().couponUses(c.code)) >= c.maxRedemptions) throw new BillingError('coupon_exhausted', 400);
    if ((await catalogo().couponUses(c.code, referenceId)) > 0) throw new BillingError('coupon_already_used', 400);
    await parceiras.checkCoupon(c, buyerId);
    const amount = applyCoupon(base.amount, c);
    if (amount < MIN_AMOUNT) throw new BillingError('coupon_too_large', 400);
    return { price: { amount, interval: base.interval } as Price, original: base, coupon: c };
  }

  type Aplicado = { s: Subscription; antes: Subscription; replaced?: Subscription[] };
  /** Assinatura criada no gateway por um checkout que não vale mais: não dá acesso e é cancelada lá. */
  type Orfa = { orfa: string; s: Subscription };
  /** Só registrou um pagamento ou estorno parcial: nada muda no acesso nem no gateway. */
  type Registrado = { registrado: Subscription };

  async function aplicar(store: Store, ev: BillingEvent): Promise<Aplicado | Orfa | Registrado | null> {
    const p = o.provider.id;
    if (ev.type === 'ignored') return null;

    if (ev.type === 'payment.reversed') {
      const s = (ev.providerCheckoutId ? await store.byProviderCheckout(p, ev.providerCheckoutId) : null)
        ?? (ev.providerSubscriptionId ? await store.byProviderSubscription(p, ev.providerSubscriptionId) : null);
      // sem total (contestação perdida): estorna o que sobrou do pagamento
      const total = ev.amount ?? (ev.partial ? undefined : null);
      if (!s) {
        // pagamento de um checkout órfão (a assinatura do gateway nunca foi ligada a uma linha): só o histórico
        const pago = ev.providerPaymentId && store.partners
          ? (await store.partners.listPayments({ provider: p, providerPaymentId: ev.providerPaymentId })).find((x) => x.kind === 'payment')
          : undefined;
        const dona = pago ? await store.byId(pago.subscriptionId) : null;
        if (!dona || total === undefined) return null;
        await store.lockReference(dona.referenceId);
        await parceiras.recordReversal(store, p, ev.providerPaymentId!, total, ev.at);
        return { registrado: dona };
      }
      await store.lockReference(s.referenceId);
      if (ev.providerPaymentId && total !== undefined) await parceiras.recordReversal(store, p, ev.providerPaymentId, total, ev.at);
      // parcial: fica no histórico, o acesso segue
      if (ev.partial) return { registrado: s };
      return { antes: s, s: await store.update(s.id, { status: 'canceled', endedAt: ev.at, periodEnd: ev.at, canceledAt: s.canceledAt ?? ev.at }) };
    }

    if (ev.type === 'payment.succeeded') {
      const s = (await store.byProviderSubscription(p, ev.providerSubscriptionId)) ?? (ev.externalId ? await store.byId(ev.externalId) : null);
      if (!s) return null;
      await store.lockReference(s.referenceId); // contra o aceite de um link ao mesmo tempo
      await parceiras.recordPayment(store, s, ev.payment, ev.at);
      return { registrado: s };
    }

    if (ev.type === 'subscription.activated') {
      let s = (await store.byProviderSubscription(p, ev.providerSubscriptionId))
        ?? (ev.externalId ? await store.byId(ev.externalId) : null)
        ?? (ev.providerCheckoutId ? await store.byProviderCheckout(p, ev.providerCheckoutId) : null);
      if (!s && o.provider.findSubscription) {
        const r = await o.provider.findSubscription(ev.providerSubscriptionId);
        s = (r?.externalId ? await store.byId(r.externalId) : null) ?? (r?.checkoutId ? await store.byProviderCheckout(p, r.checkoutId) : null);
      }
      if (!s) return null;
      await store.lockReference(s.referenceId);
      s = (await store.byId(s.id))!; // relida sob a trava: outro evento pode ter mexido nela
      const todas = await store.list(s.referenceId);
      const mesma = s.providerSubscriptionId === ev.providerSubscriptionId;

      // Só ativa o checkout que ainda vale. O link de um checkout continua pagável no gateway depois que a
      // pessoa abre outro (ou que o admin encerra): sem isto, pagar o antigo reabria a linha, somava testes
      // e deixava duas assinaturas cobrando a mesma referência.
      if (s.status !== 'incomplete') {
        // segundo evento da mesma assinatura (o gateway manda mais de um na ativação): segue, sem efeito novo
        const repetida = mesma && VIVAS.has(s.status);
        // checkout antigo pago sem nenhuma outra do gateway em vigor: a pessoa pagou, vale
        const antigoSozinho = s.status === 'incomplete_expired' && !todas.some((x) => x.id !== s!.id && x.provider === p && hasAccess(x, ev.at));
        if (!repetida && !antigoSozinho) {
          // a mesma assinatura já encerrada aqui: evento atrasado, nada a fazer (cancelada pela pessoa segue viva no gateway até o fim do pago)
          return mesma ? null : { orfa: ev.providerSubscriptionId, s };
        }
      }
      const primeira = s.status === 'incomplete' || s.status === 'incomplete_expired';
      const trial = ev.trialEnd && ev.trialEnd > ev.at;

      // Troca de plano: as outras com acesso encerram agora. O que já foi pago no gateway e não foi usado
      // vira dias a mais na nova (teste e cortesia não contam: não foram pagos).
      const replaced: Subscription[] = [];
      let credito = 0;
      if (primeira) {
        for (const x of todas) {
          if (x.id === s.id || !hasAccess(x, ev.at)) continue;
          // dias de teste do gateway ainda por vir não foram pagos
          const pagoDesde = x.trialEnd && x.trialEnd > ev.at ? x.trialEnd : ev.at;
          if (x.provider === p && x.periodEnd && x.periodEnd > pagoDesde) credito += x.periodEnd.getTime() - pagoDesde.getTime();
          replaced.push(await store.update(x.id, { status: 'canceled', cancelAtPeriodEnd: true, canceledAt: x.canceledAt ?? ev.at, endedAt: ev.at, periodEnd: ev.at }));
        }
      }
      const fim = trial ? ev.trialEnd! : s.periodEnd ?? addInterval(ev.at, await intervalo(s));
      return {
        antes: s,
        replaced,
        s: await store.update(s.id, {
          status: trial ? 'trialing' : 'active',
          providerSubscriptionId: ev.providerSubscriptionId,
          providerCustomerId: ev.providerCustomerId ?? s.providerCustomerId,
          providerCheckoutId: ev.providerCheckoutId ?? s.providerCheckoutId,
          // o mesmo início chega em trial_started e em completed: não empurra o fim duas vezes
          periodStart: s.periodStart ?? ev.at,
          periodEnd: s.periodEnd && !trial ? s.periodEnd : new Date(fim.getTime() + credito),
          trialStart: trial ? (s.trialStart ?? ev.at) : s.trialStart,
          trialEnd: trial ? ev.trialEnd : s.trialEnd,
        }),
      };
    }

    const s = await store.byProviderSubscription(p, ev.providerSubscriptionId);
    if (!s) return null;

    if (ev.type === 'subscription.renewed') {
      // o dinheiro entrou mesmo se a assinatura já estava encerrada (o estorno, se houver, entra depois)
      if (ev.payment) {
        await store.lockReference(s.referenceId);
        await parceiras.recordPayment(store, s, ev.payment, ev.at);
      }
      // encerrada por troca de plano ou estorno e o gateway cobrou de novo: não reabre (o handler cancela outra vez)
      if (s.status === 'canceled' && s.endedAt && s.endedAt <= ev.at) return { antes: s, s };
      // renova a partir do fim do período pago (ou de agora, se a cobrança atrasou além dele)
      // (a data do gateway vale mais: o teste encerrado antes da hora começa o período no dia da cobrança)
      if (ev.periodEnd) return { antes: s, s: await store.update(s.id, { status: 'active', periodStart: ev.at, periodEnd: ev.periodEnd }) };
      const base = s.periodEnd && s.periodEnd > ev.at ? s.periodEnd : ev.at;
      return { antes: s, s: await store.update(s.id, { status: 'active', periodStart: base, periodEnd: addInterval(base, await intervalo(s)) }) };
    }
    if (ev.type === 'subscription.cancel_scheduled') {
      if (s.status === 'canceled' || s.cancelAtPeriodEnd === ev.cancelAtPeriodEnd) return null;
      return {
        antes: s,
        s: await store.update(s.id, ev.cancelAtPeriodEnd
          ? { cancelAtPeriodEnd: true, canceledAt: s.canceledAt ?? ev.at, endedAt: s.periodEnd ?? ev.at }
          : { cancelAtPeriodEnd: false, canceledAt: null, endedAt: null }),
      };
    }
    if (ev.type === 'subscription.payment_failed') {
      if (s.status === 'canceled') return null;
      return { antes: s, s: await store.update(s.id, { status: 'past_due' }) };
    }
    // subscription.canceled
    if (s.status === 'canceled' && s.endedAt && s.endedAt <= ev.at) return { antes: s, s };
    if (ev.exhausted) {
      return { antes: s, s: await store.update(s.id, { status: 'canceled', canceledAt: s.canceledAt ?? ev.at, endedAt: ev.at, periodEnd: ev.at }) };
    }
    // pela pessoa (aqui, no portal ou no painel do gateway): vale até o fim do que já pagou
    return { antes: s, s: await store.update(s.id, { status: 'canceled', cancelAtPeriodEnd: true, canceledAt: s.canceledAt ?? ev.at, endedAt: s.periodEnd ?? ev.at }) };
  }

  async function ganchos(ev: BillingEvent, r: Aplicado) {
    const h = o.hooks ?? {};
    const { s, antes } = r;
    if (ev.type === 'subscription.activated' && (antes.status === 'incomplete' || antes.status === 'incomplete_expired')) {
      if (s.status === 'trialing') await h.onTrialStart?.({ subscription: s });
      await h.onSubscriptionComplete?.({ subscription: s, plan: await plano(s.plan) });
      if (r.replaced?.length) await h.onPlanChange?.({ subscription: s, replaced: r.replaced });
    } else if (ev.type === 'subscription.payment_failed') {
      await h.onPaymentFailed?.({ subscription: s, attempt: ev.attempt });
    } else if (s.status === 'canceled' && antes.status !== 'canceled') {
      await h.onSubscriptionCancel?.({ subscription: s, byUser: false });
    }
    await h.onSubscriptionUpdate?.({ subscription: s, event: ev });
  }

  async function cancelarNoGateway(ids: (string | null)[], motivo: string) {
    for (const id of ids) if (id) await o.provider.cancel(id).catch((e) => log(motivo, { providerSubscriptionId: id, error: String(e) }));
  }

  /** Gates da referência agora: padrão do registro ← plano ← overrides vigentes. */
  async function resolver(referenceId: string) {
    const t = now();
    const todas = await o.store.list(referenceId);
    const s = todas.find((x) => hasAccess(x, t)) ?? null;
    // sem acesso, o formato do último plano continua (para o app mostrar em leitura o que a pessoa tinha)
    const ultima = s ?? todas.find((x) => x.status !== 'incomplete' && x.status !== 'incomplete_expired') ?? null;
    const pl = ultima ? await achar(ultima.plan) : null;
    const features: Record<string, FeatureValue> = {};
    for (const [k, d] of Object.entries(registry)) features[k] = d.default;
    if (pl) Object.assign(features, pl.limits ?? {}, pl.features ?? {});
    const overrides = o.store.catalog ? (await o.store.catalog.listOverrides(referenceId)).filter((x) => !x.expiresAt || x.expiresAt > t) : [];
    for (const x of overrides) features[x.feature] = x.value;
    return {
      /** Com acesso pago, em teste ou cortesia. Sem acesso, o app decide (ex.: somente leitura). */
      active: s !== null,
      status: s ? s.status : ultima ? ('expired' as const) : ('none' as const),
      plan: pl?.name ?? null,
      planTitle: pl?.title ?? null,
      subscription: s,
      latest: ultima,
      features,
      overrides,
    };
  }

  function concedida(store: Store, input: { referenceId: string; plan: string; kind: 'trial' | 'courtesy'; until: Date | null }) {
    const t = now();
    return store.insert({
      id: randomUUID(), referenceId: input.referenceId, plan: input.plan.toLowerCase(), annual: false,
      status: input.kind === 'trial' ? 'trialing' : 'active', provider: input.kind,
      providerCustomerId: null, providerSubscriptionId: null, providerCheckoutId: null,
      periodStart: t, periodEnd: input.until, cancelAtPeriodEnd: false, canceledAt: null, endedAt: null,
      trialStart: input.kind === 'trial' ? t : null, trialEnd: input.kind === 'trial' ? input.until : null,
      amount: 0, interval: null, coupon: null, buyerId: null,
    });
  }

  async function salvarCupom(c: Omit<Coupon, 'createdAt'>) {
    const v = validarCupom(c);
    // editar pelo admin sem dizer a dona mantém a dona
    const partnerId = c.partnerId !== undefined ? c.partnerId : ((await catalogo().getCoupon(v.code))?.partnerId ?? null);
    const r = { ...v, partnerId };
    await catalogo().saveCoupon(r);
    return r;
  }

  const parceiras = createPartners({
    store: o.store,
    now,
    options: o.partners ?? {},
    hasAccess,
    isGrant: (provider) => GRANT_PROVIDERS.has(provider),
    insertGrant: concedida,
    planExists: async (name) => (await achar(name)) !== null,
    saveCoupon: salvarCupom,
  });

  function validarPlano(p: Plan): Plan {
    const name = p.name?.trim().toLowerCase();
    if (!name || !PLAN_NAME.test(name)) throw new BillingError('invalid_plan_name', 400, 'nome: minúsculas, números, _ e -, até 40');
    if (!p.title?.trim()) throw new BillingError('invalid_plan_title', 400);
    for (const pr of [p.price, p.annual].filter(Boolean) as Price[]) {
      if (!Number.isInteger(pr.amount) || pr.amount < 0) throw new BillingError('invalid_price', 400);
      if (!INTERVALS.has(pr.interval)) throw new BillingError('invalid_interval', 400);
    }
    // o mensal pode ser zero (plano grátis ou interno, que não vende); o anual só existe para vender
    if (p.annual && p.annual.amount < MIN_AMOUNT) throw new BillingError('invalid_price', 400, 'anual abaixo do mínimo cobrável');
    if (p.freeTrial && (!Number.isInteger(p.freeTrial.days) || p.freeTrial.days < 1 || p.freeTrial.days > 90)) throw new BillingError('invalid_trial', 400);
    const features: Record<string, FeatureValue> = {};
    for (const [k, v] of Object.entries(p.features ?? {})) features[k] = validarValor(registry, k, v);
    return { ...p, name, title: p.title.trim(), features };
  }

  function validarCupom(c: Omit<Coupon, 'createdAt'>): Omit<Coupon, 'createdAt'> {
    const code = normalizeCouponCode(c.code ?? '');
    if (!COUPON_CODE.test(code)) throw new BillingError('invalid_coupon_code', 400, 'código: 3 a 32 de A-Z, 0-9, _ e -');
    if (c.kind !== 'percent' && c.kind !== 'fixed') throw new BillingError('invalid_coupon_kind', 400);
    if (!Number.isInteger(c.value) || c.value < 1 || (c.kind === 'percent' && c.value > 99)) throw new BillingError('invalid_coupon_value', 400, 'percentual de 1 a 99; fixo em centavos');
    if (c.maxRedemptions !== null && (!Number.isInteger(c.maxRedemptions) || c.maxRedemptions < 1)) throw new BillingError('invalid_coupon_max', 400);
    if (c.startsAt && c.expiresAt && c.expiresAt <= c.startsAt) throw new BillingError('invalid_coupon_dates', 400);
    return { ...c, code, plans: c.plans?.length ? c.plans.map((x) => x.toLowerCase()) : null, notes: c.notes?.trim() || null };
  }

  return {
    provider: o.provider,
    features: registry,

    /** Todos os planos (com internos e arquivados). Para a vitrine, `publicPlans`. */
    plans: todosPlanos,
    /** O que se vende: público e não arquivado. */
    async publicPlans() {
      return (await todosPlanos()).filter((p) => p.public !== false && !p.archived && p.price.amount >= MIN_AMOUNT);
    },
    getPlan: achar,

    /** Cria no gateway os produtos que faltam. Chamado sob demanda no primeiro checkout; dá para rodar no deploy. */
    async syncPlans() {
      for (const p of await todosPlanos()) {
        if (p.archived || p.price.amount < MIN_AMOUNT) continue;
        await o.provider.ensurePrice(p, p.price, false, p.freeTrial?.days ?? null);
        if (p.annual) await o.provider.ensurePrice(p, p.annual, true, p.freeTrial?.days ?? null);
      }
    },

    /** Acesso da referência agora (compatível com a v0.1). */
    async access(referenceId: string) {
      const e = await resolver(referenceId);
      const limits: Record<string, number> = {};
      for (const [k, v] of Object.entries(e.features)) if (typeof v === 'number') limits[k] = v;
      return { active: e.active, subscription: e.subscription, plan: e.active ? e.plan : null, limits };
    },

    /** Gates resolvidos (padrão ← plano ← overrides) e o estado da assinatura. É o que o app consulta. */
    entitlements: resolver,

    /** Preço de um plano para a referência, com cupom (lança o motivo se o cupom não vale). Sem efeito colateral. */
    async quote(input: { referenceId: string; plan: string; annual?: boolean; coupon?: string | null }) {
      const pl = await plano(input.plan);
      const q = await cotar(input.referenceId, pl, Boolean(input.annual), input.coupon);
      return { plan: pl.name, amount: q.price.amount, original: q.original.amount, interval: q.price.interval, coupon: q.coupon ? { code: q.coupon.code, kind: q.coupon.kind, value: q.coupon.value } : null };
    },

    /**
     * Abre o checkout. Com assinatura de outro plano em vigor, é troca: a antiga só encerra quando a nova
     * é paga, e os dias pagos que sobraram passam para a nova.
     */
    async upgrade(input: { user: User; referenceId?: string; plan: string; annual?: boolean; coupon?: string | null; successUrl: string; cancelUrl: string }) {
      const ref = await autorizar(input.user, input.referenceId, 'upgrade-subscription');
      const pl = await plano(input.plan);
      if (pl.archived || pl.price.amount < MIN_AMOUNT) throw new BillingError('plan_not_for_sale', 400);
      if (input.annual && !pl.annual) throw new BillingError('annual_not_available', 400);
      if (input.annual && pl.annual!.amount < MIN_AMOUNT) throw new BillingError('plan_not_for_sale', 400);
      const successUrl = url(input.successUrl, 'success_url');
      const cancelUrl = url(input.cancelUrl, 'cancel_url');

      // ponytail: a trava da referência cobre a chamada ao gateway (segundos). Volume de app pequeno; fila se um dia pesar.
      return o.store.transaction(async (store) => {
        await store.lockReference(ref);
        const todas = await store.list(ref);
        const t = now();
        const igual = todas.find((s) => hasAccess(s, t) && !s.cancelAtPeriodEnd && s.provider === o.provider.id && s.plan === pl.name && s.annual === Boolean(input.annual));
        if (igual) throw new BillingError('already_subscribed', 409);
        const { price, coupon } = await cotar(ref, pl, Boolean(input.annual), input.coupon, input.user.id);
        const troca = todas.some((s) => hasAccess(s, t) && s.provider === o.provider.id);
        // um teste grátis do gateway por referência, em qualquer plano; nunca na troca nem com cupom (o gateway recusa).
        // Teste dado pelo app (grant) não conta: é cortesia de quem vende, não o teste do gateway.
        const trialDays = pl.freeTrial && !troca && !coupon && !hadGatewayTrial(todas, o.provider.id) ? pl.freeTrial.days : null;
        for (const s of todas) {
          if (s.status !== 'incomplete') continue;
          await store.update(s.id, { status: 'incomplete_expired' });
          // o link antigo deixa de ser pagável; se o gateway recusar (já pago, fora do ar), a ativação dele é barrada no webhook
          if (s.provider === o.provider.id && s.providerCheckoutId && o.provider.expireCheckout) {
            await o.provider.expireCheckout(s.providerCheckoutId).catch((e) => log('billing.expire_checkout_failed', { subscriptionId: s.id, error: String(e) }));
          }
        }

        const priceId = await o.provider.ensurePrice(pl, price, Boolean(input.annual), trialDays);
        // o cliente do gateway é de quem paga: outro admin da mesma referência não herda e-mail, cartão nem faturas
        const customerId = todas.find((s) => s.provider === o.provider.id && s.providerCustomerId && s.buyerId === input.user.id)?.providerCustomerId
          ?? (await o.provider.ensureCustomer({ referenceId: ref, email: input.user.email, name: input.user.name, taxId: input.user.taxId, cellphone: input.user.cellphone }));
        const id = randomUUID();
        await store.insert({
          id, referenceId: ref, plan: pl.name, annual: Boolean(input.annual), status: 'incomplete', provider: o.provider.id,
          providerCustomerId: customerId, providerSubscriptionId: null, providerCheckoutId: null,
          periodStart: null, periodEnd: null, cancelAtPeriodEnd: false, canceledAt: null, endedAt: null, trialStart: null, trialEnd: null,
          amount: price.amount, interval: price.interval, coupon: coupon?.code ?? null, buyerId: input.user.id,
        });
        const c = await o.provider.createCheckout({ subscriptionId: id, referenceId: ref, priceId, customerId, trialDays, successUrl, cancelUrl });
        await store.update(id, { providerCheckoutId: c.checkoutId });
        log('billing.checkout', { referenceId: ref, plan: pl.name, subscriptionId: id, coupon: coupon?.code ?? null, change: troca });
        return { subscriptionId: id, url: c.url, change: troca };
      });
    },

    /** As que dão acesso agora, mais a última de todas (para o app mostrar "expirou em..."). */
    async list(input: { user: User; referenceId?: string }) {
      const ref = await autorizar(input.user, input.referenceId, 'list-subscription');
      const t = now();
      const todas = await o.store.list(ref);
      return { subscriptions: todas.filter((s) => hasAccess(s, t)), latest: todas.find((s) => s.status !== 'incomplete_expired' && s.status !== 'incomplete') ?? null };
    },

    /** Para de renovar. O acesso continua até o fim do período pago (ou do teste). */
    async cancel(input: { user: User; referenceId?: string }) {
      const ref = await autorizar(input.user, input.referenceId, 'cancel-subscription');
      const t = now();
      const s = (await o.store.list(ref)).find((x) => hasAccess(x, t) && x.provider === o.provider.id);
      if (!s || s.cancelAtPeriodEnd) throw new BillingError('no_active_subscription', 404);
      if (s.buyerId && s.buyerId !== input.user.id) throw new BillingError('not_the_buyer', 403);
      if (s.providerSubscriptionId) await o.provider.cancel(s.providerSubscriptionId, { atPeriodEnd: true });
      const r = await o.store.update(s.id, { cancelAtPeriodEnd: true, canceledAt: t, endedAt: s.periodEnd ?? t });
      await o.hooks?.onSubscriptionCancel?.({ subscription: r, byUser: true });
      return r;
    },

    async portal(input: { user: User; referenceId?: string; returnUrl: string }) {
      const ref = input.referenceId ?? input.user.id;
      const pagas = (await o.store.list(ref)).filter((x) => x.provider === o.provider.id && x.providerCustomerId && x.providerCheckoutId && x.status !== 'incomplete' && x.status !== 'incomplete_expired');
      // o portal mostra e-mail, faturas e cartão de quem pagou: só para essa pessoa. E quem pagou abre o próprio
      // mesmo sem acesso à referência (saiu, foi rebaixado): senão ficaria sendo cobrado sem ter onde cancelar.
      let s = pagas.find((x) => x.buyerId === input.user.id);
      if (!s) {
        await autorizar(input.user, input.referenceId, 'billing-portal');
        s = pagas.find((x) => !x.buyerId);
      }
      if (!o.provider.capabilities.portal) throw new BillingError('portal_unavailable', 501);
      if (!s) throw new BillingError(pagas.length ? 'not_the_buyer' : 'no_subscription', pagas.length ? 403 : 404);
      return o.provider.portal({ customerId: s.providerCustomerId!, checkoutId: s.providerCheckoutId!, returnUrl: url(input.returnUrl, 'return_url') });
    },

    /**
     * Acesso sem gateway: teste do app (`trial`, termina em `until`) ou cortesia (`courtesy`, `until`
     * opcional). Uma assinatura paga depois encerra esta sem crédito de dias.
     */
    async grant(input: { referenceId: string; plan: string; kind: 'trial' | 'courtesy'; until: Date | null }) {
      await plano(input.plan);
      if (input.kind === 'trial' && !input.until) throw new BillingError('trial_needs_end', 400);
      return o.store.transaction(async (store) => {
        await store.lockReference(input.referenceId);
        return concedida(store, input);
      });
    },

    /**
     * Conta apagada: para todas as cobranças. O histórico fica (obrigação fiscal), sem dado pessoal além do id.
     * Não lança: apagar a conta não pode travar por causa do gateway; o que falhar volta para tratar à mão.
     */
    async cancelAll(referenceId: string) {
      const falhas: string[] = [];
      const t = now();
      for (const s of await o.store.list(referenceId)) {
        if (s.status === 'canceled' || s.status === 'incomplete_expired') continue;
        try {
          if (s.providerSubscriptionId && s.provider === o.provider.id) await o.provider.cancel(s.providerSubscriptionId);
          await o.store.update(s.id, { status: s.status === 'incomplete' ? 'incomplete_expired' : 'canceled', cancelAtPeriodEnd: true, canceledAt: t, endedAt: t, periodEnd: t });
        } catch (e) {
          falhas.push(s.id);
          log('billing.cancel_all_failed', { subscriptionId: s.id, error: String(e) });
        }
      }
      return { failed: falhas };
    },

    /**
     * Webhook: valida, grava e aplica numa transação só. Se aplicar falhar, o registro do evento volta junto
     * e a retentativa do gateway processa de novo; se já foi aplicado, a retentativa vira no-op.
     */
    async handleWebhook(input: WebhookInput) {
      const w = await o.provider.parseWebhook(input); // WebhookError -> 401 no adaptador HTTP
      const r = await o.store.transaction(async (store) => {
        if (!(await store.recordEvent(o.provider.id, w.id, w.name, w.payload))) return 'duplicate' as const;
        return aplicar(store, w.event);
      });
      if (r === 'duplicate') return { duplicate: true };
      await o.hooks?.onEvent?.({ name: w.name, payload: w.payload });
      if (r && 'registrado' in r) return { duplicate: false, subscriptionId: r.registrado.id };
      if (r && 'orfa' in r) {
        // se houve cobrança (sem teste), o valor fica para estornar à mão: o log leva os dois ids
        log('billing.orphan_activation', { subscriptionId: r.s.id, referenceId: r.s.referenceId, providerSubscriptionId: r.orfa });
        await cancelarNoGateway([r.orfa], 'billing.cancel_orphan_failed');
        return { duplicate: false, subscriptionId: null };
      }
      if (r) {
        // troca de plano: a antiga para de cobrar
        if (r.replaced?.length) await cancelarNoGateway(r.replaced.filter((x) => x.provider === o.provider.id).map((x) => x.providerSubscriptionId), 'billing.cancel_replaced_failed');
        // estorno/chargeback, ou cobrança de uma já encerrada: garante que o gateway não cobre de novo
        const encerrada = r.s === r.antes && r.s.status === 'canceled';
        const aberta = w.event.type === 'subscription.canceled' && w.event.stillOpen === true && r.antes.status !== 'canceled';
        if ((w.event.type === 'payment.reversed' && r.antes.status !== 'canceled') || encerrada || aberta) await cancelarNoGateway([r.s.providerSubscriptionId], 'billing.cancel_after_end_failed');
        if (!encerrada) await ganchos(w.event, r);
      } else if (w.event.type !== 'ignored') {
        log('billing.webhook_unmatched', { name: w.name, id: w.id });
      }
      return { duplicate: false, subscriptionId: r?.s.id ?? null };
    },

    /** Vínculo com revendedora, do lado do dono da referência (o app confere quem manda nela). */
    referrals: parceiras.referrals,
    /** Área da revendedora: o app passa o id do usuário dela. */
    partners: parceiras.partners,

    /** Painel: catálogo, cupons, overrides, assinaturas e revendedoras. Exige `store.catalog`. Autorize antes de chamar. */
    admin: {
      ...parceiras.admin,
      async savePlan(p: Plan) {
        const v = validarPlano(p);
        await catalogo().savePlan(v);
        return v;
      },
      listCoupons: () => catalogo().listCoupons(),
      saveCoupon: salvarCupom,
      couponUses: (code: string) => catalogo().couponUses(normalizeCouponCode(code)),
      listOverrides: (referenceId: string) => catalogo().listOverrides(referenceId),
      async setOverride(input: { referenceId: string; feature: string; value: FeatureValue; expiresAt?: Date | null; note?: string | null }): Promise<Omit<Override, 'createdAt'>> {
        const v = { referenceId: input.referenceId, feature: input.feature, value: validarValor(registry, input.feature, input.value), expiresAt: input.expiresAt ?? null, note: input.note?.trim() || null };
        await catalogo().setOverride(v);
        return v;
      },
      removeOverride: (referenceId: string, feature: string) => catalogo().deleteOverride(referenceId, feature),
      listSubscriptions: (filter: SubscriptionFilter = {}) => catalogo().listSubscriptions(filter),
      /** Encerra agora (teste, cortesia ou paga). A paga é cancelada no gateway, sem estorno. */
      async endSubscription(id: string) {
        const s = await o.store.byId(id);
        if (!s) throw new BillingError('subscription_not_found', 404);
        if (s.providerSubscriptionId && s.provider === o.provider.id) await o.provider.cancel(s.providerSubscriptionId);
        const t = now();
        return o.store.update(id, { status: 'canceled', cancelAtPeriodEnd: true, canceledAt: s.canceledAt ?? t, endedAt: t, periodEnd: t });
      },
    },
  };
}

export type Billing = ReturnType<typeof createBilling>;
export type Entitlements = Awaited<ReturnType<Billing['entitlements']>>;
