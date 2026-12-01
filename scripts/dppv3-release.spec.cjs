require("ts-node/register/transpile-only");
const assert = require("node:assert/strict");
const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { resolve } = require("node:path");
const { test } = require("node:test");
const { constants, utils } = require("ethers");
const {
  DPPV3_BATCHES, DPPV3_NAMES, Dppv3Phase, assertPinnedRecords, buildDppv3Calls, dppv3ReleasePins, encodeDppv3Call,
  expectedDppv3Args, expectedDppv3Authorities, mapDppv3Names, readDppv3Records,
} = require("../deployments/dppv3Release.ts");
const { GovernanceKind, classifyDppv3Phase, evaluateDppv3Predecessors, evaluateDppv3Stack, loadDppv3Artifact,
  resolveGovernance, scanControllers } = require("../deployments/dppv3Verification.ts");
const { assertDppv3Batch, dppv3BatchFilename, renderDppv3Batch } = require("../deployments/dppv3Batch.ts");
const { assertNoOpenDppv3Protections, hashDppv3Batch, parseDppv3Cli } = require("./dppv3.ts");
const ROOT = resolve(__dirname, "..");
const ZERO = constants.AddressZero;
const addr = (i) => utils.getAddress(utils.hexZeroPad(utils.hexlify(i), 20));
const addresses = mapDppv3Names((name) => addr(DPPV3_NAMES.indexOf(name) + 1));
const v3 = addresses.DisputeProtectionPolicyV3, paymentVerifier = addresses.PaymentVerifier;
const pins = dppv3ReleasePins("base_staging");
const block = pins.controllerCheckpointBlock + 10;
const artifacts = mapDppv3Names((name) => loadDppv3Artifact(ROOT, name));
const upv5Methods = ["venmo", "paypal"].map(utils.id);
const records = mapDppv3Names((name) => ({ address: addresses[name], args: expectedDppv3Args(name, pins, addresses),
  transactionHash: utils.id(name), receipt: { blockNumber: block - 1 },
  ...(name === "PaymentVerifier" ? { linkedData: { paymentMethods: [...upv5Methods] } } : {}) }));

test("lane 50 pins match both networks' records and exact release inputs", () => {
  const deployer = "0x41123d6419C7b8e44157f6F3b0088442116641eC";
  for (const [network, expected] of Object.entries({
    base: ["0x0bC26FF515411396DD588Abd6Ef6846E04470227","0x74c55679268FAfB493864915aD16A320AB8c40Ba",
      "0x4aDE08EC1098D0d8856dd7bbBBc7789794089A97",53251251,"0xB49Fa38C6Bb3C8C51ddb13711BB213cDD9DB1799",
      "0x5CB92c837910F3a449303d051cAE1bdbde0CF6A8","0x082a0BfbA45767E9ceae9477ac93220320391A4c",
      "0xeBF99d9acD577B548faac0324238ED787c87579B","0xA845615b5203F7a21321DdF5e3a1ca024D93a443",
      "0xBe9fED15ED7A4B915C03EFcEcb9662739C3382A9","0x9Fe920b24e50e6a6362BA71a1BeB502A99c402d5",
      ["0xbF4B769dB70DBEc89b6b2c44988304a7aD2de4Fc"],[],"0xE078D93bFdd87A8c5C5cCA5905DCbA0Dd7A1F0BD"],
    base_staging: [deployer,"0xd03674d06FB9d66C7F1dc9c8D45ADd314B604F2c","0xe6314251979b6185c6a1A265de82460EB180821c",
      53196135,"0x0d5a9162161d195577A3a3458524574bb462ccDc","0xa78bFd7582c9E6a03E42f91d72924B0d5A8D313b",
      "0x301f236d276343BdBf82605Dd48a9298472aADdA","0x4f29Ca5c9c4DBB35381cc39eAb620453eFBCF4AF",
      "0xE0B05a9655AF0f31E32904267baa50FbC7f217ea","0xfA6384EB6176cfEC049540526A3d2126C3666d8A",
      "0x9855a39aC5975069632e91160d8712CBfF19e864",["0x484fA07F085eb66bb7C2b649Ea9d5894b2B6681c",
        "0x1a9C442E3Ae99fB08313242fCdA601431027B39C","0x9dfB75e0ef06Bf757176c5bE3C9537c6ccdB5215"],
      ["0x3CC27551f5722b88CbB8f84a17b05b751039F3c3"],"0x66649F896521b0fb487fE2077b4FBDA283d7f19a"],
  })) {
    assertPinnedRecords(resolve(ROOT, "deployments"), network);
    const { chainId, pinnedBlock, controllerCheckpointBlock, deployer: sender, stakeToken, attestationThreshold, ...p } = dppv3ReleasePins(network);
    assert.deepEqual([chainId,pinnedBlock,controllerCheckpointBlock,sender,stakeToken,attestationThreshold],
      [8453,64431078,64431078,deployer,"0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",1]);
    assert.deepEqual([p.governance,p.orchestratorV4,p.stakeVaultV2,p.stakeVaultV2DeploymentBlock,p.disputeProtectionPolicyV2,
      p.disputeVerifierV2,p.nullifierRegistryV3,p.unifiedPaymentVerifierV5,p.disputeNullifierRegistry,p.orchestratorRegistry,
      p.multiAttestationVerifier,p.retainedDisputeWriters,p.retainedControllers,p.enclaveSigner], expected);
  }
});

