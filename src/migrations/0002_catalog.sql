-- @ogoulart/billing 0.1 → 0.2: valor congelado na assinatura, catálogo editável (planos, cupons, overrides).
ALTER TABLE billing.subscriptions ADD COLUMN IF NOT EXISTS amount int;
--> statement-breakpoint
ALTER TABLE billing.subscriptions ADD COLUMN IF NOT EXISTS "interval" text CHECK ("interval" IN ('week', 'month', 'quarter', 'semester', 'year'));
--> statement-breakpoint
ALTER TABLE billing.subscriptions ADD COLUMN IF NOT EXISTS coupon text;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS billing_subscriptions_coupon ON billing.subscriptions (coupon) WHERE coupon IS NOT NULL;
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
