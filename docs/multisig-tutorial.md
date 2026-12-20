# Multi-Signature Transaction Integration Tutorial

This tutorial walks through building, collecting signatures for, and submitting a multi-signature (multi-sig) transaction using the sorokit-core SDK.

---

## Overview

Stellar accounts have three operation thresholds — low, medium, and high — plus an optional per-operation threshold. Each account can have multiple signers with individual weights. A transaction is authorized when the sum of collected signer weights meets or exceeds the required threshold.

For example, a 2-of-3 account has three signers (each with weight 1) and a medium threshold of 2. Any two of the three signers must co-sign a transaction before it can be accepted by the network.

The SDK's multi-sig support lives in `src/transaction/multiSig.ts` and covers the mechanical steps: building a tracking envelope, collecting signatures, and validating the threshold before submission.

---

## What the SDK provides vs. what application policy must supply

**SDK responsibilities**

- `buildMultiSigEnvelope` — wraps an existing unsigned transaction XDR with signer and threshold metadata and validates the configuration.
- `collectSignature` — calls your signing function, appends the resulting signature to the XDR, and updates the collected-weight bookkeeping.
- `validateMultiSigThreshold` — confirms collected weight meets the threshold and returns the final signed XDR, or returns an error if the threshold has not been reached.

**Application responsibilities**

- Provide an actual signing function (`signFn`) that talks to a wallet, hardware key, or key management system and produces a decorated-signature XDR.
- Decide which public keys are signers and what weight each holds.
- Decide on the threshold.
- Submit the final signed XDR to the network using `submitTransaction()`.
- Handle transport: coordinating between signers (e.g. over HTTP, a database, or a message queue) is outside the SDK.

---

## Step 1 — Build the envelope

Call `buildMultiSigEnvelope` with an unsigned transaction XDR (produced by any `buildXxx()` function), the network passphrase, and the signer configuration.

```ts
import { buildMultiSigEnvelope } from "sorokit-core/transaction/multiSig";
import { Networks } from "@stellar/stellar-sdk";

const result = buildMultiSigEnvelope(unsignedXdr, Networks.TESTNET, {
  signers: [
    { publicKey: "GABC...SIGNER_A", weight: 1 },
    { publicKey: "GDEF...SIGNER_B", weight: 1 },
    { publicKey: "GHIJ...SIGNER_C", weight: 1 },
  ],
  threshold: 2, // any two of the three signers suffice
});

if (result.status === "error") {
  // Possible causes: malformed XDR, threshold > total weight, invalid weight, empty signer list
  throw new Error(result.error.message);
}

const envelope = result.data;
// envelope.envelopeXdr   — unsigned XDR ready for signature collection
// envelope.threshold     — 2
// envelope.collectedWeight — 0
// envelope.thresholdMet  — false
```

Validation errors from `buildMultiSigEnvelope`:

| Condition | Error message fragment |
|---|---|
| XDR is malformed | "the provided transaction XDR is malformed" |
| No signers provided | "at least one signer is required" |
| Any signer weight < 1 | "invalid weight … must be >= 1" |
| Threshold < 1 | "threshold must be >= 1" |
| Threshold > total weight | "threshold (N) exceeds total declared signer weight (M)" |

---

## Step 2 — Collect signatures

Call `collectSignature` once per signer. Pass the current envelope, the signer's public key, and an async `signFn`. The function returns an updated envelope with the new signature embedded in the XDR.

```ts
import { collectSignature } from "sorokit-core/transaction/multiSig";

// signFn must accept the current envelope XDR and the signer's public key,
// then return ok(signedXdr) or err(...).
// Replace this stub with your real wallet or key-management call.
async function signWithWallet(
  envelopeXdr: string,
  signerPublicKey: string,
): Promise<SorokitResult<string>> {
  // Example: delegate to a hardware wallet or WalletConnect session
  const signedXdr = await myWallet.signTransaction(envelopeXdr, signerPublicKey);
  return ok(signedXdr);
}

// Collect signature from signer A
const afterA = await collectSignature(envelope, "GABC...SIGNER_A", signWithWallet);
if (afterA.status === "error") {
  handleCollectError(afterA.error);
  return;
}

// Collect signature from signer B
const afterB = await collectSignature(afterA.data, "GDEF...SIGNER_B", signWithWallet);
if (afterB.status === "error") {
  handleCollectError(afterB.error);
  return;
}
```

Each successful call returns a new envelope value — the original is not mutated. Chain calls by passing the updated envelope to the next `collectSignature` invocation.

---

## Step 3 — Validate the threshold

Before submitting, confirm the threshold has been met.

```ts
import { validateMultiSigThreshold } from "sorokit-core/transaction/multiSig";

const validation = validateMultiSigThreshold(afterB.data);
if (validation.status === "error") {
  // e.g. "threshold not met — 1 more weight units required (collected 1/2)"
  throw new Error(validation.error.message);
}

const signedXdr = validation.data; // fully-signed envelope XDR
```

You can also check `envelope.thresholdMet` and `envelope.collectedWeight` on the envelope object at any point to report progress before calling `validateMultiSigThreshold`.

---

## Step 4 — Submit

Pass the validated XDR to `submitTransaction()`.

```ts
import { createSorokit } from "sorokit-core";

// Requires a configured Sorokit client connected to Testnet or Mainnet.
const client = createSorokit({ network: "testnet" });
const submissionResult = await client.transaction.submitTransaction(signedXdr);
```

---

## Partial-signature failure paths

`collectSignature` returns an error (never throws) for the following conditions. Handle each before proceeding.

