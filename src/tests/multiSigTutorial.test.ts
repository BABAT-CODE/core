import {
  Account,
  BASE_FEE,
  Keypair,
  Operation,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  buildMultiSigEnvelope,
  collectSignature,
  validateMultiSigThreshold,
} from "../transaction/multiSig";
import { ok } from "../shared/response";

const NETWORK_PASSPHRASE = "Test SDF Network ; September 2015";

// Deterministic keypairs for reproducible test failures.
const KEY_A = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 0xaa));
const KEY_B = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 0xbb));
const KEY_OUTSIDER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 0xff));

/** Build a valid unsigned transaction XDR (same approach as multiSig.test.ts). */
function buildUnsignedXdr(): string {
  const source = new Account(KEY_A.publicKey(), "1");
  return new TransactionBuilder(source, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(Operation.bumpSequence({ bumpTo: "2" }))
    .setTimeout(0)
    .build()
    .toXDR();
}

/**
 * A mock signFn that appends the signer key as a suffix to the XDR.
 * This is not a valid cryptographic signature — it is only suitable for
 * testing envelope state tracking (collectSignature updates) without
 * requiring real Stellar keypair operations.
 *
 * Do NOT use this in production or against a real network.
 */
async function mockSignFn(envelopeXdr: string, signerKey: string) {
  return ok(`${envelopeXdr}::signed-by:${signerKey}`);
}

/**
 * Build a 2-of-2 envelope with KEY_A and KEY_B, each weight 1, threshold 2.
 * Returns the envelope, asserting the build succeeded.
 */
function buildTwoOfTwoEnvelope() {
  const xdr = buildUnsignedXdr();
  const result = buildMultiSigEnvelope(xdr, NETWORK_PASSPHRASE, {
    signers: [
      { publicKey: KEY_A.publicKey(), weight: 1 },
      { publicKey: KEY_B.publicKey(), weight: 1 },
    ],
    threshold: 2,
  });
  if (result.status === "error") throw new Error(result.error.message);
  return result.data;
}

describe("multisig tutorial — threshold and partial-failure", () => {
  it("threshold is not met when only one of two required signers has signed", async () => {
    const envelope = buildTwoOfTwoEnvelope();

    const afterA = await collectSignature(envelope, KEY_A.publicKey(), mockSignFn);
    expect(afterA.status).toBe("ok");

    const afterAEnvelope = afterA.data!;
    expect(afterAEnvelope.collectedWeight).toBe(1);
    expect(afterAEnvelope.thresholdMet).toBe(false);

    // validateMultiSigThreshold must return an error — threshold not yet reached.
    const validation = validateMultiSigThreshold(afterAEnvelope);
    expect(validation.status).toBe("error");
    expect(validation.error?.message).toContain("threshold not met");
    expect(validation.error?.message).toContain("1"); // remaining weight
  });

  it("threshold is met after both signers have signed", async () => {
    const envelope = buildTwoOfTwoEnvelope();

    const afterA = await collectSignature(envelope, KEY_A.publicKey(), mockSignFn);
    expect(afterA.status).toBe("ok");

    const afterB = await collectSignature(afterA.data!, KEY_B.publicKey(), mockSignFn);
    expect(afterB.status).toBe("ok");

    const afterBEnvelope = afterB.data!;
    expect(afterBEnvelope.collectedWeight).toBe(2);
    expect(afterBEnvelope.thresholdMet).toBe(true);

    // validateMultiSigThreshold must return ok with the signed XDR.
    const validation = validateMultiSigThreshold(afterBEnvelope);
    expect(validation.status).toBe("ok");
    expect(typeof validation.data).toBe("string");
    expect(validation.data!.length).toBeGreaterThan(0);
  });

  it("collectSignature returns an error when the signer is not in the declared list", async () => {
    const envelope = buildTwoOfTwoEnvelope();

    const result = await collectSignature(envelope, KEY_OUTSIDER.publicKey(), mockSignFn);

    expect(result.status).toBe("error");
    expect(result.error?.message).toContain("not declared in this envelope's signers list");
    // The envelope must remain unchanged — no weight should have been credited.
    expect(envelope.collectedWeight).toBe(0);
    expect(envelope.collectedSigners).toHaveLength(0);
  });

  it("collectSignature returns an error when the same signer tries to sign twice", async () => {
    const envelope = buildTwoOfTwoEnvelope();

    const firstAttempt = await collectSignature(envelope, KEY_A.publicKey(), mockSignFn);
    expect(firstAttempt.status).toBe("ok");

    // Attempt a second signature from KEY_A using the updated envelope.
    const secondAttempt = await collectSignature(firstAttempt.data!, KEY_A.publicKey(), mockSignFn);

    expect(secondAttempt.status).toBe("error");
    expect(secondAttempt.error?.message).toContain("already signed this envelope");
    // Weight must still be 1 (only the first signature counted).
    expect(firstAttempt.data!.collectedWeight).toBe(1);
  });
});
