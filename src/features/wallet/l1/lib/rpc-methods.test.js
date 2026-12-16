import assert from 'node:assert/strict';
import test from 'node:test';
import { assertL1CallAllowed, L1_READ_METHODS, L1_SUBMIT_METHODS } from './rpc-methods.js';
test('tab RPC contract permits reads and quotes while locked, signed submits only while unlocked', () => {
  for (const method of [
    'vault_bridge_route', 'vault_bridge_status', 'account_assets', 'book_offers', 'account_offers',
    'offer_info', 'navcoin_bridge_routes', 'navcoin_bridge_supply_status', 'nav_reserve_proof_status',
    'asset_info', 'issuer_assets', 'pftl_uniswap_receipt', 'asset_fee_quote', 'offer_fee_quote',
    'owned_objects', 'fastpay_fee_quote', 'fastpay_recovery_committee',
    'owned_recovery_capabilities', 'owned_fence_status', 'owned_certificate', 'owned_recovery_status',
  ]) {
    assert.ok(L1_READ_METHODS.has(method));
    assert.doesNotThrow(() => assertL1CallAllowed(method, false));
  }
  for (const method of [
    'mempool_submit_signed_payment_v2_finality', 'mempool_submit_signed_asset_transaction',
    'mempool_submit_signed_asset_transaction_finality', 'mempool_submit_signed_offer_transaction_finality',
    'mempool_submit_fastlane_primary_finality',
    'owned_sign_v3', 'owned_apply_v3', 'owned_certify_v3', 'owned_unwrap_sign_v3', 'owned_unwrap_apply_v3',
  ]) {
    assert.ok(L1_SUBMIT_METHODS.has(method));
    assert.throws(() => assertL1CallAllowed(method, false), /Unlock/);
    assert.doesNotThrow(() => assertL1CallAllowed(method, true));
  }
  for (const method of [
    'mempool_submit_signed_offer_transaction', 'mempool_submit_signed_owned_deposit_finality',
    'owned_unwrap_sign', 'owned_unwrap_apply',
    'governance_activate', 'wallet_keygen',
    'wallet_sign_transfer', 'wallet_sign_owned_transfer', 'wallet_sign_owned_unwrap',
    'wrap_owned', 'unwrap_owned', 'unknown',
  ]) {
    assert.throws(() => assertL1CallAllowed(method, true), /not allowed/);
  }
});