function predecessors(phase = Dppv3Phase.Authorised) {
  return { block, o4Owner: pins.governance, paused: false, registered: true, vaultOwner: pins.governance, vaultPendingOwner: ZERO,
    stakeToken: pins.stakeToken, v2Owner: pins.governance, v2PendingOwner: ZERO, v2Vault: pins.stakeVaultV2,
    v2DisputeRegistry: pins.disputeNullifierRegistry, v2OrchestratorRegistry: pins.orchestratorRegistry,
    v2DisputeVerifier: pins.disputeVerifierV2, v2VerifierOwner: pins.governance, disputeRegistryOwner: pins.governance,
    upv5NullifierRegistry: pins.nullifierRegistryV3, upv5AttestationVerifier: pins.multiAttestationVerifier, upv5Methods: [...upv5Methods],
    liveWitnesses: [pins.enclaveSigner], ...expectedDppv3Authorities(phase, pins, addresses) };
}

test("exact phases, including retained staging controllers and historical writer order", () => {
  for (const phase of Object.values(Dppv3Phase)) {
    const s = predecessors(phase);
    s.controllers.reverse();
    assert.equal(classifyDppv3Phase(s, pins, addresses), phase);
    assert.deepEqual(s.paymentWriters, [pins.unifiedPaymentVerifierV5, ...(phase === "untouched" ? [] : [paymentVerifier])]);
    assert.deepEqual(s.disputeWriters, [...pins.retainedDisputeWriters, pins.disputeProtectionPolicyV2, ...(phase === "untouched" ? [] : [v3])]);
    assert.equal(s.settlementPolicy, phase === "mounted" ? v3 : pins.disputeProtectionPolicyV2);
    assert.deepEqual(new Set(s.controllers), new Set([pins.disputeProtectionPolicyV2, ...pins.retainedControllers, ...(phase === "untouched" ? [] : [v3])]));
  }
  assert.equal(classifyDppv3Phase(predecessors("untouched"), pins, null), "untouched");
  assert.throws(() => expectedDppv3Authorities("mounted", pins, null));
  assert.throws(() => expectedDppv3Authorities("partial", pins, addresses));
  for (const invalid of [ZERO, pins.disputeProtectionPolicyV2, pins.stakeToken, pins.retainedDisputeWriters[0], pins.unifiedPaymentVerifierV5]) {
    for (const name of ["DisputeProtectionPolicyV3", "PaymentVerifier"]) {
      assert.throws(() => buildDppv3Calls("mount", pins, { ...addresses, [name]: invalid }));
      assert.throws(() => expectedDppv3Authorities("authorised", pins, { ...addresses, [name]: invalid }));
    }
  }
  assert.throws(() => buildDppv3Calls("authorise", pins, { ...addresses, PaymentVerifier: v3 }), /Duplicate/);
  for (const phase of ["authorised", "mounted"]) {
    for (const change of [(s) => s.controllers.pop(), (s) => s.controllers.shift(), (s) => s.controllers.push(addr(80)),
      (s) => s.disputeWriters.pop(), (s) => s.disputeWriters.reverse(), (s) => s.disputeWriters.push(addr(80)),
      (s) => s.paymentWriters.pop(), (s) => s.paymentWriters.reverse(), (s) => s.paymentWriters.push(addr(80)),
      (s) => { s.paymentWriters = [paymentVerifier]; }, (s) => { s.settlementPolicy = addr(80); }]) {
      const s = predecessors(phase); change(s);
      assert.equal(classifyDppv3Phase(s, pins, addresses), null);
    }
  }
  const extra = predecessors("untouched");
  extra.paymentWriters.push(paymentVerifier);
  assert.equal(classifyDppv3Phase(extra, pins, null), null);
});

