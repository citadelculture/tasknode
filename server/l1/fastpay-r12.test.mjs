import test from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import * as fp from './fastpay-order.js';
import { createConfiguredFastPayDriver, createFastPayL1RpcClient } from './fastpay-config.js';
import { resolveValidatedCommitteeMetadata, verifyOptionDFastPayCertificate } from './fastpay-rpc-transport.js';
import { generateMlDsa87Keypair, generateXWingKeypair } from './message-protocol.js';
import { makeTestCommittee, optionDAddr, sha256Buf, sha384Hex } from './fastpay-test-helpers.mjs';
import * as wallet from '../../src/features/wallet/l1/lib/fastpay.js';

test('committee thresholds come from the roster or declared count, including when quorum is omitted', () => {
  for (let n = 1; n <= 25; n++) {
    const q = Math.floor(2 * n / 3) + 1;
    const members = Array.from({ length: n }, (_, id) => ({ validator_id: 'v' + id }));
    assert.equal(fp.validateFastPayCommitteeBounds({ committeeSize: n }).quorum, q);
    assert.equal(wallet.fastpayQuorumThreshold(n), q);
    assert.equal(resolveValidatedCommitteeMetadata({ members }).quorum, q);
    assert.equal(resolveValidatedCommitteeMetadata(null, { validator_count: n }).quorum, q);
    assert.throws(() => resolveValidatedCommitteeMetadata({ members, quorum: q - 1 }), /quorum_invalid/);
    assert.throws(() => resolveValidatedCommitteeMetadata({ members, quorum: n + 1 }), /quorum_invalid/);
  }
  assert.throws(() => resolveValidatedCommitteeMetadata({ committee_size: 26 }), /committee_exceeds/);
  assert.throws(() => resolveValidatedCommitteeMetadata({ quorum: 5 }), /committee_size/);
  assert.throws(() => resolveValidatedCommitteeMetadata({ validators: [{}] }), /validator_id_invalid/);
  assert.equal(fp.FASTPAY_OPTION_D_MAX_COMMITTEE_SIZE, 25);
  assert.equal(fp.FASTPAY_OPTION_D_QUORUM, 17);
  assert.equal(fp.FASTPAY_OPTION_D_MAX_INPUTS, 64);
});

for (const [size, quorum] of [[6, 5], [7, 5], [25, 17]]) {
  test(`configured HTTP payout, ML-DSA-87 verification and fee floor for ${quorum}/${size}`, async () => {
    const chainId = 'postfiat-testnet-fixture';
    const genesisHash = sha384Hex('genesis');
    const registryId = sha384Hex('registry');
    const committee = makeTestCommittee(size);
    const snapshot = committee.asLiveCommitteeResponse({ chainId, genesisHash, registryId });
    delete snapshot.committee.quorum;
    const payoutAccount = optionDAddr('sender');
    const recipientAccount = optionDAddr('recipient');
    const store = new fp.InMemoryFastPayPayoutStore([
      { objectId: sha256Buf('funding').toString('hex'), valueAtoms: 200_000_000n, version: 1, nonce: 0 },
    ]);
    let certificate, requests = 0;
    const driver = createConfiguredFastPayDriver({
      TASKNODE_L1_ONLY: 'true', TASKNODE_L1_CHAIN_ID: chainId, POSTFIAT_GENESIS_HASH: genesisHash,
      TASKNODE_FASTPAY_REGISTRY_ID: registryId, TASKNODE_L1_RPC_URL: 'https://fixture.invalid',
    }, null, {
      store, payoutAccount, pinEnvelope: async ({ cid }) => ({ ok: true, cid }),
      payoutSigner: { ...generateMlDsa87Keypair(sha256Buf('sender'), { account: payoutAccount }), keyEpoch: 1 },
      fetchImpl: async (url, { body }) => {
        assert.equal(url, 'https://fixture.invalid/');
        const { method, params } = JSON.parse(body);
        let result;
        if (method === 'fastpay_recovery_committee') result = snapshot;
        else if (method === 'owned_recovery_capabilities') result = { validator_count: size };
        else if (method === 'owned_sign_v3') {
          requests++;
          const { order } = JSON.parse(params.order_json);
          result = { validator_id: params.validator_id, signature_hex: committee.signVote(params.validator_id, order) };
        } else {
          assert.equal(method, 'owned_apply_v3');
          certificate = JSON.parse(params.cert_json);
          result = { certificate_final: true, certificate_id: fp.fastpayTransferCertificateDigestV3(certificate), block_height: 2240 };
        }
        return Response.json({ ok: true, result });
      },
    });
    assert.equal(driver.chainId, chainId);
    const paid = await driver.executePayout({
      payoutId: 'fixture', taskId: 'fixture', recipientAccount,
      recipientPubkeyHex: generateMlDsa87Keypair(sha256Buf('recipient'), { account: recipientAccount }).publicKeyHex,
      recipientXWingPublicKey: generateXWingKeypair(sha256Buf('xwing')).publicKey,
      amountAtoms: 10_000_000n,
    });
    assert.equal(paid.ok, true);
    assert.equal(requests, size);
    assert.equal(certificate.votes.length, quorum);
    const { order } = certificate;
    assert.equal(order.domain.genesis_hash, genesisHash);
    const orderHash = fp.fastpayTransferOrderDigestV3(order);
    const verify = (votes, roster = snapshot) => verifyOptionDFastPayCertificate({
      certificate: { ...certificate, votes }, orderHash, committee: roster,
    });
    assert.equal(verify(certificate.votes.slice(1)).reason, 'certificate_quorum_not_met');
    // Every committee size pays fee-schedule-v1 for the whole certificate; the live six-validator network refuses less.
    const bytes = Buffer.byteLength(JSON.stringify(certificate));
    assert.ok(BigInt(order.fee) >= wallet.fastpayMinimumFeeAtoms({ fullCertBytes: bytes, quorumVotes: quorum, outputs: 2 }));
    assert.ok(BigInt(order.fee) > fp.fastpayMinimumFeeAtoms({ weightBytes: fp.ownedTransferV3SigningBytes(order).length }));
    if (size === 25) {
      assert.ok(bytes > 131_072);
      assert.equal(verify(committee.signVotes(order, 25)).validVotes, 25);
      assert.equal(verify(certificate.votes.slice(0, 5), { ...committee.asCommitteeArg(), committeeSize: 6, quorum: 5 }).ok, false);
      const inputs = Array.from({ length: 64 }, (_, i) => ({ id: sha256Buf(i).toString('hex'), version: 0 }));
      const full = { ...order, inputs, fee: 10000 };
      assert.equal(fp.validateFastPayOrderBounds(full, { committeeSize: size, signedOrderBytes: Buffer.alloc(131072) }).inputs, 64);
      assert.throws(() => fp.validateFastPayOrderBounds(full, { signedOrderBytes: Buffer.alloc(131073) }), /131072/);
      assert.throws(() => fp.validateFastPayOrderBounds({ ...full, inputs: inputs.concat(order.inputs) }), /inputs_exceed_cap/);
    }
  });
}

