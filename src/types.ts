// Contrato do @ogoulart/billing. Inspirado nos plugins de assinatura do Better Auth (Stripe/Chargebee):
// referenceId (usuário ou organização), ganchos de ciclo de vida. A diferença é que o gateway é um
// adaptador: o estado da assinatura é nosso, e o gateway só cobra e avisa. O catálogo (planos, gates,
// cupons) pode vir do código ou do banco, editado num painel.

export type Interval = 'week' | 'month' | 'quarter' | 'semester' | 'year';

export type Price = {
  /** Centavos (BRL). */
  amount: number;
  interval: Interval;
  /** Id do preço/produto no gateway. Sem ele, o adaptador cria ou acha pelo externalId. */
  priceId?: string;
};

/** Valor de um gate: liga/desliga, ou limite (`null` = sem limite). */
export type FeatureValue = boolean | number | null;

/** Gate declarado pelo app. O valor de cada plano mora no catálogo; o padrão vale para quem não tem plano. */
export type FeatureDef =
  | { type: 'flag'; default: boolean; label?: string; description?: string }
  | { type: 'limit'; default: number | null; label?: string; description?: string };

export type FeatureRegistry = Record<string, FeatureDef>;

export type Plan = {
  /** Identificador estável (vai para o banco e para o gateway como externalId). Minúsculas. */
  name: string;
  /** Nome que aparece no checkout e na fatura. */
  title: string;
  description?: string;
  imageUrl?: string;
  price: Price;
  /** Preço anual opcional: `upgrade({ annual: true })`. */
  annual?: Price;
  /** Valores dos gates (`FeatureRegistry`). O que faltar cai no padrão do registro. */
  features?: Record<string, FeatureValue>;
  /** @deprecated use `features`. Continua lido para compatibilidade. */
  limits?: Record<string, number>;
  /** Teste grátis no gateway (cartão). Um por referenceId, em qualquer plano. */
  freeTrial?: { days: number };
  /** Aparece na vitrine (`publicPlans`). Plano interno (teste, cortesia) fica `false`. Padrão: true. */
  public?: boolean;
  /** Arquivado: não vende mais; quem assina continua. */
  archived?: boolean;
  /** Ordem na vitrine. */
  sort?: number;
};

/**
 * - incomplete: checkout criado, ainda não pago
 * - trialing / active: com acesso
 * - past_due: cobrança do ciclo falhou, gateway ainda tentando (mantém acesso)
 * - canceled: encerrada; o acesso vai até `periodEnd`
 * - incomplete_expired: checkout abandonado
 */
export type Status = 'incomplete' | 'incomplete_expired' | 'trialing' | 'active' | 'past_due' | 'canceled';

export type Subscription = {
  id: string;
  referenceId: string;
  plan: string;
  annual: boolean;
  status: Status;
  /** Gateway (`abacatepay`), ou concedida pelo app: `trial`, `courtesy` (e o legado `cortesia`). */
  provider: string;
  providerCustomerId: string | null;
  providerSubscriptionId: string | null;
  providerCheckoutId: string | null;
  periodStart: Date | null;
  periodEnd: Date | null;
  /** Cancelada pela pessoa: não renova, mas o acesso vai até `periodEnd`. */
  cancelAtPeriodEnd: boolean;
  canceledAt: Date | null;
  endedAt: Date | null;
  trialStart: Date | null;
  trialEnd: Date | null;
  /** Valor cobrado por ciclo (com cupom), congelado na criação: mudar o catálogo não mexe em quem já assina. */
  amount: number | null;
  interval: Interval | null;
  coupon: string | null;
  /** Quem pagou (`User.id`). Só essa pessoa abre o portal e cancela; o cliente do gateway é dela. Nulo nas concedidas. */
  buyerId: string | null;
  createdAt: Date;
  updatedAt: Date;
};

/** Desconto válido em todas as cobranças da assinatura (Pix Automático não muda o valor depois). */
export type Coupon = {
  /** Maiúsculas, 3 a 32 de A-Z, 0-9, _ e -. */
  code: string;
  kind: 'percent' | 'fixed';
  /** percent: 1 a 99 (%). fixed: centavos. */
  value: number;
  /** Planos em que vale; `null` = todos. */
  plans: string[] | null;
  /** Usos no total; `null` = sem limite. Cada referência usa uma vez. */
  maxRedemptions: number | null;
  startsAt: Date | null;
  expiresAt: Date | null;
  active: boolean;
  notes: string | null;
  /** Cupom de uma revendedora: quem paga com ele, sem vínculo e sem nunca ter pago, vira cliente dela. */
  partnerId?: string | null;
  createdAt: Date;
};