function expectFailures(checks, names) {
  assert.deepEqual(checks.filter((result) => !result.ok).map((result) => result.name), names);
}

test("every predecessor invariant fails independently", () => {
  const run = (s) => evaluateDppv3Predecessors(s, pins, "authorised", addresses);
  const fields = {
    o4Owner: "OrchestratorV4 owner", vaultOwner: "StakeVaultV2 owner", v2Owner: "DisputeProtectionPolicyV2 owner",
    v2VerifierOwner: "DisputeVerifierV2 owner", disputeRegistryOwner: "DisputeNullifierRegistry owner",
    vaultPendingOwner: "StakeVaultV2 pendingOwner", v2PendingOwner: "DisputeProtectionPolicyV2 pendingOwner",
    registered: "OrchestratorV4 registered", paused: "OrchestratorV4 unpaused", v2Vault: "DisputeProtectionPolicyV2 stakeVault",
    v2DisputeRegistry: "DisputeProtectionPolicyV2 disputeNullifierRegistry", v2OrchestratorRegistry: "DisputeProtectionPolicyV2 orchestratorRegistry",
    v2DisputeVerifier: "DisputeProtectionPolicyV2 disputeVerifier", stakeToken: "StakeVaultV2 stakeToken",
    upv5NullifierRegistry: "UnifiedPaymentVerifierV5 nullifierRegistry",
    upv5AttestationVerifier: "UnifiedPaymentVerifierV5 attestationVerifier", upv5Methods: "UnifiedPaymentVerifierV5 payment methods",
    liveWitnesses: "Live enclave witness", controllers: "StakeVaultV2 controllers", disputeWriters: "DisputeNullifierRegistry writers",
    paymentWriters: "NullifierRegistryV3 writers",
    settlementPolicy: "OrchestratorV4 settlementPolicy",
  };
  expectFailures(run(predecessors()), []);
  assert.deepEqual(run(predecessors()).map((c) => c.name), Object.values(fields));
  for (const [field, name] of Object.entries(fields)) {
    const s = predecessors(), value = s[field];
    s[field] = field === "upv5Methods" ? [] : Array.isArray(value) ? [addr(99)] : typeof value === "boolean" ? !value : addr(99);
    expectFailures(run(s), [name]);
  }
});

function stack() {
  const evidence = mapDppv3Names((name) => ({ code: artifacts[name].deployedBytecode,
    transaction: { from: pins.deployer, to: null, data: utils.hexConcat([artifacts[name].bytecode,
      new utils.Interface(artifacts[name].abi).encodeDeploy(records[name].args)]) },
    receipt: { transactionHash: records[name].transactionHash, blockNumber: block - 1, status: 1, contractAddress: addresses[name] } }));
  return { ...predecessors(), evidence, bindings: { owners: mapDppv3Names(() => pins.governance),
    pendingOwners: { DisputeVerifierV2ForDppV3: ZERO, DisputeProtectionPolicyV3: ZERO },
    policy: { stakeVault: pins.stakeVaultV2, disputeNullifierRegistry: pins.disputeNullifierRegistry,
      orchestratorRegistry: pins.orchestratorRegistry, disputeVerifier: addresses.DisputeVerifierV2ForDppV3, paymentVerifier: addresses.PaymentVerifier },
    dispute: { nullifierRegistry: pins.nullifierRegistryV3, attestationVerifier: addresses.EnclaveAttestationVerifier,
      domain: { name: "ZKP2P DisputeVerifier", version: "1", chainId: 8453, verifyingContract: addresses.DisputeVerifierV2ForDppV3 } },
    payment: { nullifierRegistry: pins.nullifierRegistryV3, orchestratorRegistry: pins.orchestratorRegistry,
      attestationVerifier: pins.multiAttestationVerifier, heldAttestationVerifier: addresses.EnclaveAttestationVerifier, methods: [...upv5Methods],
      domainSeparator: utils._TypedDataEncoder.hashDomain({ name: "UnifiedPaymentVerifier", version: "1", chainId: 8453,
        verifyingContract: addresses.PaymentVerifier }) },
    witnesses: [pins.enclaveSigner], threshold: 1 } };
}

