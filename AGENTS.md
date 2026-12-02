# Repository Guidelines

## Project Structure & Module Organization

- `contracts/`: Solidity sources (0.8.18), plus `interfaces/`, `lib/`, `mocks/`, `unifiedVerifier/`.
- `contracts/mocks/`: only what Hardhat must compile. That is the doubles a deploy lane or a Hardhat deployment test
  loads (`USDCMock`, `PythMock`, `PaymentVerifierMock`, `OrchestratorV3SurfaceMock`) and the Safe-batch guard,
  postcondition, and activation-type contracts (`Dispute*`). Every other test double lives in `test-foundry/mocks/`.
- `contracts/archive/`: superseded sources (V1 `Escrow`, `Orchestrator`, `ProtocolViewer`, and
  `PostIntentHookRegistry`; `OrchestratorV2`; the pre-V3 `UnifiedPaymentVerifier`). They stay compiled only because
  executed lanes deploy them on local networks and tests exercise them. Never edit them or base new work on them.
  `contracts/archive/README.md` lists what is there and which lower-numbered sources are still current.
- `deploy/`: Hardhat Deploy scripts, ordered `NN_description.ts` (e.g., `00_deploy_system.ts`).
- `test-foundry/`: the only contract test system, split into `deterministic/`, `fuzz/`, and `invariant/`, with
  shared test doubles in `mocks/`.
- `scripts/`: coverage and deployment-support scripts.
- `deployments/`: Network artifacts and exported addresses; update on live deploys.
- `tasks/`: Custom Hardhat tasks (e.g., Etherscan verification with delay).
- `typechain/`, `artifacts/`, `out/`, `dist/`: Generated output; do not edit by hand.
- A numbered deployment script becomes immutable after any production execution. Never edit that source again;
  add a new numbered lane for new behavior and keep retirement, live-state checks, and active mounting in current
  helpers or runner metadata outside the historical file.

## V3 Lifecycle Deployment Status

- `deploy/30_deploy_v3_lifecycle_stack.ts` is immutable production provenance for the whitelist-only V3 lifecycle
  deployment. The supported runner verifies its deployed-source hash and mounts
  `deployments/activeDeploymentLanes/30_deploy_v3_lifecycle_stack.ts` under lane 30's filename. That current wrapper
  preserves the exact tags and lane-29 dependency, refuses to roll a verified predecessor or successor dispute hook
  back to `WhitelistLifecycleHook`, and otherwise delegates to the immutable historical implementation. On Base and
  Base staging it delegates only when no `OrchestratorV3` is recorded or the live hook is the recorded
  `WhitelistLifecycleHook`; any other live hook throws before the historical lane is evaluated.
- Base staging removes only the explicitly drained staging predecessors. Base keeps the existing orchestrators
  registered and queues exactly one Safe call to register the fresh O3. Base execution requires
  `ENABLE_BASE_V3_GROUPS_CUTOVER=true`, a separately approved exact source SHA, and the production governance path.
- Lane `31` is frozen at the PR #313 reconciliation checkpoint and hash-pinned. The runner mounts its current
  wrapper, which verifies the active payment catalog, bytecode-pinned binding, governance, witnesses, and replay
  permissions on Base and Base staging without invoking the historical cutover. Missing artifacts or drift fail
  closed. Local networks retain the historical deployment path. Update live checks in the wrapper, never the
  historical file.
- `deploy/32_deploy_and_activate_dispute_lifecycle_stack.ts` is executable immutable production history, not current
  read-only logic. `scripts/deployActive.ts` verifies its deployed-source hash and excludes the exact file from every
  supported tagged and untagged run; both historical lane-32 tags are rejected. Never invoke the historical file
  directly. Current read-only predecessor address and bytecode checks live in
  `deployments/predecessorDisputeStack.ts`.
- Lane `33` is the independently owned IntentGuardian fee update.
- `deploy/29_deploy_whitelist_policy.ts` is immutable production provenance for the deposit-scoped
  `WhitelistPolicy`. It stays mounted because lane 30 depends on its tag and its `skip` already recognizes the wired
  production policy; its digest is pinned in `deployments/immutableDeploymentLanes.ts`.
- `deploy/34_deploy_opt_in_dispute_lifecycle_stack.ts` is immutable and retired. It deployed and, on Base, activated
  the `*OptIn` dispute stack built from the deposit-only interfaces; the runner verifies its digest, excludes it from
  every supported run, and rejects both of its tags. Its Safe simulation and verification scripts remain as tooling
  for that executed history. The Base `*OptIn` trio is the live dispute stack until a later activation lane replaces
  it; the Base-staging `*OptIn` trio is deployed but was never activated.
