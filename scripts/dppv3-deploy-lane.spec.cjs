process.env.DEPLOY_TX_DELAY_MS = "0";
require("ts-node/register/transpile-only");
const assert = require("node:assert/strict");
const { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { resolve } = require("node:path");
const { test } = require("node:test");
const { Signer, constants, utils } = require("ethers");
const { createDppv3StackLane, TAG, LIVE_FLAGS } = require("../deploy/50_deploy_dispute_protection_policy_v3_stack.ts");
const { DPPV3_NAMES, dppv3ReleasePins, mapDppv3Names } = require("../deployments/dppv3Release.ts");
const { loadDppv3Artifact } = require("../deployments/dppv3Verification.ts");
const { parseDppv3Cli, runDppv3 } = require("./dppv3.ts");
const { MULTI_SEND_CALL_ONLY } = require("./proposeSafeBatchChunks.ts");
const ROOT = resolve(__dirname, "..");
const ZERO = constants.AddressZero;
const addr = (n) => utils.getAddress(utils.hexZeroPad(utils.hexlify(n), 20));
const artifacts = mapDppv3Names((name) => loadDppv3Artifact(ROOT, name));
const contracts = ["MultiAttestationVerifier", "DisputeVerifierV2", "PaymentVerifier", "DisputeProtectionPolicyV3"];
const upv5Methods = ["venmo", "paypal", "wise"].map(utils.id);
const safeAbi = ["function getThreshold() view returns (uint256)", "function getOwners() view returns (address[])",
  "function nonce() view returns (uint256)"];

class MockSigner extends Signer {
  constructor(chain) { super(); this.chain = chain; utils.defineReadOnly(this, "provider", chain.provider); }
  async getAddress() { return this.chain.deployer; }
  async sendTransaction(tx) {
    const target = await tx.to;
    const contract = this.chain.at(target);
    const { name, args: [arg] } = contract.iface.parseTransaction({ data: await tx.data });
    assert.equal(contract.owner, this.chain.deployer);
    if (name === "transferOwnership") contract.owner = arg;
    else {
      assert.equal(name, "addPaymentMethod");
      assert.ok(!contract.getPaymentMethods.includes(arg));
      contract.getPaymentMethods = [...contract.getPaymentMethods, arg];
    }
    this.chain.sent.push([target, name, arg]);
    return { hash: utils.id(name), wait: async () => ({ status: 1, blockNumber: ++this.chain.block, logs: [] }) };
  }
}

function fixture(t, network = "base_staging") {
  const dir = mkdtempSync(resolve(tmpdir(), "dppv3-lane-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const flags = ["DEPLOY_ACTIVE_TAG", ...Object.values(LIVE_FLAGS)];
  const saved = flags.map((key) => process.env[key]);
  for (const key of flags) delete process.env[key];
  t.after(() => flags.forEach((key, i) => {
    if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i];
  }));
  mkdirSync(resolve(dir, network));
  const pins = dppv3ReleasePins(network);
  const state = { deployer: pins.deployer, chainId: 8453, block: pins.pinnedBlock + 10, deploys: [], sent: [], accounts: 0,
    simulations: [], simulationReverts: false, stopAt: "", badGetter: "", getSafeCode: network === "base" };
  const deployed = new Map(), chain = new Map(), transactions = new Map(), receipts = new Map();
  const path = (name) => resolve(dir, network, name + ".json");
  const save = (name, record) => { deployed.set(name, record); writeFileSync(path(name), JSON.stringify(record)); };
  const at = (address) => {
    assert.ok(chain.has(address.toLowerCase()), "unknown address " + address);
    return chain.get(address.toLowerCase());
  };
  const register = (address, abi, fields) => chain.set(address.toLowerCase(), { iface: new utils.Interface(abi), ...fields });
  function predecessor(name, fields) {
    const { address, abi } = JSON.parse(readFileSync(resolve(ROOT, "deployments", network, name + ".json"), "utf8"));
    writeFileSync(path(name), JSON.stringify({ address }));
    register(address, abi, fields);
  }
  const controllers = [pins.disputeProtectionPolicyV2, ...pins.retainedControllers];
  predecessor("OrchestratorV4", { owner: pins.governance, paused: false, settlementPolicy: pins.disputeProtectionPolicyV2 });
  predecessor("StakeVaultV2", { owner: pins.governance, pendingOwner: ZERO, stakeToken: pins.stakeToken,
    isController: (address) => controllers.includes(address) });
  predecessor("DisputeProtectionPolicyV2", { owner: pins.governance, pendingOwner: ZERO, stakeVault: pins.stakeVaultV2,
    disputeVerifier: pins.disputeVerifierV2, disputeNullifierRegistry: pins.disputeNullifierRegistry, orchestratorRegistry: pins.orchestratorRegistry });
  predecessor("DisputeVerifierV2", { owner: pins.governance });
  predecessor("NullifierRegistryV3", { getWriters: [pins.unifiedPaymentVerifierV5] });
  predecessor("UnifiedPaymentVerifierV5", { nullifierRegistry: pins.nullifierRegistryV3, attestationVerifier: pins.multiAttestationVerifier,
    getPaymentMethods: [...upv5Methods] });
  predecessor("DisputeNullifierRegistry", { owner: pins.governance, getWriters: [...pins.retainedDisputeWriters, pins.disputeProtectionPolicyV2] });
  predecessor("OrchestratorRegistry", { isOrchestrator: (address) => address === pins.orchestratorV4 });
  predecessor("MultiAttestationVerifier", { witnesses: [pins.enclaveSigner] });
  register(pins.governance, safeAbi, { getOwners: [addr(30)], getThreshold: 1, nonce: 88 });
  const logs = [];
  const provider = {
    _isProvider: true, getNetwork: async () => ({ chainId: state.chainId }), getBlockNumber: async () => state.block,
    getLogs: async ({ fromBlock, toBlock, address, topics }) => logs.filter((log) =>
      log.address === address && log.blockNumber >= fromBlock && log.blockNumber <= toBlock && log.topics[0] === topics[0]),
    getCode: async (address, block) => {
      assert.equal(block, state.block);
      if (address === pins.governance) return state.getSafeCode ? "0x60" : "0x";
      if (address === MULTI_SEND_CALL_ONLY) return "0x6000";
      return at(address).code;
    },
    getTransaction: async (hash) => transactions.get(hash), getTransactionReceipt: async (hash) => receipts.get(hash),
    call: async (tx, block) => {
      const address = await tx.to, c = at(address), fn = c.iface.parseTransaction({ data: await tx.data });
      assert.equal(block, state.block, "unpinned " + fn.name);
      assert.notEqual(address, state.badGetter, "getter on mismatched bytecode");
      const field = c[fn.name];
      assert.notEqual(field, undefined, "unknown getter " + fn.name);
      const value = typeof field === "function" ? field(...fn.args) : field;
      return c.iface.encodeFunctionResult(fn.name, fn.functionFragment.outputs.length === 1 ? [value] : value);
    },
    send: async (method, params) => {
      assert.equal(method, "eth_call");
      assert.equal(params[1], utils.hexValue(state.block));
      if (state.simulationReverts) throw new Error("simulation reverted");
      state.simulations.push(params);
      return "0x";
    },
  };
  function deploy(name, { contract, from, args, linkedData }) {
    if (state.stopAt === name) throw new Error("interrupted deployment");
    const index = DPPV3_NAMES.indexOf(name), address = addr(index + 1), artifact = artifacts[name];
    assert.equal(contract, contracts[index]);
    assert.equal(from, pins.deployer);
    assert.ok(!deployed.has(name));
    const fields = { code: artifact.deployedBytecode, owner: from };
    if (index === 0) Object.assign(fields, { witnesses: args[0], requiredSignatures: args[1] });
    if (index === 1) Object.assign(fields, { owner: args[0], pendingOwner: ZERO, nullifierRegistry: args[1], attestationVerifier: args[2],
      eip712Domain: ["0x0f", "ZKP2P DisputeVerifier", "1", 8453, address, constants.HashZero, []] });
    if (index === 2) Object.assign(fields, { orchestratorRegistry: args[0], nullifierRegistry: args[1], attestationVerifier: args[2],
      heldAttestationVerifier: args[3], getPaymentMethods: [],
      DOMAIN_SEPARATOR: utils._TypedDataEncoder.hashDomain({ name: "UnifiedPaymentVerifier", version: "1", chainId: 8453, verifyingContract: address }) });
    if (index === 3) Object.assign(fields, { owner: args[0], pendingOwner: ZERO, stakeVault: args[1], disputeVerifier: args[2], paymentVerifier: args[3],
      disputeNullifierRegistry: args[4], orchestratorRegistry: args[5], getProtection: [ZERO, false, constants.HashZero, 0, 0, false, constants.HashZero] });
    register(address, artifact.abi, fields);
    const transactionHash = utils.id(name);
    const receipt = { blockNumber: ++state.block, contractAddress: address, status: 1, transactionHash };
    const record = { address, args, abi: artifact.abi, transactionHash, receipt, deployedBytecode: artifact.deployedBytecode, solcInputHash: "mock",
      ...(linkedData === undefined ? {} : { linkedData: structuredClone(linkedData) }) };
    assert.equal(linkedData === undefined, name !== "PaymentVerifier");
    transactions.set(transactionHash, { from, to: null, data: utils.hexConcat([artifact.bytecode, at(address).iface.encodeDeploy(args)]) });
    receipts.set(transactionHash, receipt);
    state.deploys.push({ name, args });
    save(name, record);
    return record;
  }
  const hre = { config: { paths: { root: ROOT, deployments: dir } }, deployments: { getNetworkName: () => network,
    get: async (name) => deployed.get(name), getOrNull: async (name) => deployed.get(name) ?? null,
    getExtendedArtifact: async (contract) => ({ solcInputHash: "mock",
      evm: { deployedBytecode: { immutableReferences: artifacts[DPPV3_NAMES[contracts.indexOf(contract)]].immutableReferences } } }), deploy },
    getUnnamedAccounts: async () => { state.accounts++; return [state.deployer]; },
    ethers: { provider, getSigner: async () => { state.accounts++; return new MockSigner(Object.assign(state, { at, provider })); } } };
  const lane = createDppv3StackLane();
  const cli = (...args) => runDppv3(parseDppv3Cli([network, ...args, "--records", dir]), provider);
  return { dir, pins, state, save, at, deployed, logs, controllers, cli,
    run: () => lane(hre), skip: () => lane.skip(hre),
    authorise: () => { process.env.DEPLOY_ACTIVE_TAG = TAG; process.env[LIVE_FLAGS[network]] = "true"; } };
}

const copies = upv5Methods.map((method) => [addr(3), "addPaymentMethod", method]);
const handovers = (network, governance) => network === "base"
  ? [[addr(1), "transferOwnership", governance], [addr(3), "transferOwnership", governance]] : [];

test("lane 50 tags, flags and local skip never request an account", async () => {
  assert.equal(TAG, "50_deploy_dispute_protection_policy_v3_stack");
  assert.deepEqual(LIVE_FLAGS, { base: "ENABLE_BASE_DPPV3_STACK_DEPLOYMENT", base_staging: "ENABLE_STAGING_DPPV3_STACK_DEPLOYMENT" });
  const lane = createDppv3StackLane();
  assert.ok(lane.tags.includes(TAG));
  for (const network of ["localhost", "hardhat"]) {
    const hre = { deployments: { getNetworkName: () => network } };
    assert.equal(await lane.skip(hre), true);
    await lane(hre);
  }
});

test("live gating rejects missing tag, wrong flag, chain, retired signer and unpinned account", async (t) => {
  const f = fixture(t);
  assert.equal(await f.skip(), true);
  assert.equal(f.state.accounts, 0);
  process.env[LIVE_FLAGS.base_staging] = "true";
  await assert.rejects(f.skip(), /requires? DEPLOY_ACTIVE_TAG/);
  await assert.rejects(f.run(), /requires DEPLOY_ACTIVE_TAG/);
  process.env.DEPLOY_ACTIVE_TAG = TAG;
  delete process.env[LIVE_FLAGS.base_staging];
  process.env[LIVE_FLAGS.base] = "true";
  await assert.rejects(f.run(), /requires ENABLE_STAGING/);
  f.authorise();
  f.state.chainId = 1;
  await assert.rejects(f.run(), /chainId/);
  f.state.chainId = 8453;
  f.state.deployer = "0x84e113087C97Cd80eA9D78983D4B8Ff61ECa1929";
  await assert.rejects(f.run(), /retired deployer/);
  f.state.deployer = addr(87);
  await assert.rejects(f.run(), /deployer mismatch/);
  assert.deepEqual(f.state.deploys, []);
});

for (const network of ["base", "base_staging"]) {
  test(network + " deploys exact constructors and transfers only deployer-owned governance", async (t) => {
    const f = fixture(t, network), p = f.pins;
    f.authorise();
    assert.equal(await f.skip(), false);
    await f.run();
    assert.deepEqual(f.state.deploys.map((d) => d.name), DPPV3_NAMES);
    assert.deepEqual(f.state.deploys.map((d) => d.args), [
      [[p.enclaveSigner], 1], [p.governance, p.nullifierRegistryV3, addr(1)],
      [p.orchestratorRegistry, p.nullifierRegistryV3, p.multiAttestationVerifier, addr(1)],
      [p.governance, p.stakeVaultV2, addr(2), addr(3), p.disputeNullifierRegistry, p.orchestratorRegistry],
    ]);
    assert.deepEqual(f.state.sent, [...copies, ...handovers(network, p.governance)]);
    assert.deepEqual(f.at(addr(3)).getPaymentMethods, upv5Methods);
    await f.run();
    assert.equal(f.state.deploys.length, 4);
    assert.deepEqual(f.state.sent, [...copies, ...handovers(network, p.governance)]);
  });
}

test("predecessor failures are listed and send nothing", async (t) => {
  const f = fixture(t);
  f.authorise();
  f.at(f.pins.orchestratorV4).paused = true;
  f.at(f.pins.disputeNullifierRegistry).getWriters.reverse();
  f.at(f.pins.nullifierRegistryV3).getWriters.push(addr(80));
  await assert.rejects(f.run(), /FAIL OrchestratorV4 unpaused[\s\S]*FAIL DisputeNullifierRegistry writers\b[\s\S]*FAIL NullifierRegistryV3 writers/);
  assert.deepEqual(f.state.deploys, []);
  assert.deepEqual(f.state.sent, []);
});

test("partial tagged run resumes and rejects mismatched constructor records before another deployment", async (t) => {
  const f = fixture(t, "base");
  f.authorise();
  f.state.stopAt = "PaymentVerifier";
  await assert.rejects(f.run(), /interrupted/);
  const name = "DisputeVerifierV2ForDppV3", record = f.deployed.get(name);
  delete process.env.DEPLOY_ACTIVE_TAG;
  delete process.env[LIVE_FLAGS.base];
  await assert.rejects(f.skip(), /resume lane 50/);
  f.authorise();
  f.state.stopAt = "";
  f.save(name, { ...record, args: [f.pins.governance, f.pins.nullifierRegistryV3, addr(91)] });
  await assert.rejects(f.run(), /record args mismatch/);
  assert.equal(f.state.deploys.length, 2);
  f.save(name, record);
  await f.run();
  assert.deepEqual(f.state.deploys.map((d) => d.name), DPPV3_NAMES);
  assert.deepEqual(f.state.sent, [...copies, ...handovers("base", f.pins.governance)]);
});

test("PaymentVerifier gets exactly UPV5's methods before its handover and a partial copy resumes", async (t) => {
  const f = fixture(t, "base");
  f.authorise();
  f.at(f.pins.unifiedPaymentVerifierV5).getPaymentMethods = [];
  await assert.rejects(f.run(), /FAIL UnifiedPaymentVerifierV5 payment methods/);
  assert.deepEqual(f.state.deploys, []);
  f.at(f.pins.unifiedPaymentVerifierV5).getPaymentMethods = [...upv5Methods];
  f.state.stopAt = "DisputeProtectionPolicyV3";
  await assert.rejects(f.run(), /interrupted/);
  f.state.stopAt = "";
  const verifier = f.at(addr(3));
  verifier.getPaymentMethods = [upv5Methods[1], utils.id("cashapp")];
  await assert.rejects(f.run(), /PaymentVerifier has a payment method UnifiedPaymentVerifierV5 lacks/);
  verifier.getPaymentMethods = [upv5Methods[1]];
  verifier.owner = addr(87);
  await assert.rejects(f.run(), /PaymentVerifier owner mismatch/);
  verifier.owner = f.pins.deployer;
  assert.deepEqual(f.state.sent, []);
  assert.deepEqual(f.deployed.get("PaymentVerifier").linkedData, { paymentMethods: upv5Methods });
  await f.run();
  assert.deepEqual(f.state.sent, [[addr(3), "addPaymentMethod", upv5Methods[0]], [addr(3), "addPaymentMethod", upv5Methods[2]],
    ...handovers("base", f.pins.governance)]);
  assert.deepEqual(verifier.getPaymentMethods, [upv5Methods[1], upv5Methods[0], upv5Methods[2]]);
});

test("exact method equality is checked only before the handover; later drift warns or fails the lane's own verify", async (t) => {
  const upv5 = (f) => f.at(f.pins.unifiedPaymentVerifierV5);
  const midRun = fixture(t, "base");
  midRun.authorise();
  let reads = 0;
  upv5(midRun).getPaymentMethods = () => reads++ === 0 ? [...upv5Methods] : [...upv5Methods, utils.id("cashapp")];
  await assert.rejects(midRun.run(), /must equal UnifiedPaymentVerifierV5's before the handover; rerun the lane/);
  assert.deepEqual(midRun.state.sent, copies);
  reads = 0;
  upv5(midRun).getPaymentMethods = () => [...upv5Methods, utils.id("cashapp")];
  await midRun.run();
  assert.deepEqual(midRun.state.sent, [...copies, [addr(3), "addPaymentMethod", utils.id("cashapp")], ...handovers("base", midRun.pins.governance)]);

  const dropped = fixture(t, "base");
  dropped.authorise();
  dropped.state.stopAt = "DisputeProtectionPolicyV3";
  await assert.rejects(dropped.run(), /interrupted/);
  dropped.state.stopAt = "";
  upv5(dropped).getPaymentMethods = upv5Methods.slice(1);
  await assert.rejects(dropped.run(), /PaymentVerifier lacks a payment method lane 50 recorded/);
  assert.deepEqual(dropped.state.sent, upv5Methods.slice(1).map((method) => [addr(3), "addPaymentMethod", method]));

  const after = fixture(t, "base");
  after.authorise();
  await after.run();
  const sent = after.state.sent.length;
  upv5(after).getPaymentMethods = [...upv5Methods, utils.id("cashapp")];
  await after.run();
  assert.equal(after.state.sent.length, sent, "governance owns PaymentVerifier: the lane adds nothing");
  after.at(addr(3)).getPaymentMethods = upv5Methods.slice(1);
  await assert.rejects(after.run(), /FAIL PaymentVerifier recorded payment methods/);
  assert.equal(after.state.sent.length, sent);
});

test("untagged verification tolerates rotated verifiers and witnesses and checks immutable bindings without accounts", async (t) => {
  const f = fixture(t);
  f.authorise(); await f.run();
  delete process.env.DEPLOY_ACTIVE_TAG;
  delete process.env[LIVE_FLAGS.base_staging];
  const accounts = f.state.accounts;
  f.at(addr(4)).paymentVerifier = addr(44);
  f.at(addr(2)).attestationVerifier = addr(55);
  Object.assign(f.at(addr(3)), { attestationVerifier: addr(56), heldAttestationVerifier: addr(57), getPaymentMethods: [] });
  f.at(addr(1)).witnesses = [addr(66)];
  assert.equal(await f.skip(), true);
  f.at(addr(4)).stakeVault = addr(33);
  await assert.rejects(f.skip(), /stakeVault mismatch/);
  f.at(addr(4)).stakeVault = f.pins.stakeVaultV2;
  for (const field of ["orchestratorRegistry", "nullifierRegistry"]) {
    const value = f.at(addr(3))[field];
    f.at(addr(3))[field] = addr(33);
    await assert.rejects(f.skip(), new RegExp("PaymentVerifier " + field + " mismatch"));
    f.at(addr(3))[field] = value;
  }
  f.at(addr(3)).owner = addr(87);
  await assert.rejects(f.skip(), /owner mismatch/);
  f.at(addr(3)).owner = f.pins.governance;
  f.at(addr(3)).code = "0x00";
  await assert.rejects(f.skip(), /on-chain code does not match/);
  assert.equal(f.state.accounts, accounts);
  assert.equal(f.state.deploys.length, 4);
});

test("CLI plans before deployment, verifies code before getters, and refuses unsafe artifacts", async (t) => {
  const f = fixture(t);
  const lines = [];
  t.mock.method(console, "log", (line) => lines.push(line));
  await f.cli("plan");
  const vault = f.at(f.pins.stakeVaultV2);
  for (const [index, controller] of f.controllers.entries()) {
    f.logs.push({ address: f.pins.stakeVaultV2, blockNumber: f.pins.stakeVaultV2DeploymentBlock + index,
      logIndex: index, ...vault.iface.encodeEventLog("ControllerUpdated", [controller, true]) });
  }
  await f.cli("plan", "--from-deployment");
  f.logs.shift();
  await assert.rejects(f.cli("plan", "--from-deployment"), /FAIL StakeVaultV2 controllers/);
  assert.ok(lines.some((line) => line.includes("DisputeProtectionPolicyV3 = DisputeProtectionPolicyV3(") && line.includes('"DisputeVerifierV2ForDppV3"')));
  assert.ok(lines.some((line) => line.includes('"kind":"EOA"')));
  await assert.rejects(f.cli("verify", "--phase", "untouched"), /records missing/);
  f.authorise(); await f.run();
  await f.cli("plan");
  assert.ok(lines.some((line) => line.includes("phase=untouched")));
  await f.cli("verify", "--phase", "untouched");
  await assert.rejects(f.cli("verify", "--phase", "mounted"), /settlementPolicy/);
  const out = resolve(f.dir, "out");
  await assert.rejects(f.cli("build", "mount", "--out", out), /controllers/);
  assert.equal(existsSync(out), false);
  assert.deepEqual(f.state.simulations, []);
  f.at(f.pins.disputeNullifierRegistry).getWriters.push(addr(4));
  await assert.rejects(f.cli("plan"), /unrecognised/);
  f.at(f.pins.disputeNullifierRegistry).getWriters.pop();
  f.at(f.pins.nullifierRegistryV3).getWriters.push(addr(3));
  await assert.rejects(f.cli("plan"), /unrecognised/);
  f.at(f.pins.nullifierRegistryV3).getWriters.pop();
  f.at(addr(2)).code = "0xff";
  f.state.badGetter = addr(2);
  await assert.rejects(f.cli("verify", "--phase", "untouched"), /FAIL DisputeVerifierV2ForDppV3 runtime bytecode/);
  await assert.rejects(f.cli("build", "authorise", "--out", out), /runtime bytecode/);
  assert.equal(existsSync(out), false);
});

for (const safe of [false, true]) {
  test("CLI simulates and verifies " + (safe ? "Safe" : "EOA") + " files using the on-chain governance kind", async (t) => {
    const f = fixture(t);
    f.state.getSafeCode = safe;
    t.mock.method(console, "log", () => {});
    f.authorise(); await f.run();
    const out = resolve(f.dir, "out");
    const filename = (batch) => resolve(out, "base_staging_dppv3_" + batch + (safe ? ".json" : ".calls.json"));
    const build = (batch) => f.cli("build", batch, "--out", out, "--created-at", "100");
    const check = (batch) => f.cli("check", batch, "--out", out);
    f.state.simulationReverts = true;
    await assert.rejects(build("authorise"), /simulation reverted/);
    assert.equal(existsSync(out), false);
    f.state.simulationReverts = false;
    await build("authorise");
    const original = readFileSync(filename("authorise"), "utf8");
    const file = JSON.parse(original), calls = file.transactions ?? file.calls;
    assert.deepEqual(calls.map((call) => call.to), [f.pins.stakeVaultV2, f.pins.disputeNullifierRegistry, f.pins.nullifierRegistryV3]);
    if (safe) {
      assert.equal(file.meta.createdFromSafeAddress, f.pins.governance);
      assert.equal(file.createdAt, 100);
      assert.equal(f.state.simulations.length, 1);
      assert.equal(f.state.simulations[0][0].to, f.pins.governance);
      assert.deepEqual(f.state.simulations[0][2], { [f.pins.governance]: { code: "0x6000" } });
      await f.cli("hash", "authorise", "88");
    } else {
      assert.equal(file.from, f.pins.governance);
      assert.deepEqual(f.state.simulations.map(([call]) => [call.from, call.to, call.data]),
        calls.map((call) => [f.pins.governance, call.to, call.data]));
      await assert.rejects(f.cli("hash", "authorise", "88"), /Safe governance/);
    }
    await check("authorise");
    writeFileSync(filename("authorise"), original.trimEnd());
    await assert.rejects(check("authorise"), /bytes differ/);
    writeFileSync(filename("authorise"), original);
    writeFileSync(filename("authorise").replace(/\.json$/, ".sha256.json"), "{}");
    await assert.rejects(check("authorise"), /bytes differ/);
    const vault = f.at(f.pins.stakeVaultV2);
    f.controllers.push(addr(4));
    f.logs.push({ address: f.pins.stakeVaultV2, blockNumber: f.state.block, logIndex: 0,
      ...vault.iface.encodeEventLog("ControllerUpdated", [addr(4), true]) });
    f.at(f.pins.disputeNullifierRegistry).getWriters.push(addr(4));
    await assert.rejects(build("mount"), /FAIL NullifierRegistryV3 writers/);
    f.at(f.pins.nullifierRegistryV3).getWriters.push(addr(3));
    await build("mount");
    const mountFile = JSON.parse(readFileSync(filename("mount"), "utf8"));
    const [mount] = mountFile.transactions ?? mountFile.calls;
    assert.deepEqual(f.state.simulations.at(-1), [{ from: f.pins.governance, to: f.pins.orchestratorV4, data: mount.data },
      utils.hexValue(f.state.block)]);
    const policy = f.at(addr(4));
    const hash = utils.id("still open");
    f.logs.push({ address: addr(4), blockNumber: f.state.block, logIndex: 1,
      ...policy.iface.encodeEventLog("ProtectionOpened", [hash, f.pins.deployer]) });
    policy.getProtection[0] = f.pins.deployer;
    await assert.rejects(build("deauthorise"), /open V3 protections/);
    assert.equal(existsSync(filename("deauthorise")), false);
    policy.getProtection[0] = ZERO;
    await build("deauthorise");
    await check("deauthorise");
  });
}

test("rollback batches build despite method and attestation-pin drift; forward batches and verify still fail on it", async (t) => {
  const f = fixture(t);
  const lines = [];
  t.mock.method(console, "log", (line) => lines.push(String(line)));
  f.authorise(); await f.run();
  const out = resolve(f.dir, "out");
  const vault = f.at(f.pins.stakeVaultV2);
  f.controllers.push(addr(4));
  f.logs.push({ address: f.pins.stakeVaultV2, blockNumber: f.state.block, logIndex: 0,
    ...vault.iface.encodeEventLog("ControllerUpdated", [addr(4), true]) });
  f.at(f.pins.disputeNullifierRegistry).getWriters.push(addr(4));
  f.at(f.pins.nullifierRegistryV3).getWriters.push(addr(3));
  await f.cli("verify", "--phase", "authorised");
  const verifier = f.at(addr(3)), held = [...verifier.getPaymentMethods];
  verifier.getPaymentMethods = held.slice(1);
  await assert.rejects(f.cli("verify", "--phase", "authorised"), /FAIL PaymentVerifier recorded payment methods: lacks recorded/);
  await assert.rejects(f.cli("build", "mount", "--out", out), /FAIL PaymentVerifier recorded payment methods/);
  for (const [batch, policy] of [["deauthorise", f.pins.disputeProtectionPolicyV2], ["unmount", addr(4)]]) {
    f.at(f.pins.orchestratorV4).settlementPolicy = policy;
    lines.length = 0;
    await f.cli("build", batch, "--out", out);
    await f.cli("check", batch, "--out", out);
    assert.match(lines.join("\n"), /^WARN PaymentVerifier recorded payment methods: lacks recorded/m, batch);
    assert.doesNotMatch(lines.join("\n"), /^FAIL /m, batch);
  }
  verifier.getPaymentMethods = held;
  const upv5 = f.at(f.pins.unifiedPaymentVerifierV5);
  upv5.attestationVerifier = addr(97);
  verifier.attestationVerifier = addr(97);
  for (const [batch, policy] of [["deauthorise", f.pins.disputeProtectionPolicyV2], ["unmount", addr(4)]]) {
    f.at(f.pins.orchestratorV4).settlementPolicy = policy;
    lines.length = 0;
    await f.cli("build", batch, "--out", out);
    assert.match(lines.join("\n"), /^WARN UnifiedPaymentVerifierV5 attestationVerifier:[\s\S]*^WARN PaymentVerifier attestationVerifier:/m, batch);
  }
  f.at(f.pins.orchestratorV4).settlementPolicy = f.pins.disputeProtectionPolicyV2;
  await assert.rejects(f.cli("build", "mount", "--out", out), /FAIL UnifiedPaymentVerifierV5 attestationVerifier[\s\S]*FAIL PaymentVerifier attestationVerifier/);
  await assert.rejects(f.cli("verify", "--phase", "authorised"), /FAIL UnifiedPaymentVerifierV5 attestationVerifier/);
  upv5.attestationVerifier = f.pins.multiAttestationVerifier;
  verifier.attestationVerifier = f.pins.multiAttestationVerifier;
  upv5.getPaymentMethods.push(utils.id("cashapp"));
  lines.length = 0;
  await f.cli("verify", "--phase", "authorised");
  await f.cli("build", "mount", "--out", out);
  assert.equal(lines.join("\n").match(/^WARN PaymentVerifier has UPV5's payment methods: lacks UPV5's \[0x/gm).length, 2);
});