test("every stack check rejects a single corrupted observation", () => {
  const good = stack();
  const tested = new Set();
  const run = (s, r) => evaluateDppv3Stack(s, pins, r, artifacts);
  const flip = (labels, mutate) => {
    const s = structuredClone(good), r = structuredClone(records);
    mutate(s, r);
    expectFailures(run(s, r), [labels].flat());
    for (const label of [labels].flat()) tested.add(label);
  };
  expectFailures(run(good, records), []);
  for (const name of DPPV3_NAMES) {
    for (const [suffix, field, key, value] of [
      ["creation sender", "transaction", "from", addr(99)], ["creation target", "transaction", "to", addr(99)],
      ["creation input", "transaction", "data", "0x"], ["receipt status", "receipt", "status", 0],
      ["receipt address", "receipt", "contractAddress", addr(99)], ["receipt block", "receipt", "blockNumber", block + 1],
      ["receipt hash", "receipt", "transactionHash", constants.HashZero],
    ]) flip(name + " " + suffix, (s) => { s.evidence[name][field][key] = value; });
    flip(name + " runtime bytecode", (s) => { s.evidence[name].code = "0xff" + s.evidence[name].code.slice(4); });
    flip(name + " record args", (_, r) => { r[name].args[0] = addr(99); });
    flip(name + " owner", (s) => { s.bindings.owners[name] = addr(99); });
    if (name in good.bindings.pendingOwners) flip(name + " pendingOwner", (s) => { s.bindings.pendingOwners[name] = addr(99); });
  }
  for (const field of Object.keys(good.bindings.policy)) flip("V3 " + field, (s) => { s.bindings.policy[field] = addr(99); });
  for (const field of ["nullifierRegistry", "attestationVerifier"]) {
    flip("DisputeVerifierV2ForDppV3 " + field, (s) => { s.bindings.dispute[field] = addr(99); });
  }
  for (const [field, value] of Object.entries({ name: "wrong", version: "2", chainId: 1, verifyingContract: addr(99) })) {
    flip("DisputeVerifierV2ForDppV3 EIP-712 domain", (s) => { s.bindings.dispute.domain[field] = value; });
  }
  for (const field of ["nullifierRegistry", "orchestratorRegistry", "attestationVerifier", "heldAttestationVerifier"]) {
    flip("PaymentVerifier " + field, (s) => { s.bindings.payment[field] = addr(99); });
  }
  const distinct = "PaymentVerifier distinct attestation verifiers";
  flip(["PaymentVerifier attestationVerifier", distinct], (s) => { s.bindings.payment.attestationVerifier = addresses.EnclaveAttestationVerifier; });
  flip(["PaymentVerifier heldAttestationVerifier", distinct], (s) => { s.bindings.payment.heldAttestationVerifier = pins.multiAttestationVerifier; });
  const recordedMethods = "PaymentVerifier recorded payment methods", upv5MethodsHeld = "PaymentVerifier has UPV5's payment methods";
  flip([recordedMethods, upv5MethodsHeld], (s) => s.bindings.payment.methods.pop());
  flip([recordedMethods, upv5MethodsHeld], (s) => { s.bindings.payment.methods = []; });
  flip(recordedMethods, (_, r) => r.PaymentVerifier.linkedData.paymentMethods.push(utils.id("cashapp")));
  flip(upv5MethodsHeld, (s) => s.upv5Methods.push(utils.id("cashapp")));
  flip("PaymentVerifier EIP-712 domain", (s) => { s.bindings.payment.domainSeparator = constants.HashZero; });
  for (const field of ["disputeVerifier", "paymentVerifier"]) {
    flip("Distinct live verifiers", (s) => { s.v2DisputeVerifier = s.bindings.policy[field]; });
  }
  flip(["V3 paymentVerifier", "Distinct live verifiers"], (s) => { s.bindings.policy.paymentVerifier = s.bindings.policy.disputeVerifier; });
  const reordered = structuredClone(good);
  reordered.bindings.payment.methods = [utils.id("cashapp"), ...upv5Methods.map((method) => method.toUpperCase().replace("0X", "0x")).reverse()];
  expectFailures(run(reordered, records), []);
  const severities = Object.fromEntries(run(good, records).map((c) => [c.name, c.severity]));
  assert.deepEqual(Object.entries(severities).filter(([, severity]) => severity !== "required"), [[upv5MethodsHeld, "warning"]]);
  for (const witnesses of [[addr(99)], [pins.enclaveSigner, addr(99)]]) {
    flip("EnclaveAttestationVerifier witnesses", (s) => { s.bindings.witnesses = witnesses; });
  }
  flip("EnclaveAttestationVerifier threshold", (s) => { s.bindings.threshold = 2; });
  assert.deepEqual(tested, new Set(run(good, records).map((c) => c.name)));
  const name = "DisputeProtectionPolicyV3";
  const { start } = Object.values(artifacts[name].immutableReferences).flat()[0];
  const code = good.evidence[name].code;
  good.evidence[name].code = code.slice(0, 2 + start * 2) + "ff" + code.slice(4 + start * 2);
  expectFailures(run(good, records), []);
});

