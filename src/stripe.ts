import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { BillingError, WebhookError, type BillingEvent, type Interval, type Plan, type Price, type Provider, type WebhookInput } from './types.ts';

// Stripe (docs.stripe.com, conferido em 2026-12). Sem SDK: fetch + corpo form-encoded, como o adaptador da AbacatePay.
const BASE = 'https://api.stripe.com';
/** Versão fixa: o formato dos objetos (ex.: `invoice.parent`, da basil em diante) não muda por baixo. */
export const STRIPE_API_VERSION = '2026-11-18.endive';
/** Janela aceita entre a assinatura do webhook e agora (o padrão das bibliotecas da Stripe). */
const TOLERANCIA_S = 300;

const RECORRENCIA: Record<Interval, { interval: 'week' | 'month' | 'year'; interval_count: number }> = {
  week: { interval: 'week', interval_count: 1 },
  month: { interval: 'month', interval_count: 1 },
  quarter: { interval: 'month', interval_count: 3 },
  semester: { interval: 'month', interval_count: 6 },
  year: { interval: 'year', interval_count: 1 },
};

export type StripeOptions = {
  /** Chave secreta restrita (`rk_`) com só o que o adaptador usa; ver README. */
  apiKey: string;
  /** Segredo de assinatura do endpoint de webhook (`whsec_`). */
  webhookSecret: string;
  /** Prefixo da lookup_key dos preços e do id dos produtos. Obrigatório quando dois apps dividem a conta. */
  namespace?: string;
  /** Idioma do checkout. Padrão: pt-BR. */
  locale?: string;
  fetch?: typeof fetch;
  now?: () => Date;
};

/** Corpo `application/x-www-form-urlencoded` no formato que a Stripe lê (`a[b][0][c]=d`). `undefined`/`null` ficam de fora. */
export function encodeForm(obj: Record<string, unknown>): string {
  const pares: string[] = [];
  const andar = (v: unknown, chave: string) => {
    if (v === undefined || v === null) return;
    if (Array.isArray(v)) v.forEach((x, i) => andar(x, `${chave}[${i}]`));
    else if (typeof v === 'object' && !(v instanceof Date)) for (const [k, x] of Object.entries(v)) andar(x, `${chave}[${k}]`);
    else pares.push(`${encodeURIComponent(chave)}=${encodeURIComponent(String(v))}`);
  };
  for (const [k, v] of Object.entries(obj)) andar(v, k);
  return pares.join('&');
}

const seg = (v: unknown) => (typeof v === 'number' ? new Date(v * 1000) : null);
const id = (v: any): string | null => (typeof v === 'string' ? v : typeof v?.id === 'string' ? v.id : null);
/** Assinatura dona da fatura (API basil+: `parent.subscription_details.subscription`). */
const assinaturaDaFatura = (inv: any): string | null => (inv?.parent?.type === 'subscription_details' ? id(inv.parent.subscription_details?.subscription) : null);
const COM_ACESSO = new Set(['active', 'trialing']);
const SEM_PAGAMENTO = new Set(['unpaid', 'paused']);

/**
 * Tradução de um evento da Stripe. Só o que dá para decidir com o objeto do evento; estorno e contestação
 * precisam buscar a assinatura na API e são resolvidos em `parseWebhook`.
 *
 * Ativação vem da assinatura, não do checkout: com boleto e Pix o checkout termina antes do pagamento, e a
 * assinatura passa de `incomplete` para `active` quando ele cai.
 */