- Lanes `36` and `37` executed deploy-only on Base staging and Base on 2026-08-27 and are immutable (pinned in
  `deployments/immutableDeploymentLanes.ts`). Lane `36` stays mounted behind its canonical-record skip; lane `37` is
  retired for live networks (its preflight requires the predecessor hook, which lane 38 replaces) and is mounted through
  `deployments/activeDeploymentLanes/37_…ts`, a wrapper that delegates to the pinned source only on `localhost`/`hardhat`
  so local deployments keep the method-scoped stack; its tags are refused by the runner. Lane `36`
  deploys `WhitelistPolicyMethodScoped`; lane `37` deploys `DisputeProtectionPolicyMethodScoped` and
  `IntentLifecycleHookV1MethodScoped` against the lane-36 policy, the network's pinned verifier and dispute
  registry, and the pinned predecessor `StakeVault`, which is reused (controller rotation happens in the activation
  lane through the vault's delayed two-step handover); `StakeVaultMethodScoped` is a localhost-only record. `ENABLE_{STAGING,BASE}_METHOD_SCOPED_WHITELIST_POLICY_DEPLOYMENT=true`
  and `ENABLE_{STAGING,BASE}_V3_DISPUTE_METHOD_SCOPED_DEPLOYMENT=true` authorize passive deployment only: the
  OrchestratorV3 hook, the dispute-registry writer set, and every V2 deposit hook stay unchanged, and Base ownership
  handover is initiated for the Safe to accept later. Activation, the predecessor writer revoke, and the canonical
  selection flip belong to a future lane; never infer activation from source, tests, package ABIs, artifacts, or
  deployment. The lane-37 policy is default-on for windowed rails with a depositor opt-out (see the rail-aware
  default design); pre-activation opt-outs are expected and do not invalidate the lane; the live vault is never inspected by it.
- `deploy/38_activate_method_scoped_dispute_lifecycle_stack.ts` is the activation lane for the lane-37 stack. It
  runs only under `DEPLOY_ACTIVE_TAG=38_activate_method_scoped_dispute_lifecycle_stack`; untagged runs skip on
  every network, a tagged local run throws (there is no predecessor stack to activate), and any lane-38 flag
  without the tag throws before the first chain read. Every read is pinned to one block and reduced by
  `reduceActivation` (`deployments/methodScopedActivation.ts`) into `deployed` / `rotation-proposed` / `active`
  or `unrecognized`; an unrecognized state aborts. Base staging advances one deployer-EOA step per run
  (`PREPARE_`/`ENABLE_STAGING_V3_DISPUTE_METHOD_SCOPED_ACTIVATION=true`): pause predecessor admissions,
  propose the fresh policy as vault controller, release matured predecessor intents, accept the controller
  after the delay and only once no predecessor lock is open, add the fresh writer, set the O3 hook, remove the
  predecessor writer. Base emits two unsigned Safe batches, each headed by a freshly deployed on-chain guard
  that binds the full trust surface: rotation (`ENABLE_BASE_V3_DISPUTE_METHOD_SCOPED_ROTATION_PREPARATION`)
  = guard, optional `acceptOwnership`, pause predecessor admissions, `proposeController`; cutover
  (`ENABLE_BASE_V3_DISPUTE_METHOD_SCOPED_CUTOVER_PREPARATION`, only after the delay with zero live
  predecessor locks and no successor-side violations) = guard, `acceptVaultController`, add fresh writer,
  remove predecessor writer, `setLifecycleHook`. A postcondition contract is appended in the pinned fork
  simulation only. Artifacts live at `deployments/outputs/safe-batches/base_method_scoped_{rotation,cutover}.json`
  with `.sha256.json` sidecars; `yarn verify:method-scoped-safe-batch --batch rotation|cutover` must pass
  immediately before the Safe executes, and no script ever signs. Artifact-child verification permits unrelated
  commits after the recorded source SHA only while every path in `ACTIVATION_PROTECTED_PATHS` remains unchanged.
  Retire lane 37 before activation (its skip
  asserts the predecessor hook is still live), pin lane 38 after its first live transition, and keep the
  `active-dispute-stack.json` / `PREDECESSOR_DISPUTE_STACKS` / evidence flip and the `WhitelistPolicy`
  package alias in recording PRs after each execution — the lane itself flips nothing repo-side.
  Lane 38 executed only its first two Base-staging steps (2026-08-27) and is retired unexecuted on Base: the reused
  vault's two-day controller delay was abandoned in favour of a dedicated vault. Its staging side effects remain live
  (lane-32 policy admissions paused; staging vault `pendingController` = the lane-37 policy) and lane 39 pins exactly
  that state.
- `deploy/39_deploy_method_scoped_vault_stack.ts` deploys `StakeVaultMethodScoped` (a fresh `StakeVault`, aliased to the
  canonical `StakeVault` package key after activation), `DisputeProtectionPolicyMethodScopedStaked`, and
  `IntentLifecycleHookV1MethodScopedStaked` against `WhitelistPolicyMethodScoped` and the pinned verifier/registry, sets
  the vault controller with `initializeController` (no delay), authorizes the hook, applies the windowed-rail risk
  windows, and on Base initiates two-step ownership transfers of vault and policy to the Safe. Flags
  `ENABLE_{STAGING,BASE}_V3_DISPUTE_METHOD_SCOPED_VAULT_DEPLOYMENT=true` authorize deploy-only runs; local networks
  deploy and activate. Old vaults and their stake are abandoned by decision (2026-08-28); the lane-37 policy/hook records
  are immutable history that was never activated. Lane 39 is immutable and pinned after its 2026-08-28 Base execution.
- `deploy/40_activate_method_scoped_vault_stack.ts` activates the lane-39 stack without a rotation: Base staging runs
  add-fresh-writer → set-fresh-hook → remove-predecessor-writer one deployer step per run; Base emits a single guarded
  cutover batch (guard → conditional `acceptOwnership` on vault and policy → add fresh writer → `setLifecycleHook`) and,
  later, a guarded writer-removal batch allowed only when every predecessor-opened intent is terminal and the
  predecessor vault holds no locks. Snapshots carry `freshVault` and `predecessorVault` separately; guards, manifest
  (v3), verifier kinds (`vault-cutover`, `vault-writer-removal`) and artifacts
  (`deployments/outputs/safe-batches/base_method_scoped_vault_*`) are additive to lane 38's, which stay byte-identical.
  The same artifact-child protected-path rule applies to both lane-40 batch kinds; unrelated repository changes do not
  require regeneration when the batch producers and verifiers are unchanged.
  Recording checkpoints: commit live records before any artifact generation, pin lanes 39/40 after their first live
  execution, propose the Base cutover at the live Safe nonce, and flip manifests/package only after execution. Lane 40
  is immutable and pinned after its 2026-08-28 Base execution.
- `deploy/42_retire_dispute_risk_windows.ts` removes payment methods from dispute protection by zeroing their risk
  windows on `DisputeProtectionPolicyMethodScopedStaked`: a zero window makes `onIntentSignaled` a no-op and
  `isDisputeProtectionEnabled` false for that method, and PayPal/Venmo are untouched. Its target is
  `RETIRED_DISPUTABLE_PAYMENT_METHODS` (`cashapp`, decided 2026-08-28), not `DISPUTABLE_PAYMENT_METHODS`, which
  #311 already trimmed to PayPal/Venmo. Live networks run only under `DEPLOY_ACTIVE_TAG=42_retire_dispute_risk_windows`
  (`yarn deploy:dispute-risk-windows:base_staging` executes the deployer-EOA write; `:base` queues one
  `setRiskWindow(cashapp, 0)` Safe call that `deploy_summary` writes under `deployments/outputs/safe-batches/`);
  local networks zero the window right after lane 39, and the lane skips wherever every retired window already reads
  zero. Base executed the call at Safe nonce 80 on 2026-08-28 (safeTxHash `0x16a7…4650`, tx `0x4824…6f8a`, artifacts
  `base_retire_cashapp_risk_window*`, whose Safe origin/description say "lane 41" — the retirement lane's number
  before lane 41 was claimed by the UPI payment method). Base staging executed the deployer-EOA write on 2026-09-02
  (tx `0x5cde17a0c59ba4b606b19b9d09b468af06cd283d256984160e9627aaff4dc451`), so Cash App reads a zero window on both
  networks, the evidence and package manifest carry `0` everywhere, and the lane — immutable and pinned after that
  first execution — stays mounted and skips wherever every retired window already reads zero.
- Lanes `35`, `41` and `43` add Mercury, UPI and X Money on Base staging. They share
  `createStagingPaymentMethodLane` (`deployments/paymentMethodActivation.ts`): tag-only, Base staging only, exactly
  one of the lane's `PREPARE_`/`EXECUTE_` flags. `resolveActivePaymentVerifier` picks the verifier every
  `PaymentVerifierRegistry` route already uses, which must be the recorded UPV5 or, until the UPV5 cutover, the
  recorded UPV4. Execution adds the method to that verifier and, once lane 50 is recorded, to its `PaymentVerifier`,
  then routes it to the active verifier. Production activation is intentionally outside these lanes.
- Lane `44` deploys `FxRateStore` and two Chainlink-compatible `FxRateFeed`s, INR/USD (`FxRateFeedInrUsd`) and
  CNY/USD (`FxRateFeedCnyUsd`), each `XXX/USD` with 8 decimals. Curator's `fx-rate-push` job writes them from
  ExchangeRate-API.
  - **One shared set on Base:** the lane skips `base_staging`. Live Base runs need
    `DEPLOY_ACTIVE_TAG=44_deploy_fx_rate_feeds` and `ENABLE_BASE_FX_RATE_FEEDS_DEPLOYMENT=true`. An untagged Base
    run skips the lane.
  - **Preflight, then steps:** the lane checks every input before its first transaction: live flag,
    `FX_RATE_UPDATER.base`, and the `FX_RATE_SEED_*` env seeds. It then deploys only missing names, registers and
    seeds both feeds, and hands ownership to `MULTI_SIG.base` with a single `Ownable` transfer, so no Safe accept is
    needed.
  - **Reruns only verify:** they check code, the exact updater, limits, seeded rounds, feed sources and owners, and
    throw on any drift.
  - **Local networks** keep deployer ownership and use `accounts[1]` as the updater.
  - **Contract guarantee:** the updater can't publish a price more than 5% away from any price shown in the last
    24 hours. That window is 25 hourly buckets on block time plus the latest price. Only the Safe can `seedFeed`
    outside the band. Its `emergencyStop` zeroes the updater and locks the feeds.
  - **Package:** feed addresses join `oracleFeeds` (`provider: "zkp2p"`) only in release B, after keeper rounds
    land.
  - **Base execution (2026-10-01):** run from `88be796` (#325 + #326) by deployer `0x84e1…1929` (nonces
    15421–15430, all successful). Addresses:
    - `FxRateStore` `0x389206956C57bdB5d07FF78AB3D1e1DEED070b9c`
    - `FxRateFeedInrUsd` `0x053A03F1704aE3F71082D3cDFD50BC830415A326`
    - `FxRateFeedCnyUsd` `0xc034d806DbeA6b13980D94174eA5FF83E1C191C3`

    Seeds came from the ExchangeRate-API snapshot at 14:45:02 UTC: INR/USD `1038964` and CNY/USD `14889617`. Both
    were written before the three `transferOwnership` calls to `MULTI_SIG.base`. The updater is
    `0x81630fb1ab2A7Eab137888b9746b66889f78F091`. All three contracts are Basescan-verified. The lane is immutable
    and pinned in `deployments/immutableDeploymentLanes.ts`.
- Lane `47` (`deploy/47_deploy_unified_payment_verifier_v4.ts`) records the Base production
  `UnifiedPaymentVerifierV4`. It shipped before OrchestratorV4 and now serves both the live OrchestratorV4 and
  OrchestratorV3. Runbook: `docs/releases/upv4-base-production-cutover.md`; the O4 release that followed is
  `docs/releases/orchestrator-v4-base-production.md`.
  - **Deployment:** UPV4 was deployed outside the lane on 2026-10-28 from main `646898f`:
    - `0x7bE50E6206a9b3AdF36dbEAFac0e45Cc03A72048`, deploy tx `0xa6fa…cf931` at block 53210472;
    - deployer `0x41123d6419C7b8e44157f6F3b0088442116641eC`. The old `BASE_DEPLOY_PRIVATE_KEY` deployer is
      compromised and must not sign;
    - 13 `addPaymentMethod` calls, then `transferOwnership(Safe)`. It is single-step `Ownable`, so nothing to
      accept.
  - **Base is adopt-and-verify only; the lane never deploys there.**
    - A tagged run with no record checks the pinned deployment on-chain and saves
      `deployments/base/UnifiedPaymentVerifierV4.json`. It checks sender, nonce, creation input
      (artifact + constructor args), receipt, runtime metadata, immutables, `DOMAIN_SEPARATOR`, Safe ownership,
      and the 13 methods in order.
    - With the record present, every Base run re-checks it and skips. Those runs check the chain against the
      record's own ABI, bytecode, metadata and receipt, never the compiled artifact, so later edits to UPV4 or its
      imports (e.g. `IOrchestratorV4.sol`) do not break Base runs.
    - An untagged run without the record throws.
    - It sends no transaction and uses no signer.
  - **Other networks:** Base staging skips. Local networks deploy UPV4 and run the cutover calls directly.
  - **Safe batches:** `yarn write:upv4-safe-batches` renders them from the record and the pins in
    `UPV4_BASE_RELEASE` (`deployments/parameters.ts`):
    - `base_upv4_cutover` (27 calls): adds the UPV4 writer, then removes every route in reverse and re-adds it on
      UPV4. UPV3 stays a writer, so rollback still works. It executed at Safe nonce 86 on 2026-10-29 as safeTxHash
      `0x710a…7057` (the Safe UI's MultiSendCallOnly); the repo's default wrapper hashes it to `0xe22b…8c70`.
    - `base_upv4_upv3_writer_removal` (1 call): prepared, not scheduled.
    - `base_upv4_rollback` (26 calls): routes back to UPV3. Retired to `superseded/` ahead of the UPV5 cutover;
      once NullifierRegistryV3 takes a write it would reopen replay, so never run it.
  - **Checks:** `yarn verify:upv4-safe-batches` re-derives all three batches byte for byte and checks the cutover
    safeTxHash. `test-foundry/fork/UnifiedPaymentVerifierV4BaseCutover.t.sol` runs the same bytes against the real
    UPV4 on a Base fork.
  - **Lane 31:** its wrapper defers to lane 47 once every route points at the recorded UPV4. On live networks it
    still runs lane 31's frozen readiness checks, accepting only the failure of the final UPV3-only writer check,
    and checks the registry surface against UPV4 and its owner: O3's registry, the PVR, legacy registry and NRV2
    owners, method order, currencies, routes, and no legacy writers.
- Lane `49` (`deploy/49_deploy_unified_payment_verifier_v5_stack.ts`) deploys `NullifierRegistryV3`,
  `UnifiedPaymentVerifierV5` and `DisputeVerifierV2` (zkp2p-contracts#395) on Base staging and Base. Runbook:
  `docs/releases/upv5-cutover.md`.
  - **Inputs:** read from the live predecessors and asserted against `UPV5_BASE_RELEASE` /
    `UPV5_BASE_STAGING_RELEASE`. V3's predecessor is the network's NullifierRegistryV2. UPV5 takes UPV4's
    OrchestratorRegistry and attestation verifier plus V3. DisputeVerifierV2 takes governance as owner (the Safe on
    Base, the staging signer on staging), V3 and the live DisputeVerifier's attestation verifier.
  - **Effects:** adds every UPV4 payment method to UPV5. On Base it transfers V3 and UPV5 to the Safe; nothing is
    left for the Safe to accept. It never changes a writer, route or dispute policy.
  - **Gating:** live runs need `DEPLOY_ACTIVE_TAG=49_deploy_unified_payment_verifier_v5_stack` and
    `ENABLE_{STAGING,BASE}_UPV5_STACK_DEPLOYMENT=true` (`yarn deploy:upv5:<network>`). Untagged live runs re-verify
    complete records read-only and throw on partial ones. They check only bindings that cannot change, governance
    ownership, and that each attestation verifier is a deployed contract, never a value governance may rotate. Local networks deploy deployer-owned and leave UPV4
    routed.
  - **Cutover:** staging runs `yarn upv5:staging-cutover` (direct transactions, dry run by default, journaled).
    Base runs the single Safe batch `base_upv5_cutover.json` from `yarn write:upv5-safe-batch`.
    `yarn upv5:postconditions <network>` checks the end state against the lane 49 records and the catalog plan.
    Before either cutover the runbook gate pins attestation-service and checks the golden vector. The cutover is
    one-way: once V3 takes a write, routing back to UPV4 reopens replay.
  - **Lane 31:** its wrapper checks `upv5RoutesActive` before `upv4RoutesActive`, so untagged runs keep working
    after the cutover.
  - **Immutable:** executed on both networks on 2026-11-25 (staging from `db7ba23e`, Base from `55acc864a`) and pinned
    in `deployments/immutableDeploymentLanes.ts`. The runner mounts
    `deployments/activeDeploymentLanes/49_deploy_unified_payment_verifier_v5_stack.ts`, whose untagged re-verification
    and `upv5RoutesActive` (used by lane 31) are lane 49's, except that NullifierRegistryV3's writers may also be
    `[UPV5, lane 50's PaymentVerifier]`, the set the DPPV3 authorise batch leaves. `yarn upv5:postconditions` accepts
    the same set. Tagged runs still delegate to the historical lane.
- Lane `50` (`deploy/50_deploy_dispute_protection_policy_v3_stack.ts`) deploys `DisputeVerifierV2ForDppV3`,
  `PaymentVerifier` and `DisputeProtectionPolicyV3` (zkp2p-contracts#403) on Base staging and Base. Runbook:
  `docs/releases/dppv3-cutover.md`.
  - **Inputs:** pinned in `DPPV3_BASE_RELEASE` / `DPPV3_BASE_STAGING_RELEASE` and checked on-chain before the first
    transaction. The enclave signer is configuration; re-confirm it against attestation-service before each deploy
    (the live MultiAttestationVerifier must list it).
  - **Effects:** adds exactly UPV5's payment methods to `PaymentVerifier`; Base then transfers `PaymentVerifier` to
    the Safe (single-step). No controller, writer, route or settlement policy changes. Local networks skip.
  - **Attestation:** no dedicated enclave verifier (Kartik, 2026-12-02). `DisputeVerifierV2ForDppV3` and both of
    PaymentVerifier's verifiers use the live `MultiAttestationVerifier` (enclave and support witnesses, threshold 1),
    so support's key can also end holds for now.
  - **PaymentVerifier:** UPV5's successor on the same NullifierRegistryV3. V3 launches with UPV5 still
    fulfilling every order: the authorise batch makes PaymentVerifier a NullifierRegistryV3 writer only so held proofs
    can tie a fresh payment to a fulfilled order. Routing methods to it and removing UPV5's writer is a later lane.
    Lane 50 requires its methods to equal UPV5's only before the handover and records them; afterwards `yarn dppv3`
    requires the recorded methods, warns about a missing UPV5 method, and never blocks `unmount` or `deauthorise` on
    either.
  - **Gating:** live runs need `DEPLOY_ACTIVE_TAG=50_deploy_dispute_protection_policy_v3_stack` and
    `ENABLE_{STAGING,BASE}_DPPV3_STACK_DEPLOYMENT=true` (`yarn deploy:dppv3:<network>`). Untagged live runs re-verify
    complete records read-only and throw on partial ones.
  - **Governance:** `yarn dppv3 <network> plan|verify|build|check|hash` recognises exactly the untouched, authorised and
    mounted states. It writes unsigned batches: Safe JSON for a Safe owner, a call list for an EOA owner, decided on-chain.
  - **Never share a dispute verifier between V2 and V3**: V2 pays the whole lock for any dispute its verifier accepts.
- `OrchestratorV4` is not a `deploy/` lane. It is live on Base (`0x74c55679268FAfB493864915aD16A320AB8c40Ba`,
  registered by Safe nonce 87 on 2026-10-30) and Base staging (`0xd03674d06FB9d66C7F1dc9c8D45ADd314B604F2c`).
  OrchestratorV3 is retired as an integration target. Its Base-staging registration was removed on 2026-11-05
  (tx `0xadb0b597468f34fa684e21409ee736dcc7779170722ecaacf8032efb052d85cc`, block 53549246). Base removal executed
  the same day by Safe `0x0bC26FF515411396DD588Abd6Ef6846E04470227` nonce 94 (tx `0x85b7c40b779350cdeb6890f84d72375588e1bf930f9fdcd8eeea97aa4ea60dfc`, block 53550556). O3 sources,
  tests, deployment records, ABIs, and historical reads remain until a later major release. The next package
  release expects O4 registered and O3 absent on both networks, and the Base removal has executed.
  - **Tooling:** runner `scripts/deploy-orchestrator-v4.ts` (`yarn deploy:orchestrator-v4`), inputs
    `deployments/orchestrator-v4/{base,base_staging}.json`, manifests `deployments/outputs/orchestrator-v4-<network>.json`,
    Base Safe batches `yarn o4:safe-batches`, runbooks `docs/releases/orchestrator-v4-*.md`.
  - **Policies:** taker whitelisting lives in `contracts/hooks/IntentSignalPolicy.sol` (`TakerNotWhitelisted`).
    O4, `IntentSignalPolicy` and `DisputeProtectionPolicyV2` have no relayer logic.
- `deployments/predecessorDisputeStack.ts` keeps two pinned maps: `PREDECESSOR_DISPUTE_STACKS` describes the
  predecessor of the currently selected stack and feeds the lane-30 wrapper, the package's recognized-predecessor
  identities, and lane-34 tooling; `METHOD_SCOPED_PREDECESSOR_DISPUTE_STACKS` describes what lane 37 replaces (the
  Base `*OptIn` trio, the Base-staging lane-32 stack). Do not merge them until the method-scoped stack is activated.
- `scripts/bootstrapWhitelistPolicy.ts` targets only `WhitelistPolicyMethodScoped` and refuses the lane-29 policy
  address. Its required `WHITELIST_GROUP_IDS` is an ordered, non-empty, distinct list; on Base every ID must be one
  of the known production groups. The Peer Pay group (Base `0x174b…5e48`, Base staging `0xc82c…00f7`) is retired
  on both OrchestratorV3 and OrchestratorV4 and is rejected as a target on every network; never reintroduce or
  replace it. Withdrawn, method-inactive, self-configured, and already-bootstrapped tuples are skipped and reported;
  the expected count and selection digest cover only the eligible set. Until the lane-36 artifact exists for a
  network the script fails closed on the missing artifact.
- `IntentGuardian` and `WhitelistPolicy` remain part of the V2 policy history and are reused where the mounted V3
  lifecycle lane specifies. Do not redeploy a core stack merely to change an independently owned policy component.
- The payment-verifier cutover is one-way. Before the governance batch, lane `31` must prove UPV3 is the sole
  `NullifierRegistryV2` writer. In the same governance batch, permanently revoke every retired verifier's
  legacy-registry write permission and route the shared
  `PaymentVerifierRegistry` to UPV3. Never route a payment method back to the retired verifier: the legacy registry
  cannot observe V2 writes, so a rollback would reopen payment replay.

## Architecture Overview (v2.1)

This section describes the V1 stack, whose sources now live in `contracts/archive/`. The current stack is `EscrowV2`,
`OrchestratorV4` (O3 is retired, with Base deregistration pending), and `UnifiedPaymentVerifierV4`.

- Core: `Escrow` holds maker deposits and per-deposit config (methods, currencies, min rates, intent limits/expiry); `Orchestrator` manages intents, routes to verifiers, collects protocol/referrer fees; `ProtocolViewer` provides aggregated read views.
- Registries: `PaymentVerifierRegistry` maps `paymentMethod` → verifier + currencies; `EscrowRegistry` whitelists escrows; `PostIntentHookRegistry` whitelists post‑intent hooks; `NullifierRegistry` records consumed nullifiers. `RelayerRegistry` backs the deployed legacy V1 stack, deployed production `OrchestratorV2`, and retained `OrchestratorV3` source and historical wiring, including relayer-gated multi-intent admission.
- Unified Verifier: `archive/unifiedVerifier/UnifiedPaymentVerifier.sol` validates EIP‑712 attestations, checks provider hashes and timestamp buffers (from `BaseUnifiedPaymentVerifier`), and nullifies payments.
- Wiring: Deploy registries → deploy `Escrow` → deploy `Orchestrator` with registry addresses → `Escrow.setOrchestrator(...)` → deploy `UnifiedPaymentVerifier` and register it per `paymentMethod` in `PaymentVerifierRegistry` (also set provider hashes/timestamp buffers) → whitelist escrows/hooks as needed. Retained `OrchestratorV3` source deliberately preserves the relayer admission boundary while replacing the V2 deposit-whitelist-hook path with snapshotted, fail-closed lifecycle callbacks; review those differences as designed behavior, not accidental parity drift.
- Flow: Maker `createDeposit` on `Escrow` → Taker `signalIntent` on `Orchestrator` (escrow locks funds) → `fulfillIntent` calls method verifier → on success, `Orchestrator` unlocks/transfers from `Escrow`, applies fees, runs optional post‑intent hook.

### Minimal Diagram

```
Maker ── createDeposit ──▶ Escrow
Taker ── signalIntent ──▶ Orchestrator ── lockFunds ──▶ Escrow
Orchestrator ── getVerifier(paymentMethod) ──▶ PaymentVerifierRegistry ──▶ UnifiedPaymentVerifier
UnifiedPaymentVerifier ── verify(EIP‑712) ──▶ AttestationVerifier
UnifiedPaymentVerifier ── nullify(paymentId) ──▶ NullifierRegistry
UnifiedPaymentVerifier ── result ──▶ Orchestrator
Orchestrator ── unlockAndTransfer ──▶ Escrow ── tokens ──▶ Orchestrator
Orchestrator ── fees ──▶ Protocol/Referrer
Orchestrator ── net ──▶ Recipient OR PostIntentHook (then executes)
```

## Build, Test, and Development Commands

- `yarn`: Install dependencies. Copy env: `cp .env.default .env` then fill keys.
- `yarn compile`: Full Hardhat compile; use only when Hardhat artifacts or TypeChain output are required.
- `yarn build`: Clean, compile, generate TypeChain, and transpile TypeScript. This is a cold full build, not an
  iteration command.
- `yarn chain`: Start local Hardhat node (no auto-deploy).
- `yarn test`: Run the complete Foundry suite.
- `yarn test:deterministic`, `yarn test:fuzz`, `yarn test:invariant`: Run one Foundry layer.
- Focused iteration: `forge test --match-path '<test-file>'`, `forge test --match-contract <Contract>`, or
  `forge test --match-test <testName>`.
- `yarn coverage`: Run the deterministic Foundry coverage pipeline. It is intentionally much heavier than tests.
- Deploy: `yarn deploy:localhost`, `yarn deploy:base`, `yarn deploy:base_staging` through `scripts/deployActive.ts`.
  Check [staging ownership](README.md#base-staging-ownership); direct `hardhat deploy` bypasses immutable-lane
  retirement and is unsupported.
- Verify: `yarn etherscan:base` and `yarn etherscan:base_staging`.

## Fast Development Workflow

Optimize for the shortest command that can disprove the current change. Broad verification is a final gate, not an
iteration loop.

### Scope Before Running Commands

- Inspect the requested change and `git diff` first. List the production files, interfaces, deploy/package consumers,
  and test files that can actually be affected.
- Use direct searches (`rg` for imports, calls, fixtures, and selectors) to map contract-specific consumers. Impact
  analysis belongs to the contract owner and its concrete tests and review checks; do not invoke or recreate a
  generic fleet-wide impact skill.
- For architecture, explanation, documentation, or read-only review tasks, do not compile or test unless the answer
  depends on executing code.
- Do not expand a focused request into repository cleanup, unrelated test repair, coverage work, or extra review
  loops.

### Preserve Warm Caches

- Reuse the assigned worktree. Do not create another clone/worktree for analysis, focused testing, or an ordinary
  read-only review unless isolation is explicitly required.
- Run dependency installation only when `node_modules` is missing or the lockfile/package manifest changed.
- Reuse Foundry and Hardhat caches. Do not run `yarn clean`, `forge clean`, delete `cache_forge`/`out`/`artifacts`, or
  force a cold build unless diagnosing cache/compiler behavior, benchmarking cold CI, or performing a requested
  release-quality clean build.
- Do not run overlapping Forge/Hardhat commands in the same worktree. One compile-heavy process at a time.
- A Foundry test compiles its dependency graph. Do not precede it with a separate compile unless a distinct artifact
  consumer requires that compile.
- `yarn build` begins with a clean and is therefore inappropriate for routine Solidity iteration.
- Fetch/rebase when establishing the implementation base and before PR/merge handoff. Do not repeatedly fetch or
  rebase between local test iterations unless the upstream branch actually changed.

### Compiler Parallelism Reality

- Forge already defaults to all logical cores (`--threads 0`), and Hardhat defaults to CPU cores minus one. Do not add
  a thread/job flag and claim it will fix a slow compile without first showing that multiple compiler jobs exist.
- These worker settings parallelize independent compiler jobs and test execution. They cannot split one `solc`
  optimizer invocation across cores.
- This repository's shared Solidity 0.8.18 import graph and uniform `viaIR` settings commonly produce one large
  compiler job. During its Yul optimization phase, roughly one-core utilization is expected even on a many-core
  machine.
- Do not create artificial compiler-setting variants, duplicate worktrees, or parallel Forge processes merely to use
  more CPUs. They duplicate compilation, compete for memory/cache writes, and risk bytecode/configuration drift.
- Optimize the single-job bottleneck by avoiding it: keep caches warm, use a focused test/build path, and avoid
  metadata-only source changes that trigger recompilation.
- Foundry dynamic test linking may be benchmarked in an isolated optimization task because it can avoid recompiling
  large test trees after production-code edits. Do not enable it for the canonical, coverage, deployment, or release
  path until deterministic/fuzz/invariant behavior, artifacts, and coverage equivalence are proven.
- Use process-level parallelism only for genuinely independent cold jobs, such as the existing CI coverage lanes.
  Local iteration should remain one focused compiler process.

### Change-Aware Verification Ladder

| Change                                                                             | Default local verification                                                                                                                                          |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Markdown, comments, or NatSpec only                                                | `git diff --check`; for Solidity comments, `forge fmt --check <changed-files>` and confirm no executable tokens changed. Do not compile or test.                    |
| One deterministic test or test helper                                              | Run only the changed test file or the smallest matching test/contract.                                                                                              |
| One contract's internal behavior                                                   | Run its closest deterministic test file or matching contract/test. Add the directly relevant fuzz/invariant target only when the changed behavior is covered there. |
| Shared interface, base contract, or library                                        | Find direct consumers with `rg`; run their focused deterministic tests. Compile the affected contract dependency graph only if tests do not already do so.          |
| Fuzz/invariant property or handler                                                 | Run the changed property/handler target. Reproduce a failure with its exact seed and promote real counterexamples to deterministic regressions.                     |
| Deployment or wiring script                                                        | Run the matching deployment-helper test or TypeScript check. Run `yarn deploy:localhost` only when deployment topology/wiring changed or the user requests it.      |
| Public ABI, TypeChain, or package extraction                                       | Run focused contract tests first; generate/build the affected artifacts once after the interface is stable.                                                         |
| Cross-cutting accounting, authorization, settlement, storage, or reentrancy change | Run the affected deterministic suites plus the relevant fuzz/invariant suites, then one complete suite at the final code state.                                     |

- Start with the smallest deterministic regression. Stop once the relevant failure is reproduced or the scoped
  verification passes.
- Do not automatically follow a focused pass with its parent layer, the complete suite, a clean build, localhost
  deployment, and coverage. Escalate only when the change boundary or a failure justifies it.
- Run the complete `yarn test` suite at most once per finalized local code state, and only for cross-cutting behavior,
  an explicit user request, or when CI is unavailable. If the exact commit is already green in CI, do not duplicate
  the complete suite locally.
- Do not run every fuzz and invariant suite after unrelated changes. For an affected property, use its focused target
  with the canonical configuration before handoff; reduced debug runs are not final evidence.

### Coverage, CI, and Review Discipline

- Never run `yarn coverage` as a general correctness check. Run it only when the user explicitly requests coverage,
  coverage/Codecov configuration changes, or a coverage failure must be reproduced. Prefer the current commit's CI
  coverage result over duplicating the multi-minute pipeline locally.
- Diagnose CI from the exact failing job/test first. Reproduce the smallest failing command; do not start with the
  complete suite or coverage unless that exact broad gate is what failed.
- Keep requested commit boundaries locally, but avoid pushing every micro-commit by default because each push starts
  a full CI workflow. Push a coherent batch unless the user asks for an immediate push.
- Do not wait for full CI after every ordinary push. Wait for the current head only when merging/shipping, when the
  user asks for confirmed CI, or when CI is the only available verification. Ignore or cancel superseded runs where
  appropriate.
- One coherent review at a stable checkpoint is preferable to repeated broad reviews after documentation or
  mechanical edits. Run additional security/audit/review skills only when explicitly requested or when a material
  security-sensitive code change warrants them.
- Once the requested behavior and proportionate verification are complete, stop. Report broader gates not run and
  the reason instead of running them defensively.

### PR Feedback Versus Release Readiness

- Code pull requests run the complete Foundry suite without coverage. Contract-only changes intentionally do not run
  package and localhost-deployment validation until the integrated `main` commit. Release-surface pull requests that
  touch deploy, package, scripts, tasks, utilities, configuration, or workflow files run those checks immediately.
- Markdown, agent instructions, audits, and deployment logs intentionally skip CI. Use `git diff --check` and any
  documentation-specific validation; do not manufacture an empty status check. A docs-only release head may inherit
  the immediately preceding green runtime SHA only after the complete intervening diff is proven non-executable.
  This skip applies only when the entire PR or push is limited to ignored paths; a docs-only follow-up in a mixed PR
  still reruns CI because GitHub evaluates the complete PR diff.
- A green pull request is development evidence, not permission or evidence to publish or deploy. Before package
  publication, release-branch promotion, Base staging deployment, or Base deployment, require the exact release SHA
  to have a green complete Foundry suite and a green `Release readiness` run including build/package, localhost
  deployment, all four coverage lanes, coverage-floor enforcement, and Codecov upload.
- Relevant pushes to `main` run those deferred gates automatically. If the exact release SHA has not run on `main`,
  manually dispatch `Release readiness` on its release ref and wait for it. Never substitute results from another
  commit, and do not rerun a gate locally when the exact SHA already has equivalent green CI evidence.
- Deployment, governance, package-publication, and production approvals remain separate. Follow the applicable
  release/deployment skill after the deferred technical gates are green.

## Coding Style & Naming Conventions

- Solidity: 4-space indent, explicit visibility, NatSpec for externals. Contracts/Libs `PascalCase`, interfaces `IName`, constants `UPPER_CASE`.
- Solidity: Avoid single-letter local variable names in contracts (e.g., `f`, `r`). Prefer clear names like `fee`, `recipient`, `id`, `registryAddr`.
- TypeScript: strict `tsconfig`, CommonJS; prefer path aliases `@utils/*`, `@typechain/*`.
- Scripts: prefix deploy files with two-digit order `NN_` and a concise verb-noun.

Protocol code is precise: validate inputs once at the boundary and trust them
afterward; reject impossible states instead of handling them.

- Reject with terse require-chains and short reason strings; no fallback
  branches or recovery paths for states that shouldn't exist. Fail closed on
  truncated or ambiguous data.
- No defensive checks whose invariant another layer (escrow, registry,
  circuit, verifier) already enforces; a guard must name the input that
  triggers it.
- Keep on-chain state minimal at the same security level; push complexity into
  the layer that owns it instead of enshrining it in the protocol.
- Delete speculative machinery: unused params, storage, modes, and flags.
- A rename ships with a full docs-and-naming pass across the surface.
- Tests lock exact values and cover adversarial cases (fee-on-transfer tokens,
  replay, expiry, truncation).
- TypeScript follows the same doctrine: boundary validation, no swallowing
  catches, no union wire types.

## Testing Guidelines

- Foundry is the only contract test runner. Hardhat remains for compilation, deployment, TypeChain, verification, and
  package release.
- Put deterministic tests in `test-foundry/deterministic/<domain>/`, fuzz properties in `test-foundry/fuzz/`, and
  stateful handlers/invariants in `test-foundry/invariant/`.
- Every behavior change needs the smallest deterministic success/revert/state regression that proves it. Add fuzz or
  invariant coverage only for a meaningful input space or state-machine property, not as automatic duplication.
- Keep core paths and revert scenarios covered, but do not add tests solely to raise counts or exercise unrelated
  branches.
- See `TESTING.md` for canonical full-suite, seed reproduction, invariant, and coverage details.

## Commit & Pull Request Guidelines

- Use Conventional Commits where possible: `feat:`, `fix:`, `chore:`, `refactor:`, `test:`, `docs:`.
- PRs: describe scope and rationale, link issues, include test updates, and note deployment impacts (network, addresses). Update `deployments/outputs/*.ts` when applicable.

## Agent Skills

| Skill                     | Location                                          | Description                                                                                  |
| ------------------------- | ------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `audit`                   | `.agents/skills/audit/SKILL.md`                   | Review contracts and load selected Trail of Bits guidance on demand without a global install |
| `zkp2p-contracts-publish` | `.agents/skills/zkp2p-contracts-publish/SKILL.md` | Bump, build, test, verify addresses, and publish `@zkp2p/contracts-v2` to npm                |

## Security & Configuration Tips

- Never commit secrets. Configure `.env` (`ALCHEMY_API_KEY`, `BASESCAN_API_KEY`, etc.).
- The deployer `0x41123d6419C7b8e44157f6F3b0088442116641eC` signs through AWS KMS since 2026-11-12: set
  `BASE_DEPLOYER_KMS_KEY_ID` / `STAGING_DEPLOYER_KMS_KEY_ID` (`utils/kmsSigner.ts`, `utils/kmsSigningProvider.ts`),
  never alongside the old raw `BASE_DEPLOYER_KEY` / `STAGING_DEPLOYER_KEY`. Delete the retired
  `BASE_DEPLOY_PRIVATE_KEY`; its signer `0x84e113087C97Cd80eA9D78983D4B8Ff61ECa1929` was compromised on
  2026-10-28 and must never sign again.
- For local dev: import Hardhat Account #0 into your wallet, then `yarn deploy:localhost`.