/** Valor de gate fixado para uma referência, por cima do plano (cortesia, cliente especial, teste de módulo). */
export type Override = {
  referenceId: string;
  feature: string;
  value: FeatureValue;
  expiresAt: Date | null;
  note: string | null;
  createdAt: Date;
};

export type Customer = { referenceId: string; email: string; name?: string | null; taxId?: string | null; cellphone?: string | null };

/** Cobrança dita pelo gateway: o id do pagamento lá (fatura) e o valor em centavos. */
export type PaymentInfo = { id: string; amount: number };

/** Pagamento recebido ou estorno, um por cobrança do gateway. É o histórico de cobrança e a base da comissão. */
export type Payment = {
  id: string;
  referenceId: string;
  subscriptionId: string;
  provider: string;
  /** Id da cobrança no gateway (fatura). O estorno leva o id do pagamento que ele estorna. */
  providerPaymentId: string;
  kind: 'payment' | 'reversal';
  /** Centavos, sempre positivo (o tipo diz o sinal). */
  amount: number;
  at: Date;
  createdAt: Date;
};

/** Revendedora (parceira): traz referências e ganha comissão sobre o que elas pagam. Cadastrada pelo admin. */
export type Partner = {
  id: string;
  /** Id do usuário no app (no Delfus, o Discord id). Ela não pode indicar a si mesma. */
  userId: string;
  name: string;
  /** Código do link, maiúsculas (3 a 32 de A-Z, 0-9, _ e -). */
  code: string;
  /** Comissão em pontos-base (3000 = 30%). Mudar vale para os pagamentos seguintes. */
  commissionBps: number;
  /** Maior desconto (%) dos cupons que ela mesma cria. */
  maxCouponPercent: number;
  /** Testes que ela pode dar em 30 dias corridos. */
  trialQuota: number;
  active: boolean;
  endedAt: Date | null;
  /** Desligada com "encerrar comissões": pagamentos daqui em diante não geram comissão. */
  commissionsEndedAt: Date | null;
  createdAt: Date;
};

/** Vínculo de uma referência com uma revendedora. Uma referência tem no máximo um vivo (`endedAt` nulo). */
export type Referral = {
  id: string;
  referenceId: string;
  partnerId: string;
  source: 'link' | 'coupon' | 'admin';
  /** Quem aceitou (link), quem pagou (cupom) ou o admin. */
  acceptedBy: string;
  acceptedAt: Date;
  /** O dono deixou a revendedora ver a referência (o que "ver" mostra é do app). */
  viewAccess: boolean;
  viewAccessChangedAt: Date | null;
  /** Desfeito pelo admin: não gera mais comissão, e a referência pode ser vinculada de novo. */
  endedAt: Date | null;
};

/** Lançamento de comissão: positivo por pagamento, negativo por estorno. */
export type Commission = {
  id: string;
  partnerId: string;
  referenceId: string;
  paymentId: string;
  /** Centavos, com sinal. */
  amount: number;
  /** Taxa usada, congelada no lançamento. */
  bps: number;
  /** A partir de quando entra num repasse (pagamento + prazo de estorno; estorno, na hora). */
  availableAt: Date;
  payoutId: string | null;
  createdAt: Date;
};

/** Repasse feito pelo admin (Pix, transferência): junta os lançamentos disponíveis. */
export type Payout = {
  id: string;
  partnerId: string;
  amount: number;
  paidAt: Date;
  note: string | null;
  createdAt: Date;
};

/** Teste dado por uma revendedora (um por referência, para sempre). */
export type PartnerTrial = { referenceId: string; partnerId: string; subscriptionId: string; at: Date };

export type PartnerStore = {
  insertPayment(p: Omit<Payment, 'createdAt'>): Promise<void>;
  /** Pagamentos e estornos, mais antigos primeiro. */
  listPayments(f: { referenceIds?: string[]; providerPaymentId?: string; provider?: string }): Promise<Payment[]>;

  savePartner(p: Omit<Partner, 'createdAt'>): Promise<void>;
  getPartner(id: string): Promise<Partner | null>;
  partnerByCode(code: string): Promise<Partner | null>;
  /** A ativa daquele usuário (a desligada só por `listPartners`). */
  partnerByUser(userId: string): Promise<Partner | null>;
  listPartners(): Promise<Partner[]>;

  insertReferral(r: Referral): Promise<void>;
  updateReferral(id: string, patch: Partial<Pick<Referral, 'viewAccess' | 'viewAccessChangedAt' | 'endedAt'>>): Promise<void>;
  /** O vínculo vivo da referência. */
  activeReferral(referenceId: string): Promise<Referral | null>;
  /** Vivos e desfeitos, mais novos primeiro. */
  listReferrals(f: { partnerId?: string; referenceId?: string }): Promise<Referral[]>;

  insertCommission(c: Omit<Commission, 'createdAt'>): Promise<void>;
  listCommissions(f: { partnerId?: string; paymentId?: string }): Promise<Commission[]>;
  insertPayout(p: Omit<Payout, 'createdAt'>, commissionIds: string[]): Promise<void>;
  listPayouts(partnerId: string): Promise<Payout[]>;

  insertPartnerTrial(t: PartnerTrial): Promise<void>;
  partnerTrial(referenceId: string): Promise<PartnerTrial | null>;
  countPartnerTrials(partnerId: string, since: Date): Promise<number>;
};

