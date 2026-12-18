import { GRANT_PROVIDERS } from './core.ts';
import type { CatalogStore, Coupon, FeatureValue, Interval, Override, Plan, Store, Subscription } from './types.ts';

/**
 * O mínimo de um cliente Postgres: SQL com `$1, $2...` e transação. O pacote não depende de nenhum driver;
 * `fromPrisma` e `fromPostgresJs` montam um a partir do cliente do app.
 */
export type SqlExecutor = {
  query<T = any>(text: string, params?: unknown[]): Promise<T[]>;
  /** Dentro de uma transação, roda `fn` no mesmo tx (sem aninhar). */
  transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T>;
};

/** Prisma (`$queryRawUnsafe` + `$transaction` interativa). A transação cobre a chamada ao gateway: prazo largo. */
export function fromPrisma(client: any, opts: { timeout?: number } = {}): SqlExecutor {
  const ex = (c: any, inTx: boolean): SqlExecutor => ({
    query: (text, params = []) => c.$queryRawUnsafe(text, ...params),
    transaction: (fn) => (inTx ? fn(ex(c, true)) : c.$transaction((tx: any) => fn(ex(tx, true)), { timeout: opts.timeout ?? 30_000, maxWait: 10_000 })),
  });
  return ex(client, false);
}

/** postgres.js (`sql.unsafe` + `sql.begin`). */
export function fromPostgresJs(sql: any): SqlExecutor {
  const ex = (c: any, inTx: boolean): SqlExecutor => ({
    query: async (text, params = []) => [...(await c.unsafe(text, params as any[]))],
    transaction: (fn) => (inTx || !c.begin ? fn(ex(c, inTx)) : Promise.resolve(c.begin((tx: any) => fn(ex(tx, true))))),
  });
  return ex(sql, false);
}

// datas e json podem chegar como texto (drivers que trocam os parsers): normaliza aqui
const data = (v: unknown) => (v == null ? null : v instanceof Date ? v : new Date(v as string));
const json = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v);
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

const COLUNAS: Record<keyof Omit<Subscription, 'createdAt' | 'updatedAt'>, [string, string]> = {
  id: ['id', 'uuid'],
  referenceId: ['reference_id', 'text'],
  plan: ['plan', 'text'],
  annual: ['annual', 'boolean'],
  status: ['status', 'text'],
  provider: ['provider', 'text'],
  providerCustomerId: ['provider_customer_id', 'text'],
  providerSubscriptionId: ['provider_subscription_id', 'text'],
  providerCheckoutId: ['provider_checkout_id', 'text'],
  periodStart: ['period_start', 'timestamptz'],
  periodEnd: ['period_end', 'timestamptz'],
  cancelAtPeriodEnd: ['cancel_at_period_end', 'boolean'],
  canceledAt: ['canceled_at', 'timestamptz'],
  endedAt: ['ended_at', 'timestamptz'],
  trialStart: ['trial_start', 'timestamptz'],
  trialEnd: ['trial_end', 'timestamptz'],
  amount: ['amount', 'int'],
  interval: ['"interval"', 'text'],
  coupon: ['coupon', 'text'],
  buyerId: ['buyer_id', 'text'],
};

const assinatura = (r: any): Subscription => ({
  id: r.id,
  referenceId: r.reference_id,
  plan: r.plan,
  annual: r.annual,
  status: r.status,
  provider: r.provider,
  providerCustomerId: r.provider_customer_id,
  providerSubscriptionId: r.provider_subscription_id,
  providerCheckoutId: r.provider_checkout_id,
  periodStart: data(r.period_start),
  periodEnd: data(r.period_end),
  cancelAtPeriodEnd: r.cancel_at_period_end,
  canceledAt: data(r.canceled_at),
  endedAt: data(r.ended_at),
  trialStart: data(r.trial_start),
  trialEnd: data(r.trial_end),
  amount: r.amount ?? null,
  interval: (r.interval as Interval | null) ?? null,
  coupon: r.coupon ?? null,
  buyerId: r.buyer_id ?? null,
  createdAt: data(r.created_at)!,
  updatedAt: data(r.updated_at)!,
});

const plano = (r: any): Plan => ({
  name: r.name,
  title: r.title,
  ...(r.description ? { description: r.description } : {}),
  price: { amount: r.price_amount, interval: r.price_interval },
  ...(r.annual_amount != null ? { annual: { amount: r.annual_amount, interval: 'year' as const } } : {}),
  ...(r.trial_days ? { freeTrial: { days: r.trial_days } } : {}),
  features: json(r.features) ?? {},
  public: r.public,
  archived: r.archived,
  sort: r.sort,
});

