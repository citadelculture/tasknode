export const L1_READ_METHODS = new Set([
  'status', 'fee', 'server_info', 'validators', 'account', 'account_tx',
  'account_assets', 'account_lines', 'asset_info', 'issuer_assets',
  'vault_bridge_route', 'vault_bridge_status', 'navcoin_bridge_routes',
  'navcoin_bridge_supply_status', 'nav_reserve_proof_status', 'pftl_uniswap_receipt',
  'book_offers', 'account_offers', 'offer_info', 'receipts', 'receipt', 'tx',
  'transfer_fee_quote', 'asset_fee_quote', 'offer_fee_quote',
  'owned_objects', 'fastpay_fee_quote', 'fastpay_recovery_committee',
  'owned_recovery_capabilities', 'owned_fence_status', 'owned_certificate',
  'owned_recovery_status',
  'wallet_subscribe', 'wallet_unsubscribe',
]);
export const L1_SUBMIT_METHODS = new Set([
  'mempool_submit_signed_transfer_finality',
  'mempool_submit_signed_payment_v2_finality',
  'mempool_submit_signed_asset_transaction',
  'mempool_submit_signed_asset_transaction_finality',
  'mempool_submit_signed_offer_transaction_finality',
  'mempool_submit_fastlane_primary_finality',
  'owned_sign_v3',
  'owned_apply_v3',
  'owned_certify_v3',
  'owned_unwrap_sign_v3',
  'owned_unwrap_apply_v3',
]);

export function assertL1CallAllowed(method, unlocked) {
  if (L1_READ_METHODS.has(method)) return;
  if (!L1_SUBMIT_METHODS.has(method)) throw new Error('L1 method is not allowed');
  if (!unlocked) throw new Error('Unlock your L1 wallet before submitting');
}
