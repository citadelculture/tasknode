-- A FastPay payout whose order the chain cancelled is recorded as 'cancelled'. The store has written that status
-- since the cancellation path was added, but the table's check never listed it, so the write was refused.

ALTER TABLE l1_fastpay_payouts DROP CONSTRAINT IF EXISTS l1_fastpay_payouts_status_check;
ALTER TABLE l1_fastpay_payouts ADD CONSTRAINT l1_fastpay_payouts_status_check
  CHECK (status IN ('order_persisted', 'submitting', 'submit_unknown', 'fallback_unknown', 'confirmed', 'cancelled'));
