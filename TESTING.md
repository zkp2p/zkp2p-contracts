# Foundry testing

Foundry is the repository's only contract test system. Hardhat remains installed for production compilation, deployment, TypeChain generation, verification, and package release; it is not a test runner.

## Canonical commands

Install the pinned dependencies and run the complete suite:

```bash
corepack yarn install --immutable
corepack yarn test
```

Focused layers are available for iteration:

```bash
corepack yarn test:deterministic
corepack yarn test:fuzz
corepack yarn test:invariant
forge test --match-path 'test-foundry/deterministic/escrow/EscrowCreateDeposit.t.sol'
forge test --match-test test_CreateDepositStoresEveryField
```

The canonical profile in `foundry.toml` runs 512 cases for each fuzz property and 128 stateful invariant runs at depth 64. `fail_on_revert = true`; handlers catch and count only explicitly expected reverts. CI never lowers these values.

## Reproducing fuzz and invariant failures

Forge prints a replayable counterexample and seed on failure. Re-run the affected layer with that exact 32-byte seed:

```bash
forge test --match-path 'test-foundry/fuzz/**/*.t.sol' --fuzz-seed 0x<seed> -vvvv
forge test --match-path 'test-foundry/invariant/**/*.t.sol' --fuzz-seed 0x<seed> -vvvv
```

Promote every genuine counterexample to a named deterministic regression test before fixing it. Do not hide a failure with a narrower `bound`, broader `assume`, reduced run count, or ignored revert.

## Coverage

Run the clean-checkout coverage workflow with:

```bash
corepack yarn coverage
```

Solidity 0.8.18 cannot compile several stack-heavy production contracts after ordinary coverage disables optimizer/IR. The coverage tool therefore:

1. executes every deterministic unit, integration, deployment, and regression test once with Foundry's supported `--ir-minimum` fallback and a fixed coverage seed;
2. runs small exact-source standard-compiler shards for contracts whose source maps are more accurate without IR;
3. merges hit maxima only onto the original minimal-IR anchors and independently requires an LCOV record for every current production file;
4. enforces the permanent Foundry baseline floors: 99.42% lines, 98.70% statements, 94.74% branches, and 100% functions; and
5. rejects stale or unexplained instrumentation gaps recorded in `test-foundry/coverage-exceptions.json`.

Fuzz and invariant tests remain mandatory in the separate complete-suite CI job, but are deliberately excluded from coverage. Coverage measures stable deterministic behavior rather than giving randomized exploration credit toward the project threshold.

The local command uses one complete minimal-IR pass. CI partitions the same deterministic tree across four isolated runners, transfers only artifacts generated in the current workflow attempt, and then runs the exact-source shards and merge gate. Every partition must report the complete production-file denominator and identical line, branch, function, and statement anchor shapes. Statement hits are reconstructed by exact source byte range before the permanent floors are enforced. A missing, malformed, partial, or mismatched partition fails the merge.

The CI artifact names include the workflow run ID and attempt. They are transport between jobs, not a reusable coverage cache; every applicable pull request and push to `main` recompiles and reruns all deterministic tests before generating LCOV.

Generated artifacts are:

- `coverage/lcov.info` — canonical Codecov input
- `coverage/foundry-coverage-summary.json` — machine-readable overall and per-file results
- `coverage/foundry-coverage-by-file.csv` — review-friendly per-file table
- `coverage/shards/*.log` — full compiler/test diagnostics

CI uploads only `coverage/lcov.info` under the `foundry` flag using Codecov OIDC. Upload errors fail the job. The local runner enforces all four Foundry baseline metrics; `codecov.yml` independently requires 99.42% project line coverage and 100% patch coverage.

## Adding tests

Put a new test double in `test-foundry/mocks/`. Only a double that a deploy lane or a Hardhat deployment test loads
belongs in `contracts/mocks/`, because Hardhat compiles `contracts/` alone.

### Deterministic behavior