/** Evento do gateway já traduzido. O adaptador só traduz; quem decide o estado é o core. */
export type BillingEvent =
  | { type: 'subscription.activated'; providerSubscriptionId: string; providerCheckoutId: string | null; providerCustomerId: string | null; externalId: string | null; at: Date; trialEnd: Date | null }
  /** `periodEnd`: fim do período que o gateway acabou de cobrar, quando ele diz (Stripe). Sem ele, o core soma o intervalo. */
  | { type: 'subscription.renewed'; providerSubscriptionId: string; at: Date; periodEnd?: Date | null; /** O que foi cobrado nesta renovação, quando o gateway diz. */ payment?: PaymentInfo | null }
  /**
   * Cobrança que não é renovação (primeira fatura, fim antecipado do teste): só registra o pagamento, sem mexer
   * no estado. `externalId` acha a assinatura quando o pagamento chega antes da ativação.
   */
  | { type: 'payment.succeeded'; providerSubscriptionId: string; externalId?: string | null; at: Date; payment: PaymentInfo }
  /** Cancelamento no fim do período marcado (ou desfeito) fora do app, ex.: portal do gateway. */
  | { type: 'subscription.cancel_scheduled'; providerSubscriptionId: string; cancelAtPeriodEnd: boolean; at: Date }
  | { type: 'subscription.payment_failed'; providerSubscriptionId: string; attempt: number | null }
  /**
   * `exhausted`: o gateway desistiu de cobrar (fim das retentativas); acesso termina já.
   * `stillOpen`: o gateway deixou a assinatura aberta sem pagamento (Stripe: `unpaid`, `paused`); o core manda cancelar.
   */
  | { type: 'subscription.canceled'; providerSubscriptionId: string; at: Date; exhausted: boolean; stillOpen?: boolean }
  /**
   * Estorno ou chargeback: acesso termina já, menos no estorno parcial (`partial`), que só fica registrado.
   * O gateway diz o checkout (AbacatePay) ou a assinatura (Stripe). Com `providerPaymentId` e `amount` (total
   * estornado daquele pagamento até agora), o estorno entra no histórico de pagamentos. `amount` nulo num estorno
   * que não é parcial (contestação perdida): estorna o que sobrou do pagamento.
   */
  | { type: 'payment.reversed'; providerCheckoutId: string | null; providerSubscriptionId?: string | null; at: Date; reason: 'refund' | 'dispute'; partial?: boolean; providerPaymentId?: string | null; amount?: number | null }
  | { type: 'ignored' };

export type WebhookInput = { rawBody: string; headers: Record<string, string | string[] | undefined>; query: Record<string, string | undefined> };

export type ParsedWebhook = { id: string; name: string; payload: unknown; event: BillingEvent };

export type Provider = {
  id: string;
  capabilities: {
    /** O gateway sabe cancelar só no fim do ciclo (Stripe sim; AbacatePay cancela na hora). */
    cancelAtPeriodEnd: boolean;
    portal: boolean;
  };
  /** Cria (ou acha) o produto/preço e devolve o id. Idempotente: o valor entra na chave (cupom = outro produto). */
  ensurePrice(plan: Plan, price: Price, annual: boolean, trialDays: number | null): Promise<string>;
  ensureCustomer(customer: Customer): Promise<string>;
  createCheckout(input: {
    subscriptionId: string;
    /** Dono da assinatura (usuário, organização, servidor). */
    referenceId: string;
    priceId: string;
    customerId: string;
    /** Teste grátis do gateway, quando o core decidiu dar (um por referência). Quem põe o teste no produto ignora. */
    trialDays: number | null;
    successUrl: string;
    cancelUrl: string;
  }): Promise<{ checkoutId: string; url: string }>;
  /**
   * Cancela no gateway: sem cobranças futuras. `atPeriodEnd` (cancelamento pela pessoa): quem sabe, deixa a
   * assinatura viva até o fim do período pago; sem ele (troca de plano, estorno), encerra já.
   */
  cancel(providerSubscriptionId: string, opts?: { atPeriodEnd?: boolean }): Promise<void>;
  /**
   * Invalida um checkout aberto e ainda não pago (a pessoa abriu outro). Sem isso o link antigo continua
   * pagável e vira segunda cobrança. Pode lançar se o checkout já foi concluído: o core segue.
   */
  expireCheckout?(checkoutId: string): Promise<void>;
  portal(input: { customerId: string; checkoutId: string; returnUrl: string }): Promise<{ url: string }>;
  /** Lança `WebhookError` se o segredo ou a assinatura não batem. Pode ir à API (ex.: achar a assinatura de um estorno). */
  parseWebhook(input: WebhookInput): ParsedWebhook | Promise<ParsedWebhook>;
  /** Recupera o vínculo quando o evento chega sem o checkout (ex.: trial_started). */
  findSubscription?(providerSubscriptionId: string): Promise<{ checkoutId: string | null; externalId: string | null } | null>;
};

