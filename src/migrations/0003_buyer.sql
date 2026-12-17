-- @ogoulart/billing 0.2 → 0.3: quem pagou (só essa pessoa abre o portal e cancela).
ALTER TABLE billing.subscriptions ADD COLUMN IF NOT EXISTS buyer_id text;
