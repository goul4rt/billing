import { createHmac, timingSafeEqual } from 'node:crypto';
import { BillingError, WebhookError, type BillingEvent, type Interval, type Plan, type Price, type Provider, type WebhookInput } from './types.ts';

// AbacatePay API v2 (docs.abacatepay.com, conferido em 2026-11). Valores em centavos; envelope { data, error, success }.
const BASE = 'https://api.abacatepay.com/v2';

/** Chave pública que a AbacatePay usa no HMAC do corpo (publicada na doc de webhooks; não é segredo). */
export const ABACATEPAY_WEBHOOK_PUBLIC_KEY =
  't9dXRhHHo3yDEj5pVDYz0frf7q6bMKyMRmxxCPIPp3RCplBfXRxqlC6ZpiWmOqj4L63qEaeUOtrCI8P0VMUgo6iIga2ri9ogaHFs0WIIywSMg0q7RmBfybe1E5XJcfC4IW3alNqym0tXoAKkzvfEjZxV6bE0oG2zJrNNYmUCKZyV0KZ3JS8Votf9EAWWYdiDkMkpbMdPggfh1EqHlVkMiTady6jOR3hyzGEHrIz2Ret0xHKMbiqkr9HS1JhNHDX9';

const CICLO: Record<Interval, string> = { week: 'WEEKLY', month: 'MONTHLY', quarter: 'QUARTERLY', semester: 'SEMIANNUALLY', year: 'ANNUALLY' };

export type AbacatePayOptions = {
  apiKey: string;
  /** O `secret` cadastrado no webhook; chega em `?webhookSecret=`. É o que prova a origem. */
  webhookSecret: string;
  /** Padrão: cartão e Pix Automático. */
  methods?: ('CARD' | 'PIX')[];
  /** Tentativas de cobrança antes do cancelamento automático (padrão do gateway: 3, a cada 1 dia). */
  retryPolicy?: { maxRetry: number; retryEvery: number };
  /**
   * Prefixo do externalId dos produtos (ex.: 'hubgo'). Obrigatório quando dois apps dividem a mesma loja:
   * sem ele, planos com o mesmo nome e valor viram o mesmo produto.
   */
  namespace?: string;
  fetch?: typeof fetch;
};

function iguais(a: string, b: string) {
  const A = Buffer.from(a);
  const B = Buffer.from(b);
  return A.length === B.length && timingSafeEqual(A, B);
}

const data = (v: unknown) => {
  const d = typeof v === 'string' ? new Date(v) : null;
  return d && !Number.isNaN(d.getTime()) ? d : null;
};

/** Tradução de um evento v2 da AbacatePay. Só lê os campos usados (a doc pede para não validar o payload inteiro). */
export function traduzir(name: string, d: any, recebido: Date): BillingEvent {
  const sub = d?.subscription;
  const quando = data(d?.payment?.updatedAt) ?? data(sub?.updatedAt) ?? recebido;
  switch (name) {
    case 'subscription.completed':
    case 'subscription.trial_started':
      if (!sub?.id) return { type: 'ignored' };
      return {
        type: 'subscription.activated',
        providerSubscriptionId: sub.id,
        providerCheckoutId: d?.checkout?.id ?? null,
        providerCustomerId: d?.customer?.id ?? null,
        externalId: d?.checkout?.externalId ?? null,
        at: name === 'subscription.trial_started' ? data(sub.createdAt) ?? quando : quando,
        trialEnd: data(sub.trialEndsAt),
      };
    case 'subscription.renewed':
      return sub?.id ? { type: 'subscription.renewed', providerSubscriptionId: sub.id, at: quando } : { type: 'ignored' };
    case 'subscription.payment_failed':
      return sub?.id ? { type: 'subscription.payment_failed', providerSubscriptionId: sub.id, attempt: typeof d?.retryNumber === 'number' ? d.retryNumber : null } : { type: 'ignored' };
    case 'subscription.cancelled':
      return sub?.id
        ? { type: 'subscription.canceled', providerSubscriptionId: sub.id, at: data(sub.canceledAt) ?? quando, exhausted: sub.cancelledDueTo === 'max_payment_retries_exceeded' }
        : { type: 'ignored' };
    case 'checkout.refunded':
    case 'checkout.lost': {
      const id = d?.checkout?.id ?? d?.id;
      return typeof id === 'string' ? { type: 'payment.reversed', providerCheckoutId: id, at: recebido, reason: name === 'checkout.lost' ? 'dispute' : 'refund' } : { type: 'ignored' };
    }
    default:
      return { type: 'ignored' };
  }
}