export function translateStripeEvent(type: string, o: any, previous: any, at: Date): BillingEvent {
  switch (type) {
    case 'customer.subscription.created':
    case 'customer.subscription.updated': {
      if (!o?.id) return { type: 'ignored' };
      // cancelar ou desfazer pelo portal: a Stripe marca cancel_at_period_end ou uma data em cancel_at
      if (type === 'customer.subscription.updated' && previous && ('cancel_at_period_end' in previous || 'cancel_at' in previous) && previous.status === undefined) {
        return { type: 'subscription.cancel_scheduled', providerSubscriptionId: o.id, cancelAtPeriodEnd: o.cancel_at_period_end === true || o.cancel_at != null, at };
      }
      // fim das retentativas com a conta em "marcar como não paga", ou assinatura pausada: a Stripe não manda
      // `deleted`, então sem isto o acesso ficaria para sempre sem pagamento
      if (type === 'customer.subscription.updated' && SEM_PAGAMENTO.has(o.status)) {
        return { type: 'subscription.canceled', providerSubscriptionId: o.id, at, exhausted: true, stillOpen: true };
      }
      if (!COM_ACESSO.has(o.status)) return { type: 'ignored' };
      // updated só ativa na saída de incomplete (pagamento assíncrono). trialing -> active é renovação (invoice.paid).
      if (type === 'customer.subscription.updated' && previous?.status !== 'incomplete') return { type: 'ignored' };
      return {
        type: 'subscription.activated',
        providerSubscriptionId: o.id,
        providerCheckoutId: null,
        providerCustomerId: id(o.customer),
        externalId: typeof o.metadata?.subscriptionId === 'string' ? o.metadata.subscriptionId : null,
        at: type === 'customer.subscription.created' ? seg(o.start_date) ?? at : at,
        trialEnd: o.status === 'trialing' ? seg(o.trial_end) : null,
      };
    }
    case 'invoice.paid': {
      // a primeira fatura (subscription_create) é a própria ativação. Renova o ciclo e a cobrança de quando o
      // teste acaba antes da hora (portal, trial_end=now), que vem como subscription_update com valor.
      const sub = assinaturaDaFatura(o);
      if (!sub) return { type: 'ignored' };
      const pago = typeof o.amount_paid === 'number' && o.amount_paid > 0 && typeof o.id === 'string' ? { id: o.id, amount: o.amount_paid } : null;
      const quando = seg(o.status_transitions?.paid_at) ?? at;
      const renova = o.billing_reason === 'subscription_cycle' || (o.billing_reason === 'subscription_update' && pago);
      if (!renova) {
        // primeira fatura (e outras cobranças da assinatura): só o registro do pagamento; a ativação vem da assinatura
        const meta = o.parent?.subscription_details?.metadata;
        return pago ? { type: 'payment.succeeded', providerSubscriptionId: sub, externalId: typeof meta?.subscriptionId === 'string' ? meta.subscriptionId : null, at: quando, payment: pago } : { type: 'ignored' };
      }
      const fins = (o.lines?.data ?? []).map((l: any) => l?.period?.end).filter((x: unknown) => typeof x === 'number');
      return { type: 'subscription.renewed', providerSubscriptionId: sub, at: quando, periodEnd: fins.length ? seg(Math.max(...fins)) : null, ...(pago ? { payment: pago } : {}) };
    }
    case 'invoice.payment_failed': {
      const sub = assinaturaDaFatura(o);
      return sub ? { type: 'subscription.payment_failed', providerSubscriptionId: sub, attempt: typeof o.attempt_count === 'number' ? o.attempt_count : null } : { type: 'ignored' };
    }
    case 'customer.subscription.deleted':
      return o?.id
        ? { type: 'subscription.canceled', providerSubscriptionId: o.id, at: seg(o.ended_at) ?? at, exhausted: o.cancellation_details?.reason === 'payment_failed' }
        : { type: 'ignored' };
    default:
      return { type: 'ignored' };
  }
}

function iguais(a: string, b: string) {
  const A = Buffer.from(a);
  const B = Buffer.from(b);
  return A.length === B.length && timingSafeEqual(A, B);
}

