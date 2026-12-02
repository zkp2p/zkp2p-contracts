# DisputeProtectionPolicyV3 rollout

Status: not started. Base staging first, then Base. Contracts: zkp2p-contracts#403.

V3 launches with UPV5 still fulfilling every order. Its `PaymentVerifier` only ties held proofs: a witness-signed fresh
proof of a fulfilled order's payment that can end a V3 hold early. Routing payment methods to `PaymentVerifier` and
removing UPV5's write permission is a later, separate lane; nothing here touches a route.

Every on-chain step below is its own approval boundary (`.claude/skills/ship-contracts/SKILL.md`). Apart from the
passive deploy, no script here signs or sends anything.

## What changes

| Deployment record | Contract | Constructor | Owner |
| --- | --- | --- | --- |
| `DisputeVerifierV2ForDppV3` | `DisputeVerifierV2` | `(governance, NullifierRegistryV3, MultiAttestationVerifier)` | governance from construction |
| `PaymentVerifier` | `PaymentVerifier` | `(OrchestratorRegistry, NullifierRegistryV3, MultiAttestationVerifier, MultiAttestationVerifier)` | governance, after UPV5's payment methods are added and one single-step transfer |
| `DisputeProtectionPolicyV3` (V3) | `DisputeProtectionPolicyV3` | `(governance, StakeVaultV2, DisputeVerifierV2ForDppV3, PaymentVerifier, DisputeNullifierRegistry, OrchestratorRegistry)` | governance from construction |

Governance is read from `OrchestratorV4.owner()` and must equal the release pin: the Safe on Base, the staging signer
on Base staging.

- **V3's dispute verifier is its own instance.** DisputeProtectionPolicyV2 (V2) pays the whole lock for any dispute its
  verifier accepts, so sharing one would let a V3 share claim take a whole V2 hold. Never call
  `V2.setDisputeVerifier` with V3's verifier, or the reverse.
- **One attestation verifier for everything.** There is no dedicated enclave verifier (Kartik, 2026-12-02).
  `DisputeVerifierV2ForDppV3` and both of PaymentVerifier's verifiers (fulfilment and held proofs) are the live
  `MultiAttestationVerifier`, the pins' `multiAttestationVerifier`, which UPV5 also uses: enclave and support witnesses,
  threshold 1. Support's key can therefore also end and dispute V3 holds; that is accepted for now. `verify` requires
  all three to equal the pin and the pin to list the enclave signer. Rotating the enclave signer is one witness change
  on that verifier; update `enclaveSigner` in `deployments/parameters.ts` in the same change.
- **PaymentVerifier mirrors UPV5.** It writes to UPV5's NullifierRegistryV3 under UPV5's EIP-712 name and version, and
  the lane gives it exactly UPV5's payment methods. A held proof's last nullifier must already be bound to the order by
  its UPV5 fulfilment, so early release works from the mount on.
- **The addresses** join the package under the three record names above. A network that has not deployed them has no
  entry, not a zero address. The package also exports PaymentVerifier's ABI.

## States

Each step ends in one of three states. `yarn dppv3 <network> verify --phase <state>` accepts exactly one of them.

| State | Vault controllers | Dispute-registry writers, in order | NullifierRegistryV3 writers, in order | `OrchestratorV4.settlementPolicy` |
| --- | --- | --- | --- | --- |
| untouched | V2, retained | retained, V2 | UPV5 | V2 |
| authorised | V2, retained, V3 | retained, V2, V3 | UPV5, PaymentVerifier | V2 |
| mounted | V2, retained, V3 | retained, V2, V3 | UPV5, PaymentVerifier | V3 |

Retained addresses are pinned per network in `DPPV3_BASE_RELEASE` and `DPPV3_BASE_STAGING_RELEASE`. Staging retains one
extra vault controller, the bonded-release arbitrator. V2 stays a controller and a writer in all three states, until its
last hold closes. UPV5 stays a NullifierRegistryV3 writer in all three: it still fulfils every order.

Lane 49's untagged re-verification, lane 31's live check and `yarn upv5:postconditions` require UPV5 to be
NullifierRegistryV3's only writer. Lane 49 is immutable, so the runner mounts its wrapper
(`deployments/activeDeploymentLanes/49_deploy_unified_payment_verifier_v5_stack.ts`); it and the postconditions also
accept exactly `[UPV5, PaymentVerifier]` once lane 50's records exist. Any other writer set still fails them.

`StakeVaultV2` cannot list its controllers. The tool replays every `ControllerUpdated` event after a pinned checkpoint
and confirms each address with `isController`. `--from-deployment` replays the vault's whole history instead.

## Commands