test("batches encode exact transitions, targets, selectors and argument order", () => {
  const encode = (signature, args) => new utils.Interface(["function " + signature]).encodeFunctionData(signature, args);
  const controller = (enabled) => [pins.stakeVaultV2, encode("setController(address,bool)", [v3, enabled])];
  const writer = (fn) => [pins.disputeNullifierRegistry, encode(fn + "(address)", [v3])];
  const paymentWriter = (fn) => [pins.nullifierRegistryV3, encode(fn + "(address)", [paymentVerifier])];
  const select = (policy) => [pins.orchestratorV4, encode("setSettlementPolicy(address)", [policy])];
  for (const [batch, from, to, expected] of [["authorise","untouched","authorised",
    [controller(true), writer("addWritePermission"), paymentWriter("addWritePermission")]],
    ["mount","authorised","mounted",[select(v3)]], ["unmount","mounted","authorised",[select(pins.disputeProtectionPolicyV2)]],
    ["deauthorise","authorised","untouched",
    [paymentWriter("removeWritePermission"), writer("removeWritePermission"), controller(false)]]]) {
    assert.deepEqual(DPPV3_BATCHES[batch], { from, to, rollback: batch === "unmount" || batch === "deauthorise" });
    assert.deepEqual(buildDppv3Calls(batch, pins, addresses).map(encodeDppv3Call), expected.map(([to, data]) => ({ to, data, value: "0" })));
    const hash = hashDppv3Batch("base", batch, records, 17);
    assert.equal(hash.transaction.operation, expected.length === 1 ? 0 : 1);
    assert.equal(hash.transaction.nonce, 17);
    const { SAFE_TX_TYPES } = require("./proposeSafeBatchChunks.ts");
    for (const network of ["base", "base_staging"]) {
      const { transaction, safeTxHash } = hashDppv3Batch(network, batch, records, 17);
      assert.equal(safeTxHash, utils._TypedDataEncoder.hash({ chainId: 8453, verifyingContract: dppv3ReleasePins(network).governance },
        SAFE_TX_TYPES, transaction));
    }
    if (expected.length === 1) assert.equal(hash.transaction.to, dppv3ReleasePins("base").orchestratorV4);
  }
});

test("both governance files reject target, selector, value, trailing bytes, order, count and metadata tampering", () => {
  for (const kind of Object.values(GovernanceKind)) {
    for (const batch of Object.keys(DPPV3_BATCHES)) {
      const file = renderDppv3Batch("base_staging", batch, records, kind, 42);
      assert.equal(dppv3BatchFilename("base_staging", batch, kind), "base_staging_dppv3_" + batch + (kind === GovernanceKind.Safe ? ".json" : ".calls.json"));
      const rows = assertDppv3Batch(file, "base_staging", batch, records, kind);
      assert.deepEqual(rows.map((row) => row.function), buildDppv3Calls(batch, pins, addresses).map((c) => c.signature));
      for (const change of [(tx) => { tx[0].to = addr(91); }, (tx) => { tx[0].data += "00"; }, (tx) => { tx[0].value = "1"; },
        (tx) => { tx[0].data = "0xffffffff"; }, (tx) => { tx[0].data = tx[0].data.slice(0, 10) + "0".repeat(64); }, (tx) => tx.pop(),
        (tx) => { tx[0].extra = true; }, ...(rows.length > 1 ? [(tx) => tx.reverse()] : [])]) {
        const modified = structuredClone(file);
        change(modified.transactions ?? modified.calls);
        assert.throws(() => assertDppv3Batch(modified, "base_staging", batch, records, kind));
      }
    }
  }
});