export function abacatepay(o: AbacatePayOptions): Provider {
  const f = o.fetch ?? fetch;
  const precos = new Map<string, string>();

  async function api<T = any>(metodo: 'GET' | 'POST', caminho: string, corpo?: Record<string, unknown>): Promise<T> {
    const res = await f(BASE + caminho, {
      method: metodo,
      headers: { authorization: `Bearer ${o.apiKey}`, 'content-type': 'application/json', accept: 'application/json' },
      body: corpo ? JSON.stringify(corpo) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    const j = (await res.json().catch(() => null)) as { data?: T; error?: string | null; success?: boolean } | null;
    if (!res.ok || !j?.success) throw new BillingError('provider_error', 502, `abacatepay ${caminho}: ${res.status} ${j?.error ?? ''}`.trim());
    return j.data as T;
  }

  return {
    id: 'abacatepay',
    // cancelamento pela API é imediato no gateway; o core segura o acesso até o fim do período pago
    capabilities: { cancelAtPeriodEnd: false, portal: true },

    async ensurePrice(plan: Plan, price: Price, _annual: boolean, trialDays: number | null) {
      if (price.priceId) return price.priceId;
      // preço e teste entram na chave: mudar o valor (ou aplicar cupom) cria produto novo, e quem já assina segue no antigo
      const externalId = `${o.namespace ? `${o.namespace}:` : ''}${plan.name}-${price.interval}-${price.amount}${trialDays ? `-trial${trialDays}` : ''}`;
      const cache = precos.get(externalId);
      if (cache) return cache;
      const achados = await api<{ id: string }[]>('GET', `/products/list?externalId=${encodeURIComponent(externalId)}`);
      const id = achados?.[0]?.id ?? (await api<{ id: string }>('POST', '/products/create', {
        externalId,
        name: plan.title,
        description: plan.description,
        imageUrl: plan.imageUrl,
        price: price.amount,
        currency: 'BRL',
        cycle: CICLO[price.interval],
        ...(trialDays ? { trialDays } : {}),
      })).id;
      precos.set(externalId, id);
      return id;
    },

    async ensureCustomer(c) {
      // o gateway deduplica por CPF/CNPJ, e-mail ou celular e guarda o metadata do primeiro cadastro: não confie nele
      const r = await api<{ id: string }>('POST', '/customers/create', {
        email: c.email,
        ...(c.name ? { name: c.name } : {}),
        ...(c.taxId ? { taxId: c.taxId.replace(/\D/g, '') } : {}),
        ...(c.cellphone ? { cellphone: c.cellphone } : {}),
        metadata: { referenceId: c.referenceId },
      });
      return r.id;
    },

    async createCheckout(i) {
      const r = await api<{ id: string; url: string }>('POST', '/subscriptions/create', {
        items: [{ id: i.priceId, quantity: 1 }],
        customerId: i.customerId,
        externalId: i.subscriptionId,
        returnUrl: i.cancelUrl,
        completionUrl: i.successUrl,
        methods: o.methods ?? ['CARD', 'PIX'],
        metadata: { subscriptionId: i.subscriptionId },
        ...(o.retryPolicy ? { retryPolicy: o.retryPolicy } : {}),
      });
      return { checkoutId: r.id, url: r.url };
    },

    async cancel(id) {
      await api('POST', '/subscriptions/cancel', { id });
    },

    async portal(i) {
      // o portal da AbacatePay não tem URL de volta; returnUrl fica sem uso
      const r = await api<{ url: string }>('POST', '/customer-portal/create', { customerId: i.customerId, checkoutId: i.checkoutId });
      return { url: r.url };
    },

    async findSubscription(id) {
      const r = await api<{ checkoutId?: string | null; externalId?: string | null }>('GET', `/subscriptions/get?id=${encodeURIComponent(id)}`).catch(() => null);
      return r ? { checkoutId: r.checkoutId ?? null, externalId: r.externalId ?? null } : null;
    },

    parseWebhook(w: WebhookInput) {
      const segredo = w.query.webhookSecret ?? '';
      if (!o.webhookSecret || !iguais(segredo, o.webhookSecret)) throw new WebhookError('invalid_webhook_secret', 401);
      const cab = w.headers['x-webhook-signature'];
      const assinatura = Array.isArray(cab) ? cab[0] : cab;
      if (!assinatura) throw new WebhookError('missing_webhook_signature', 401);
      const esperado = createHmac('sha256', ABACATEPAY_WEBHOOK_PUBLIC_KEY).update(Buffer.from(w.rawBody, 'utf8')).digest('base64');
      if (!iguais(esperado, assinatura)) throw new WebhookError('invalid_webhook_signature', 401);
      let corpo: any;
      try {
        corpo = JSON.parse(w.rawBody);
      } catch {
        throw new WebhookError('invalid_webhook_body', 400);
      }
      if (typeof corpo?.id !== 'string' || typeof corpo?.event !== 'string') throw new WebhookError('invalid_webhook_body', 400);
      return { id: corpo.id, name: corpo.event, payload: corpo, event: traduzir(corpo.event, corpo.data, new Date()) };
    },
  };
}