| Command | What it does |
| --- | --- |
| `yarn dppv3 <network> plan` | Read-only. Before the deploy: checks every predecessor and prints the constructors. Afterwards: prints the current state and the next batch. |
| `yarn deploy:dppv3:<network>` | Lane 50, tagged, with its `ENABLE_*` flag. Deploys the three contracts, adds UPV5's payment methods to `PaymentVerifier`, hands `PaymentVerifier` to governance on Base, verifies the result in `untouched`, then exports the deployment output. Changes no controller, writer, route or policy. |
| `yarn verify:dppv3:<network>` | Basescan source verification of the three records. |
| `yarn dppv3 <network> verify --phase <state>` | Read-only. Every check at one block; exits 1 if any fails. |
| `yarn dppv3 <network> build <batch>` | Verifies the batch's starting state, simulates it from the owner, then writes it. Refuses on any failure. |
| `yarn dppv3 <network> check <batch>` | Re-derives the written file byte for byte from the records and pins. |
| `yarn dppv3 base hash <batch> <safe nonce>` | The safeTxHash to compare with the Safe UI. |

`<network>` is `base_staging` or `base`. The read-only commands take `--rpc <url>` (default: `BASE_RPC_URL`, then a
public endpoint), `--block <n>` and `--records <dir>`. The owner's kind is read on-chain:

- **Safe:** `build` writes Transaction Builder JSON and a sha256 sidecar.
- **EOA:** `build` writes an unsigned call list (`from`, `to`, `data`) to send in order.

| Batch | From → to | Calls |
| --- | --- | --- |
| `authorise` (A) | untouched → authorised | `StakeVaultV2.setController(V3, true)`, `DisputeNullifierRegistry.addWritePermission(V3)`, `NullifierRegistryV3.addWritePermission(PaymentVerifier)` |
| `mount` (B) | authorised → mounted | `OrchestratorV4.setSettlementPolicy(V3)` |
| `unmount` | mounted → authorised | `OrchestratorV4.setSettlementPolicy(V2)` |
| `deauthorise` | authorised → untouched | `NullifierRegistryV3.removeWritePermission(PaymentVerifier)`, `DisputeNullifierRegistry.removeWritePermission(V3)`, `StakeVaultV2.setController(V3, false)` |

`build deauthorise` refuses while V3 has an open hold. Removing the controller would leave that hold unable to release
or settle a dispute.

There is no routing batch. Moving payment methods to `PaymentVerifier` and removing UPV5's writer belongs to a later
lane with its own consumer updates.

## Order

Run this once on staging, then once on Base.

