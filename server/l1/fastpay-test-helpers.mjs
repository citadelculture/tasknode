import { createHash } from "node:crypto";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { generateMlDsa87Keypair } from "./message-protocol.js";
import {
  DEFAULT_FASTPAY_CHAIN_ID,
  validateFastPayCommitteeBounds,
  OWNED_CERTIFICATE_DOMAIN_SCHEMA_V3,
  OWNED_TRANSFER_CONTEXT_V3,
  fastpayTransferCertificateDigestV3,
  ownedTransferV3SigningBytes,
} from "./fastpay-order.js";

export function sha256Buf(label) {
  return createHash("sha256").update(String(label), "utf8").digest();
}

export function sha384Hex(label) {
  return createHash("sha3-384").update(String(label), "utf8").digest("hex");
}

export function optionDAddr(label) {
  return `pf${sha256Buf(`option-d-root:${label}`).toString("hex")}`;
}

export function optionDChainConfig(committeeSize = 7) {
  return {
    fastpayDomain: {
      schema: OWNED_CERTIFICATE_DOMAIN_SCHEMA_V3,
      chain_id: DEFAULT_FASTPAY_CHAIN_ID,
      genesis_hash: sha384Hex("genesis:postfiat-testnet-1"),
      protocol_version: 1,
      registry_id: sha384Hex("registry:postfiat-testnet-1"),
    },
    fastpayRecoveryWindow: async () => ({
      committee_epoch: 5,
      committee_size: committeeSize,
      quorum: validateFastPayCommitteeBounds({ committeeSize }).quorum,
      valid_from_height: 5000,
      expires_at_height: 5100,
      recovery_closes_at_height: 5200,
    }),
  };
}

export function makeTestCommittee(size = 7, prefix = "val") {
  const members = Array.from({ length: size }, (_, i) => {
    const validatorId = `${prefix}-${i + 1}`;
    const kp = generateMlDsa87Keypair(sha256Buf(`committee-seed:${validatorId}`));
    return {
      validatorId,
      validator_id: validatorId,
      algorithm_id: "ML-DSA-87",
      publicKeyHex: kp.publicKeyHex,
      public_key_hex: kp.publicKeyHex,
      secretKey: kp.secretKey,
    };
  });
  const quorum = validateFastPayCommitteeBounds({ committeeSize: size }).quorum;
  return {
    members,
    quorum,
    committeeSize: size,
    signVote(validatorId, order) {
      const member = members.find((m) => m.validatorId === validatorId);
      if (!member) throw new Error(`unknown_test_validator:${validatorId}`);
      const signingBytes = ownedTransferV3SigningBytes(order);
      return Buffer.from(
        ml_dsa87.sign(signingBytes, Uint8Array.from(member.secretKey), {
          context: Buffer.from(OWNED_TRANSFER_CONTEXT_V3, "utf8"),
        })
      ).toString("hex");
    },
    signVotes(order, count = quorum) {
      const signingBytes = ownedTransferV3SigningBytes(order);
      const context = Buffer.from(OWNED_TRANSFER_CONTEXT_V3, "utf8");
      return members.slice(0, count).map((member) => ({
        validator_id: member.validatorId,
        signature_hex: Buffer.from(
          ml_dsa87.sign(signingBytes, Uint8Array.from(member.secretKey), { context })
        ).toString("hex"),
      }));
    },
    makeSignedCertificate(signedOrder, count = quorum) {
      const votes = this.signVotes(signedOrder.order, count);
      const certificate = {
        order: signedOrder.order,
        owner_pubkey_hex: signedOrder.owner_pubkey_hex,
        owner_signature_hex: signedOrder.owner_signature_hex,
        votes,
      };
      return {
        certificate,
        certificateDigest: fastpayTransferCertificateDigestV3(certificate),
      };
    },
    asCommitteeArg() {
      return {
        committeeSize: size,
        quorum,
        validators: members.map((m) => ({ validatorId: m.validatorId, publicKeyHex: m.publicKeyHex })),
      };
    },
    asLiveCommitteeResponse({ chainId = DEFAULT_FASTPAY_CHAIN_ID, genesisHash, registryId, height = 2238, epoch = 1 } = {}) {
      return {
        active: true,
        chain_id: chainId,
        genesis_hash: genesisHash,
        protocol_version: 1,
        height,
        schema: "postfiat-fastpay-recovery-committee-v1",
        committee: {
          schema: "postfiat-fastpay-recovery-committee-v2",
          committee_epoch: epoch,
          quorum,
          registry_root: registryId,
          validators: members.map((m) => ({
            validator_id: m.validatorId,
            algorithm_id: "ML-DSA-87",
            public_key_hex: m.publicKeyHex,
          })),
        },
        policy: {
          activation_height: 1524,
          max_validity_blocks: 10,
          max_recovery_blocks: 10,
        },
      };
    },
  };
}