export type Store = {
  insert(s: Omit<Subscription, 'createdAt' | 'updatedAt'>): Promise<Subscription>;
  update(id: string, patch: Partial<Omit<Subscription, 'id' | 'createdAt' | 'updatedAt'>>): Promise<Subscription>;
  byId(id: string): Promise<Subscription | null>;
  byProviderSubscription(provider: string, providerSubscriptionId: string): Promise<Subscription | null>;
  byProviderCheckout(provider: string, providerCheckoutId: string): Promise<Subscription | null>;
  /** Mais recentes primeiro. */
  list(referenceId: string): Promise<Subscription[]>;
  /** Grava o evento cru. `false` se o id já existia (retentativa do gateway). */
  recordEvent(provider: string, id: string, name: string, payload: unknown): Promise<boolean>;
  /** Tudo dentro de `fn` vê o mesmo snapshot e trava a referência (evita duas assinaturas ativas). */
  transaction<T>(fn: (store: Store) => Promise<T>): Promise<T>;
  lockReference(referenceId: string): Promise<void>;
  /** Catálogo editável (planos, cupons, overrides). Sem ele, os planos vêm de `plans` no código. */
  catalog?: CatalogStore;
  /** Pagamentos, revendedoras, vínculos e comissão. Sem ele, nada disso é registrado. */
  partners?: PartnerStore;
};

export type SubscriptionFilter = { status?: Status[]; referenceId?: string; plan?: string; /** Quem pagou (para a pessoa achar as próprias). */ buyerId?: string; limit?: number; offset?: number };

export type CatalogStore = {
  listPlans(): Promise<Plan[]>;
  getPlan(name: string): Promise<Plan | null>;
  savePlan(plan: Plan): Promise<void>;
  listCoupons(): Promise<Coupon[]>;
  getCoupon(code: string): Promise<Coupon | null>;
  saveCoupon(coupon: Omit<Coupon, 'createdAt'>): Promise<void>;
  /** Assinaturas que usaram o cupom (fora checkout aberto/abandonado); com `referenceId`, só as dela. */
  couponUses(code: string, referenceId?: string): Promise<number>;
  listOverrides(referenceId: string): Promise<Override[]>;
  setOverride(o: Omit<Override, 'createdAt'>): Promise<void>;
  deleteOverride(referenceId: string, feature: string): Promise<void>;
  listSubscriptions(filter: SubscriptionFilter): Promise<Subscription[]>;
};

export type Action = 'upgrade-subscription' | 'list-subscription' | 'cancel-subscription' | 'billing-portal';

export type Hooks = {
  onSubscriptionComplete?(ctx: { subscription: Subscription; plan: Plan }): Promise<void> | void;
  onSubscriptionUpdate?(ctx: { subscription: Subscription; event: BillingEvent }): Promise<void> | void;
  onSubscriptionCancel?(ctx: { subscription: Subscription; byUser: boolean }): Promise<void> | void;
  onPaymentFailed?(ctx: { subscription: Subscription; attempt: number | null }): Promise<void> | void;
  onTrialStart?(ctx: { subscription: Subscription }): Promise<void> | void;
  /** Troca de plano concluída: `replaced` são as assinaturas antigas encerradas (já canceladas no gateway). */
  onPlanChange?(ctx: { subscription: Subscription; replaced: Subscription[] }): Promise<void> | void;
  /** Todo evento recebido, inclusive os que o core ignora. */
  onEvent?(ctx: { name: string; payload: unknown }): Promise<void> | void;
};

export class BillingError extends Error {
  code: string;
  status: number;
  constructor(code: string, status = 400, message = code) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export class WebhookError extends BillingError {}