test("controller history is replayed in log order in bounded concurrent ranges and checked against storage", async () => {
  const iface = new utils.Interface(["event ControllerUpdated(address indexed controller,bool authorized)", "function isController(address) view returns (bool)"]);
  const last = 450001, seed = addr(11), added = addr(12), removed = addr(13);
  const event = (address, enabled, blockNumber, logIndex) => ({ ...iface.encodeEventLog("ControllerUpdated", [address, enabled]), blockNumber, logIndex });
  const events = [event(removed, false, 3, 1), event(removed, true, 3, 0), event(added, true, 50001, 0)];
  let active = 0, max = 0, disagree = false;
  const ranges = [], reads = [];
  const provider = { _isProvider: true, getLogs: async (filter) => {
    const { fromBlock, toBlock } = filter;
    assert.equal(filter.address, pins.stakeVaultV2);
    assert.deepEqual(filter.topics, [iface.getEventTopic("ControllerUpdated")]);
    ranges.push([fromBlock, toBlock]);
    max = Math.max(max, ++active);
    await new Promise((done) => setImmediate(done));
    active--;
    return events.filter((e) => e.blockNumber >= fromBlock && e.blockNumber <= toBlock);
  }, call: async (tx, blockTag) => {
    assert.equal(blockTag, last);
    const [address] = iface.decodeFunctionData("isController", tx.data);
    reads.push(address);
    return iface.encodeFunctionResult("isController", [address !== removed || disagree]);
  } };
  assert.deepEqual(new Set(await scanControllers(provider, pins.stakeVaultV2, [seed], 1, last)), new Set([seed, added]));
  assert.deepEqual(new Set(reads), new Set([seed, added, removed]));
  assert.equal(max, 4);
  let cursor = 1;
  for (const [from, to] of ranges) { assert.equal(from, cursor); assert.ok(to - from < 50000); cursor = to + 1; }
  assert.equal(cursor, last + 1);
  disagree = true;
  await assert.rejects(scanControllers(provider, pins.stakeVaultV2, [seed], 1, last), /disagrees/);
  await assert.rejects(scanControllers(provider, pins.stakeVaultV2, [seed], last + 2, last), /checkpoint/);
});

test("governance resolves EOA or Safe at the chosen block and rejects unknown contracts", async () => {
  const iface = new utils.Interface(["function getOwners() view returns (address[])", "function nonce() view returns (uint256)",
    "function getThreshold() view returns (uint256)"]);
  let code = "0x", threshold = 1;
  const provider = { _isProvider: true, getCode: async (owner, at) => { assert.equal(at, block); assert.equal(owner, pins.governance); return code; },
    call: async (tx, at) => {
      assert.equal(at, block);
      const { name } = iface.parseTransaction(tx);
      return iface.encodeFunctionResult(name, [{ nonce: 12, getOwners: [addr(10)], getThreshold: threshold }[name]]);
    } };
  assert.deepEqual(await resolveGovernance(provider, pins.governance, block), { kind: GovernanceKind.Eoa });
  code = "0x60";
  assert.deepEqual(await resolveGovernance(provider, pins.governance, block), { kind: GovernanceKind.Safe, owners: [addr(10)], threshold: 1, nonce: 12 });
  threshold = 2;
  await assert.rejects(resolveGovernance(provider, pins.governance, block), /supported Safe/);
  provider.call = async () => "0x";
  await assert.rejects(resolveGovernance(provider, pins.governance, block), /supported Safe/);
});

test("deauthorise reads every previously opened intent at the snapshot block, including a partially disputed protection", async () => {
  const iface = new utils.Interface(artifacts.DisputeProtectionPolicyV3.abi);
  const hashes = ["closed", "open"].map(utils.id);
  let depositor = pins.deployer;
  const reads = [];
  const provider = { _isProvider: true,
    getTransactionReceipt: async (txHash) => {
      assert.equal(txHash, records.DisputeProtectionPolicyV3.transactionHash);
      return { status: 1, blockNumber: block - 1, contractAddress: v3 };
    }, getLogs: async (filter) => {
    assert.deepEqual(filter, { address: v3, topics: [iface.getEventTopic("ProtectionOpened")], fromBlock: block - 1, toBlock: block });
    return [...hashes, hashes[0]].map((hash, logIndex) => ({ ...iface.encodeEventLog("ProtectionOpened", [hash, pins.deployer]), blockNumber: block, logIndex }));
  }, call: async (tx, at) => {
    assert.equal(at, block);
    const [hash] = iface.decodeFunctionData("getProtection", tx.data);
    reads.push(hash);
    return iface.encodeFunctionResult("getProtection", [[hash === hashes[1] ? depositor : ZERO, false, constants.HashZero, 0, 50, true, constants.HashZero]]);
  } };
  await assert.rejects(assertNoOpenDppv3Protections(provider, records, block), /open V3 protections/);
  assert.deepEqual(reads, hashes);
  const late = structuredClone(records);
  late.DisputeProtectionPolicyV3.receipt.blockNumber = block;
  await assert.rejects(assertNoOpenDppv3Protections(provider, late, block), /deployment receipt mismatch/);
  depositor = ZERO;
  await assertNoOpenDppv3Protections(provider, records, block);
});