const cupom = (r: any): Coupon => ({
  code: r.code,
  kind: r.kind,
  value: r.value,
  plans: json(r.plans) ?? null,
  maxRedemptions: r.max_redemptions ?? null,
  startsAt: data(r.starts_at),
  expiresAt: data(r.expires_at),
  active: r.active,
  notes: r.notes ?? null,
  createdAt: data(r.created_at)!,
});

const override = (r: any): Override => ({
  referenceId: r.reference_id,
  feature: r.feature,
  value: json(r.value) as FeatureValue,
  expiresAt: data(r.expires_at),
  note: r.note ?? null,
  createdAt: data(r.created_at)!,
});

/** Parâmetros posicionais com o tipo explícito (`$1::timestamptz`): drivers diferentes inferem diferente. */
function valores(o: Record<string, unknown>) {
  const cols: string[] = [];
  const casts: string[] = [];
  const params: unknown[] = [];
  for (const [k, v] of Object.entries(o)) {
    const c = COLUNAS[k as keyof typeof COLUNAS];
    if (v === undefined || !c) continue;
    cols.push(c[0]);
    params.push(v instanceof Date ? v.toISOString() : v);
    casts.push(`$${params.length}::${c[1]}`);
  }
  return { cols, casts, params };
}

/**
 * A regra de `hasAccess` (core.ts) em SQL, para listas (ranking, selo) sem N consultas.
 * `ref` é uma expressão SQL confiável (nome de coluna), nunca entrada do usuário. Mude as duas juntas.
 */
export const accessSql = (ref: string) => {
  const concedidas = [...GRANT_PROVIDERS].map((p) => `'${p}'`).join(', ');
  return `EXISTS (SELECT 1 FROM billing.subscriptions s WHERE s.reference_id = (${ref})::text AND ((s.status IN ('active', 'trialing', 'past_due') AND (s.provider NOT IN (${concedidas}) OR s.period_end IS NULL OR s.period_end > now())) OR (s.status = 'canceled' AND s.period_end > now() AND (s.ended_at IS NULL OR s.ended_at > now()))))`;
};

