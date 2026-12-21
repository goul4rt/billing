-- @ogoulart/billing 0.3 → 0.4: pagamentos (todo app) e revendedoras (vínculo, comissão, repasse, teste dado por elas).
-- Rodar antes de subir o app com a 0.4. Tudo novo e aditivo: nada existente muda de forma.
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