test("record sets are complete, distinct, and carry creation evidence", (t) => {
  const dir = mkdtempSync(resolve(tmpdir(), "dppv3-records-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(resolve(dir, "base_staging"));
  const write = (name, record) => writeFileSync(resolve(dir, "base_staging", name + ".json"), JSON.stringify(record));
  const read = () => readDppv3Records(dir, "base_staging");
  assert.equal(read(), null);
  write(DPPV3_NAMES[0], records[DPPV3_NAMES[0]]);
  assert.throws(read, /resume lane 50/);
  for (const name of DPPV3_NAMES) write(name, records[name]);
  assert.deepEqual(read(), records);
  const name = DPPV3_NAMES[0];
  for (const diff of [{ address: ZERO }, { address: v3 }, { address: pins.disputeVerifierV2 }, { args: null },
    { transactionHash: "0x1234" }, { receipt: null }, { receipt: { blockNumber: -1 } }]) {
    write(name, { ...records[name], ...diff });
    assert.throws(read);
  }
  write(name, records[name]);
  for (const linkedData of [undefined, {}, { paymentMethods: [] }, { paymentMethods: ["0x1234"] },
    { paymentMethods: [upv5Methods[0], upv5Methods[0].toUpperCase().replace("0X", "0x")] }]) {
    write("PaymentVerifier", { ...records.PaymentVerifier, linkedData });
    assert.throws(read, /PaymentVerifier: missing recorded payment methods/);
  }
  assert.throws(() => loadDppv3Artifact(dir, name), /run yarn compile/);
});

test("warnings print as WARN and never block; rollbacks relax only method and attestation-pin drift", () => {
  const { Dppv3MethodCheck, Dppv3Severity, dppv3Warnings, formatDppv3Checks, relaxForRollback, requireDppv3Checks } =
    require("../deployments/dppv3Verification.ts");
  const s = stack();
  s.bindings.payment.methods.pop();
  s.upv5Methods.push(utils.id("cashapp"));
  const checks = evaluateDppv3Stack(s, pins, records, artifacts);
  const failing = checks.filter((c) => !c.ok);
  assert.deepEqual(failing.map((c) => [c.name, c.severity]),
    [[Dppv3MethodCheck.Recorded, Dppv3Severity.Required], [Dppv3MethodCheck.Upv5, Dppv3Severity.Warning]]);
  assert.match(formatDppv3Checks(failing), /^FAIL PaymentVerifier recorded payment methods: lacks recorded \[0x/m);
  assert.match(formatDppv3Checks(failing), /^WARN PaymentVerifier has UPV5's payment methods: lacks UPV5's \[0x.*held proofs on those rails revert/m);
  assert.throws(() => requireDppv3Checks(checks), /FAIL PaymentVerifier recorded payment methods/);
  assert.doesNotThrow(() => requireDppv3Checks(checks.filter((c) => c.name !== Dppv3MethodCheck.Recorded)));
  const relaxed = relaxForRollback(checks);
  assert.doesNotThrow(() => requireDppv3Checks(relaxed));
  assert.deepEqual(dppv3Warnings(relaxed).map((c) => c.name), [Dppv3MethodCheck.Recorded, Dppv3MethodCheck.Upv5]);
  const pinDrift = structuredClone(stack());
  pinDrift.upv5AttestationVerifier = addr(98);
  pinDrift.bindings.payment.attestationVerifier = addr(98);
  const drifted = [...evaluateDppv3Predecessors(pinDrift, pins, "mounted", addresses),
    ...evaluateDppv3Stack(pinDrift, pins, records, artifacts)];
  assert.deepEqual(drifted.filter((c) => !c.ok).map((c) => c.name),
    ["UnifiedPaymentVerifierV5 attestationVerifier", "OrchestratorV4 settlementPolicy", "PaymentVerifier attestationVerifier"]);
  assert.throws(() => requireDppv3Checks(drifted), /FAIL UnifiedPaymentVerifierV5 attestationVerifier/);
  const relaxedPins = relaxForRollback(drifted.filter((c) => c.name !== "OrchestratorV4 settlementPolicy"));
  assert.doesNotThrow(() => requireDppv3Checks(relaxedPins));
  assert.deepEqual(dppv3Warnings(relaxedPins).map((c) => c.name),
    ["UnifiedPaymentVerifierV5 attestationVerifier", "PaymentVerifier attestationVerifier"]);
  for (const field of ["heldAttestationVerifier", "nullifierRegistry"]) {
    const held = structuredClone(stack());
    held.bindings.payment[field] = addr(98);
    assert.throws(() => requireDppv3Checks(relaxForRollback(evaluateDppv3Stack(held, pins, records, artifacts))),
      new RegExp("FAIL PaymentVerifier " + field));
  }
  const other = structuredClone(s);
  other.bindings.threshold = 2;
  assert.throws(() => requireDppv3Checks(relaxForRollback(evaluateDppv3Stack(other, pins, records, artifacts))),
    /FAIL EnclaveAttestationVerifier threshold/);
});

test("CLI rejects invalid commands, phases, batches, options, arity and noninteger values", () => {
  for (const args of ["base nope", "base verify", "base verify --phase unknown", "base plan --unknown", "base build mount --from-deployment",
    "base plan extra", "base hash mount", "base hash mount -3", "base check mount --created-at 0", "base build unknown",
    "mainnet plan", "base verify --phase untouched --block 1.5", "base hash mount 9007199254740992"]) {
    assert.throws(() => parseDppv3Cli(args.split(" ")), args);
  }
  const args = parseDppv3Cli("base verify --phase mounted --from-deployment --block 64431078 --rpc http://example.test --records dir".split(" "));
  assert.equal(args.fromDeployment, true);
  assert.equal(args.phase, "mounted");
  assert.equal(args.block, 64431078);
  assert.equal(args.recordsDir, "dir");
});

test("Safe builds preserve the first timestamp until explicitly overridden", async (t) => {
  const dir = mkdtempSync(resolve(tmpdir(), "dppv3-batch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const release = require("../deployments/dppv3Release.ts");
  t.mock.method(release, "readDppv3Records", () => records);
  const verification = require("../deployments/dppv3Verification.ts");
  t.mock.method(verification, "verifyDppv3", async () => ({ governance: { kind: "Safe" }, checks: [] }));
  t.mock.method(require("./upv5SafeBatches.ts"), "simulateBatchFromSafe", async () => {});
  const lines = [];
  t.mock.method(console, "log", (line) => lines.push(line));
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  const build = (...options) => require("./dppv3.ts").runDppv3(
    parseDppv3Cli(["base", "build", "authorise", "--out", dir, "--block", String(block), ...options]),
    { getNetwork: async () => ({ chainId: 8453 }) });
  const timestamp = () => JSON.parse(require("node:fs").readFileSync(resolve(dir, "base_dppv3_authorise.json"))).createdAt;
  await build();
  assert.equal(timestamp(), now);
  now++;
  await build();
  assert.match(lines.at(-1), /: unchanged\n/);
  assert.equal(timestamp(), 1000);
  await build("--created-at", "0");
  assert.match(lines.at(-1), /: installed\n/);
  assert.equal(timestamp(), 0);
});

test("plan with records prints passing and failing checks before refusing the next step", async (t) => {
  const snapshot = stack();
  snapshot.bindings.threshold = 2;
  const verification = require("../deployments/dppv3Verification.ts");
  t.mock.method(verification, "readDppv3Snapshot", async () => snapshot);
  t.mock.method(require("../deployments/dppv3Release.ts"), "readDppv3Records", () => records);
  const lines = [];
  t.mock.method(console, "log", (line) => lines.push(line));
  await assert.rejects(require("./dppv3.ts").runDppv3(parseDppv3Cli(["base_staging", "plan", "--block", String(block)]),
    { getNetwork: async () => ({ chainId: 8453 }), getCode: async () => "0x" }), /FAIL EnclaveAttestationVerifier threshold/);
  assert.match(lines.join("\n"), /^PASS OrchestratorV4 owner:/m);
  assert.match(lines.join("\n"), /^FAIL EnclaveAttestationVerifier threshold:/m);
  assert.doesNotMatch(lines.join("\n"), /^mount:/m);
});
