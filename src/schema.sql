-- @ogoulart/billing: assinaturas, eventos do gateway e catálogo (planos, cupons, overrides). Esquema completo da 0.4;
-- quem vem de versão anterior roda as migrations/ em ordem (0002, 0003, 0004).
-- reference_id é texto livre (usuário, organização): sem FK, para o pacote servir a qualquer app.
-- O histórico fica quando a conta some (obrigação fiscal); a conta é cancelada no gateway antes (billing.cancelAll).
CREATE SCHEMA IF NOT EXISTS billing;
--> statement-breakpoint
CREATE TABLE billing.subscriptions (
  id uuid PRIMARY KEY,
  reference_id text NOT NULL,
  plan text NOT NULL,
  annual boolean NOT NULL DEFAULT false,
  status text NOT NULL CHECK (status IN ('incomplete', 'incomplete_expired', 'trialing', 'active', 'past_due', 'canceled')),
  provider text NOT NULL,
  provider_customer_id text,
  provider_subscription_id text,
  provider_checkout_id text,
  period_start timestamptz,
  period_end timestamptz,
  cancel_at_period_end boolean NOT NULL DEFAULT false,
  canceled_at timestamptz,
  ended_at timestamptz,
  trial_start timestamptz,
  trial_end timestamptz,
  amount int,
  "interval" text CHECK ("interval" IN ('week', 'month', 'quarter', 'semester', 'year')),
  coupon text,
  buyer_id text, -- quem pagou (id do usuário no app); só essa pessoa abre o portal e cancela
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(), -- não now(): sob a trava, a ordem é a de chegada
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_subscription_id),
  UNIQUE (provider, provider_checkout_id)
);
--> statement-breakpoint
CREATE INDEX billing_subscriptions_reference ON billing.subscriptions (reference_id, created_at DESC);
--> statement-breakpoint
-- Um por entrega do gateway: o id repetido é retentativa e vira no-op. Guarda o corpo cru como recibo.
CREATE TABLE billing.events (
  provider text NOT NULL,
  id text NOT NULL,
  name text NOT NULL,
  payload jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, id)
);
--> statement-breakpoint
CREATE INDEX billing_subscriptions_coupon ON billing.subscriptions (coupon) WHERE coupon IS NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS billing.plans (
  name text PRIMARY KEY,
  title text NOT NULL,
  description text,
  price_amount int NOT NULL CHECK (price_amount >= 0),
  price_interval text NOT NULL CHECK (price_interval IN ('week', 'month', 'quarter', 'semester', 'year')),
  annual_amount int CHECK (annual_amount >= 0),
  trial_days int CHECK (trial_days BETWEEN 1 AND 90),
  -- valores dos gates do app ({ "crm": true, "usuarios": 3 }); o que faltar cai no padrão do código
  features jsonb NOT NULL DEFAULT '{}',
  public boolean NOT NULL DEFAULT true,
  archived boolean NOT NULL DEFAULT false,
  sort int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
-- Desconto em todas as cobranças da assinatura (Pix Automático não muda o valor depois de criada).
CREATE TABLE IF NOT EXISTS billing.coupons (
  code text PRIMARY KEY CHECK (code ~ '^[A-Z0-9_-]{3,32}$'),
  kind text NOT NULL CHECK (kind IN ('percent', 'fixed')),
  value int NOT NULL CHECK (value > 0),
  plans jsonb,
  max_redemptions int CHECK (max_redemptions > 0),
  starts_at timestamptz,
  expires_at timestamptz,
  active boolean NOT NULL DEFAULT true,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
-- Gate fixado para uma referência, por cima do plano.
CREATE TABLE IF NOT EXISTS billing.overrides (
  reference_id text NOT NULL,
  feature text NOT NULL,
  value jsonb NOT NULL,
  expires_at timestamptz,
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (reference_id, feature)
);
--> statement-breakpoint
-- 0.4: pagamentos e revendedoras (o mesmo que migrations/0004_partners.sql).
-- Cada pagamento ou estorno do gateway, uma linha. O valor é sempre positivo; `kind` diz o sinal.
CREATE TABLE IF NOT EXISTS billing.payments (
  id uuid PRIMARY KEY,
  reference_id text NOT NULL,
  subscription_id uuid NOT NULL,
  provider text NOT NULL,
  provider_payment_id text NOT NULL, -- fatura no gateway; o estorno leva o id do pagamento que estorna
  kind text NOT NULL CHECK (kind IN ('payment', 'reversal')),
  amount int NOT NULL CHECK (amount > 0),
  at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS billing_payments_once ON billing.payments (provider, provider_payment_id) WHERE kind = 'payment';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS billing_payments_reference ON billing.payments (reference_id, at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS billing_payments_provider ON billing.payments (provider, provider_payment_id);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS billing.partners (
  id uuid PRIMARY KEY,
  user_id text NOT NULL, -- id do usuário no app
  name text NOT NULL,
  code text NOT NULL UNIQUE CHECK (code ~ '^[A-Z0-9_-]{3,32}$'),
  commission_bps int NOT NULL CHECK (commission_bps BETWEEN 0 AND 10000),
  max_coupon_percent int NOT NULL CHECK (max_coupon_percent BETWEEN 0 AND 99),
  trial_quota int NOT NULL CHECK (trial_quota >= 0),
  active boolean NOT NULL DEFAULT true,
  ended_at timestamptz,
  commissions_ended_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS billing_partners_active_user ON billing.partners (user_id) WHERE active;
--> statement-breakpoint
-- Uma referência tem no máximo um vínculo vivo; os desfeitos ficam de histórico.
CREATE TABLE IF NOT EXISTS billing.referrals (
  id uuid PRIMARY KEY,
  reference_id text NOT NULL,
  partner_id uuid NOT NULL REFERENCES billing.partners (id),
  source text NOT NULL CHECK (source IN ('link', 'coupon', 'admin')),
  accepted_by text NOT NULL,
  accepted_at timestamptz NOT NULL,
  view_access boolean NOT NULL DEFAULT false,
  view_access_changed_at timestamptz,
  ended_at timestamptz
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS billing_referrals_alive ON billing.referrals (reference_id) WHERE ended_at IS NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS billing_referrals_partner ON billing.referrals (partner_id);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS billing.payouts (
  id uuid PRIMARY KEY,
  partner_id uuid NOT NULL REFERENCES billing.partners (id),
  amount int NOT NULL CHECK (amount > 0),
  paid_at timestamptz NOT NULL,
  note text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
--> statement-breakpoint
-- Positivo por pagamento, negativo por estorno; entra num repasse a partir de available_at.
CREATE TABLE IF NOT EXISTS billing.commissions (
  id uuid PRIMARY KEY,
  partner_id uuid NOT NULL REFERENCES billing.partners (id),
  reference_id text NOT NULL,
  payment_id uuid NOT NULL REFERENCES billing.payments (id),
  amount int NOT NULL,
  bps int NOT NULL,
  available_at timestamptz NOT NULL,
  payout_id uuid REFERENCES billing.payouts (id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS billing_commissions_partner ON billing.commissions (partner_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS billing_commissions_payment ON billing.commissions (payment_id);
--> statement-breakpoint
-- Teste dado por revendedora: um por referência, para sempre.
CREATE TABLE IF NOT EXISTS billing.partner_trials (
  reference_id text PRIMARY KEY,
  partner_id uuid NOT NULL REFERENCES billing.partners (id),
  subscription_id uuid NOT NULL,
  at timestamptz NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS billing_partner_trials_partner ON billing.partner_trials (partner_id, at);
--> statement-breakpoint
ALTER TABLE billing.coupons ADD COLUMN IF NOT EXISTS partner_id uuid REFERENCES billing.partners (id);
