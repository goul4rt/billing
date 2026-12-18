-- @ogoulart/billing: assinaturas, eventos do gateway e catálogo (planos, cupons, overrides). Esquema completo da 0.2;
-- quem vem da 0.1 roda migrations/0002_catalog.sql.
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