Place the test in the matching domain under `test-foundry/deterministic/`. Use explicit actor addresses, assert exact custom-error arguments and events where meaningful, and verify the complete state/balance postcondition. Deployment changes require a deterministic topology or deployment-helper test. Every test must pass alone and in the complete suite.

### Fuzz properties

Place additive real-contract properties under `test-foundry/fuzz/`. Document the protocol risk the property covers, exercise production calls, use broad bounded inputs, and include negative and multi-step behavior where useful. Do not add arithmetic-only mirrors of production formulas.

### Stateful invariants

Place handlers under `test-foundry/invariant/handlers/` and invariant contracts under `test-foundry/invariant/`. Target selectors deliberately, use multiple realistic actors, maintain sufficient ghost state, and assert both a protocol property and handler reachability. Expected reverting actions belong inside the handler; an uncaught revert must fail the run.

Required suites have no fork-dependent tests. Chain-dependent behavior uses deterministic fixtures, so every required suite runs on pushes to `main` and on every pull request without an RPC secret or mutable live-head state.

`test-foundry/fork/` holds opt-in release rehearsals against live Base state. They skip unless `BASE_FORK_RPC_URL` is set, and they live outside `deterministic/`, so coverage never runs them. `UnifiedPaymentVerifierV4BaseCutover.t.sol` forks Base at block `53210521` by default (override with `BASE_FORK_BLOCK`). It runs the lane-47 Safe batch bytes that `scripts/upv4SafeBatches.ts ffi` produces:

```bash
BASE_FORK_RPC_URL="https://base-mainnet.g.alchemy.com/v2/$ALCHEMY_API_KEY" \
  forge test --match-path 'test-foundry/fork/UnifiedPaymentVerifierV4BaseCutover.t.sol' -vv
```

`NullifierRegistryV3BaseFork.t.sol` forks the latest Base block, so a non-archive RPC is enough. It deploys `NullifierRegistryV3` over the live `NullifierRegistryV2` and checks a pinned live nullifier, a fresh write, and a UPV5 replay against both:

```bash
BASE_FORK_RPC_URL="https://base-rpc.publicnode.com" \
  forge test --match-path 'test-foundry/fork/NullifierRegistryV3BaseFork.t.sol' -vv
```

`PostQuantumBaseFork.t.sol` also forks the latest Base block. Through the live OrchestratorV4, EscrowV2, registries and settlement policy it settles one order with secp256k1 signatures and one with hybrid signatures (a `PQSigner` gating service and a `PQSigner`-only witness set, each on its own payment method), rejects a classical-only and a forged proof on the post-quantum route, and logs the gas of `signalIntent` and `fulfillIntent` for both:

```bash
BASE_FORK_RPC_URL="https://base-rpc.publicnode.com" \
  forge test --match-path 'test-foundry/fork/PostQuantumBaseFork.t.sol' -vv
```

`test-foundry/fixtures/SlhDsaSha2128sVectors.sol` holds SLH-DSA-SHA2-128s signatures from two independent implementations (noble post-quantum and OpenSSL 3.5); `SlhDsaSha2128s.t.sol` and `PQSigner.t.sol` verify against them without ffi. Tests that need a post-quantum signature of a hash computed in the test (`PostQuantumSettlement.t.sol`, the fork rehearsal) sign through `test-foundry/ffi/slh-dsa.mjs`, which takes about 1.4 seconds a signature.

`test-foundry/fixtures/upv5-golden-vector.json` is the UPV5 payment and dispute vector shared byte for byte with the attestation service. `UnifiedPaymentVerifierV5Cutover.t.sol` embeds its values; change both together.

## Expected local runtimes

On the recorded Apple M5 Max / Foundry v1.7.1 host, deterministic tests take about 0.8s warm and the complete suite takes about 5.6s warm. The local monolithic coverage command takes about 5 minutes: roughly 288 seconds for the complete minimal-IR pass and about 12 seconds for all exact-source mapping shards. The four CI coverage lanes are balanced independently because GitHub-hosted runners are slower than the local host. Subsequent normal test runs use Foundry's content-addressed cache, while coverage correctness never depends on cache state.