### Signer not in the declared list

```ts
const result = await collectSignature(envelope, "GZZZ...UNKNOWN", signFn);
// result.status === "error"
// result.error.message contains "is not declared in this envelope's signers list"
```

The signer's public key must exactly match one of the entries passed to `buildMultiSigEnvelope`. Check for key formatting issues (extra whitespace, truncation) if this appears unexpectedly.

### Signer has already signed

```ts
const result = await collectSignature(envelopeAlreadySigned, "GABC...SIGNER_A", signFn);
// result.status === "error"
// result.error.message contains "has already signed this envelope"
```

Track `envelope.collectedSigners` to avoid calling `collectSignature` for a key that is already in that list.

### `signFn` returns an error

```ts
async function failingSignFn(xdr: string, key: string): Promise<SorokitResult<string>> {
  return err(SorokitErrorCode.WALLET_SIGN_FAILED, "User rejected the signing request");
}

const result = await collectSignature(envelope, "GABC...SIGNER_A", failingSignFn);
// result.status === "error"  (the signFn error is propagated as-is)
```

The envelope is not updated when `signFn` fails. You can retry by calling `collectSignature` again with the same envelope and a corrected or re-prompted `signFn`.

---

## Testnet-safe example

The snippet below is self-contained and runnable against Testnet. The `signFn` appends a **fake** (non-verifiable) signature string for illustration — replace it with a real wallet call before submitting to the network.

> **Credential requirement**: to submit the final transaction, replace `mockSignFn` with a real signing function tied to Testnet-funded accounts. Submitting with fake signatures will produce a `tx_bad_auth` error from Horizon.

```ts
import {
  Account,
  BASE_FEE,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import {
  buildMultiSigEnvelope,
  collectSignature,
  validateMultiSigThreshold,
} from "sorokit-core/transaction/multiSig";
import { ok } from "sorokit-core/shared/response";

const NETWORK = Networks.TESTNET;

// Two signers for a 2-of-2 policy.
// Replace with real funded Testnet keypairs for actual submission.
const SIGNER_A = Keypair.random();
const SIGNER_B = Keypair.random();

// Build an unsigned transaction XDR.
// In a real application, source account and sequence number come from loadAccount().
const source = new Account(SIGNER_A.publicKey(), "1");
const unsignedXdr = new TransactionBuilder(source, {
  fee: BASE_FEE,
  networkPassphrase: NETWORK,
})
  .addOperation(Operation.bumpSequence({ bumpTo: "2" }))
  .setTimeout(30)
  .build()
  .toXDR();

// Mock signFn — appends a placeholder signature string.
// REPLACE with a real signing implementation before submitting.
async function mockSignFn(envelopeXdr: string, _signerKey: string) {
  return ok(envelopeXdr + ":mock-sig");
}

async function runMultiSigExample() {
  // Step 1: build the envelope
  const buildResult = buildMultiSigEnvelope(unsignedXdr, NETWORK, {
    signers: [
      { publicKey: SIGNER_A.publicKey(), weight: 1 },
      { publicKey: SIGNER_B.publicKey(), weight: 1 },
    ],
    threshold: 2,
  });
  if (buildResult.status === "error") throw new Error(buildResult.error.message);
  let envelope = buildResult.data;

  // Step 2: collect both signatures
  const afterA = await collectSignature(envelope, SIGNER_A.publicKey(), mockSignFn);
  if (afterA.status === "error") throw new Error(afterA.error.message);

  const afterB = await collectSignature(afterA.data, SIGNER_B.publicKey(), mockSignFn);
  if (afterB.status === "error") throw new Error(afterB.error.message);

  // Step 3: validate threshold
  const validation = validateMultiSigThreshold(afterB.data);
  if (validation.status === "error") throw new Error(validation.error.message);

  const signedXdr = validation.data;
  console.log("Threshold met. Signed XDR ready for submission:", signedXdr.slice(0, 60) + "…");

  // Step 4 (requires real credentials and a Sorokit client):
  // const client = createSorokit({ network: "testnet" });
  // await client.transaction.submitTransaction(signedXdr);
}

runMultiSigExample().catch(console.error);
```

---

## Sequence sensitivity

The transaction XDR passed to `buildMultiSigEnvelope` must be built against the **current** sequence number of the source account. The sequence number is fetched from Horizon at transaction build time (via `loadAccount()`). If any other transaction from the same account is submitted and confirmed between when you built the XDR and when this multi-sig transaction is submitted, the sequence number will be stale and Horizon will reject the submission with `tx_bad_seq`.

Mitigations:

- Keep the signature collection window short so the account has fewer chances to advance its sequence independently.
- If `tx_bad_seq` is returned on submission, rebuild the transaction (fetching a fresh sequence number), and restart signature collection from the beginning.
- For long-running approval flows, consider using a dedicated source account that only submits this transaction, so its sequence is predictable.
- Avoid pre-signing multiple parallel transactions from the same account with consecutive sequence numbers unless you can guarantee submission order.

---

## Related

- `src/transaction/multiSig.ts` — `buildMultiSigEnvelope`, `collectSignature`, `validateMultiSigThreshold`
- `src/transaction/signingCoordinator.ts` — `createSigningRequest`, `addSignature`, `getSigningStatus` for a higher-level coordinated-signing workflow
- `src/transaction/types.ts` — `MultiSigSigner`, `MultiSigEnvelope`, `MultiSigEnvelopeParams`
- `docs/adr/002-wallet-adapter-system.md` — wallet adapter design decisions
- `docs/recipes/01-multisig-approval.md` — full approval-flow recipe
