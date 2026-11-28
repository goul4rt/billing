// Cliente do navegador (import '@ogoulart/billing/client'): só tipos e fetch, sem node:crypto.
import type { Interval, Status } from './types.ts';

export type PublicPlan = {
  name: string;
  title: string;
  description: string | null;
  price: { amount: number; interval: Interval };
  annual: { amount: number; interval: Interval } | null;
  limits: Record<string, number>;
  features: Record<string, boolean | number | null>;
  freeTrial: { days: number } | null;
};

/** Assinatura como chega pelo JSON (datas em ISO). */
export type ClientSubscription = {
  id: string;
  /** Gateway, ou concedida pelo app: 'trial', 'courtesy' (e o legado 'cortesia'). */
  provider: string;
  plan: string;
  annual: boolean;
  status: Status;
  periodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  canceledAt: string | null;
  endedAt: string | null;
  trialEnd: string | null;
};

/** `request(path, init)` é o fetch autenticado do app; devolve o JSON ou lança. */
export function createBillingClient(request: <T>(path: string, init?: { method?: string; json?: unknown }) => Promise<T>, prefix = '/v1/billing') {
  return {
    plans: () => request<{ enabled: boolean; provider: string | null; plans: PublicPlan[] }>(`${prefix}/plans`),
    access: (referenceId?: string) => request<{ active: boolean; plan: string | null; limits: Record<string, number> }>(`${prefix}/access${referenceId ? `?referenceId=${encodeURIComponent(referenceId)}` : ''}`),
    subscription: {
      list: (referenceId?: string) => request<{ subscriptions: ClientSubscription[]; latest: ClientSubscription | null }>(`${prefix}/subscription/list${referenceId ? `?referenceId=${encodeURIComponent(referenceId)}` : ''}`),
      /** Leva para o checkout do gateway (a não ser que `disableRedirect`). */
      async upgrade(i: { plan: string; annual?: boolean; coupon?: string; referenceId?: string; successUrl: string; cancelUrl: string; disableRedirect?: boolean }) {
        const { disableRedirect, ...json } = i;
        const r = await request<{ url: string; subscriptionId: string }>(`${prefix}/subscription/upgrade`, { method: 'POST', json });
        if (!disableRedirect) window.location.assign(r.url);
        return r;
      },
      cancel: (referenceId?: string) => request<{ subscription: ClientSubscription }>(`${prefix}/subscription/cancel`, { method: 'POST', json: { referenceId } }),
      portal: (i: { returnUrl: string; referenceId?: string }) => request<{ url: string }>(`${prefix}/subscription/portal`, { method: 'POST', json: i }),
    },
  };
}