test('compact transfer and unwrap reveals have their own 128 KiB filing limit', () => {
  for (const size of [88_967, 86_442, 131_072]) {
    assert.equal(fp.validateFastPayFilingBytes(Buffer.alloc(size)), size);
  }
  assert.throws(() => fp.validateFastPayFilingBytes(Buffer.alloc(131_073)), /131072/);
});

test('HTTP certificate and signed order caps are independent UTF-8 byte limits', async () => {
  const rpc = createFastPayL1RpcClient({ TASKNODE_FASTPAY_RPC_URL: 'https://fixture.invalid' }, {
    fetchImpl: async (_, { body }) => Response.json({ result: JSON.parse(body).params.cert_json?.length }),
  });
  for (const bytes of [178635, 173498, 512 * 1024]) {
    const cert_json = JSON.stringify({ data: 'a'.repeat(bytes - 11) });
    assert.equal(await rpc('owned_apply_v3', { cert_json }), bytes);
  }
  await assert.rejects(rpc('owned_apply_v3', { cert_json: 'é'.repeat(262145) }), /too_large/);
  await assert.rejects(rpc('owned_sign_v3', { order_json: 'x'.repeat(131073) }), /too_large/);
});

test('public domain and governed IDs follow server env across wallet, account and payout modules', () => {
  const env = {
    POSTFIAT_CHAIN_ID: 'fixture-chain', POSTFIAT_GENESIS_HASH: '11'.repeat(48),
    POSTFIAT_PFUSDC_ASSET_ID: '22'.repeat(48), POSTFIAT_PFUSDC_SOLANA_SERIES_ID: '33'.repeat(48),
  };
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import * as wallet from './src/features/wallet/l1/lib/utils.js';
    import { DEFAULT_FASTPAY_CHAIN_ID } from './server/l1/fastpay-order.js';
    import { configuredPqChainId } from './server/l1/context-pq.js';
    import { DEFAULT_OPTION_D_CHAIN_ID } from './server/repositories/account-wallets.js';
    import { POSTFIAT_TESTNET_1_GENESIS_HASH } from './server/l1/nft-carryover.js';
    for (const value of [wallet.CHAIN_ID, DEFAULT_FASTPAY_CHAIN_ID, configuredPqChainId(), DEFAULT_OPTION_D_CHAIN_ID]) {
      assert.equal(value, process.env.POSTFIAT_CHAIN_ID);
    }
    assert.equal(wallet.GENESIS_HASH, process.env.POSTFIAT_GENESIS_HASH);
    assert.equal(POSTFIAT_TESTNET_1_GENESIS_HASH, wallet.GENESIS_HASH);
    assert.equal(wallet.PFUSDC_ASSET_ID, process.env.POSTFIAT_PFUSDC_ASSET_ID);
    assert.equal(wallet.PFUSDC_SOLANA_SERIES_ID, process.env.POSTFIAT_PFUSDC_SOLANA_SERIES_ID);
  `], { cwd: new URL('../../', import.meta.url), env });
});
