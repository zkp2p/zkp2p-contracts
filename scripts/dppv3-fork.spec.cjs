const upstream = process.env.BASE_FORK_RPC_URL;
const { test } = require("node:test");

for (const network of ["base_staging", "base"]) {
  test("DPPV3 rehearsal " + network, { skip: !upstream && "set BASE_FORK_RPC_URL" }, () => rehearse(network));
}

async function rehearse(network) {
  require("ts-node/register/transpile-only");
  const assert = require("node:assert/strict");
  const fs = require("node:fs");
  const { join, resolve } = require("node:path");
  const { spawn, spawnSync } = require("node:child_process");
  const { once } = require("node:events");
  const { setTimeout: delay } = require("node:timers/promises");
  const { providers, utils, Wallet, Contract, constants } = require("ethers");
  const { TAG, LIVE_FLAGS } = require("../deploy/50_deploy_dispute_protection_policy_v3_stack.ts");
  const { runActiveDeployment } = require("./deployActive.ts");
  const { DPPV3_NAMES, dppv3ReleasePins, mapDppv3Names, readDppv3Records } = require("../deployments/dppv3Release.ts");
  const { loadDppv3Artifact, readDppv3Predecessors, verifyDppv3 } = require("../deployments/dppv3Verification.ts");
  const root = resolve(__dirname, "..");
  const env = { PATH: process.env.PATH, HOME: process.env.HOME };
  const command = (bin, args, childEnv = env) => {
    const result = spawnSync(bin, args, { cwd: root, env: childEnv, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    if (result.error) throw result.error;
    return { status: result.status, output: result.stdout + result.stderr };
  };
  const status = () => {
    const git = command("git", ["status", "--porcelain", "--", "deployments", "packages"]);
    assert.equal(git.status, 0, git.output);
    return git.output;
  };
  const initialStatus = status();
  const block = Number(process.env.BASE_FORK_BLOCK ?? 64431078);
  assert.ok(Number.isSafeInteger(block) && block > 0);
  const tmp = fs.mkdtempSync(join(require("node:os").tmpdir(), "dppv3-fork-"));
  const log = (message) => console.log(`[${network}] ${message}`);
  let anvil, exited;
  try {
    const recordsDir = join(tmp, "deployments"), target = join(recordsDir, network), batches = join(tmp, "batches");
    fs.mkdirSync(target, { recursive: true });
    for (const file of fs.readdirSync(join(root, "deployments", network), { withFileTypes: true })) {
      if (file.isFile() && (file.name.endsWith(".json") || file.name === ".chainId")) {
        fs.copyFileSync(join(root, "deployments", network, file.name), join(target, file.name));
      }
    }
    const socket = require("node:net").createServer();
    socket.listen(0, "127.0.0.1");
    await once(socket, "listening");
    const { port } = socket.address();
    await new Promise((done, reject) => socket.close((err) => err ? reject(err) : done()));
    const url = `http://127.0.0.1:${port}`;
    assert.equal(new URL(url).hostname, "127.0.0.1");
    anvil = spawn("anvil", ["--accounts", "0", "--host", "127.0.0.1", "--port", String(port), "--chain-id", "8453",
      "--fork-url", upstream, "--fork-block-number", String(block), "--retries", "20", "--fork-retry-backoff", "2000",
      "--timeout", "120000", "--silent"], { cwd: tmp, env, stdio: ["ignore", "ignore", "pipe"] });
    let diagnostic = "";
    anvil.stderr.on("data", (data) => { diagnostic = (diagnostic + data).slice(-3000); });
    exited = new Promise((done) => anvil.once("close", done));
    await once(anvil, "spawn");
    const provider = new providers.StaticJsonRpcProvider(url, 8453);
    provider.pollingInterval = 50;
    const rpc = (method, ...params) => provider.send(method, params);
    const head = async () => Number(await rpc("eth_blockNumber"));
    const deadline = Date.now() + 180_000;
    let version;
    while (!version && Date.now() < deadline && anvil.exitCode === null && anvil.signalCode === null) {
      try { version = await rpc("web3_clientVersion"); } catch { await delay(250); }
    }
    assert.match(version ?? "", /^anvil\//, diagnostic.replaceAll(upstream, "<upstream>"));
    assert.equal(await head(), block);
    assert.equal(Number(await rpc("eth_chainId")), 8453);
    assert.deepEqual(await rpc("eth_accounts"), []);
    log(`Local Anvil ready at fork block ${block}`);

    const pins = dppv3ReleasePins(network), safe = network === "base";
    const impersonate = async (address) => {
      await rpc("anvil_impersonateAccount", address);
      await rpc("anvil_setBalance", address, utils.hexValue(utils.parseEther("100")));
      return provider.getSigner(address);
    };
    await impersonate(pins.deployer);
    const nonce = () => provider.getTransactionCount(pins.deployer);
    const cli = (args, expected = 0) => {
      const result = command(join(root, "node_modules/.bin/ts-node"), ["--transpile-only", "scripts/dppv3.ts",
        network, ...args, "--rpc", url, "--records", recordsDir]);
      assert.equal(result.status, expected, args.join(" ") + "\n" + result.output);
      return result.output;
    };
    const phase = (value, expected) => cli(["verify", "--phase", value], expected);
    const plan = cli(["plan"]);
    assert.ok(plan.includes(`"kind":"${safe ? "Safe" : "EOA"}"`), plan);
    assert.match(phase("untouched", 1), /DPPV3 records missing/);
    log("Plan identified governance and verify refused missing records");

    const deploy = (enabled) => {
      let output;
      const result = runActiveDeployment(network, TAG, { env: { ...env,
        HARDHAT_CONFIG: join(root, "hardhat.dppv3-fork.config.ts"), DPPV3_FORK_URL: url,
        DPPV3_FORK_DEPLOYMENTS: recordsDir, DEPLOY_TX_DELAY_MS: "0", ...(enabled ? { [LIVE_FLAGS[network]]: "true" } : {}),
      }, spawnSync: (bin, args, options) => {
        const child = command(bin, args, options.env);
        output = child.output;
        return child;
      } });
      assert.equal(result, enabled ? 0 : 1, output);
      if (!enabled) assert.match(output, new RegExp(LIVE_FLAGS[network]));
    };
    const before = await readDppv3Predecessors(provider, pins, await head());
    const initialNonce = await nonce();
    deploy(false);
    assert.equal(await nonce(), initialNonce);
    deploy(true);
    const records = readDppv3Records(recordsDir, network);
    const artifacts = mapDppv3Names((name) => loadDppv3Artifact(root, name));
    for (const [i, name] of DPPV3_NAMES.entries()) {
      const tx = await provider.getTransaction(records[name].transactionHash);
      assert.deepEqual([tx.from, tx.nonce, tx.to], [pins.deployer, initialNonce + i, null]);
    }
    assert.equal(await nonce(), initialNonce + 4 + Number(safe));
    if (safe) {
      const last = await provider.getBlockWithTransactions(await head());
      const [handover] = last.transactions;
      assert.deepEqual([handover.from, handover.to, handover.data], [pins.deployer, records.EnclaveAttestationVerifier.address,
        new utils.Interface(artifacts.EnclaveAttestationVerifier.abi).encodeFunctionData("transferOwnership", [pins.governance])]);
    }
    const after = await readDppv3Predecessors(provider, pins, await head());
    for (const key of ["settlementPolicy", "controllers", "disputeWriters", "paymentWriters"]) assert.deepEqual(after[key], before[key]);
    deploy(true);
    assert.equal(await nonce(), initialNonce + 4 + Number(safe));
    phase("untouched");
    assert.match(phase("authorised", 1), /FAIL StakeVaultV2 controllers/);
    log("Flag gate, four creations, governance, unchanged authorities and idempotent rerun passed");
    const owner = safe ? await impersonate(pins.governance) : provider.getSigner(pins.governance);
    const stack = mapDppv3Names((name) => new Contract(records[name].address, artifacts[name].abi, owner));
    const fromArtifact = (path, address) => {
      const name = path.split("/").at(-1);
      return new Contract(address, require(join(root, "artifacts", path + ".sol", name + ".json")).abi, owner);
    };
    const o4 = fromArtifact("contracts/OrchestratorV4", pins.orchestratorV4);
    const vault = fromArtifact("contracts/StakeVaultV2", pins.stakeVaultV2);
    const registry = fromArtifact("contracts/registries/NullifierRegistry", pins.disputeNullifierRegistry);
    const v2 = fromArtifact("contracts/hooks/DisputeProtectionPolicyV2", pins.disputeProtectionPolicyV2);
    const { EnclaveAttestationVerifier: enclave, DisputeProtectionPolicyV3: v3,
      DisputeVerifierV2ForDppV3: disputeVerifier, ReceiptVerifier: receiptVerifier } = stack;
    const zero = constants.AddressZero, stranger = Wallet.createRandom().address;
    const mined = async (pending) => {
      const tx = await pending;
      // A fork forwards unknown receipt hashes to the archive RPC. Complete a pending
      // local block first so the receipt lookup only needs Anvil's transaction history.
      if (tx.blockNumber == null) {
        const latest = await provider.getBlock("latest");
        if (!latest.transactions.includes(tx.hash)) await rpc("evm_mine");
      }
      const receipt = await tx.wait();
      assert.equal(receipt.status, 1);
      return receipt;
    };
    const failures = async (required, names, evidence = records) => {
      const { checks } = await verifyDppv3(provider, pins, evidence, artifacts, required, await head());
      assert.deepEqual(checks.filter((c) => !c.ok).map((c) => c.name), names);
    };
    const isolated = async (work) => {
      const snapshot = await rpc("evm_snapshot");
      try { await work(); } finally { assert.equal(await rpc("evm_revert", snapshot), true); }
    };
    const corrupt = (names, mutation, required = "untouched") => isolated(async () => {
      await mined(mutation());
      await failures(required, names);
    });
    const witnesses = "EnclaveAttestationVerifier witnesses", controllers = "StakeVaultV2 controllers", writers = "DisputeNullifierRegistry writers";
    await isolated(async () => {
      await mined(enclave.transferOwnership(stranger));
      await failures("untouched", ["EnclaveAttestationVerifier owner"]);
      assert.match(cli(["build", "authorise", "--out", batches], 1), /FAIL EnclaveAttestationVerifier owner/);
      assert.equal(fs.existsSync(batches), false);
    });
    for (const [name, contract] of Object.entries({ ...stack, StakeVaultV2: vault, DisputeProtectionPolicyV2: v2 })) {
      if (contract !== enclave) await corrupt([name + " pendingOwner"], () => contract.transferOwnership(stranger));
    }
    await corrupt([witnesses], () => enclave.addWitness(stranger));
    await isolated(async () => {
      await mined(enclave.addWitness(stranger));
      await mined(enclave.removeWitness(pins.enclaveSigner));
      await failures("untouched", [witnesses]);
    });
    await isolated(async () => {
      await mined(enclave.addWitness(stranger));
      await mined(enclave.setRequiredSignatures(2));
      await failures("untouched", [witnesses, "EnclaveAttestationVerifier threshold"]);
    });
    for (const addr of [pins.disputeVerifierV2, receiptVerifier.address]) {
      await corrupt(["V3 disputeVerifier", "Distinct live verifiers"], () => v3.setDisputeVerifier(addr));
    }
    await corrupt(["V3 receiptVerifier"], () => v3.setReceiptVerifier(enclave.address));
    await corrupt(["DisputeVerifierV2ForDppV3 attestationVerifier"], () => disputeVerifier.setAttestationVerifier(pins.multiAttestationVerifier));
    await corrupt([controllers], () => vault.setController(stranger, true));
    await corrupt([writers], () => registry.addWritePermission(stranger));
    await corrupt([writers], () => registry.removeWritePermission(v2.address));
    await corrupt([controllers], () => vault.setController(v2.address, false));
    await corrupt(["OrchestratorV4 settlementPolicy"], () => o4.setSettlementPolicy(zero));
    for (const name of DPPV3_NAMES) await isolated(async () => {
      const address = records[name].address;
      const code = utils.arrayify(await provider.getCode(address));
      code[Math.floor(code.length / 2)] ^= 1;
      await rpc("anvil_setCode", address, utils.hexlify(code));
      await rpc("evm_mine");
      await failures("untouched", [name + " runtime bytecode"]);
    });
    const altered = join(tmp, "altered", network);
    fs.mkdirSync(altered, { recursive: true });
    for (const name of DPPV3_NAMES) {
      const record = structuredClone(records[name]);
      if (name === "ReceiptVerifier") record.args[0] = stranger;
      fs.writeFileSync(join(altered, name + ".json"), JSON.stringify(record));
    }
    await failures("untouched", ["ReceiptVerifier record args"], readDppv3Records(join(tmp, "altered"), network));
    log("Owner, witnesses, verifier bindings, authorities, bytecode and record drift rejected");

    const batch = (kind) => {
      cli(["build", kind, "--out", batches]);
      cli(["check", kind, "--out", batches]);
      const file = JSON.parse(fs.readFileSync(join(batches, network + "_dppv3_" + kind + (safe ? ".json" : ".calls.json"))));
      const calls = file.transactions ?? file.calls;
      const expected = {
        authorise: [[vault, "setController", v3.address, true], [registry, "addWritePermission", v3.address]],
        mount: [[o4, "setSettlementPolicy", v3.address]], unmount: [[o4, "setSettlementPolicy", v2.address]],
        deauthorise: [[registry, "removeWritePermission", v3.address], [vault, "setController", v3.address, false]],
      }[kind];
      assert.deepEqual(calls.map(({ to, data, value }) => [to, data, value]), expected.map(([contract, fn, ...args]) =>
        [contract.address, contract.interface.encodeFunctionData(fn, args), "0"]));
      return calls;
    };
    const execute = ({ to, data, value }) => mined(owner.sendTransaction({ to, data, value }));
    const [controller, writer] = batch("authorise");
    if (safe) assert.match(JSON.parse(cli(["hash", "authorise", "0"])).safeTxHash, /^0x[0-9a-f]{64}$/);
    await execute(controller);
    assert.match(phase("untouched", 1), /FAIL StakeVaultV2 controllers/);
    assert.match(phase("authorised", 1), /FAIL DisputeNullifierRegistry writers/);
    await execute(writer);
    phase("authorised");
    assert.match(cli(["build", "authorise", "--out", batches], 1), /FAIL StakeVaultV2 controllers/);
    await corrupt([writers], () => registry.removeWritePermission(v3.address), "authorised");
    await corrupt([controllers], () => vault.setController(v3.address, false), "authorised");
    log("Authorise calls executed in order and partial authority rejected");
    const escrowAddress = JSON.parse(fs.readFileSync(join(target, "EscrowV2.json"))).address;
    const escrow = fromArtifact("contracts/EscrowV2", escrowAddress);
    const token = fromArtifact("@openzeppelin/contracts/token/ERC20/IERC20", pins.stakeToken);
    const mav = enclave.attach(pins.multiAttestationVerifier);
    await rehearseHolds({ provider, pins, escrow, token, o4, v2, v3, vault, registry, enclave, mav,
      disputeVerifier, receiptVerifier, rpc, impersonate, mined, failures, witnesses, batch, execute, phase, cli,
      batches, originalWriters: before.disputeWriters, log });
  } finally {
    if (anvil && anvil.pid) {
      anvil.kill("SIGTERM");
      await exited;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
    assert.equal(status(), initialStatus);
  }
}

async function rehearseHolds(ctx) {
  const assert = require("node:assert/strict");
  const { BigNumber, constants, Wallet, utils } = require("ethers");
  const { provider, pins, escrow, token, o4, v2, v3, vault, registry, enclave, mav, disputeVerifier, receiptVerifier,
    rpc, impersonate, mined, failures, witnesses, batch, execute, phase, cli, batches, originalWriters, log } = ctx;
  const { AddressZero: zero, HashZero: empty } = constants;
  const encode = (types, values) => utils.defaultAbiCoder.encode(types, values);
  const method = utils.id("venmo"), usd = utils.id("USD"), share = utils.id("PEER_RELEASE_SHARE");
  const payee = utils.id("rehearsal payee"), reason = utils.id("receipt pending");
  const amount = BigNumber.from(40_000_000), rate = utils.parseEther("1"), window = 14 * 86400;
  const paymentWitness = Wallet.createRandom(), enclaveWitness = Wallet.createRandom();
  const originalWitnesses = await mav.witnesses();
  const depositor = Wallet.createRandom().address;
  const maker = await impersonate(depositor);
  const clock = async () => (await provider.getBlock("latest")).timestamp;
  const travel = async (timestamp) => {
    await rpc("evm_setNextBlockTimestamp", Number(timestamp));
    await rpc("evm_mine");
  };
  const withWitnesses = async (required, work) => {
    await mined(mav.addWitness(paymentWitness.address));
    await mined(enclave.addWitness(enclaveWitness.address));
    try {
      assert.equal(await mav.isWitness(enclaveWitness.address), false);
      assert.equal(await enclave.isWitness(paymentWitness.address), false);
      await failures(required, [witnesses]);
      await work();
    } finally {
      await mined(enclave.removeWitness(enclaveWitness.address));
      await mined(mav.removeWitness(paymentWitness.address));
      assert.deepEqual(await mav.witnesses(), originalWitnesses);
      assert.deepEqual(await enclave.witnesses(), [pins.enclaveSigner]);
    }
  };
  const seedUsdc = async (address, balance) => {
    const slot = utils.keccak256(encode(["address", "uint256"], [address, 9]));
    await rpc("anvil_setStorageAt", token.address, slot, utils.hexZeroPad(balance.toHexString(), 32));
    assert.ok((await token.balanceOf(address)).eq(balance), "USDC balance seed");
  };
  const protocolFee = (await o4.protocolFeeRecipient()) === zero ? constants.Zero : await o4.protocolFee();
  const expectedNet = amount.sub(amount.mul(protocolFee).div(rate));
  const originalSignalPolicy = await o4.signalPolicy();
  await mined(o4.setSignalPolicy(zero));
  const liquidity = amount.mul(20);
  await seedUsdc(depositor, liquidity);
  await mined(token.connect(maker).approve(escrow.address, liquidity));
  const depositId = await escrow.depositCounter();
  await mined(escrow.connect(maker).createDeposit([token.address, liquidity, [1_000_000, 100_000_000],
    [method], [[zero, payee, "0x"]], [[[usd, rate, [zero, "0x", 0, 0]]]], zero, zero, true]));
  assert.ok((await escrow.getDeposit(depositId)).remainingDeposits.eq(liquidity));
  log("Funded the Venmo/USD escrow deposit");

  const signal = async (label, staked = false) => {
    const taker = Wallet.createRandom().address, recipient = Wallet.createRandom().address;
    const signer = await impersonate(taker);
    if (staked) {
      await seedUsdc(taker, amount);
      await mined(token.connect(signer).approve(vault.address, amount));
      await mined(vault.connect(signer).depositStake(amount));
    }
    await mined(o4.connect(signer).signalIntent([escrow.address, depositId, amount, recipient, method, usd, rate, [],
      "0x", 0, "0x", empty]));
    const intents = await o4.getAccountIntents(taker);
    assert.equal(intents.length, 1);
    const paymentId = utils.id(label);
    return { hash: intents[0], recipient, taker, staked, paymentId,
      nullifier: utils.solidityKeccak256(["bytes32", "bytes32"], [method, paymentId]) };
  };
  const sign = (wallet, name, verifyingContract, type, fields, value) => wallet._signTypedData(
    { name, version: "1", chainId: 8453, verifyingContract },
    { [type]: fields.map(([name, type]) => ({ name, type })) }, value);

  const fulfil = async (hold, policy) => {
    const { hash, recipient, taker, staked, paymentId, nullifier } = hold;
    const intent = await o4.getIntent(hash);
    const settlement = encode(["uint256", "bytes32"], [window, reason]);
    const data = encode(["tuple(bytes32,bytes32,uint256,bytes32,uint256,bytes32)",
      "tuple(bytes32,uint256,bytes32,bytes32,bytes32,uint256,uint256,uint256,bytes32,address)", "bytes", "bytes32[]"],
    [[method, payee, amount.div(10000), usd, (await clock()) * 1000, paymentId],
      [hash, amount, method, usd, payee, rate, intent.timestamp, 0, empty, taker], settlement, [nullifier]]);
    const dataHash = utils.keccak256(data);
    const signature = await sign(paymentWitness, "UnifiedPaymentVerifier", pins.unifiedPaymentVerifierV5, "PaymentAttestation",
      [["intentHash", "bytes32"], ["releaseAmount", "uint256"], ["dataHash", "bytes32"]],
      { intentHash: hash, releaseAmount: amount, dataHash });
    const proof = encode(["tuple(bytes32,uint256,bytes32,bytes[],bytes,bytes)"], [[hash, amount, dataHash, [signature], data, "0x"]]);
    const receipt = await mined(o4.fulfillIntent([proof, hash, "0x"]));
    const net = receipt.events.find((e) => e.event === "IntentFulfilled").args.amount;
    assert.ok(net.eq(expectedNet));
    const protection = await policy.getProtection(hash);
    assert.equal(protection.depositor, depositor);
    assert.equal(protection.deferredPayout, !staked);
    assert.equal(await vault.lockController(hash), policy.address);
    const lock = await vault.locks(hash);
    assert.equal(lock.stakeOwner, staked ? taker : recipient);
    assert.ok(lock.amount.eq(staked ? amount : net));
    assert.ok(lock.maturesAt.eq((await provider.getBlock(receipt.blockNumber)).timestamp + window));
    assert.ok((await token.balanceOf(recipient)).eq(staked ? net : 0));
    if (policy === v3) {
      assert.ok(protection.releaseAmount.eq(amount));
      assert.equal(protection.holdReason, reason);
    }
    return { ...hold, lock, net };
  };
  const open = async (label, policy, staked) => fulfil(await signal(label, staked), policy);
  const dispute = async (hold, currency, verifier, witness) => {
    const disputeId = utils.id(hold.hash + "/dispute");
    const data = encode(["tuple(bytes32,bytes32,bytes32,uint256,bytes32)", "bytes32[]"],
      [[method, hold.paymentId, disputeId, amount.div(4), currency], [hold.nullifier]]);
    const fields = { intentHash: hold.hash, dataHash: utils.keccak256(data) };
    const sig = await sign(witness, "ZKP2P DisputeVerifier", verifier, "DisputeAttestation",
      [["intentHash", "bytes32"], ["dataHash", "bytes32"]], fields);
    return { ...fields, signatures: [sig], data };
  };
  const receiptProof = async (hold, releaseAt, witness) => {
    const data = encode(["bytes32", "bytes32", "bytes32[]"], [method, reason, [hold.nullifier]]);
    const fields = { intentHash: hold.hash, releaseAt, dataHash: utils.keccak256(data) };
    const sig = await sign(witness, "ZKP2P ReceiptVerifier", receiptVerifier.address, "ReceiptConfirmation",
      [["intentHash", "bytes32"], ["releaseAt", "uint64"], ["dataHash", "bytes32"]], fields);
    return { ...fields, signatures: [sig], data };
  };
  const badSignature = /Not enough valid witness signatures/;
  const assertClosed = async (policy, hash) => {
    assert.equal((await policy.getProtection(hash)).depositor, zero);
    assert.equal(await vault.lockController(hash), zero);
  };
  const assertPaid = async (hold, payment) => {
    const before = await token.balanceOf(hold.recipient);
    await mined(payment());
    assert.ok((await token.balanceOf(hold.recipient)).sub(before).eq(hold.net));
    await assertClosed(v3, hold.hash);
  };
  const claim = () => vault.claimable(depositor);
  const shareThenFull = async (hold) => {
    const before = await claim(), quarter = hold.lock.amount.div(4);
    assert.ok(quarter.mul(4).eq(hold.lock.amount));
    const partial = await dispute(hold, share, disputeVerifier.address, enclaveWitness);
    await mined(v3.submitDispute(partial));
    assert.ok((await claim()).sub(before).eq(quarter));
    const remainder = await vault.locks(hold.hash);
    assert.ok(remainder.amount.eq(quarter.mul(3)));
    assert.ok(remainder.maturesAt.eq(hold.lock.maturesAt));
    assert.equal(remainder.stakeOwner, hold.lock.stakeOwner);
    assert.equal((await v3.getProtection(hold.hash)).partiallyDisputed, true);
    await assert.rejects(v3.callStatic.submitDispute(partial), /AlreadyPartiallyDisputed/);
    await mined(v3.submitDispute(await dispute(hold, usd, disputeVerifier.address, enclaveWitness)));
    assert.ok((await claim()).sub(before).eq(hold.lock.amount));
    await assertClosed(v3, hold.hash);
  };

  let v2Release, v2Dispute, v2Stake, straddle, stillOpen, afterUnmount;
  await withWitnesses("authorised", async () => {
    v2Release = await open("v2-release", v2);
    v2Dispute = await open("v2-dispute", v2);
    v2Stake = await open("v2-stake", v2, true);
    straddle = await signal("straddle");
  });
  log("Three V2 holds opened and straddling intent signalled");
  await execute(batch("mount")[0]);
  phase("mounted");
  assert.match(phase("authorised", 1), /FAIL OrchestratorV4 settlementPolicy/);
  log("Mounted V3 and verified settlement routing");

  await withWitnesses("mounted", async () => {
    for (const currency of [share, usd]) {
      const wrongDomain = await dispute(v2Dispute, currency, disputeVerifier.address, paymentWitness);
      await assert.rejects(v2.callStatic.submitDispute(wrongDomain), badSignature);
    }
    const before = await claim();
    await mined(v2.submitDispute(await dispute(v2Dispute, usd, pins.disputeVerifierV2, paymentWitness)));
    assert.ok((await claim()).sub(before).eq(v2Dispute.lock.amount));
    await assertClosed(v2, v2Dispute.hash);
    log("V2 rejected share and full claims signed for V3 and awarded the entire lock on V2 evidence");

    const waived = await fulfil(straddle, v3);
    await assert.rejects(v3.connect(provider.getSigner(Wallet.createRandom().address)).callStatic.waive([waived.hash]), /UnauthorizedDepositor/);
    await assertPaid(waived, () => v3.connect(maker).waive([waived.hash]));
    log("Pre-mount intent settled under V3 and depositor waiver paid the net payout");

    await shareThenFull(await open("share-payout", v3));
    await shareThenFull(await open("share-stake", v3, true));
    log("Quarter claims and same-ID full disputes resolved both deferred and staked holds");

    const immediate = await open("receipt-now", v3);
    const past = (await clock()) - 1;
    const valid = await receiptProof(immediate, past, enclaveWitness);
    await assert.rejects(v3.callStatic.confirmReceipts([await receiptProof(immediate, past, paymentWitness)]), badSignature);
    const invalidDispute = await dispute(immediate, usd, disputeVerifier.address, paymentWitness);
    await assert.rejects(v3.callStatic.submitDispute(invalidDispute), badSignature);
    await assert.rejects(v3.callStatic.submitDispute({ ...invalidDispute, signatures: valid.signatures }), badSignature);
    await assertPaid(immediate, () => v3.confirmReceipts([valid]));
    const scheduled = await open("receipt-later", v3);
    const future = (await clock()) + 3600;
    const confirmation = await receiptProof(scheduled, future, enclaveWitness);
    await mined(v3.confirmReceipts([confirmation]));
    assert.ok((await v3.getProtection(scheduled.hash)).releaseAt.eq(future));
    await assert.rejects(v3.callStatic.release([scheduled.hash]), /NotMatured/);
    await travel(future);
    await assertPaid(scheduled, () => v3.release([scheduled.hash]));
    assert.ok(scheduled.lock.maturesAt.gt(await clock()));
    log("Enclave-only receipts paid immediately and on schedule; signature replay rejected");
    stillOpen = await open("survives-unmount", v3);
  });

  await execute(batch("unmount")[0]);
  phase("authorised");
  await withWitnesses("authorised", async () => { afterUnmount = await open("after-unmount", v2); });
  const refused = cli(["build", "deauthorise", "--out", batches], 1);
  assert.equal(refused.trim(), "Cannot deauthorise with open V3 protections: " + stillOpen.hash);
  await assertPaid(stillOpen, () => v3.connect(maker).waive([stillOpen.hash]));
  for (const call of batch("deauthorise")) await execute(call);
  await mined(o4.setSignalPolicy(originalSignalPolicy));
  phase("untouched");
  assert.deepEqual(await registry.getWriters(), originalWriters);
  log("Unmount restored V2 routing; deauthorise waited for the last V3 hold and restored writer order");

  await travel(Math.max(...[v2Stake, v2Release, afterUnmount].map((h) => h.lock.maturesAt.toNumber())));
  const freeBefore = await vault.freeStake(v2Stake.taker);
  await mined(v2.release([v2Stake.hash, v2Release.hash, afterUnmount.hash]));
  assert.ok((await vault.freeStake(v2Stake.taker)).sub(freeBefore).eq(v2Stake.lock.amount));
  for (const hold of [v2Release, afterUnmount]) assert.ok((await token.balanceOf(hold.recipient)).eq(hold.net));
  for (const hold of [v2Stake, v2Release, afterUnmount]) await assertClosed(v2, hold.hash);
  log("Remaining V2 payouts released at maturity and locked stake returned to free stake");
}