| # | Step | Resting state | Rollback |
| --- | --- | --- | --- |
| 1 | Consumers support V3: indexer, Curator, SDK and web, Pay, mobile, relayer allowlist (zkp2p-contracts#403, rollout prerequisites) | V3 absent, V2 unchanged | revert the consumer |
| 2 | The attestation deploy gate runs the tool that knows the three states, with no V3 pins | untouched, gate green | re-pin the old tool |
| 3 | `plan`, then the passive deploy, then `verify --phase untouched` | V3 deployed, holds no permission | none needed; drop the records |
| 4 | Recording PR, package release candidate, consumer bumps, gate pins filled in and re-pinned | untouched, gate green with V3 pinned | drop the pins |
| 5 | attestation-service signs V3 disputes and held proofs for PaymentVerifier as well | untouched, both domains signed | previous enclave release |
| 6 | Batch A, then `verify --phase authorised`, then the gate | authorised; every new hold is still V2; UPV5 fulfils every order | `deauthorise` |
| 7 | Batch B in a low-volume hour, then `verify --phase mounted`, then the gate | mounted; new holds are V3, V2 drains | `unmount` |
| 8 | Held proofs and share claims, per rail, behind the attestation-service gates | mounted | turn the rail off |
| 9 | Retire V2 once it has no open lock | a later change, not this tool | - |
| 10 | Route payment methods to PaymentVerifier, then remove UPV5's writer | a later lane, not this tool | - |

Do not run step 6 before step 4. Once V3 is a writer, a gate without V3's pins blocks every prod attestation deploy and
rollback.

## Base staging

Staging governance is the staging signer EOA. Its key is in AWS KMS; see "Signing" in `upv5-cutover.md`.

```bash
git fetch origin && git checkout <approved main SHA>
yarn install --immutable && yarn compile
yarn dppv3 base_staging plan --from-deployment
yarn deploy:dppv3:base_staging
yarn verify:dppv3:base_staging
yarn dppv3 base_staging verify --phase untouched
```

Before the deploy, check that `enclaveSigner` equals `expectedSigner` in the attestation service's `/attestation`
response for staging. `plan` also requires it to be a current witness of the live `MultiAttestationVerifier`.

Expected:

- `plan` prints `PASS` on every line, then `governance={"kind":"EOA"}` and the three constructors;
- the lane deploys three contracts, then sends one `PaymentVerifier.addPaymentMethod` per UPV5 method, in UPV5's
  order, and nothing else;
- `verify` prints `PASS` on every line and exits 0.

The recording PR holds the three `deployments/base_staging/*.json` records and
`deployments/outputs/baseStagingContracts.ts`. After it merges:

```bash
yarn dppv3 base_staging build authorise
yarn dppv3 base_staging check authorise
# send both calls, in order, from the staging signer
yarn dppv3 base_staging verify --phase authorised
yarn dppv3 base_staging build mount
yarn dppv3 base_staging check mount
# send the call
yarn dppv3 base_staging verify --phase mounted
```

Between the calls of `authorise` the state matches no phase and `verify` fails. No flow uses V3 yet, so this is
harmless. Send the remaining calls and verify again.

Validate on staging before Base:

1. a V2 hold opened before the mount releases at maturity, and another is disputed;
2. a V3 hold settles as a deferred payout and as a stake lock;
3. a depositor waives a hold;
4. a share dispute followed by a full dispute with the same dispute ID;
5. settle a V3 hold with a single ABI-encoded window. Before maturity, a zero-window held proof pays the recipient
   and closes the lock. On a separate hold, a full-window proof keeps the maturity and a shorter proof advances the
   due time. Calling `release` before that time emits `ReleaseSkipped` with `NOT_DUE` (4);
6. `unmount`, a new V2 hold, then `mount` again.

## Base

Base governance is the Safe `0x0bC26FF515411396DD588Abd6Ef6846E04470227`.

```bash
git fetch origin && git checkout <approved main SHA>
yarn install --immutable && yarn compile
yarn dppv3 base plan --from-deployment
yarn deploy:dppv3:base
yarn verify:dppv3:base
yarn dppv3 base verify --phase untouched
```

Expected: as on staging, with governance kind `Safe` and its threshold, owners and nonce, plus one `transferOwnership`
of `PaymentVerifier` to the Safe after the payment methods. It is single-step `Ownable`, and the other two are
constructed with the Safe as owner, so the Safe has nothing to accept.

```bash
yarn dppv3 base build authorise        # commit the JSON and sidecar
yarn dppv3 base check authorise
yarn dppv3 base hash authorise <nonce> # compare with the Safe UI before signing
# the Safe executes
yarn dppv3 base verify --phase authorised
```

Then the same for `mount`, and `verify --phase mounted`. Run `build` again immediately before the Safe executes. It
re-verifies the starting state, simulates the batch from the Safe and reports `unchanged`.

A multi-call batch is one MultiSend transaction. If the Safe UI wraps it with a different MultiSendCallOnly, only the
target and the safeTxHash change; compare the data keccak. A one-call batch is a direct call.

## Rollback

```bash
yarn dppv3 <network> build unmount      # mounted → authorised
yarn dppv3 <network> build deauthorise  # authorised → untouched
```

- **`unmount`** is the rollback. New holds go back to V2 at once. Open V3 holds keep V3 as their lock controller and
  still release, waive and settle disputes, because V3 stays authorised.
- **`deauthorise`** is only for abandoning V3, after its last hold has closed.
- **Verifier fault:** governance can point V3 at another verifier with `setDisputeVerifier` or `setPaymentVerifier`, and
  PaymentVerifier at another held-proof verifier with `setHeldAttestationVerifier`. `verify` then fails until the
  records and pins describe the replacement.
- **Payment-method drift never blocks a rollback.** A rail PaymentVerifier lacks only makes held proofs on that rail
  revert ("UPV: Invalid payment method"); early release degrades, nothing becomes unsafe. So:
  - lane 50 requires PaymentVerifier's methods to equal UPV5's exactly, but only while the deployer still owns it,
    before the handover. It records the UPV5 methods it committed to in PaymentVerifier's deployment record
    (`linkedData.paymentMethods`);
  - `verify`, `plan` and the `authorise` and `mount` builds require PaymentVerifier to still hold every recorded
    method (`FAIL PaymentVerifier recorded payment methods`). A UPV5 method it lacks is a non-blocking
    `WARN PaymentVerifier has UPV5's payment methods`;
  - the `unmount` and `deauthorise` builds treat both method checks as warnings, so they build and verify whatever the
    methods are;
  - the payment-method activation flow (`deployments/paymentMethodActivation.ts`, lanes 35, 41 and 43) adds a new
    rail to PaymentVerifier right after UPV5 and before the route, once lane 50's records exist, so new methods stay
    in step.

  Attestation-pin drift works the same way. If UPV5's or PaymentVerifier's fulfilment attestation verifier no longer
  equals the `multiAttestationVerifier` pin, `verify`, `plan`, `authorise` and `mount` fail, while `unmount` and
  `deauthorise` print a WARN and build. After a rotation, make the same change on the other verifier and update the pin.
  PaymentVerifier's held-proof verifier is not relaxed: it decides who can end holds.

## Rehearsal

`yarn test:dppv3-fork` runs plan, deploy, verify, every batch and every reversal on local anvil forks of Base staging
and Base, with the owners impersonated. It opens V2 and V3 holds through the real escrow, orchestrator and UPV5, ends V3
holds with witness-signed held proofs through PaymentVerifier, and breaks each verified property in turn. It needs `BASE_FORK_RPC_URL`, refuses any endpoint but its own local anvil for
writes, and loads no key.

```bash
BASE_FORK_RPC_URL=https://base-rpc.publicnode.com yarn test:dppv3-fork
```
