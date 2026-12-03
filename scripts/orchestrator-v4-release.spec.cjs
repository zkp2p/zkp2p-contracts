require("ts-node/register/transpile-only");
const assert = require("node:assert/strict");
const { existsSync, mkdtempSync, readFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { spawnSync } = require("node:child_process");
const hre = require("hardhat");
const { ContractFactory, VoidSigner, Wallet, utils, constants } = require("ethers");
const { inspect, assertFreshDeploymentPreflight, assertBaseline, validateConfig, TransactionJournal, deploySuite, activate, verifySuite, activationTransactions, DRAIN_QUERY, recordDrainEvidence, assertPrivateDepositsPreserved, validateStagingAllowance } = require("./deploy-orchestrator-v4.ts");

// Public Hardhat fixture account. Never load a service or production signer in these tests.
const wallet = Wallet.fromMnemonic("test test test test test test test test test test test junk").connect(hre.ethers.provider);
const other = Wallet.fromMnemonic("test test test test test test test test test test test junk", "m/44'/60'/0'/0/1").address;

async function drainEvidence() {
  const block = await hre.ethers.provider.getBlockNumber();
  return { pausedAtBlock: block, query: DRAIN_QUERY, response: { data: { Intent: [], chain_metadata: [{ latest_processed_block: block }] } }, legacySignals: { Orchestrator: [], OrchestratorV4Historical20261016: [] } };
}

async function createPrivateDeposit(f, retainOnEmpty = true) {
  const token = f.deployed.USDCMock, escrow = f.deployed.EscrowV2;
  const method = f.config.paymentMethods[0].method, id = (await escrow.depositCounter()).toString();
  await (await token.approve(escrow.address, 100)).wait();
  await (await escrow.createDeposit({
    token: token.address, amount: 100, intentAmountRange: { min: 1, max: 100 }, paymentMethods: [method],
    paymentMethodData: [{ intentGatingService: constants.AddressZero, payeeDetails: utils.id("fixture payee"), data: "0x" }],
    currencies: [[{ code: utils.id("USD"), minConversionRate: utils.parseEther("1"), oracleRateConfig: { adapter: constants.AddressZero, adapterConfig: "0x", spreadBps: 0, maxStaleness: 0 } }]],
    delegate: constants.AddressZero, intentGuardian: other, retainOnEmpty,
  })).wait();
  await (await f.deployed.PredecessorWhitelistPolicy.setEnabled(escrow.address, id, method, true)).wait();
  return { escrow: escrow.address, depositId: id, paymentMethod: method };
}

// Lane 49 records, byte copies from main: the real UPV5 stack, which this branch does not compile.
const UPV5_RECORDS = Object.fromEntries(["NullifierRegistryV3", "UnifiedPaymentVerifierV5", "DisputeVerifierV2"].map((name) => [name, require(`../deployments/base_staging/${name}.json`)]));

async function upv5Stack(f, predecessor = f.deployed.NullifierRegistryV2.address, disputeRegistry) {
  const deploy = async (name, args) => (await new ContractFactory(UPV5_RECORDS[name].abi, UPV5_RECORDS[name].bytecode, wallet).deploy(...args)).deployed();
  const pin = async (contract) => ({ address: contract.address, runtimeCodeHash: utils.keccak256(await hre.ethers.provider.getCode(contract.address)) });
  const attestor = f.deployed.MultiAttestationVerifier.address;
  const registry = await deploy("NullifierRegistryV3", [predecessor]);
  const verifier = await deploy("UnifiedPaymentVerifierV5", [f.deployed.OrchestratorRegistry.address, registry.address, attestor]);
  for (const { method } of f.config.paymentMethods) await (await verifier.addPaymentMethod(method)).wait();
  const disputeVerifier = await deploy("DisputeVerifierV2", [wallet.address, disputeRegistry ?? registry.address, attestor]);
  return { registry, verifier, disputeVerifier, pins: { nullifierRegistryV3: await pin(registry), unifiedPaymentVerifierV5: await pin(verifier), disputeVerifierV2: await pin(disputeVerifier) } };
}

/** Rebuild every route on one verifier, removing from the tail so the swap-and-pop registry keeps the given order. */
async function reroute(f, verifier, routes = f.config.paymentMethods) {
  const registry = f.deployed.PaymentVerifierRegistry;
  for (const method of [...await registry.getPaymentMethods()].reverse()) await (await registry.removePaymentMethod(method)).wait();
  for (const { method, currencies } of routes) await (await registry.addPaymentMethod(method, verifier, currencies)).wait();
}

/** The staging cutover: retire NullifierRegistryV2 writers, authorize UPV5 on V3, move every route, then the dispute verifier. */
async function cutOver(f, stack) {
  const writers = f.deployed.NullifierRegistryV2;
  for (const writer of await writers.getWriters()) await (await writers.removeWritePermission(writer)).wait();
  if (!await stack.registry.isWriter(stack.verifier.address)) await (await stack.registry.addWritePermission(stack.verifier.address)).wait();
  await reroute(f, stack.verifier.address);
  const policy = await hre.ethers.getContractAt("DisputeProtectionPolicyV2", f.manifest.contracts.DisputeProtectionPolicyV2.address, wallet);
  await (await policy.setDisputeVerifier(stack.disputeVerifier.address)).wait();
}

async function fixture() {
  await hre.network.provider.send("hardhat_reset");
  const chainId = (await hre.ethers.provider.getNetwork()).chainId;
  const deployed = {};
  async function deploy(name, args = [], alias = name) {
    const contract = await (await hre.ethers.getContractFactory(name, wallet)).deploy(...args);
    await contract.deployed(); deployed[alias] = contract; return contract;
  }
  const token = await deploy("USDCMock", ["1000000000000", "Fixture USD", "FUSD"]);
  const er = await deploy("EscrowRegistry"), or = await deploy("OrchestratorRegistry"), pvr = await deploy("PaymentVerifierRegistry"), rr = await deploy("RelayerRegistry");
  const legacy = await deploy("NullifierRegistry"), nr = await deploy("NullifierRegistryV2", [legacy.address]);
  const dnr = await deploy("NullifierRegistry", [], "DisputeNullifierRegistry");
  const av = await deploy("MultiAttestationVerifier", [[other], 1]);
  const dv = await deploy("DisputeVerifier", [wallet.address, nr.address, av.address]);
  const uv = await deploy("UnifiedPaymentVerifierV3", [or.address, nr.address, av.address]);
  const escrow = await deploy("EscrowV2", [wallet.address, chainId, or.address, pvr.address, rr.address, 1, 100, 3600]);
  const o3 = await deploy("OrchestratorV3", [wallet.address, chainId, er.address, pvr.address, rr.address, 0, wallet.address]);
  const hooks = await deploy("PostIntentHookRegistry");
  const o1 = await deploy("Orchestrator", [wallet.address, chainId, er.address, pvr.address, hooks.address, rr.address, 0, wallet.address]);
  await (await o1.pauseOrchestrator()).wait();
  const groups = await deploy("AddressGroupRegistry"), whitelist = await deploy("WhitelistPolicy", [groups.address, er.address, or.address]);
  const historical = require("../deployments/base_staging/OrchestratorV4Historical20261016.json");
  const oldO4 = await new ContractFactory(historical.abi, historical.bytecode, wallet).deploy(wallet.address, chainId, er.address, pvr.address, rr.address, 0, wallet.address, whitelist.address);
  await oldO4.deployed(); await (await oldO4.pauseOrchestrator()).wait();
  deployed.OrchestratorV4Historical20261016 = oldO4;
  const hook = await deploy("WhitelistLifecycleHook", [or.address, whitelist.address]);
  await (await er.addEscrow(escrow.address)).wait(); await (await or.addOrchestrator(o3.address)).wait();
  await (await o3.setLifecycleHook(hook.address)).wait();
  await (await nr.addWritePermission(uv.address)).wait(); await (await dnr.addWritePermission(dv.address)).wait();
  const paymentMethods = ["paypal", "venmo", "zelle"].map((method) => ({ method: utils.id(method), currencies: [utils.id("USD"), utils.id("EUR")] }));
  for (const { method, currencies } of paymentMethods) {
    await (await uv.addPaymentMethod(method)).wait(); await (await pvr.addPaymentMethod(method, uv.address, currencies)).wait();
  }
  deployed.PredecessorWhitelistPolicy = whitelist;
  const existing = {};
  for (const name of ["EscrowV2", "EscrowRegistry", "OrchestratorRegistry", "PaymentVerifierRegistry", "RelayerRegistry", "NullifierRegistryV2", "DisputeNullifierRegistry", "DisputeVerifier", "MultiAttestationVerifier", "OrchestratorV3", "UnifiedPaymentVerifierV3", "Orchestrator", "OrchestratorV4Historical20261016", "PredecessorWhitelistPolicy"]) {
    const contract = deployed[name], receipt = await contract.deployTransaction.wait();
    existing[name] = { address: contract.address, artifact: name === "PredecessorWhitelistPolicy" ? "WhitelistPolicy" : name === "DisputeNullifierRegistry" ? "NullifierRegistry" : name === "OrchestratorV4Historical20261016" ? "OrchestratorV4" : name, runtimeCodeHash: utils.keccak256(await hre.ethers.provider.getCode(contract.address)), deploymentTransaction: receipt.transactionHash, deploymentBlock: receipt.blockNumber };
  }
  const config = { version: 1, environment: "base_staging", chainId, signer: wallet.address, governance: wallet.address, gatingService: other, existing, stakeToken: token.address, protocolFee: "0", protocolFeeRecipient: wallet.address, allowMultipleIntents: false, predecessorHook: hook.address, paymentMethods, retainedDisputeWriters: [dv.address], attestationWitnesses: [other], attestationThreshold: "1", baselineBlock: await hre.ethers.provider.getBlockNumber(), legacyWhitelistCheckpoint: { indexedBlock: await hre.ethers.provider.getBlockNumber(), enabled: [] }, legacyDrainCheckpoints: ["Orchestrator", "OrchestratorV4Historical20261016"].map((contract) => ({ contract, intentCounter: "0", indexedBlock: existing[contract].deploymentBlock })) };
  const directory = mkdtempSync(join(tmpdir(), "o4-release-test-"));
  hre.config.paths.deployments = join(directory, "deployments");
  const path = join(directory, "manifest.json");
  const manifest = { version: 1, sourceCommit: "0".repeat(40), configurationHash: "fixture", configuration: config, baseline: await inspect(hre, config), transactions: [], activationDrainEvidence: null, contracts: {}, verification: {}, governanceTransactions: [] };
  const journal = new TransactionJournal(path, manifest, wallet);
  await recordDrainEvidence(hre, journal, await drainEvidence());
  return { config, deployed, directory, path, manifest, journal };
}

test("fresh inspect and deployment share baseline and pending-nonce rejection", async () => {
  const f = await fixture();
  try {
    const snapshot = await inspect(hre, f.config);
    assert.doesNotThrow(() => assertFreshDeploymentPreflight(f.config, snapshot));
    assert.throws(() => assertFreshDeploymentPreflight(f.config, { ...snapshot, signer: { ...snapshot.signer, pendingNonce: snapshot.signer.nonce + 1 } }), /Signer has pending transactions/);
    assert.throws(() => assertFreshDeploymentPreflight(f.config, { ...snapshot, predecessor: { ...snapshot.predecessor, lifecycleHook: constants.AddressZero } }), /O3 registration, pause or lifecycle hook changed/);
    assert.throws(() => assertFreshDeploymentPreflight(f.config, { ...snapshot, nullifierWriters: [other] }), /Unexpected payment nullifier writer/);
    assert.throws(() => assertFreshDeploymentPreflight({ ...f.config, environment: "base" }, { ...snapshot, requiredOwnershipChanges: [{ name: "OrchestratorRegistry", owner: other, requiredOwner: wallet.address }] }), /Activation ownership missing/);
    assert.equal(await wallet.getTransactionCount(), snapshot.signer.nonce);
    assert.equal(f.manifest.transactions.length, 0);
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("RPC and signer pins fail before the first deployment", async () => {
  const f = await fixture();
  try {
    const nonce = await wallet.getTransactionCount();
    const chainId = f.config.chainId; f.config.chainId = 8453;
    await assert.rejects(deploySuite(hre, f.journal), /RPC chain ID/);
    f.config.chainId = chainId;
    assert.equal(await wallet.getTransactionCount(), nonce); assert.equal(f.manifest.transactions.length, 0);
    await assert.rejects(deploySuite(hre, new TransactionJournal(f.path, f.manifest, Wallet.createRandom().connect(hre.ethers.provider))), /Signer differs/);
    assert.throws(() => validateConfig({ ...f.config, signer: null }), /Invalid configured signer/);
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("eight-contract deployment resumes without duplicate addresses or transactions and activates in preserved order", async () => {
  const f = await fixture();
  try {
    await deploySuite(hre, f.journal);
    const addresses = Object.values(f.manifest.contracts).map((record) => record.address);
    assert.equal(addresses.length, 8); assert.equal(new Set(addresses).size, 8);
    assert.equal(await f.deployed.OrchestratorRegistry.isOrchestrator(f.manifest.contracts.OrchestratorV4.address), false);
    const nonce = await wallet.getTransactionCount();
    const restored = new TransactionJournal(f.path, JSON.parse(readFileSync(f.path)), wallet);
    await deploySuite(hre, restored); assert.equal(await wallet.getTransactionCount(), nonce);
    await (await f.deployed.Orchestrator.unpauseOrchestrator()).wait();
    const beforeRejectedActivation = await wallet.getTransactionCount();
    await assert.rejects(activate(hre, restored), /Orchestrator must be paused/);
    assert.equal(await wallet.getTransactionCount(), beforeRejectedActivation);
    await (await f.deployed.Orchestrator.pauseOrchestrator()).wait();
    restored.manifest.configuration.legacyDrainCheckpoints[0].intentCounter = "1";
    await assert.rejects(activate(hre, restored), /Orchestrator intent counter changed/);
    restored.manifest.configuration.legacyDrainCheckpoints[0].intentCounter = "0";
    await (await f.deployed.OrchestratorV4Historical20261016.unpauseOrchestrator()).wait();
    const beforeOldO4Rejection = await wallet.getTransactionCount();
    await assert.rejects(activate(hre, restored), /OrchestratorV4Historical20261016 must be paused/);
    assert.equal(await wallet.getTransactionCount(), beforeOldO4Rejection);
    await (await f.deployed.OrchestratorV4Historical20261016.pauseOrchestrator()).wait();
    await assert.rejects(activate(hre, restored), /was unpaused after the drain observation/);
    await recordDrainEvidence(hre, restored, await drainEvidence());
    await activate(hre, restored);
    const savedEvidence = restored.manifest.activationDrainEvidence;
    restored.manifest.activationDrainEvidence = null;
    await assert.rejects(verifySuite(hre, restored, true), /Post-pause indexer drain evidence is required/);
    restored.manifest.activationDrainEvidence = savedEvidence;
    assert.deepEqual(await f.deployed.PaymentVerifierRegistry.getPaymentMethods(), f.config.paymentMethods.map((x) => x.method));
    assert.deepEqual(await f.deployed.NullifierRegistryV2.getWriters(), [restored.manifest.contracts.UnifiedPaymentVerifierV4.address]);
    assert.deepEqual(await f.deployed.DisputeNullifierRegistry.getWriters(), [...f.config.retainedDisputeWriters, restored.manifest.contracts.DisputeProtectionPolicyV2.address]);
    assert.equal(await f.deployed.OrchestratorV3.lifecycleHook(), f.config.predecessorHook);
    const finalNonce = await wallet.getTransactionCount();
    await activate(hre, restored); assert.equal(await wallet.getTransactionCount(), finalNonce);
    const inputManifest = readFileSync(f.path, "utf8");
    await verifySuite(hre, new TransactionJournal(`${f.path}.verification`, JSON.parse(inputManifest), new VoidSigner(wallet.address, hre.ethers.provider)), true);
    assert.equal(readFileSync(f.path, "utf8"), inputManifest);
    assert.equal(JSON.parse(readFileSync(`${f.path}.verification`)).verification.active, true);
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("a mined deployment interrupted before receipt persistence resumes its exact signed transaction", async () => {
  const f = await fixture();
  try {
    class InterruptJournal extends TransactionJournal {
      async execute(step, request) {
        const result = await super.execute(step, request);
        if (step === "deploy:AddressGroupRegistryV4") {
          // Reconstruct the crash window: the chain mined it but the manifest still lacks the receipt.
          result.receipt = null; this.save(); throw new Error("injected process interruption");
        }
        return result;
      }
    }
    await assert.rejects(deploySuite(hre, new InterruptJournal(f.path, f.manifest, wallet)), /injected process interruption/);
    const interrupted = f.manifest.transactions.find((tx) => tx.step === "deploy:AddressGroupRegistryV4");
    const hash = interrupted.hash;
    await deploySuite(hre, new TransactionJournal(f.path, JSON.parse(readFileSync(f.path)), wallet));
    const completed = JSON.parse(readFileSync(f.path));
    assert.equal(completed.contracts.AddressGroupRegistryV4.transactionHash, hash);
    assert.equal(completed.transactions.filter((tx) => tx.step === "deploy:AddressGroupRegistryV4").length, 1);
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("partial registry activation resumes after reverse removal and rejects unrelated drift", async () => {
  const f = await fixture();
  try {
    await deploySuite(hre, f.journal);
    const actions = await activationTransactions(hre, f.manifest);
    for (const action of actions.slice(0, 3)) await f.journal.execute(action.step, action);
    assert.equal((await f.deployed.PaymentVerifierRegistry.getPaymentMethods()).length, 2);
    await activate(hre, new TransactionJournal(f.path, JSON.parse(readFileSync(f.path)), wallet));
    await (await f.deployed.NullifierRegistryV2.addWritePermission(other)).wait();
    const nonce = await wallet.getTransactionCount();
    await assert.rejects(activate(hre, new TransactionJournal(f.path, JSON.parse(readFileSync(f.path)), wallet)), /Payment writers differ/);
    assert.equal(await wallet.getTransactionCount(), nonce);
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("an interruption before broadcast reuses the saved signed bytes and nonce", async () => {
  const f = await fixture();
  try {
    const provider = new Proxy(hre.ethers.provider, {
      get(target, property) {
        if (property === "sendTransaction") return async () => { throw new Error("injected transport failure"); };
        const value = Reflect.get(target, property); return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const nonce = await wallet.getTransactionCount();
    const request = { to: other, data: "0x", value: "1" };
    const interrupted = new TransactionJournal(f.path, f.manifest, wallet.connect(provider));
    await assert.rejects(interrupted.execute("fixture-transfer", request), /injected transport failure/);
    assert.equal(await wallet.getTransactionCount(), nonce);
    const pending = JSON.parse(readFileSync(`${f.path}.pending`));
    const originalHash = pending.hash;
    const signed = utils.parseTransaction(pending.raw), block = await hre.ethers.provider.getBlock("latest");
    const priority = hre.ethers.BigNumber.from(await hre.ethers.provider.send("eth_maxPriorityFeePerGas", []));
    assert.equal(signed.type, 2);
    assert.equal(signed.maxPriorityFeePerGas.toString(), priority.toString());
    assert.equal(signed.maxFeePerGas.toString(), block.baseFeePerGas.mul(2).add(priority).toString());
    const restored = new TransactionJournal(f.path, JSON.parse(readFileSync(f.path)), wallet);
    const completed = await restored.execute("fixture-transfer", request);
    assert.equal(completed.hash, originalHash); assert.equal(await wallet.getTransactionCount(), nonce + 1);
    await assert.rejects(restored.execute("fixture-transfer", { ...request, value: "2" }), /Resumed transaction differs/);
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("production configuration prepares ownership and unsigned Safe calls; direct activation is rejected", async () => {
  const f = await fixture();
  try {
    f.config.environment = "base"; f.config.governance = other;
    for (const name of ["OrchestratorRegistry", "PaymentVerifierRegistry", "NullifierRegistryV2", "DisputeNullifierRegistry"]) await (await f.deployed[name].transferOwnership(other)).wait();
    assertBaseline(f.config, await inspect(hre, f.config));
    await deploySuite(hre, f.journal);
    const actions = await activationTransactions(hre, f.manifest);
    assert.deepEqual(actions.slice(0, 2).map((x) => x.step), ["accept:StakeVaultV2", "accept:DisputeProtectionPolicyV2"]);
    assert.equal(actions.at(-1).step, "register-orchestrator");
    const o4 = await hre.ethers.getContractAt("OrchestratorV4", f.manifest.contracts.OrchestratorV4.address);
    assert.equal(await o4.owner(), other);
    assert.equal(await o4.signalPolicy(), f.manifest.contracts.IntentSignalPolicy.address);
    const vault = await hre.ethers.getContractAt("StakeVaultV2", f.manifest.contracts.StakeVaultV2.address);
    assert.equal(await vault.owner(), wallet.address); assert.equal(await vault.pendingOwner(), other);
    await assert.rejects(activate(hre, f.journal), /staging-only/);
    assert.equal(await f.deployed.OrchestratorRegistry.isOrchestrator(o4.address), false);
    assert.notEqual(f.manifest.contracts.WhitelistPolicyV2.address, constants.AddressZero);
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});


test("pending activation refuses external registry drift before rebroadcasting its signed bytes", async () => {
  const f = await fixture();
  try {
    await deploySuite(hre, f.journal);
    const failedProvider = new Proxy(hre.ethers.provider, {
      get(target, property) {
        if (property === "sendTransaction") return async () => { throw new Error("injected transport failure"); };
        const value = Reflect.get(target, property); return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const nonce = await wallet.getTransactionCount();
    await assert.rejects(activate(hre, new TransactionJournal(f.path, f.manifest, wallet.connect(failedProvider))), /injected transport failure/);
    const pendingHash = JSON.parse(readFileSync(`${f.path}.pending`)).hash;
    // Simulate another authority's ownership change without consuming the deployment signer's pending nonce.
    await hre.network.provider.send("hardhat_setStorageAt", [f.deployed.OrchestratorRegistry.address, "0x0", utils.hexZeroPad(other, 32)]);
    assert.equal(await f.deployed.OrchestratorRegistry.owner(), other);
    let sends = 0;
    const observedProvider = new Proxy(hre.ethers.provider, {
      get(target, property) {
        if (property === "sendTransaction") return async (...args) => { sends++; return target.sendTransaction(...args); };
        const value = Reflect.get(target, property); return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await assert.rejects(activate(hre, new TransactionJournal(f.path, JSON.parse(readFileSync(f.path)), wallet.connect(observedProvider))), /Activation ownership missing: OrchestratorRegistry/);
    assert.equal(sends, 0); assert.equal(await wallet.getTransactionCount(), nonce);
    assert.equal(JSON.parse(readFileSync(`${f.path}.pending`)).hash, pendingHash);
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("activation requires complete indexed evidence caught up after the predecessors were paused", async () => {
  const f = await fixture();
  try {
    await deploySuite(hre, f.journal);
    const nonce = await wallet.getTransactionCount();
    f.manifest.activationDrainEvidence = null;
    await assert.rejects(activate(hre, f.journal), /Post-pause indexer drain evidence is required/);
    const stale = await drainEvidence();
    stale.response.data.chain_metadata[0].latest_processed_block = stale.pausedAtBlock - 1;
    await assert.rejects(recordDrainEvidence(hre, f.journal, stale), /predates the pause observation/);
    const beforePause = await drainEvidence();
    beforePause.pausedAtBlock = f.config.existing.Orchestrator.deploymentBlock;
    await assert.rejects(recordDrainEvidence(hre, f.journal, beforePause), /was not paused at the drain observation/);
    const openIntent = await drainEvidence();
    openIntent.response.data.Intent.push({ intentHash: utils.id("unsettled legacy intent"), orchestratorAddress: f.deployed.Orchestrator.address, status: "SIGNALED" });
    await assert.rejects(recordDrainEvidence(hre, f.journal, openIntent), /Retired orchestrator still has a signaled intent/);
    assert.equal(await wallet.getTransactionCount(), nonce);
    await recordDrainEvidence(hre, f.journal, await drainEvidence());
    assert.equal(f.manifest.activationDrainEvidence.query, DRAIN_QUERY);
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});


test("private-deposit activation covers retained empty liquidity and later events, but excludes deleted deposits", async () => {
  const f = await fixture();
  try {
    const empty = await createPrivateDeposit(f), deleted = await createPrivateDeposit(f, false);
    await (await f.deployed.EscrowV2.withdrawDeposit(empty.depositId)).wait();
    await (await f.deployed.EscrowV2.withdrawDeposit(deleted.depositId)).wait();
    f.config.legacyWhitelistCheckpoint = { indexedBlock: await hre.ethers.provider.getBlockNumber(), enabled: [empty, deleted] };
    const funded = await createPrivateDeposit(f);
    await deploySuite(hre, f.journal);
    const nonce = await wallet.getTransactionCount();
    await assert.rejects(activate(hre, f.journal), /depositors to enable WhitelistPolicyV2: 0x[\da-fA-F]+:0, 0x[\da-fA-F]+:2/);
    assert.equal(await wallet.getTransactionCount(), nonce);
    assert.equal(await f.deployed.DisputeNullifierRegistry.isWriter(f.manifest.contracts.DisputeProtectionPolicyV2.address), false);
    const whitelist = await hre.ethers.getContractAt("WhitelistPolicyV2", f.manifest.contracts.WhitelistPolicyV2.address, wallet);
    await (await whitelist.setEnabled(f.deployed.EscrowV2.address, empty.depositId, true)).wait();
    await assert.rejects(assertPrivateDepositsPreserved(hre, f.journal), /depositors to enable WhitelistPolicyV2: 0x[\da-fA-F]+:2/);
    await (await whitelist.setEnabled(f.deployed.EscrowV2.address, funded.depositId, true)).wait();
    await assertPrivateDepositsPreserved(hre, f.journal);
    assert.deepEqual(f.manifest.verification.privateDeposits.requiredDeposits.map((row) => row.depositId), ["0", "2"]);
    assert.deepEqual(f.manifest.verification.privateDeposits.deletedDeposits.map((row) => row.depositId), ["1"]);
    // Enabling the new policy with no groups/takers makes existing private rows inaccessible through O4.
    assert.equal(await whitelist.isWhitelisted(f.deployed.EscrowV2.address, funded.depositId, other, constants.HashZero), false);
    await activate(hre, f.journal);
    assert.equal(await f.deployed.PredecessorWhitelistPolicy.enabled(f.deployed.EscrowV2.address, funded.depositId, funded.paymentMethod), true);
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("a private deposit on another registered escrow introduced during cutover blocks registration", async () => {
  const f = await fixture();
  try {
    await deploySuite(hre, f.journal);
    const secondEscrow = await (await hre.ethers.getContractFactory("EscrowV2", wallet)).deploy(wallet.address, f.config.chainId, f.deployed.OrchestratorRegistry.address, f.deployed.PaymentVerifierRegistry.address, f.deployed.RelayerRegistry.address, 1, 100, 3600);
    await secondEscrow.deployed();
    await (await f.deployed.EscrowRegistry.addEscrow(secondEscrow.address)).wait();
    class IntroducePrivateDepositJournal extends TransactionJournal {
      async execute(step, request) {
        const result = await super.execute(step, request);
        if (step === "authorize-policy-writer") await createPrivateDeposit({ ...f, deployed: { ...f.deployed, EscrowV2: secondEscrow } });
        return result;
      }
    }
    await assert.rejects(activate(hre, new IntroducePrivateDepositJournal(f.path, f.manifest, wallet)), /depositors to enable WhitelistPolicyV2: 0x[\da-fA-F]+:0/);
    assert.equal(await f.deployed.OrchestratorRegistry.isOrchestrator(f.manifest.contracts.OrchestratorV4.address), false);
    assert.equal(f.manifest.transactions.some((tx) => tx.step === "register-orchestrator"), false);
    const whitelist = await hre.ethers.getContractAt("WhitelistPolicyV2", f.manifest.contracts.WhitelistPolicyV2.address, wallet);
    await (await whitelist.setEnabled(secondEscrow.address, 0, true)).wait();
    await activate(hre, new TransactionJournal(f.path, JSON.parse(readFileSync(f.path)), wallet));
    assert.equal(await f.deployed.OrchestratorRegistry.isOrchestrator(f.manifest.contracts.OrchestratorV4.address), true);
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("staging acknowledgement discovers all private deposits and records the exact public exception through activation and verification", async () => {
  const f = await fixture();
  try {
    const empty = await createPrivateDeposit(f), deleted = await createPrivateDeposit(f, false);
    await (await f.deployed.EscrowV2.withdrawDeposit(empty.depositId)).wait();
    await (await f.deployed.EscrowV2.withdrawDeposit(deleted.depositId)).wait();
    f.config.legacyWhitelistCheckpoint = { indexedBlock: await hre.ethers.provider.getBlockNumber(), enabled: [empty, deleted] };
    const later = await createPrivateDeposit(f), preserved = await createPrivateDeposit(f);
    await deploySuite(hre, f.journal);
    const whitelist = await hre.ethers.getContractAt("WhitelistPolicyV2", f.manifest.contracts.WhitelistPolicyV2.address, wallet);
    await (await whitelist.setEnabled(preserved.escrow, preserved.depositId, true)).wait();
    const nonce = await wallet.getTransactionCount(), block = await hre.ethers.provider.getBlockNumber();
    await assert.rejects(activate(hre, f.journal), /depositors to enable WhitelistPolicyV2/);
    for (const input of ["", "true", "02", " 2", "-2", "0"]) await assert.rejects(activate(hre, f.journal, input), /exact positive decimal count/);
    await assert.rejects(activate(hre, f.journal, "3"), /count mismatch: discovered 2/);
    assert.equal(f.manifest.stagingPublicPrivateDepositAcceptances, undefined);
    assert.equal(await wallet.getTransactionCount(), nonce);
    await activate(hre, f.journal, "2");
    const saved = JSON.parse(readFileSync(f.path));
    const expected = [empty, later].map(({ escrow, depositId }) => ({ escrow, depositId }));
    assert.equal(saved.stagingPublicPrivateDepositAcceptances.length, 2);
    assert.equal(saved.stagingPublicPrivateDepositAcceptances[0].checkedAtBlock, block);
    assert.equal(saved.stagingPublicPrivateDepositAcceptances[1].checkedAtBlock, saved.transactions.find((tx) => tx.step === "retire-payment-writer").receipt.blockNumber);
    for (const acceptance of saved.stagingPublicPrivateDepositAcceptances) {
      assert.equal(acceptance.acknowledgement, "2");
      assert.equal(acceptance.predecessorPolicy, f.deployed.PredecessorWhitelistPolicy.address);
      assert.equal(acceptance.whitelistPolicy, whitelist.address);
      assert.deepEqual(acceptance.acceptedDeposits, expected);
    }
    assert.deepEqual(saved.verification.privateDeposits.acceptedPublicDeposits, expected);
    assert.deepEqual(saved.verification.privateDeposits.deletedDeposits, [{ escrow: deleted.escrow, depositId: deleted.depositId }]);
    assert.equal(saved.verification.active, true);
    const readonly = new TransactionJournal(`${f.path}.verification`, saved, new VoidSigner(wallet.address, hre.ethers.provider));
    await verifySuite(hre, readonly, true);
    assert.deepEqual(saved.stagingPublicPrivateDepositAcceptances, f.manifest.stagingPublicPrivateDepositAcceptances);
    const finalNonce = await wallet.getTransactionCount();
    // Saved evidence authorizes read-only verification, never another activation invocation.
    await assert.rejects(activate(hre, f.journal), /depositors to enable WhitelistPolicyV2/);
    assert.equal(await wallet.getTransactionCount(), finalNonce);
    // Enabling one accepted deposit later is fine; a newly private deposit is never silently accepted.
    await (await whitelist.setEnabled(empty.escrow, empty.depositId, true)).wait();
    await verifySuite(hre, readonly, true);
    await createPrivateDeposit(f);
    await assert.rejects(verifySuite(hre, readonly, true), /depositors to enable WhitelistPolicyV2/);
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("staging acknowledgement cannot bypass ownership, drain, registry prefix, or new private deposits during activation", async () => {
  const f = await fixture();
  try {
    await createPrivateDeposit(f);
    await deploySuite(hre, f.journal);
    const nonce = await wallet.getTransactionCount(), evidence = f.manifest.activationDrainEvidence;
    f.manifest.activationDrainEvidence = null;
    await assert.rejects(activate(hre, f.journal, "1"), /Post-pause indexer drain evidence is required/);
    f.manifest.activationDrainEvidence = evidence;
    await hre.network.provider.send("hardhat_setStorageAt", [f.deployed.OrchestratorRegistry.address, "0x0", utils.hexZeroPad(other, 32)]);
    await assert.rejects(activate(hre, f.journal, "1"), /Activation ownership missing/);
    await hre.network.provider.send("hardhat_setStorageAt", [f.deployed.OrchestratorRegistry.address, "0x0", utils.hexZeroPad(wallet.address, 32)]);
    assert.equal(await wallet.getTransactionCount(), nonce);
    class IntroducePrivateDepositJournal extends TransactionJournal {
      async execute(step, request) {
        const result = await super.execute(step, request);
        if (step === "authorize-policy-writer") await createPrivateDeposit(f);
        return result;
      }
    }
    await assert.rejects(activate(hre, new IntroducePrivateDepositJournal(f.path, f.manifest, wallet), "1"), /count mismatch: discovered 2/);
    assert.equal(f.manifest.transactions.some((tx) => tx.step === "register-orchestrator"), false);
    assert.equal(f.manifest.stagingPublicPrivateDepositAcceptances.length, 1);
    await (await f.deployed.NullifierRegistryV2.addWritePermission(other)).wait();
    const beforeResume = await wallet.getTransactionCount();
    await assert.rejects(activate(hre, f.journal, "2"), /Payment writers differ/);
    assert.equal(await wallet.getTransactionCount(), beforeResume);
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("base refuses public private-deposit acknowledgement and recorded staging exceptions", async () => {
  const f = await fixture();
  try {
    f.config.environment = "base";
    const nonce = await wallet.getTransactionCount();
    await assert.rejects(activate(hre, f.journal, "1"), /staging-only; forbidden on base/);
    await assert.rejects(assertPrivateDepositsPreserved(hre, f.journal, { acknowledgement: "1" }), /staging-only; forbidden on base/);
    f.manifest.stagingPublicPrivateDepositAcceptances = [{ acknowledgement: "1" }];
    await assert.rejects(assertPrivateDepositsPreserved(hre, f.journal, { verifyRecordedAcceptance: true }), /staging-only; forbidden on base/);
    assert.equal(await wallet.getTransactionCount(), nonce);
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("staging allowance requires the exact configured retired predecessor", () => {
  const config = JSON.parse(readFileSync("deployments/orchestrator-v4/base_staging.json"));
  const allowance = JSON.parse(readFileSync("deployments/orchestrator-v4/base_staging.allowance.json"));
  assert.deepEqual(allowance.retiredPredecessor, { address: "0x2b5E8Ab562e45fA89D73802605E145ED3E3EeF4f" });
  assert.doesNotThrow(() => validateStagingAllowance(allowance, config));
  for (const retiredPredecessor of [undefined, null, {}, { address: "invalid" }, { address: constants.AddressZero }, { address: other }])
    assert.throws(() => validateStagingAllowance({ ...allowance, retiredPredecessor }, config), /Invalid staging allowance retired predecessor/);
  assert.throws(() => validateStagingAllowance(allowance, { ...config, existing: { ...config.existing, OrchestratorV3: { ...config.existing.OrchestratorV3, address: other } } }), /Invalid staging allowance retired predecessor/);
});

test("staging allowance pins the recorded UPV5 stack and refuses malformed cutover pins", () => {
  const config = JSON.parse(readFileSync("deployments/orchestrator-v4/base_staging.json"));
  const allowance = JSON.parse(readFileSync("deployments/orchestrator-v4/base_staging.allowance.json"));
  const pins = allowance.upv5Cutover;
  assert.deepEqual(Object.keys(pins), ["nullifierRegistryV3", "unifiedPaymentVerifierV5", "disputeVerifierV2"]);
  assert.deepEqual(Object.values(pins).map((pin) => pin.address), Object.values(UPV5_RECORDS).map((record) => record.address));
  assert.doesNotThrow(() => validateStagingAllowance(allowance, config));
  for (const upv5Cutover of [undefined, null, {}, { ...pins, disputeVerifierV2: undefined }, { ...pins, nullifierRegistryV3: { ...pins.nullifierRegistryV3, address: "invalid" } }, { ...pins, unifiedPaymentVerifierV5: { ...pins.unifiedPaymentVerifierV5, address: constants.AddressZero } }, { ...pins, disputeVerifierV2: { ...pins.disputeVerifierV2, runtimeCodeHash: "0x" } }, { ...pins, disputeVerifierV2: pins.unifiedPaymentVerifierV5 }])
    assert.throws(() => validateStagingAllowance({ ...allowance, upv5Cutover }, config), /Invalid staging allowance UPV5 cutover pins/);
});

test("staging verification accepts only the complete UPV5 cutover onto the pinned stack; deploy, activation and production stay exact", async () => {
  const f = await fixture();
  try {
    await deploySuite(hre, f.journal);
    await activate(hre, f.journal);
    const writers = f.deployed.NullifierRegistryV2, routes = f.deployed.PaymentVerifierRegistry, upv4 = f.manifest.contracts.UnifiedPaymentVerifierV4.address;
    const policy = await hre.ethers.getContractAt("DisputeProtectionPolicyV2", f.manifest.contracts.DisputeProtectionPolicyV2.address, wallet);
    const pin = async (address) => ({ address, runtimeCodeHash: utils.keccak256(await hre.ethers.provider.getCode(address)) });
    const stack = await upv5Stack(f), unused = await upv5Stack(f);
    const allowance = { signalPolicy: await pin(f.manifest.contracts.IntentSignalPolicy.address), arbitrator: await pin(f.manifest.contracts.AddressGroupRegistryV4.address), attestationWitnesses: [], retiredPredecessor: { address: f.config.existing.OrchestratorV3.address }, upv5Cutover: stack.pins };
    const readonly = () => new TransactionJournal(`${f.path}.verification`, JSON.parse(readFileSync(f.path)), new VoidSigner(wallet.address, hre.ethers.provider));
    const verify = (value = allowance) => verifySuite(hre, readonly(), true, value);
    const zelle = f.config.paymentMethods[2];
    // Allowed, not required: the untouched release suite still verifies.
    await verify();
    // The dispute verifier alone, and every step short of the whole cutover, is a partial state.
    await (await policy.setDisputeVerifier(stack.disputeVerifier.address)).wait();
    await assert.rejects(verify(), /Staging UPV5 cutover is incomplete/);
    await (await policy.setDisputeVerifier(f.config.existing.DisputeVerifier.address)).wait();
    await verify();
    await (await stack.registry.addWritePermission(stack.verifier.address)).wait();
    await assert.rejects(verify(), /Staging UPV5 cutover is incomplete/);
    await (await writers.removeWritePermission(upv4)).wait();
    await assert.rejects(verify(), /Staging UPV5 cutover is incomplete/);
    await reroute(f, stack.verifier.address);
    await (await routes.removePaymentMethod(zelle.method)).wait();
    await (await routes.addPaymentMethod(zelle.method, upv4, zelle.currencies)).wait();
    await assert.rejects(verify(), /Staging UPV5 cutover is incomplete/);
    await reroute(f, stack.verifier.address);
    await assert.rejects(verify(), /Staging UPV5 cutover is incomplete/);
    await (await policy.setDisputeVerifier(stack.disputeVerifier.address)).wait();
    // Complete: only the allowance admits it, and only staging read-only verification takes the allowance.
    await assert.rejects(verifySuite(hre, readonly(), true), /Unrecognized payment verifier/);
    await verify();
    assert.equal(JSON.parse(readFileSync(`${f.path}.verification`)).verification.active, true);
    const production = readonly(); production.manifest.configuration.environment = "base";
    await assert.rejects(verifySuite(hre, production, true, allowance), /Staging allowance is staging-only/);
    await assert.rejects(verifySuite(hre, production, true), /Unrecognized payment verifier/);
    const cutoverSnapshot = await inspect(hre, f.config);
    assert.throws(() => assertFreshDeploymentPreflight(f.config, cutoverSnapshot), /Unrecognized payment verifier/);
    const nonce = await wallet.getTransactionCount();
    await assert.rejects(deploySuite(hre, f.journal), /Unrecognized payment verifier/);
    await assert.rejects(activate(hre, f.journal), /Payment registry differs from the confirmed activation prefix/);
    assert.equal(await wallet.getTransactionCount(), nonce);
    // Each pin binds address and runtime: another real stack, or the right address with other bytecode, is refused.
    for (const name of Object.keys(stack.pins)) {
      await assert.rejects(verify({ ...allowance, upv5Cutover: { ...stack.pins, [name]: unused.pins[name] } }), /Staging UPV5 cutover is incomplete/);
      await assert.rejects(verify({ ...allowance, upv5Cutover: { ...stack.pins, [name]: { ...stack.pins[name], runtimeCodeHash: utils.id("other runtime") } } }), new RegExp(`Staging allowance ${name} bytecode differs from its pin`));
    }
    // No extra writer on either registry.
    await (await stack.registry.addWritePermission(other)).wait();
    await assert.rejects(verify(), /UPV5 must be the only NullifierRegistryV3 writer/);
    await (await stack.registry.removeWritePermission(other)).wait();
    await (await writers.addWritePermission(upv4)).wait();
    await assert.rejects(verify(), /Staging UPV5 cutover is incomplete/);
    await (await writers.removeWritePermission(upv4)).wait();
    // The catalog, its currencies and their order stay exact on the registry and on UPV5.
    const [paypal, venmo] = f.config.paymentMethods;
    for (const changed of [[paypal, venmo, { ...zelle, currencies: [...zelle.currencies].reverse() }], [paypal, venmo, { ...zelle, currencies: zelle.currencies.slice(1) }], [venmo, paypal, zelle], [paypal, venmo]]) {
      await reroute(f, stack.verifier.address, changed);
      await assert.rejects(verify(), /Payment catalog or currency order changed/);
    }
    await reroute(f, stack.verifier.address);
    await (await stack.verifier.removePaymentMethod(zelle.method)).wait();
    await assert.rejects(verify(), /UPV5 method catalog mismatch/);
    await (await stack.verifier.addPaymentMethod(zelle.method)).wait();
    await verify();
    // The stack must be wired to itself and chained to NullifierRegistryV2.
    const crossed = await upv5Stack(f, undefined, unused.registry.address);
    await (await policy.setDisputeVerifier(crossed.disputeVerifier.address)).wait();
    await assert.rejects(verify({ ...allowance, upv5Cutover: { ...stack.pins, disputeVerifierV2: crossed.pins.disputeVerifierV2 } }), /nullifierRegistry mismatch/);
    const detached = await upv5Stack(f, f.deployed.NullifierRegistry.address);
    await cutOver(f, detached);
    await assert.rejects(verify({ ...allowance, upv5Cutover: detached.pins }), /predecessor mismatch/);
    await cutOver(f, stack);
    await verify();
    // Governance keeps the stack.
    await (await stack.disputeVerifier.transferOwnership(other)).wait();
    await assert.rejects(verify(), /pendingOwner mismatch/);
    await (await stack.disputeVerifier.transferOwnership(constants.AddressZero)).wait();
    await verify();
    await (await stack.registry.transferOwnership(other)).wait();
    await assert.rejects(verify(), /owner mismatch/);
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("staging verification admits only the pinned post-activation changes; production refuses the allowance", async () => {
  const f = await fixture();
  try {
    await deploySuite(hre, f.journal);
    await activate(hre, f.journal);
    const whitelist = f.manifest.contracts.WhitelistPolicyV2.address;
    const o4 = await hre.ethers.getContractAt("OrchestratorV4", f.manifest.contracts.OrchestratorV4.address, wallet);
    const attestor = f.deployed.MultiAttestationVerifier, witness = Wallet.createRandom().address;
    const deploy = async (name, args = []) => { const contract = await (await hre.ethers.getContractFactory(name, wallet)).deploy(...args); return contract.deployed(); };
    const pin = async (contract) => ({ address: contract.address, runtimeCodeHash: utils.keccak256(await hre.ethers.provider.getCode(contract.address)) });
    // IntentSignalPolicyV2 shares these getters; any contract stands in for the arbitrator's pinned bytecode.
    const bondedPolicy = await deploy("IntentSignalPolicy", [f.config.gatingService, whitelist]);
    const arbitrator = await deploy("AddressGroupRegistry"), otherArbitrator = await deploy("AddressGroupRegistry");
    // The UPV5 stack stays uncut here, so every check below runs on the release routes and writers.
    const allowance = { signalPolicy: await pin(bondedPolicy), arbitrator: await pin(arbitrator), attestationWitnesses: [witness], retiredPredecessor: { address: f.config.existing.OrchestratorV3.address }, upv5Cutover: (await upv5Stack(f)).pins };
    const readonly = () => new TransactionJournal(`${f.path}.verification`, JSON.parse(readFileSync(f.path)), new VoidSigner(wallet.address, hre.ethers.provider));
    for (const value of [null, { ...allowance, arbitrator: undefined }, { ...allowance, signalPolicy: { ...allowance.signalPolicy, address: constants.AddressZero } }, { ...allowance, arbitrator: { ...allowance.arbitrator, runtimeCodeHash: "0x" } }, { ...allowance, attestationWitnesses: undefined }, { ...allowance, attestationWitnesses: [witness, witness.toLowerCase()] }])
      assert.throws(() => validateStagingAllowance(value, f.config), /Invalid staging allowance|must be an object/);
    // Allowed, not required: the release suite alone still verifies.
    await verifySuite(hre, readonly(), true, allowance);
    await (await o4.setSignalPolicy(bondedPolicy.address)).wait();
    await (await f.deployed.NullifierRegistryV2.addWritePermission(arbitrator.address)).wait();
    await (await attestor.addWitness(witness)).wait();
    await assert.rejects(verifySuite(hre, readonly(), true), /Unexpected payment nullifier writer|Attestation witnesses or threshold changed/);
    await verifySuite(hre, readonly(), true, allowance);
    assert.equal(JSON.parse(readFileSync(`${f.path}.verification`)).verification.active, true);
    await assert.rejects(verifySuite(hre, readonly(), true, { ...allowance, arbitrator: await pin(otherArbitrator) }), /Unexpected payment nullifier writer/);
    await assert.rejects(verifySuite(hre, readonly(), true, { ...allowance, attestationWitnesses: [other] }), /Attestation witnesses or threshold changed/);
    await assert.rejects(verifySuite(hre, readonly(), true, { ...allowance, arbitrator: { ...allowance.arbitrator, runtimeCodeHash: allowance.signalPolicy.runtimeCodeHash } }), /Staging allowance arbitrator bytecode differs from its pin/);
    await assert.rejects(verifySuite(hre, readonly(), true, { ...allowance, signalPolicy: { ...allowance.signalPolicy, runtimeCodeHash: allowance.arbitrator.runtimeCodeHash } }), /Staging allowance signalPolicy bytecode differs from its pin/);
    await (await attestor.setRequiredSignatures(2)).wait();
    await assert.rejects(verifySuite(hre, readonly(), true, allowance), /Attestation witnesses or threshold changed/);
    await (await attestor.setRequiredSignatures(1)).wait();
    for (const [args, error] of [[[f.config.gatingService, f.deployed.PredecessorWhitelistPolicy.address], /whitelistPolicy mismatch/], [[wallet.address, whitelist], /gatingService mismatch/]]) {
      const policy = await deploy("IntentSignalPolicy", args);
      await (await o4.setSignalPolicy(policy.address)).wait();
      await assert.rejects(verifySuite(hre, readonly(), true, { ...allowance, signalPolicy: await pin(policy) }), error);
      // Any other selected policy must still be the release policy.
      await assert.rejects(verifySuite(hre, readonly(), true, allowance), /signalPolicy mismatch/);
    }
    const production = readonly(); production.manifest.configuration.environment = "base";
    await assert.rejects(verifySuite(hre, production, true, allowance), /Staging allowance is staging-only/);
    await assert.rejects(verifySuite(hre, production, true), /Attestation witnesses or threshold changed/);
    // Reverting the shared changes leaves a suite that verifies with or without the allowance.
    await (await o4.setSignalPolicy(f.manifest.contracts.IntentSignalPolicy.address)).wait();
    await (await f.deployed.NullifierRegistryV2.removeWritePermission(arbitrator.address)).wait();
    await (await attestor.removeWitness(witness)).wait();
    await verifySuite(hre, readonly(), true);
    await verifySuite(hre, readonly(), true, allowance);
    const o3 = f.deployed.OrchestratorV3, registry = f.deployed.OrchestratorRegistry;
    await (await registry.removeOrchestrator(o3.address)).wait();
    await assert.rejects(verifySuite(hre, readonly(), true), /O3 registration, pause or lifecycle hook changed/);
    await verifySuite(hre, readonly(), true, allowance);
    await assert.rejects(verifySuite(hre, readonly(), true, { ...allowance, retiredPredecessor: { address: other } }), /Invalid staging allowance retired predecessor/);
    const retiredProduction = readonly(); retiredProduction.manifest.configuration.environment = "base";
    await assert.rejects(verifySuite(hre, retiredProduction, true, allowance), /Staging allowance is staging-only/);
    await assert.rejects(verifySuite(hre, retiredProduction, true), /O3 registration, pause or lifecycle hook changed/);
    assert.throws(() => assertFreshDeploymentPreflight(f.config, { ...f.manifest.baseline, predecessor: { ...f.manifest.baseline.predecessor, registered: false } }), /O3 registration, pause or lifecycle hook changed/);
    const nonce = await wallet.getTransactionCount();
    await assert.rejects(activate(hre, f.journal), /O3 registration, pause or lifecycle hook changed/);
    assert.equal(await wallet.getTransactionCount(), nonce);
    await (await o3.pauseOrchestrator()).wait();
    await assert.rejects(verifySuite(hre, readonly(), true, allowance), /O3 registration, pause or lifecycle hook changed/);
    await (await o3.unpauseOrchestrator()).wait();
    await (await o3.setLifecycleHook(constants.AddressZero)).wait();
    await assert.rejects(verifySuite(hre, readonly(), true, allowance), /O3 registration, pause or lifecycle hook changed/);
    await (await o3.setLifecycleHook(f.config.predecessorHook)).wait();
    await verifySuite(hre, readonly(), true, allowance);
    await (await registry.removeOrchestrator(o4.address)).wait();
    await assert.rejects(verifySuite(hre, readonly(), true, allowance), /O4 registration does not match release phase/);
    await (await registry.addOrchestrator(o4.address)).wait();
    await (await registry.addOrchestrator(o3.address)).wait();
    await verifySuite(hre, readonly(), true);
    await verifySuite(hre, readonly(), true, allowance);
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("CLI refuses acknowledgement on base or outside activate before loading Hardhat or a signer", () => {
  for (const [environment, action, error] of [["base", "activate", /staging-only; forbidden on base/], ["base", "prepare-governance", /staging-only; forbidden on base/], ["base_staging", "record-drain", /only accepted by activate/]]) {
    const result = spawnSync(process.execPath, ["-r", "ts-node/register/transpile-only", "scripts/deploy-orchestrator-v4.ts", environment, action], {
      encoding: "utf8", env: { ...process.env, HARDHAT_CONFIG: "nonexistent-config-to-prove-early-refusal.ts", O4_STAGING_ACCEPT_PUBLIC_PRIVATE_DEPOSITS: "1" },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, error);
  }
});


test("staging can deploy an inactive suite while registry ownership is pending, but cannot activate it", async () => {
  const f = await fixture();
  try {
    for (const name of ["OrchestratorRegistry", "PaymentVerifierRegistry", "NullifierRegistryV2", "DisputeNullifierRegistry"]) await (await f.deployed[name].transferOwnership(other)).wait();
    const before = await inspect(hre, f.config);
    assert.equal(before.requiredOwnershipChanges.length, 4);
    await deploySuite(hre, f.journal);
    assert.equal(Object.keys(f.manifest.contracts).length, 8);
    const after = await inspect(hre, f.config);
    assert.deepEqual(after.requiredOwnershipChanges, before.requiredOwnershipChanges);
    assert.deepEqual(after.paymentMethods, before.paymentMethods);
    assert.deepEqual(after.nullifierWriters, before.nullifierWriters);
    assert.deepEqual(after.disputeWriters, before.disputeWriters);
    assert.equal(f.manifest.verification.active, false);
    assert.equal(f.manifest.verification.governance, false);
    assert.equal(f.manifest.verification.pendingRegistryOwnership.length, 4);
    assert.equal(await f.deployed.OrchestratorRegistry.isOrchestrator(f.manifest.contracts.OrchestratorV4.address), false);
    const nonce = await wallet.getTransactionCount();
    await assert.rejects(activate(hre, f.journal), /Activation ownership missing/);
    assert.equal(await wallet.getTransactionCount(), nonce);
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});


test("unavailable or inconsistent priority fee quotes reject before signing without a fallback", async () => {
  const f = await fixture();
  try {
    const nonce = await wallet.getTransactionCount();
    for (const unavailable of [true, false]) {
      const provider = new Proxy(hre.ethers.provider, {
        get(target, property) {
          if (property === "send") return async (method, params) => {
            if (method === "eth_maxPriorityFeePerGas") {
              if (unavailable) throw new Error("unavailable priority quote");
              return utils.hexValue(utils.parseUnits("1000", "gwei"));
            }
            return target.send(method, params);
          };
          const value = Reflect.get(target, property); return typeof value === "function" ? value.bind(target) : value;
        },
      });
      await assert.rejects(new TransactionJournal(f.path, f.manifest, wallet.connect(provider)).execute("fee-probe", { to: other, data: "0x", value: "1" }), unavailable ? /unavailable priority quote/ : /RPC priority fee exceeds/);
      assert.equal(f.manifest.transactions.length, 0);
      assert.equal(existsSync(`${f.path}.pending`), false);
      assert.equal(await wallet.getTransactionCount(), nonce);
    }
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

const { execFileSync } = require("node:child_process");
const { mkdirSync, writeFileSync } = require("node:fs");
const { dirname } = require("node:path");
const { validateStagingDppv3, verifyStagingDppv3 } = require("./deploy-orchestrator-v4.ts");
const { STAGING_ALLOWANCE, STAGING_DPPV3, assertReleaseProvenance, releasePaths } = require("./orchestrator-v4-provenance.ts");
const { deployDppv3Stack } = require("./fixtures/dppv3-stack.cjs");
const dppv3Names = ["disputeVerifierV2ForDppV3", "paymentVerifier", "disputeProtectionPolicyV3"];
const invalidDppv3State = /Staging DPPV3 state is not untouched, authorised or mounted/;
const stranger = Wallet.fromMnemonic("test test test test test test test test test test test junk", "m/44'/60'/0'/0/2").connect(hre.ethers.provider);
const mined = async (transaction) => (await transaction).wait();

test("staging DPPV3 pins bind to the staging tool commit, never to deployed source or Base", () => {
  assert.ok(releasePaths("base_staging").execution.includes(STAGING_DPPV3));
  assert.ok(releasePaths("base_staging").execution.includes(STAGING_ALLOWANCE));
  assert.ok(!releasePaths("base_staging").deployed.some((path) => STAGING_DPPV3 === path || STAGING_DPPV3.startsWith(`${path}/`)));
  assert.ok(!Object.values(releasePaths("base")).flat().includes(STAGING_DPPV3));
  const directory = mkdtempSync(join(tmpdir(), "o4-staging-dppv3-provenance-")), previous = process.cwd();
  const git = (...args) => execFileSync("git", args, { cwd: directory, encoding: "utf8", stdio: "pipe" }).trim();
  const write = (path, value) => { mkdirSync(dirname(join(directory, path)), { recursive: true }); writeFileSync(join(directory, path), value); };
  try {
    git("init"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.test");
    write(STAGING_DPPV3, "reviewed"); git("add", "."); git("commit", "-m", "source");
    const source = git("rev-parse", "HEAD");
    process.chdir(directory);
    assert.doesNotThrow(() => assertReleaseProvenance(source, undefined, "base_staging"));
    write(STAGING_DPPV3, "changed"); assert.throws(() => assertReleaseProvenance(source, undefined, "base_staging"));
    git("add", "."); git("commit", "-m", "pins");
    assert.throws(() => assertReleaseProvenance(source, undefined, "base_staging"));
    assert.doesNotThrow(() => assertReleaseProvenance(source, git("rev-parse", "HEAD"), "base_staging"));
    assert.doesNotThrow(() => assertReleaseProvenance(source, undefined, "base"));
  } finally { process.chdir(previous); rmSync(directory, { recursive: true, force: true }); }
});

test("staging DPPV3 pins require the exact schema and distinct addresses", () => {
  const c = JSON.parse(readFileSync("deployments/orchestrator-v4/base_staging.json")), allowance = JSON.parse(readFileSync(STAGING_ALLOWANCE));
  const deployed = JSON.parse(readFileSync("deployments/outputs/orchestrator-v4-base_staging.json")).contracts;
  const committed = JSON.parse(readFileSync(STAGING_DPPV3));
  const validate = (value) => validateStagingDppv3(value, c, allowance, deployed);
  assert.deepEqual(committed, {
    version: 1, environment: "base_staging", chainId: 8453,
    stack: {
      disputeVerifierV2ForDppV3: {
        address: "0x6e59a445c1C28E172cE6e33cF724b8c8415d1144",
        runtimeCodeHash: "0xcba378a39254265d157e6747fb3be01f77c09648b09b8c38c1a647f2b1c763a5",
      },
      paymentVerifier: {
        address: "0xDf31Fd8f7D9b739E147AF48b260A8F15335f5525",
        runtimeCodeHash: "0x619553f6e7b2601cbd77d87f64a6a6628f5f26ea7f90643f358792a733f637f1",
      },
      disputeProtectionPolicyV3: {
        address: "0xB49aa6960d409da52605BbBcC52658315541BcF1",
        runtimeCodeHash: "0xf92423bb07ca4d2fc2072442dd836da17c8e65969ebe6b583e6aa35893a04e99",
      },
    },
  });
  validate(committed);
  const stack = {};
  for (const [index, name] of dppv3Names.entries()) stack[name] = { address: utils.hexZeroPad(utils.hexlify(index + 1), 20), runtimeCodeHash: utils.id(name) };
  const pins = { ...committed, stack };
  validate(pins);
  const invalid = (value) => assert.throws(() => validate(value), /Invalid staging DPPV3 pins/);
  for (const value of [null, undefined, [], "pins", { ...pins, extra: 1 }, { ...pins, version: "1" }, { ...pins, chainId: 84532 }, { ...pins, environment: "base" }, { ...pins, stack: {} }, { ...pins, stack: [] }]) invalid(value);
  assert.throws(() => validateStagingDppv3(pins, { ...c, environment: "base" }, allowance, deployed), /Invalid staging DPPV3 pins/);
  for (const key of Object.keys(pins)) { const copy = { ...pins }; delete copy[key]; invalid(copy); }
  for (const key of Object.keys(stack)) { const copy = { ...stack }; delete copy[key]; invalid({ ...pins, stack: copy }); }
  const occupied = [...Object.values(c.existing), ...Object.values(deployed), ...Object.values(allowance.upv5Cutover), allowance.signalPolicy, allowance.arbitrator].map((pin) => pin.address);
  invalid({ ...pins, stack: { ...stack, extra: true } });
  for (const name of dppv3Names) {
    const pin = stack[name];
    for (const value of [null, { address: pin.address }, { runtimeCodeHash: pin.runtimeCodeHash }, { ...pin, extra: 1 }, ...["0x", "0x12", utils.hexZeroPad("0x01", 33), "z".repeat(64)].map((runtimeCodeHash) => ({ ...pin, runtimeCodeHash }))])
      invalid({ ...pins, stack: { ...stack, [name]: value } });
    for (const address of ["invalid", constants.AddressZero, ...occupied, ...dppv3Names.filter((entry) => entry !== name).map((entry) => stack[entry].address)])
      invalid({ ...pins, stack: { ...stack, [name]: { ...pin, address } } });
  }
});

test("DPPV3 verification requires active staging and its allowance", async () => {
  const pins = JSON.parse(readFileSync(STAGING_DPPV3)), allowance = JSON.parse(readFileSync(STAGING_ALLOWANCE));
  for (const [environment, active, value] of [["base", true, allowance], ["base_staging", false, allowance], ["base_staging", true, undefined]])
    await assert.rejects(verifySuite(hre, { manifest: { configuration: { environment } } }, active, value, pins), /DPPV3 verification requires active staging and its allowance/);
});

async function dppv3Fixture() {
  const f = await fixture();
  await deploySuite(hre, f.journal);
  await activate(hre, f.journal);
  const pin = async (address) => ({ address, runtimeCodeHash: utils.keccak256(await hre.ethers.provider.getCode(address)) });
  const upv5 = await upv5Stack(f);
  // The staging arbitrator is already a vault controller; any contract stands in for its pinned code.
  const arbitrator = await (await hre.ethers.getContractFactory("AddressGroupRegistry", wallet)).deploy();
  const allowance = { signalPolicy: await pin(f.manifest.contracts.IntentSignalPolicy.address), arbitrator: await pin(arbitrator.address), attestationWitnesses: [], retiredPredecessor: { address: f.config.existing.OrchestratorV3.address }, upv5Cutover: upv5.pins };
  const deployStack = (overrides) => deployDppv3Stack(f.manifest, upv5.pins, wallet, overrides);
  const { contracts, pins } = await deployStack();
  const get = (name) => hre.ethers.getContractAt(name, f.manifest.contracts[name].address, wallet);
  const vault = await get("StakeVaultV2"), o4 = await get("OrchestratorV4"), policyV2 = await get("DisputeProtectionPolicyV2");
  await mined(vault.setController(arbitrator.address, true));
  const readonly = () => new TransactionJournal(`${f.path}.verification`, JSON.parse(readFileSync(f.path)), new VoidSigner(wallet.address, hre.ethers.provider));
  const receipt = () => JSON.parse(readFileSync(`${f.path}.verification`));
  const verify = (value = pins) => verifySuite(hre, readonly(), true, allowance, value);
  const expectState = async (state, value = pins) => { await verify(value); assert.deepEqual(receipt().verification.dppv3, { state, ...value }); };
  const within = async (change) => {
    const id = await hre.network.provider.send("evm_snapshot");
    try { await change(); } finally { await hre.network.provider.send("evm_revert", [id]); }
  };
  return { ...f, upv5, allowance, arbitrator, contracts, pins, vault, o4, policyV2, writers: f.deployed.DisputeNullifierRegistry, nrv3: upv5.registry, v3: contracts.disputeProtectionPolicyV3.address,
    pv: contracts.paymentVerifier.address, deployStack, readonly, receipt, verify, expectState, within, completeUpv5: () => cutOver(f, upv5) };
}

test("staging DPPV3 verifies both governance steps and their reversal, and refuses each partial state", async () => {
  const f = await dppv3Fixture();
  try {
    const { pins, vault, writers, nrv3, o4, v3, pv, expectState, verify, within } = f, v2 = f.policyV2.address;
    const empty = { ...pins, stack: null };
    await f.completeUpv5();
    // Untouched: the receipt gains only the classification, and the release checks stay as they were.
    await verifySuite(hre, f.readonly(), true, f.allowance);
    const plain = f.receipt();
    for (const value of [empty, pins]) {
      await expectState("untouched", value);
      const receipt = f.receipt(); delete receipt.verification.dppv3;
      assert.deepEqual(receipt, plain);
    }
    // A null stack reads nothing on chain.
    assert.deepEqual(await verifyStagingDppv3({}, f.manifest, empty, {}, f.allowance, true), { state: "untouched", ...empty });
    await within(async () => {
      await mined(o4.setSettlementPolicy(v3));
      await assert.rejects(verify(empty), /settlementPolicy mismatch/);
      await assert.rejects(verifySuite(hre, f.readonly(), true, f.allowance), /settlementPolicy mismatch/);
      await assert.rejects(verify(), invalidDppv3State);
    });
    await within(async () => { await mined(writers.addWritePermission(v3)); await assert.rejects(verify(), invalidDppv3State); await assert.rejects(verify(empty), /Dispute writer set changed/); });
    await within(async () => {
      await mined(nrv3.addWritePermission(pv));
      await assert.rejects(verify(), invalidDppv3State); await assert.rejects(verify(empty), /UPV5 must be the only NullifierRegistryV3 writer/);
    });
    // The three authorise calls, in order: each partial prefix is refused.
    await mined(vault.setController(v3, true));
    await assert.rejects(verify(), invalidDppv3State);
    // Without pins the tool never saw the controller set: V3 as a controller alone still verifies, as it always did.
    await verifySuite(hre, f.readonly(), true, f.allowance);
    await mined(writers.addWritePermission(v3));
    await assert.rejects(verify(), invalidDppv3State);
    await assert.rejects(verify(empty), /Dispute writer set changed/);
    await mined(nrv3.addWritePermission(pv));
    await expectState("authorised");
    await assert.rejects(verify(empty), /UPV5 must be the only NullifierRegistryV3 writer/);
    await assert.rejects(verifySuite(hre, f.readonly(), true, f.allowance), /UPV5 must be the only NullifierRegistryV3 writer/);
    await mined(o4.setSettlementPolicy(v3));
    await expectState("mounted");
    for (const field of ["active", "bytecode", "constructors", "wiring", "newContractOwnership", "governance", "paymentCatalog", "escrowCompatible", "predecessorPreserved"])
      assert.equal(f.receipt().verification[field], true, field);
    await assert.rejects(verify(empty), /UPV5 must be the only NullifierRegistryV3 writer/);
    await mined(o4.setSettlementPolicy(v2));
    await expectState("authorised");
    await within(async () => { await mined(vault.setController(v3, false)); await assert.rejects(verify(), invalidDppv3State); });
    // Deauthorise mirrors authorise: the PaymentVerifier writer goes first.
    await mined(nrv3.removeWritePermission(pv));
    await assert.rejects(verify(), invalidDppv3State);
    await mined(writers.removeWritePermission(v3));
    await assert.rejects(verify(), invalidDppv3State);
    await mined(vault.setController(v3, false));
    await expectState("untouched");
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("staging DPPV3 needs the complete UPV5 cutover and never authorises deployment or activation", async () => {
  const f = await dppv3Fixture();
  try {
    await f.expectState("untouched");
    await mined(f.vault.setController(f.v3, true)); await mined(f.writers.addWritePermission(f.v3));
    await assert.rejects(f.verify(), invalidDppv3State);
    // Before the UPV5 cutover NullifierRegistryV3 has no writer, so the PaymentVerifier grant cannot verify either.
    await f.within(async () => { await mined(f.nrv3.addWritePermission(f.pv)); await assert.rejects(f.verify(), /Staging UPV5 cutover is incomplete/); });
    await f.within(async () => { await mined(f.o4.setSettlementPolicy(f.v3)); await assert.rejects(f.verify(), invalidDppv3State); });
    const live = await inspect(hre, f.config), nonce = await wallet.getTransactionCount();
    assert.throws(() => assertFreshDeploymentPreflight(f.config, live), /Unrecognized payment verifier/);
    await assert.rejects(deploySuite(hre, f.journal), /Dispute writer set changed/);
    await assert.rejects(activate(hre, f.journal), /Dispute writers differ from the confirmed activation prefix/);
    assert.equal(await wallet.getTransactionCount(), nonce);
    await f.completeUpv5(); await mined(f.nrv3.addWritePermission(f.pv));
    await f.expectState("authorised");
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("staging DPPV3 pins bind code in every state and reject changes to governance, wiring and permissions", async () => {
  const f = await dppv3Fixture();
  try {
    const { pins, verify, vault, writers, nrv3, o4, v3, pv, policyV2, contracts, within } = f;
    const { disputeVerifierV2ForDppV3: dispute, paymentVerifier: payment, disputeProtectionPolicyV3: policy } = contracts;
    const mismatch = (contract, field) => new RegExp(`${contract.address} ${field} mismatch`);
    const rejectsChange = (change, error) => within(async () => { await mined(change()); await assert.rejects(verify(), error); });
    const checkHashes = async () => {
      for (const name of dppv3Names) {
        const stack = { ...pins.stack, [name]: { ...pins.stack[name], runtimeCodeHash: utils.id("different code") } };
        await assert.rejects(verify({ ...pins, stack }), new RegExp(`Staging DPPV3 ${name} bytecode differs from its pin`));
      }
    };
    await f.completeUpv5(); await checkHashes();
    await mined(vault.setController(v3, true)); await mined(writers.addWritePermission(v3)); await mined(nrv3.addWritePermission(pv)); await checkHashes();
    await mined(o4.setSettlementPolicy(v3)); await checkHashes();
    for (const address of [constants.AddressZero, f.deployed.DisputeVerifier.address]) await rejectsChange(() => o4.setSettlementPolicy(address), invalidDppv3State);
    await rejectsChange(() => writers.addWritePermission(stranger.address), invalidDppv3State);
    await rejectsChange(() => writers.removeWritePermission(policyV2.address), invalidDppv3State);
    await rejectsChange(() => vault.setController(policyV2.address, false), invalidDppv3State);
    await rejectsChange(() => vault.setController(v3, false), invalidDppv3State);
    await rejectsChange(() => writers.removeWritePermission(v3), invalidDppv3State);
    await rejectsChange(() => nrv3.removeWritePermission(pv), invalidDppv3State);
    await rejectsChange(() => nrv3.addWritePermission(stranger.address), /UPV5 must be the only NullifierRegistryV3 writer/);
    // UPV5 removed and re-added keeps both writers but puts PaymentVerifier first.
    await within(async () => {
      await mined(nrv3.removeWritePermission(f.upv5.verifier.address)); await mined(nrv3.addWritePermission(f.upv5.verifier.address));
      await assert.rejects(verify(), /UPV5 must be the only NullifierRegistryV3 writer/);
    });
    // Removing and re-adding the first writer keeps the members but not their order.
    await within(async () => {
      const [retained] = f.config.retainedDisputeWriters;
      await mined(writers.removeWritePermission(retained)); await mined(writers.addWritePermission(retained));
      await assert.rejects(verify(), invalidDppv3State);
    });
    await rejectsChange(() => payment.transferOwnership(stranger.address), mismatch(payment, "owner"));
    for (const contract of [dispute, policy]) await within(async () => {
      await mined(contract.transferOwnership(stranger.address)); await assert.rejects(verify(), mismatch(contract, "pendingOwner"));
      await mined(contract.connect(stranger).acceptOwnership()); await assert.rejects(verify(), mismatch(contract, "owner"));
    });
    // Disputes, fulfilment and held proofs must keep the shared MultiAttestationVerifier; any other contract is refused.
    const elsewhere = f.deployed.EscrowRegistry.address;
    await rejectsChange(() => dispute.setAttestationVerifier(elsewhere), mismatch(dispute, "attestationVerifier"));
    await rejectsChange(() => payment.setAttestationVerifier(elsewhere), mismatch(payment, "attestationVerifier"));
    await rejectsChange(() => payment.setHeldAttestationVerifier(elsewhere), mismatch(payment, "heldAttestationVerifier"));
    await rejectsChange(() => policyV2.setDisputeVerifier(dispute.address), /Staging UPV5 cutover is incomplete/);
    for (const address of [f.upv5.disputeVerifier.address, payment.address]) await rejectsChange(() => policy.setDisputeVerifier(address), mismatch(policy, "disputeVerifier"));
    await rejectsChange(() => policy.setPaymentVerifier(dispute.address), mismatch(policy, "paymentVerifier"));
    // Each immutable is bound too: another deployment, pinned with its own correct code hashes, is refused.
    for (const [option, name, field] of [
      ["stakeVault", "disputeProtectionPolicyV3", "stakeVault"], ["orchestratorRegistry", "disputeProtectionPolicyV3", "orchestratorRegistry"],
      ["disputeNullifierRegistry", "disputeProtectionPolicyV3", "disputeNullifierRegistry"],
      ["disputeRegistry", "disputeVerifierV2ForDppV3", "nullifierRegistry"], ["paymentRegistry", "paymentVerifier", "nullifierRegistry"],
      ["paymentOrchestratorRegistry", "paymentVerifier", "orchestratorRegistry"],
    ]) await within(async () => {
      const otherStack = await f.deployStack({ [option]: f.deployed.EscrowRegistry.address });
      const otherPolicy = otherStack.contracts.disputeProtectionPolicyV3.address, otherPayment = otherStack.contracts.paymentVerifier.address;
      await mined(o4.setSettlementPolicy(policyV2.address)); await mined(nrv3.removeWritePermission(pv));
      await mined(vault.setController(v3, false)); await mined(writers.removeWritePermission(v3));
      await mined(vault.setController(otherPolicy, true)); await mined(writers.addWritePermission(otherPolicy)); await mined(nrv3.addWritePermission(otherPayment));
      await assert.rejects(verify(otherStack.pins), mismatch(otherStack.contracts[name], field));
    });
    await f.expectState("mounted");
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});