export function stripe(o: StripeOptions): Provider {
  const f = o.fetch ?? fetch;
  const now = o.now ?? (() => new Date());
  const ns = o.namespace ?? '';
  const precos = new Map<string, string>();

  /**
   * O portal padrão da conta pode oferecer "suspender" ou "trocar de plano", que este pacote não traduz (quem
   * suspende ficaria com acesso sem pagar). Usamos uma configuração própria, criada uma vez por namespace:
   * cancelar no fim do período, trocar a forma de pagamento e ver faturas. Nada além.
   */
  let portalCfg: Promise<string> | null = null;
  function configuracaoDoPortal(): Promise<string> {
    portalCfg ??= (async () => {
      const lista = await api<{ data: Array<{ id: string; active: boolean; metadata?: Record<string, string> }> }>('GET', '/v1/billing_portal/configurations?active=true&limit=100');
      const minha = lista.data.find((c) => c.active && c.metadata?.billing_ns === ns && c.metadata?.billing_portal === 'v1');
      if (minha) return minha.id;
      const nova = await api<{ id: string }>('POST', '/v1/billing_portal/configurations', {
        features: {
          subscription_cancel: { enabled: true, mode: 'at_period_end', cancellation_reason: { enabled: true, options: ['too_expensive', 'missing_features', 'switched_service', 'unused', 'other'] } },
          payment_method_update: { enabled: true },
          invoice_history: { enabled: true },
          subscription_update: { enabled: false },
          customer_update: { enabled: false },
        },
        metadata: { billing_ns: ns, billing_portal: 'v1' },
      }, { idempotente: true });
      return nova.id;
    })().catch((e) => { portalCfg = null; throw e; });
    return portalCfg;
  }

  async function api<T = any>(metodo: 'GET' | 'POST' | 'DELETE', caminho: string, corpo?: Record<string, unknown>, opts: { idempotente?: boolean; opcional?: boolean } = {}): Promise<T> {
    const form = corpo ? encodeForm(corpo) : '';
    const url = BASE + caminho + (metodo === 'GET' && form ? `?${form}` : '');
    const headers: Record<string, string> = {
      authorization: `Bearer ${o.apiKey}`,
      'stripe-version': STRIPE_API_VERSION,
      accept: 'application/json',
    };
    if (metodo !== 'GET') headers['content-type'] = 'application/x-www-form-urlencoded';
    // retentativa de rede não cria dois objetos
    if (metodo === 'POST' && opts.idempotente !== false) headers['idempotency-key'] = randomUUID();
    const res = await f(url, { method: metodo, headers, body: metodo === 'GET' || !form ? undefined : form, signal: AbortSignal.timeout(15_000) });
    const j = (await res.json().catch(() => null)) as any;
    if (opts.opcional && res.status === 404) return null as T;
    if (!res.ok || j?.error) throw new BillingError('provider_error', 502, `stripe ${metodo} ${caminho.split('?')[0]}: ${res.status} ${j?.error?.code ?? j?.error?.type ?? ''}`.trim());
    return j as T;
  }

  /** Estorno, contestação: PaymentIntent -> faturas pagas -> assinatura (o caminho que a doc da Stripe recomenda). */
  async function assinaturaDoPagamento(paymentIntent: string | null, charge: string | null): Promise<{ sub: string; invoice: string } | null> {
    let pi = paymentIntent;
    if (!pi && charge) pi = id((await api('GET', `/v1/charges/${encodeURIComponent(charge)}`)).payment_intent);
    if (!pi) return null;
    let depois: string | undefined;
    for (let pagina = 0; pagina < 10; pagina++) {
      const l = await api<{ data: { invoice: unknown }[]; has_more: boolean }>('GET', '/v1/invoice_payments', {
        payment: { type: 'payment_intent', payment_intent: pi }, status: 'paid', limit: 100, starting_after: depois,
      });
      for (const p of l.data) {
        const inv = id(p.invoice);
        if (!inv) continue;
        const sub = assinaturaDaFatura(await api('GET', `/v1/invoices/${encodeURIComponent(inv)}`));
        if (sub) return { sub, invoice: inv };
      }
      if (!l.has_more || !l.data.length) return null;
      depois = (l.data.at(-1) as any)?.id;
    }
    return null;
  }

  return {
    id: 'stripe',
    capabilities: { cancelAtPeriodEnd: true, portal: true },

    async ensurePrice(plan: Plan, price: Price, _annual: boolean, _trialDays: number | null) {
      if (price.priceId) return price.priceId;
      // o valor entra na chave: preço novo (ou cupom) é outro Price, e quem já assina segue no antigo.
      // O teste não entra: na Stripe ele vai no checkout, não no preço.
      const lookup = `${ns ? `${ns}:` : ''}${plan.name}-${price.interval}-${price.amount}`;
      const cache = precos.get(lookup);
      if (cache) return cache;
      const achado = await api<{ data: { id: string }[] }>('GET', '/v1/prices', { lookup_keys: [lookup], active: true, limit: 1 });
      let priceId = achado.data[0]?.id;
      if (!priceId) {
        // um Product por plano; os Prices (mensal, anual, valores antigos) ficam embaixo dele
        const productId = `${ns ? `${ns}_` : ''}${plan.name}`;
        const prod = await api('GET', `/v1/products/${encodeURIComponent(productId)}`, undefined, { opcional: true });
        if (!prod) await api('POST', '/v1/products', { id: productId, name: plan.title, description: plan.description || undefined, images: plan.imageUrl ? [plan.imageUrl] : undefined });
        priceId = (await api<{ id: string }>('POST', '/v1/prices', {
          product: productId,
          currency: 'brl',
          unit_amount: price.amount,
          recurring: RECORRENCIA[price.interval],
          lookup_key: lookup,
          nickname: `${plan.title} (${price.interval})`,
        })).id;
      }
      precos.set(lookup, priceId);
      return priceId;
    },

    async ensureCustomer(c) {
      const r = await api<{ id: string }>('POST', '/v1/customers', {
        email: c.email,
        name: c.name || undefined,
        metadata: { referenceId: c.referenceId },
      });
      return r.id;
    },

    async createCheckout(i) {
      const r = await api<{ id: string; url: string }>('POST', '/v1/checkout/sessions', {
        mode: 'subscription',
        customer: i.customerId,
        // sem payment_method_types: os métodos (cartão, boleto, Pix Automático) vêm do Dashboard
        line_items: [{ price: i.priceId, quantity: 1 }],
        client_reference_id: i.subscriptionId,
        subscription_data: {
          metadata: { subscriptionId: i.subscriptionId, referenceId: i.referenceId },
          trial_period_days: i.trialDays ?? undefined,
        },
        metadata: { subscriptionId: i.subscriptionId },
        locale: o.locale ?? 'pt-BR',
        success_url: i.successUrl,
        cancel_url: i.cancelUrl,
        integration_identifier: `${ns ? `${ns}_` : ''}premium_${[...randomBytes(8)].map((b) => String.fromCharCode(97 + (b % 26))).join('')}`,
      });
      return { checkoutId: r.id, url: r.url };
    },

    async expireCheckout(checkoutId) {
      await api('POST', `/v1/checkout/sessions/${encodeURIComponent(checkoutId)}/expire`);
    },

    async cancel(subId, opts) {
      if (opts?.atPeriodEnd) await api('POST', `/v1/subscriptions/${encodeURIComponent(subId)}`, { cancel_at_period_end: true });
      else await api('DELETE', `/v1/subscriptions/${encodeURIComponent(subId)}`);
    },

    async portal(i) {
      const r = await api<{ url: string }>('POST', '/v1/billing_portal/sessions', { customer: i.customerId, return_url: i.returnUrl, configuration: await configuracaoDoPortal() });
      return { url: r.url };
    },

    async findSubscription(subId) {
      const s = await api('GET', `/v1/subscriptions/${encodeURIComponent(subId)}`, undefined, { opcional: true });
      return s ? { checkoutId: null, externalId: typeof s.metadata?.subscriptionId === 'string' ? s.metadata.subscriptionId : null } : null;
    },

    async parseWebhook(w: WebhookInput) {
      const cab = w.headers['stripe-signature'];
      const assinatura = Array.isArray(cab) ? cab[0] : cab;
      if (!assinatura) throw new WebhookError('missing_webhook_signature', 401);
      const partes = assinatura.split(',').map((p) => p.split('='));
      const t = Number(partes.find(([k]) => k === 't')?.[1]);
      const v1s = partes.filter(([k]) => k === 'v1').map(([, v]) => v ?? '');
      if (!o.webhookSecret || !Number.isFinite(t) || !v1s.length) throw new WebhookError('invalid_webhook_signature', 401);
      const esperado = createHmac('sha256', o.webhookSecret).update(`${t}.${w.rawBody}`, 'utf8').digest('hex');
      if (!v1s.some((v) => iguais(v, esperado))) throw new WebhookError('invalid_webhook_signature', 401);
      if (Math.abs(now().getTime() / 1000 - t) > TOLERANCIA_S) throw new WebhookError('webhook_too_old', 401);

      let corpo: any;
      try {
        corpo = JSON.parse(w.rawBody);
      } catch {
        throw new WebhookError('invalid_webhook_body', 400);
      }
      if (typeof corpo?.id !== 'string' || typeof corpo?.type !== 'string') throw new WebhookError('invalid_webhook_body', 400);
      const obj = corpo.data?.object;
      const at = seg(corpo.created) ?? now();
      let event: BillingEvent;
      if (corpo.type === 'charge.refunded' || corpo.type === 'charge.dispute.closed') {
        // estorno total ou contestação perdida cortam o acesso; o parcial só entra no histórico; contestação aberta ou
        // ganha fica para o app (onEvent)
        const reembolso = corpo.type === 'charge.refunded';
        const corta = reembolso ? obj?.refunded === true || (obj?.amount > 0 && obj?.amount_refunded >= obj?.amount) : obj?.status === 'lost';
        const vale = corta || (reembolso && obj?.amount_refunded > 0);
        const achado = vale ? await assinaturaDoPagamento(id(obj?.payment_intent), reembolso ? obj?.id ?? null : id(obj?.charge)) : null;
        // reembolso: o total estornado até agora; contestação perdida: sem total (o valor dela não conta reembolso
        // anterior), e o core estorna o que sobrou do pagamento
        const valor = reembolso ? obj?.amount_refunded : null;
        event = achado
          ? { type: 'payment.reversed', providerCheckoutId: null, providerSubscriptionId: achado.sub, at, reason: reembolso ? 'refund' : 'dispute', partial: !corta, providerPaymentId: achado.invoice, amount: typeof valor === 'number' ? valor : null }
          : { type: 'ignored' };
      } else {
        event = translateStripeEvent(corpo.type, obj, corpo.data?.previous_attributes, at);
      }
      // o recibo que fica no banco (billing.events) não leva e-mail, nome nem endereço de quem paga: só ids e estado
      const recibo = { id: corpo.id, type: corpo.type, created: corpo.created, object: { id: obj?.id ?? null, object: obj?.object ?? null, status: obj?.status ?? null } };
      return { id: corpo.id, name: corpo.type, payload: recibo, event };
    },
  };
}