/** Store em Postgres sobre qualquer driver. Tabelas em `billing.*`: ver schema.sql. */
export function sqlStore(db: SqlExecutor): Store {
  const um = async (text: string, params: unknown[]) => {
    const [r] = await db.query(text, params);
    return r ? assinatura(r) : null;
  };

  const catalog: CatalogStore = {
    async listPlans() {
      return (await db.query('SELECT * FROM billing.plans ORDER BY sort, price_amount')).map(plano);
    },
    async getPlan(name) {
      const [r] = await db.query('SELECT * FROM billing.plans WHERE name = $1::text', [name]);
      return r ? plano(r) : null;
    },
    async savePlan(p) {
      await db.query(
        `INSERT INTO billing.plans (name, title, description, price_amount, price_interval, annual_amount, trial_days, features, public, archived, sort)
         VALUES ($1::text, $2::text, $3::text, $4::int, $5::text, $6::int, $7::int, $8::jsonb, $9::boolean, $10::boolean, $11::int)
         ON CONFLICT (name) DO UPDATE SET title = EXCLUDED.title, description = EXCLUDED.description, price_amount = EXCLUDED.price_amount,
           price_interval = EXCLUDED.price_interval, annual_amount = EXCLUDED.annual_amount, trial_days = EXCLUDED.trial_days,
           features = EXCLUDED.features, public = EXCLUDED.public, archived = EXCLUDED.archived, sort = EXCLUDED.sort, updated_at = now()`,
        [p.name, p.title, p.description ?? null, p.price.amount, p.price.interval, p.annual?.amount ?? null, p.freeTrial?.days ?? null, JSON.stringify(p.features ?? {}), p.public !== false, Boolean(p.archived), p.sort ?? 0],
      );
    },
    async listCoupons() {
      return (await db.query('SELECT * FROM billing.coupons ORDER BY created_at DESC')).map(cupom);
    },
    async getCoupon(code) {
      const [r] = await db.query('SELECT * FROM billing.coupons WHERE code = $1::text', [code]);
      return r ? cupom(r) : null;
    },
    async saveCoupon(c) {
      await db.query(
        `INSERT INTO billing.coupons (code, kind, value, plans, max_redemptions, starts_at, expires_at, active, notes)
         VALUES ($1::text, $2::text, $3::int, $4::jsonb, $5::int, $6::timestamptz, $7::timestamptz, $8::boolean, $9::text)
         ON CONFLICT (code) DO UPDATE SET kind = EXCLUDED.kind, value = EXCLUDED.value, plans = EXCLUDED.plans, max_redemptions = EXCLUDED.max_redemptions,
           starts_at = EXCLUDED.starts_at, expires_at = EXCLUDED.expires_at, active = EXCLUDED.active, notes = EXCLUDED.notes`,
        [c.code, c.kind, c.value, c.plans ? JSON.stringify(c.plans) : null, c.maxRedemptions, iso(c.startsAt), iso(c.expiresAt), c.active, c.notes],
      );
    },
    async couponUses(code, referenceId) {
      const [r] = await db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM billing.subscriptions WHERE coupon = $1::text AND status NOT IN ('incomplete', 'incomplete_expired') AND ($2::text IS NULL OR reference_id = $2::text)`,
        [code, referenceId ?? null],
      );
      return Number(r?.n ?? 0);
    },
    async listOverrides(ref) {
      return (await db.query('SELECT * FROM billing.overrides WHERE reference_id = $1::text ORDER BY feature', [ref])).map(override);
    },
    async setOverride(x) {
      await db.query(
        `INSERT INTO billing.overrides (reference_id, feature, value, expires_at, note) VALUES ($1::text, $2::text, $3::jsonb, $4::timestamptz, $5::text)
         ON CONFLICT (reference_id, feature) DO UPDATE SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at, note = EXCLUDED.note, created_at = now()`,
        [x.referenceId, x.feature, JSON.stringify(x.value), iso(x.expiresAt), x.note],
      );
    },
    async deleteOverride(ref, feature) {
      await db.query('DELETE FROM billing.overrides WHERE reference_id = $1::text AND feature = $2::text', [ref, feature]);
    },
    async listSubscriptions(f) {
      const rows = await db.query(
        `SELECT * FROM billing.subscriptions
         WHERE ($1::jsonb IS NULL OR status IN (SELECT jsonb_array_elements_text($1::jsonb)))
           AND ($2::text IS NULL OR reference_id = $2::text) AND ($3::text IS NULL OR plan = $3::text)
           AND ($6::text IS NULL OR buyer_id = $6::text)
         ORDER BY created_at DESC LIMIT $4::int OFFSET $5::int`,
        [f.status?.length ? JSON.stringify(f.status) : null, f.referenceId ?? null, f.plan ?? null, Math.min(f.limit ?? 50, 500), f.offset ?? 0, f.buyerId ?? null],
      );
      return rows.map(assinatura);
    },
  };

  return {
    catalog,
    async insert(s) {
      const v = valores(s);
      const [r] = await db.query(`INSERT INTO billing.subscriptions (${v.cols.join(', ')}) VALUES (${v.casts.join(', ')}) RETURNING *`, v.params);
      return assinatura(r);
    },
    async update(id, patch) {
      const v = valores(patch);
      const sets = v.cols.map((c, i) => `${c} = ${v.casts[i]}`);
      sets.push('updated_at = now()');
      const r = await um(`UPDATE billing.subscriptions SET ${sets.join(', ')} WHERE id = $${v.params.length + 1}::uuid RETURNING *`, [...v.params, id]);
      if (!r) throw new Error(`billing: assinatura ${id} não existe`);
      return r;
    },
    byId: (id) => (/^[0-9a-f-]{36}$/i.test(id) ? um('SELECT * FROM billing.subscriptions WHERE id = $1::uuid', [id]) : Promise.resolve(null)),
    byProviderSubscription: (p, id) => um('SELECT * FROM billing.subscriptions WHERE provider = $1::text AND provider_subscription_id = $2::text', [p, id]),
    byProviderCheckout: (p, id) => um('SELECT * FROM billing.subscriptions WHERE provider = $1::text AND provider_checkout_id = $2::text', [p, id]),
    async list(ref) {
      return (await db.query('SELECT * FROM billing.subscriptions WHERE reference_id = $1::text ORDER BY created_at DESC', [ref])).map(assinatura);
    },
    async recordEvent(provider, id, name, payload) {
      const r = await db.query(
        'INSERT INTO billing.events (provider, id, name, payload) VALUES ($1::text, $2::text, $3::text, $4::jsonb) ON CONFLICT DO NOTHING RETURNING id',
        [provider, id, name, JSON.stringify(payload)],
      );
      return r.length > 0;
    },
    async lockReference(ref) {
      await db.query("SELECT pg_advisory_xact_lock(hashtext($1::text))::text AS ok", ['billing:' + ref]);
    },
    transaction: (fn) => db.transaction((tx) => fn(sqlStore(tx))),
  };
}
