# Fresh Orchestrator V4 staging preparation

This prepares a fresh, passive eight-contract suite on `base_staging` (Base,
8453). It supersedes the inactive October 22 suite; it does not authorize a
transaction or activation. Solidity is unchanged from canonical main `646898f`.

## Historical records and package boundary

All seven October 22 Hardhat records now end in `Historical20261022`, retaining
their exact deployed ABIs, bytecode, addresses and receipts. Package network and
source ABI exports retain these aliases. None of those addresses is exported
under a current suite name. The eight current names are free for fresh records,
including a new `AddressGroupRegistryV4`, `WhitelistPolicyV2` and
`IntentSignalPolicy`. The October 22 registry lacks `groupArbitrator` and cannot
serve the current signal policy.

The original manifest and all October 22 evidence are under
`deployments/orchestrator-v4/historical/2026-10-22/`. `provenance.json` records
their original paths, source/record commits and SHA-256 digests. Archive files
and historical deployment records are protected execution paths. Their embedded
paths and observations remain historical evidence, not instructions to resume
or activate the old suite. The original deployment `sourceCommit` remains
`cd849c5383a274a4c970d7bb6231e032285fd9a2`.

## Fresh source provenance

`deployments/outputs/orchestrator-v4-base_staging.json` is intentionally absent.
After preparation is committed, a separately authorized `deploy` from the clean
final PR #362 commit creates that manifest with `sourceCommit = git rev-parse
HEAD` and the current configuration hash. No placeholder SHA or manual re-pin is
needed. `executionToolCommit` stays absent for a fresh deployment: execution and
source both use that exact commit. Later tool-only changes still require an
explicit reviewed tool SHA; compiled source/configuration drift is rejected.
Never repoint the historical manifest to the new source.

The fresh-manifest `inspect` path runs the same baseline and pending-nonce gates
as deployment, plus clean protected-path provenance, without constructing a
wallet. Signer derivation remains an execution-time gate. The configured signer
and governance are `0x41123d6419C7b8e44157f6F3b0088442116641eC` and
`gatingService` remains `0x87eE8394DDa0F8CB89924e093f6209cfCA3045e0`.

## Operator boundaries

Run the read-only preflight from the final clean commit:

```sh
HARDHAT_CONFIG=hardhat.readonly.config.ts yarn deploy:orchestrator-v4 base_staging inspect
```

No group or membership bootstrap belongs to this deployment. Existing Peer Pay
and QA groups and previous privacy migrations belong to the October 22 registry
and policy only. Activation requires fresh-policy privacy enablement by
the required depositors or the explicit staging acknowledgement described below,
current post-pause drain evidence, correct ownership,
writer sets and routes. An old passive deployment or an archived migration is
not activation evidence for the fresh suite.

Before any separately approved broadcast, the exact final source SHA still
needs green complete Foundry CI and Release readiness (including coverage and
Codecov), plus a fresh nonce/ownership preflight. Local preparation checks do
not replace those gates. No deployer key is needed for this preparation.

## Preparation validation

Read-only inspection at block `53195224` passed the baseline, reused bytecode,
wiring, catalog, pending-nonce and clean-source gates. The configured deployer
had nonce `60`, pending nonce `60`, and `0.041313152764110917 ETH`. All four
mutable registries belonged to that deployer; `requiredOwnershipChanges` was
empty. V1 and the October 16 O4 were paused with counters `290` and `38`; O3
remained registered, unpaused, and wired to its pinned hook. There were no
inspection warnings. Separate read-only enumeration confirmed the added
relayer `0xBC6Ca58369853D77a9A2f33358334BF9E9B9094F`.

`base_staging.json` required no edits: ownership and signer nonces are read live,
and the additional relayer does not change the pinned O3 configuration. The
gating service and all bytecode, wiring, catalog and witness pins are unchanged.

| Command | Result |
| --- | --- |
| `yarn install` | Passed; dependencies were initially absent |
| `forge build` | Passed; existing mutability/lint warnings only |
| `forge test --match-path 'test-foundry/**/OrchestratorV4StackDeployment.t.sol'` | 19 passed |
| `yarn test:orchestrator-v4-release` | 28 passed |
| `yarn test:release-policy` | 114 passed, including archive integrity/export checks |
| `yarn typecheck:dispute-deployment` | Passed |
| `yarn pkg:extract` | Passed, including canonical Hardhat compilation and TypeChain |
| `yarn pkg:build` | Passed |
| `yarn workspace @zkp2p/contracts-v2 test` | 13 passed across 3 suites |
| `yarn workspace @zkp2p/contracts-v2 verify:release` | Passed: 84 deployment-backed entries, 34 source ABI exports |

The runner tests and `pkg:extract` used
`HARDHAT_CONFIG=hardhat.canonical.config.ts HARDHAT_NETWORK=hardhat` to clear
unused remote accounts while retaining public local fixtures. The runner suite
includes the eight-contract deploy/resume/activate/verify regression (the
successor of the former seven-contract rehearsal). Its first focused invocation
was blocked by missing Hardhat artifacts; the full suite passed after extraction.
All transactions in these tests were confined to local in-memory chains. No live
deployment, activation, source-verification submission, publication, key access,
or push was performed. The current manifest and eight current Hardhat record
names remain absent for the separately authorized deployment.

## Passive deployment, 2026-10-28

Deployed from `0749b75f235c6d90079c1e261f46d67778f7c389`, whose `contracts/` is
byte-identical to main `646898f`. Signer `0x41123d6419C7b8e44157f6F3b0088442116641eC`,
nonces 60–84, 25 confirmed transactions. The suite is passive: O4 is not
registered, and no shared registry, route or ownership state changed.

| Contract | Address | Block |
| --- | --- | --- |
| StakeVaultV2 | [`0xe6314251979b6185c6a1A265de82460EB180821c`](https://basescan.org/address/0xe6314251979b6185c6a1A265de82460EB180821c#code) | 53196135 |
| AddressGroupRegistryV4 | [`0xD80e868d4682EF6760903aF7a00ace2C8D76EF62`](https://basescan.org/address/0xD80e868d4682EF6760903aF7a00ace2C8D76EF62#code) | 53196139 |
| WhitelistPolicyV2 | [`0x226b5Fcb292b7F730562B51fd50a35045b16168e`](https://basescan.org/address/0x226b5Fcb292b7F730562B51fd50a35045b16168e#code) | 53196143 |
| IntentSignalPolicy | [`0x0cc9A2fEF98fE535ca4aEb5bd708bf17E63e4A80`](https://basescan.org/address/0x0cc9A2fEF98fE535ca4aEb5bd708bf17E63e4A80#code) | 53196146 |
| DisputeProtectionPolicyV2 | [`0x0d5a9162161d195577A3a3458524574bb462ccDc`](https://basescan.org/address/0x0d5a9162161d195577A3a3458524574bb462ccDc#code) | 53196150 |
| UnifiedPaymentVerifierV4 | [`0x7Da43ba0F85cfb64733216C4A2288f80dFfe1EAb`](https://basescan.org/address/0x7Da43ba0F85cfb64733216C4A2288f80dFfe1EAb#code) | 53196158 |
| OrchestratorV4 | [`0xd03674d06FB9d66C7F1dc9c8D45ADd314B604F2c`](https://basescan.org/address/0xd03674d06FB9d66C7F1dc9c8D45ADd314B604F2c#code) | 53196209 |
| ProtocolViewerV4 | [`0xDe4a3DA259549f1e236B05D1158822D03b8f4ABc`](https://basescan.org/address/0xDe4a3DA259549f1e236B05D1158822D03b8f4ABc#code) | 53196219 |

The runner's post-deploy verification passed (bytecode, constructors, wiring,
ownership, payment catalog, escrow compatibility, predecessor preservation).
All eight sources are exact Basescan matches. Independent reads confirmed O4's
signal policy and settlement policy, `gatingService`
`0x87eE8394DDa0F8CB89924e093f6209cfCA3045e0`, the registry's `groupArbitrator`,
the 12-field `IntentSignaled` topic in O4's bytecode, DisputeProtectionPolicyV2 as
the vault controller, 14 UPV4 payment methods, and O4 unregistered.

CI gate deviation: Foundry CI and Release readiness fail repo-wide in the shared
`patch-node24` runner step (main has been red since `948ca94`). Before broadcast,
every CI command was run locally at `0749b75` and passed: release-policy,
compile, `pkg:build`, `pkg:test`, the payment-method and signer tests,
`typecheck:dispute-deployment`, `test:orchestrator-v4-release`,
`deploy:localhost` and the complete Foundry suite (1872 passed, 0 failed).

Not done in that deployment, each separately approved: package export,
downstream re-vendor, relayer allowlists, privacy re-migration on the new
WhitelistPolicyV2, group recreation on the new registry, and activation.

## Staging public-deposit acknowledgement

The product owner approved staging activation with existing private deposits
starting public on the fresh WhitelistPolicyV2. No privacy migration is required
for this staging activation. Production retains the privacy-preservation gate.

For `base_staging activate` only, the operator may explicitly supply
`O4_STAGING_ACCEPT_PUBLIC_PRIVATE_DEPOSITS=N`, where `N` is the exact positive
decimal count of existing private deposits not enabled on the fresh policy.
Unset input preserves the original rejection; empty, zero, nondecimal,
leading-zero and mismatched counts fail. `base` rejects the input regardless of
its value, before loading Hardhat or a signer. Other CLI actions reject the input.
This input never comes from `deployments/orchestrator-v4/base_staging.json`;
that configuration and its manifest hash remain unchanged.

The full checkpoint/event discovery still runs, including other escrows,
retained empty deposits and later privacy events, and excluding deleted deposits.
Before the first activation write and again immediately before O4 registration,
the runner requires the count to match and appends an entry to manifest
`stagingPublicPrivateDepositAcceptances`: `checkedAtBlock`, predecessor and fresh
policy addresses, the exact acknowledgement, and every accepted `(escrow,
depositId)` pair. A count change stops activation. The journal retains previous
entries across retries; every activation invocation needs explicit input again.
Acceptance evidence is a privacy decision, not proof that activation completed.

Read-only active verification repeats discovery and permits only the exact
deposit identities in the latest recorded acceptance. It does not create a new
acceptance or read the operator input. Newly private deposits still fail;
accepted deposits subsequently enabled or deleted no longer need the exception.
All ownership, drain, bytecode, wiring, route order, writer and confirmed-prefix
checks remain in place. Registration remains last.

### Execution-tool pin advancement

Use the existing explicit two-commit procedure from the October 22 release:
commit the reviewed runner/tests first, then set this manifest's top-level
`executionToolCommit` to that full commit SHA in a separate recording commit.
Do not replace `sourceCommit`
`0749b75f235c6d90079c1e261f46d67778f7c389`, modify the deployment configuration,
or copy the pin from the archived suite. There is no automatic advancement.

`assertReleaseProvenance` is unchanged: both SHAs must be ancestors of HEAD,
all protected paths must be clean, deployed paths must still match source
`0749b75`, and execution paths must match the explicit tool SHA. The deployed
paths include `contracts/`, `hardhat.config.ts`, the source verifier,
`deployments/canonicalDeployment.ts` and the environment's deployment
configuration. Regression tests also reject a new tool SHA that changes any
of those deployment inputs.

### Acknowledgement change validation

- `HARDHAT_CONFIG=hardhat.canonical.config.ts HARDHAT_NETWORK=hardhat yarn test:orchestrator-v4-release`: 32 passed, including the local eight-contract deploy/resume/activate/verify regression, explicit staging acceptance, omitted/invalid/mismatched input, production refusal, fresh privacy discovery at registration and preservation of the other activation gates.
- `yarn test:release-policy`: 114 passed.
- `yarn typecheck:dispute-deployment`: passed.
- `git diff --check`: passed; deployed protected paths remain byte-identical to `0749b75`.

These are local tool checks, not live activation evidence. Test transactions use
only the public Hardhat fixture on its in-memory network.

### Recorded tool pin and keyless drain check

The current manifest now explicitly pins execution tools to
`a723af5159bf2cb68905a1ce195ecd594e6fcbe5`. Its deployed source remains
`0749b75f235c6d90079c1e261f46d67778f7c389`, and its configuration hash remains
`554cb2fd04450bce12a12791388abab10d1643e07a784b4cb856c30b54afa729`.
The unchanged provenance assertion rejected the old implicit tool pin and
accepted the new explicit pin with all deployed protected paths unchanged.

The requested keyless `record-drain` command using
`HARDHAT_CONFIG=hardhat.readonly.config.ts` passed. The manifest contains the
supplied evidence unchanged: `pausedAtBlock=52945292`, the exact `DRAIN_QUERY`
response at processed block `53201138`, one O2 `SIGNALED` intent, and the
authenticated inventories of 290 V1 and 38 October 16 O4 signals. The O2 row is
not a retired-orchestrator row and remains in the evidence; it was not filtered
out to make the check pass.

The full 32-call list from `activationTransactions`, decoded to step, target,
function signature and exact arguments, is committed at
[`orchestrator-v4-base_staging.activation-transactions.json`](../../deployments/outputs/orchestrator-v4-base_staging.activation-transactions.json).
Every decoded call was re-encoded and matched the runner's calldata. Every call
has value zero. There are two writer grants, 14 reverse-order route removals,
14 original-order route additions, the UPV3 payment-writer revoke, and O4
registration last. No ownership-acceptance call is needed because staging's
signer and governance are the same address.

This recording performed no live transaction, signing-key access or push. The
manifest still has exactly the original 25 deployment transactions and
`verification.active=false`. No staging public-deposit acceptance has been
recorded on the live manifest: that evidence must come from the operator's
explicit input and fresh discovery during the future activation invocation.

## Post-activation staging allowance, 2026-11-04

Two reviewed staging changes followed activation:

- Lane 48 (contracts #382) made O4 select `IntentSignalPolicyV2`
  `0x45e61ce29615197ce7ab5B4Fc6bB93dD055E8eE0`, and added `BondedArbitrator`
  `0x3CC27551f5722b88CbB8f84a17b05b751039F3c3` as a payment nullifier writer
  next to UPV4.
- Base block 53498052 added Support staging's KMS witness
  `0xd1309D95068Dab4c7c80E90faa1b27b9D4D73400` to the staging
  MultiAttestationVerifier. The threshold is unchanged.

Active `verify` rejects all three, which blocks the attestation staging gate.

`deployments/orchestrator-v4/base_staging.allowance.json` lists exactly these
changes. The policy and the arbitrator are pinned by address and live runtime
code hash; the witness is pinned by address. The file is an execution path, so
any edit needs a new `executionToolCommit`. `base_staging.json`, its manifest
hash and source `0749b75` are unchanged.

Only `base_staging verify` and `verify-source` load the allowance. With it:

- O4 may select the pinned policy only when its bytecode matches the pin and its
  `gatingService` and `whitelistPolicy` equal those of the release
  `IntentSignalPolicy`. The pinned bytecode also fixes the default arbitrator.
- The pinned arbitrator, with matching bytecode, is the only payment nullifier
  writer allowed besides UPV4.
- The listed witnesses may be present in addition to the configured ones. The configured
  witnesses, their order and the threshold must still match exactly.
- Every other route, ownership, drain and privacy check is unchanged.
- Each change is allowed, not required, so the original suite still verifies.

Deploy, activation and `base` never read the allowance, and `verifySuite`
rejects one supplied for `base`.

The allowance also names retired staging O3
`0x2b5E8Ab562e45fA89D73802605E145ED3E3EeF4f` in the required
`retiredPredecessor.address` field, which must be a valid non-zero address equal
to the configured `existing.OrchestratorV3.address`. Staging `verify` and
`verify-source` may accept that O3 as unregistered; it must still be unpaused
and retain the configured `predecessorHook`. Registration remains required
without the allowance, including on `base`, and deployment and activation
checks are unchanged. This allowance change requires a new `executionToolCommit`.

## UPV5 cutover allowance, 2026-11-25

On 2026-11-25 (blocks 62024194 to 62026360) staging moved off UPV4. The plan is
journaled in contracts #399 (`deployments/outputs/upv5-cutover-base_staging.json`):

- NullifierRegistryV2 lost both writers, UPV4
  `0x7Da43ba0F85cfb64733216C4A2288f80dFfe1EAb` and `BondedArbitrator`
  `0x3CC27551f5722b88CbB8f84a17b05b751039F3c3`.
- NullifierRegistryV3 `0x301f236d276343BdBf82605Dd48a9298472aADdA` made
  UnifiedPaymentVerifierV5 `0x4f29Ca5c9c4DBB35381cc39eAb620453eFBCF4AF` its
  writer.
- All 14 routes were removed and re-added on UPV5 with the same order and
  currencies.
- DisputeProtectionPolicyV2 selected DisputeVerifierV2
  `0xa78bFd7582c9E6a03E42f91d72924B0d5A8D313b`.

Active `verify` then failed at `Unrecognized payment verifier`, and would also
have failed on the payment writers and the policy's dispute verifier.

The allowance's required `upv5Cutover` field pins the three contracts by address
and live runtime code hash. The addresses match the lane 49 records from main
`7554e41`; this branch carries byte copies of those records so its tests can
deploy the real stack. With the allowance, staging `verify` and `verify-source`
treat the cutover as all or nothing:

- Before any step lands, every release check applies unchanged.
- The complete cutover is accepted only when every condition below holds:
  - every route selects the pinned UPV5;
  - NullifierRegistryV2 has no writers;
  - UPV5 is the pinned NullifierRegistryV3's only writer;
  - DisputeProtectionPolicyV2 selects the pinned DisputeVerifierV2;
  - V3's `predecessor` is NullifierRegistryV2;
  - UPV5 and DisputeVerifierV2 read V3 and the configured MultiAttestationVerifier;
  - UPV5 also reads the configured OrchestratorRegistry, and its method list
    equals the configured catalog;
  - governance owns all three, and DisputeVerifierV2 has no pending owner.
- Any other state, including a partial cutover, fails.
- The registry's catalog, order and currencies must still equal the
  configuration, and every other check is unchanged.

Deploy, activation and `base` stay exact. This allowance change requires a new
`executionToolCommit`.

## DisputeProtectionPolicyV3 states

DisputeProtectionPolicyV3 (V3) reaches staging in two steps. The first authorises it, in
three calls: `StakeVaultV2.setController(V3, true)`,
`DisputeNullifierRegistry.addWritePermission(V3)` and
`NullifierRegistryV3.addWritePermission(PaymentVerifier)`. The second mounts it:
`OrchestratorV4.setSettlementPolicy(V3)`. Deauthorising runs the three calls in reverse.
DisputeProtectionPolicyV2 (V2) stays a controller and a writer. UPV5 keeps fulfilling every
order: PaymentVerifier only ties held proofs to orders UPV5 fulfilled, and routing is
unchanged. Without this change, active `verify` fails the first step at
`Dispute writer set changed` and at the UPV5 single-writer check.

`deployments/orchestrator-v4/base_staging.dppv3.json` pins V3's three contracts (dispute
verifier, PaymentVerifier and V3) by address and runtime code hash. The stack deploys no
attestation verifier of its own: disputes, fulfilment proofs and held proofs all use the
configured MultiAttestationVerifier, threshold 1, whose witnesses include Support staging's
KMS witness above. Support's key can also end holds, accepted by Kartik on 2026-12-02. The
pins file is a staging execution path, so it binds to the tool commit. Active staging
`verify` and `verify-source` always load it; a missing file is an error.

| State | Dispute writers, in order | NullifierRegistryV3 writers, in order | V3 a vault controller | `settlementPolicy` |
| --- | --- | --- | --- | --- |
| untouched | retained, V2 | UPV5 | no | V2 |
| authorised | retained, V2, V3 | UPV5, PaymentVerifier | yes | V2 |
| mounted | retained, V2, V3 | UPV5, PaymentVerifier | yes | V3 |

Any other combination fails, including any one or two of the authorise calls, a further
writer on either registry and PaymentVerifier ahead of UPV5. The UPV5 cutover check accepts
the second NullifierRegistryV3 writer only when it is the pinned PaymentVerifier.

- **`stack: null`:** V3 is not deployed. Only untouched can pass, through the unchanged
  release checks. They never read whether V3 is a vault controller.
- **Pinned, every state:** the code at all three addresses must match its pin.
- **Pinned, authorised or mounted:** the UPV5 cutover must be complete, and:
  - V3 reads the configured vault, dispute registry and orchestrator registry, and the
    pinned dispute verifier and PaymentVerifier;
  - the dispute verifier reads NullifierRegistryV3 and the configured
    MultiAttestationVerifier;
  - PaymentVerifier reads NullifierRegistryV3, the configured orchestrator registry, and the
    configured MultiAttestationVerifier for both fulfilment proofs (as UPV5 does) and held
    proofs;
  - governance owns all three; nothing is pending on the two-step dispute verifier and V3,
    and PaymentVerifier is single-step.

  The gate does not compare PaymentVerifier's payment methods with UPV5's: a missing
  method only makes held proofs on that rail revert.

The `.verification` receipt gains `verification.dppv3`: `state`, then the pins file's
fields. Everything else, including deploy, activation and `base`, stays exact.

Set `stack` from the staging deployment records and `keccak256(eth_getCode)` after the
passive deployment and before the first step. Use the same two commits each time: the tool
change, then a manifest-only commit that sets `executionToolCommit` to it. Consumers pin
the second commit. `yarn test:orchestrator-v4-staging-dppv3-fork`, with
`O4_DPPV3_FORK_RPC_URL` set to a local anvil fork of Base, runs the whole gate through
every state.
