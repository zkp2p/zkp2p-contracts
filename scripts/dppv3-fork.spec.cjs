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
    assert.deepEqual(records.PaymentVerifier.linkedData.paymentMethods.map((m) => m.toLowerCase()),
      before.upv5Methods.map((m) => m.toLowerCase()));
    const artifacts = mapDppv3Names((name) => loadDppv3Artifact(root, name));
    for (const [i, name] of DPPV3_NAMES.entries()) {
      const tx = await provider.getTransaction(records[name].transactionHash);
      assert.deepEqual([tx.from, tx.nonce, tx.to], [pins.deployer, initialNonce + i, null]);
    }
    const encodeFor = (name, fn, args) => new utils.Interface(artifacts[name].abi).encodeFunctionData(fn, args);
    assert.ok(before.upv5Methods.length > 0);
    const configured = [...before.upv5Methods.map((method) => ["PaymentVerifier", "addPaymentMethod", method]),
      ...(safe ? [["PaymentVerifier", "transferOwnership", pins.governance]] : [])];
    const sent = [];
    for (let at = records.DisputeProtectionPolicyV3.receipt.blockNumber + 1; at <= await head(); at++) {
      for (const tx of (await provider.getBlockWithTransactions(at)).transactions) {
        if (tx.from === pins.deployer) sent.push([tx.nonce, tx.to, tx.data]);
      }
    }
    assert.deepEqual(sent, configured.map(([name, fn, arg], i) => [initialNonce + DPPV3_NAMES.length + i, records[name].address, encodeFor(name, fn, [arg])]));
    assert.equal(await nonce(), initialNonce + DPPV3_NAMES.length + configured.length);
    const after = await readDppv3Predecessors(provider, pins, await head());
    for (const key of ["settlementPolicy", "controllers", "disputeWriters", "paymentWriters"]) assert.deepEqual(after[key], before[key]);
    deploy(true);
    assert.equal(await nonce(), initialNonce + DPPV3_NAMES.length + configured.length);
    phase("untouched");
    assert.match(phase("authorised", 1), /FAIL StakeVaultV2 controllers/);
    log(`Flag gate, four creations, ${before.upv5Methods.length} UPV5 methods on PaymentVerifier, governance, unchanged authorities and idempotent rerun passed`);
    const owner = safe ? await impersonate(pins.governance) : provider.getSigner(pins.governance);
    const stack = mapDppv3Names((name) => new Contract(records[name].address, artifacts[name].abi, owner));
    const fromArtifact = (path, address) => {
      const name = path.split("/").at(-1);
      return new Contract(address, require(join(root, "artifacts", path + ".sol", name + ".json")).abi, owner);
    };
    const o4 = fromArtifact("contracts/OrchestratorV4", pins.orchestratorV4);
    const vault = fromArtifact("contracts/StakeVaultV2", pins.stakeVaultV2);
    const registry = fromArtifact("contracts/registries/NullifierRegistry", pins.disputeNullifierRegistry);
    const nrv3 = fromArtifact("contracts/registries/NullifierRegistryV3", pins.nullifierRegistryV3);
    const upv5 = fromArtifact("contracts/unifiedVerifier/UnifiedPaymentVerifierV5", pins.unifiedPaymentVerifierV5);
    const v2 = fromArtifact("contracts/hooks/DisputeProtectionPolicyV2", pins.disputeProtectionPolicyV2);
    const { DisputeProtectionPolicyV3: v3,
      DisputeVerifierV2ForDppV3: disputeVerifier, PaymentVerifier: paymentVerifier } = stack;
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
    const controllers = "StakeVaultV2 controllers", writers = "DisputeNullifierRegistry writers";
    const paymentWriters = "NullifierRegistryV3 writers";
    const mav = fromArtifact("contracts/unifiedVerifier/MultiAttestationVerifier", pins.multiAttestationVerifier);
    // PaymentVerifier is single-step Ownable: the transfer completes at once.
    await isolated(async () => {
      await mined(paymentVerifier.transferOwnership(stranger));
      await failures("untouched", ["PaymentVerifier owner"]);
      assert.match(cli(["build", "authorise", "--out", batches], 1), /FAIL PaymentVerifier owner/);
      assert.equal(fs.existsSync(batches), false);
    });
    for (const [name, contract] of Object.entries({ ...stack, StakeVaultV2: vault, DisputeProtectionPolicyV2: v2 })) {
      if (contract !== paymentVerifier) await corrupt([name + " pendingOwner"], () => contract.transferOwnership(stranger));
    }
    // V3's verifiers share the live MultiAttestationVerifier; the release only requires it to keep the enclave signer.
    await isolated(async () => {
      await mined(mav.addWitness(stranger));
      await failures("untouched", []);
      await mined(mav.removeWitness(pins.enclaveSigner));
      await failures("untouched", ["Live enclave witness"]);
    });
    for (const addr of [pins.disputeVerifierV2, paymentVerifier.address]) {
      await corrupt(["V3 disputeVerifier", "Distinct live verifiers"], () => v3.setDisputeVerifier(addr));
    }
    await corrupt(["V3 paymentVerifier"], () => v3.setPaymentVerifier(pins.unifiedPaymentVerifierV5));
    await corrupt(["PaymentVerifier attestationVerifier"], () => paymentVerifier.setAttestationVerifier(pins.orchestratorRegistry));
    await corrupt(["PaymentVerifier heldAttestationVerifier"], () => paymentVerifier.setHeldAttestationVerifier(pins.orchestratorRegistry));
    const recordedMethods = "PaymentVerifier recorded payment methods", upv5Methods = "PaymentVerifier has UPV5's payment methods";
    await isolated(async () => {
      await mined(paymentVerifier.removePaymentMethod(before.upv5Methods[0]));
      await failures("untouched", [recordedMethods, upv5Methods]);
      assert.match(phase("untouched", 1), /^FAIL PaymentVerifier recorded payment methods/m);
    });
    await isolated(async () => {
      await mined(upv5.addPaymentMethod(utils.id("new UPV5 rail")));
      await failures("untouched", [upv5Methods]);
      assert.match(phase("untouched"), /^WARN PaymentVerifier has UPV5's payment methods: lacks UPV5's/m);
    });
    await corrupt([], () => paymentVerifier.addPaymentMethod(utils.id("not on UPV5")));
    await corrupt([paymentWriters], () => nrv3.addWritePermission(stranger));
    await corrupt(["DisputeVerifierV2ForDppV3 attestationVerifier"], () => disputeVerifier.setAttestationVerifier(pins.orchestratorRegistry));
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
      if (name === "PaymentVerifier") record.args[0] = stranger;
      fs.writeFileSync(join(altered, name + ".json"), JSON.stringify(record));
    }
    await failures("untouched", ["PaymentVerifier record args"], readDppv3Records(join(tmp, "altered"), network));
    log("Owner, witnesses, verifier bindings, authorities, bytecode and record drift rejected");

    const batch = (kind) => {
      cli(["build", kind, "--out", batches]);
      cli(["check", kind, "--out", batches]);
      const file = JSON.parse(fs.readFileSync(join(batches, network + "_dppv3_" + kind + (safe ? ".json" : ".calls.json"))));
      const calls = file.transactions ?? file.calls;
      const expected = {
        authorise: [[vault, "setController", v3.address, true], [registry, "addWritePermission", v3.address],
          [nrv3, "addWritePermission", paymentVerifier.address]],
        mount: [[o4, "setSettlementPolicy", v3.address]], unmount: [[o4, "setSettlementPolicy", v2.address]],
        deauthorise: [[nrv3, "removeWritePermission", paymentVerifier.address], [registry, "removeWritePermission", v3.address],
          [vault, "setController", v3.address, false]],
      }[kind];
      assert.deepEqual(calls.map(({ to, data, value }) => [to, data, value]), expected.map(([contract, fn, ...args]) =>
        [contract.address, contract.interface.encodeFunctionData(fn, args), "0"]));
      return calls;
    };
    const execute = ({ to, data, value }) => mined(owner.sendTransaction({ to, data, value }));
    const [controller, writer, paymentWriter] = batch("authorise");
    if (safe) assert.match(JSON.parse(cli(["hash", "authorise", "0"])).safeTxHash, /^0x[0-9a-f]{64}$/);
    await execute(controller);
    assert.match(phase("untouched", 1), /FAIL StakeVaultV2 controllers/);
    assert.match(phase("authorised", 1), /FAIL DisputeNullifierRegistry writers/);
    await execute(writer);
    assert.match(phase("authorised", 1), /FAIL NullifierRegistryV3 writers/);
    await execute(paymentWriter);
    phase("authorised");
    assert.match(cli(["build", "authorise", "--out", batches], 1), /FAIL StakeVaultV2 controllers/);
    await corrupt([writers], () => registry.removeWritePermission(v3.address), "authorised");
    await corrupt([controllers], () => vault.setController(v3.address, false), "authorised");
    await corrupt([paymentWriters], () => nrv3.removeWritePermission(paymentVerifier.address), "authorised");
    log("Authorise calls executed in order and partial authority rejected");
    const escrowAddress = JSON.parse(fs.readFileSync(join(target, "EscrowV2.json"))).address;
    const escrow = fromArtifact("contracts/EscrowV2", escrowAddress);
    const token = fromArtifact("@openzeppelin/contracts/token/ERC20/IERC20", pins.stakeToken);
    await rehearseHolds({ provider, pins, escrow, token, o4, v2, v3, vault, registry, nrv3, mav,
      disputeVerifier, paymentVerifier, rpc, impersonate, mined, failures, batch, execute, phase, cli,
      batches, originalWriters: before.disputeWriters, originalPaymentWriters: before.paymentWriters, log });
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
  const { provider, pins, escrow, token, o4, v2, v3, vault, registry, nrv3, mav, disputeVerifier, paymentVerifier,
    rpc, impersonate, mined, failures, batch, execute, phase, cli, batches, originalWriters, originalPaymentWriters, log } = ctx;
  const { AddressZero: zero, HashZero: empty } = constants;
  const encode = (types, values) => utils.defaultAbiCoder.encode(types, values);
  const method = utils.id("venmo"), usd = utils.id("USD"), share = utils.id("PEER_RELEASE_SHARE");
  const payee = utils.id("rehearsal payee"), reason = utils.id("weak day-0 evidence");
  const amount = BigNumber.from(40_000_000), rate = utils.parseEther("1"), window = 14 * 86400;
  // V2 and V3 share the live MultiAttestationVerifier: one added witness signs fulfilments, held proofs and disputes.
  const paymentWitness = Wallet.createRandom(), outsider = Wallet.createRandom();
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
    try {
      assert.equal(await mav.isWitness(outsider.address), false);
      await failures(required, []);
      await work();
    } finally {
      await mined(mav.removeWitness(paymentWitness.address));
      assert.deepEqual(await mav.witnesses(), originalWitnesses);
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
    return { hash: intents[0], recipient, taker, staked, paymentId, nullifier: nullifierOf(paymentId) };
  };
  const sign = (wallet, name, verifyingContract, type, fields, value) => wallet._signTypedData(
    { name, version: "1", chainId: 8453, verifyingContract },
    { [type]: fields.map(([name, type]) => ({ name, type })) }, value);
  const nullifierOf = (paymentId) => utils.solidityKeccak256(["bytes32", "bytes32"], [method, paymentId]);
  /** A payment proof in UPV5's format, which PaymentVerifier shares; only the verifying contract differs. */
  const paymentProof = async ({ hash, taker, signalTimestamp }, paymentId, settlementWindow, nullifiers, witness, verifyingContract,
    type = "PaymentAttestation") => {
    const data = encode(["tuple(bytes32,bytes32,uint256,bytes32,uint256,bytes32)",
      "tuple(bytes32,uint256,bytes32,bytes32,bytes32,uint256,uint256,uint256,bytes32,address)", "bytes", "bytes32[]"],
    [[method, payee, amount.div(10000), usd, (await clock()) * 1000, paymentId],
      [hash, amount, method, usd, payee, rate, signalTimestamp, 0, empty, taker], encode(["uint256", "bytes32"], [settlementWindow, reason]),
      nullifiers]);
    const dataHash = utils.keccak256(data);
    const signature = await sign(witness, "UnifiedPaymentVerifier", verifyingContract, type,
      [["intentHash", "bytes32"], ["releaseAmount", "uint256"], ["dataHash", "bytes32"]],
      { intentHash: hash, releaseAmount: amount, dataHash });
    return { signature, proof: encode(["tuple(bytes32,uint256,bytes32,bytes[],bytes,bytes)"], [[hash, amount, dataHash, [signature], data, "0x"]]) };
  };

  const fulfil = async (hold, policy) => {
    const { hash, recipient, taker, staked, paymentId, nullifier } = hold;
    const signalTimestamp = (await o4.getIntent(hash)).timestamp;
    const { proof } = await paymentProof({ ...hold, signalTimestamp }, paymentId, window, [nullifier], paymentWitness,
      pins.unifiedPaymentVerifierV5);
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
    return { ...hold, signalTimestamp, lock, net };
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
  /**
   * A fresh proof of a fulfilled hold's payment: a new payment ID's nullifier, then the fulfilment's nullifier as the
   * anchor PaymentVerifier requires last. Signed as a HeldPaymentAttestation for PaymentVerifier by the added witness unless
   * a test says otherwise.
   */
  const heldProof = async (hold, settlementWindow, { witness = paymentWitness, verifyingContract = paymentVerifier.address,
    anchorFirst = false, type = "HeldPaymentAttestation" } = {}) => {
    const freshId = utils.id(hold.paymentId + "/fresh"), fresh = nullifierOf(freshId);
    const nullifiers = anchorFirst ? [hold.nullifier, fresh] : [fresh, hold.nullifier];
    const { signature, proof } = await paymentProof(hold, freshId, settlementWindow, nullifiers, witness, verifyingContract, type);
    return { fresh, signature, entry: { intentHash: hold.hash, paymentProof: proof, data: "0x" } };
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
    const partial = await dispute(hold, share, disputeVerifier.address, paymentWitness);
    await mined(v3.submitDisputes([partial]));
    assert.ok((await claim()).sub(before).eq(quarter));
    const remainder = await vault.locks(hold.hash);
    assert.ok(remainder.amount.eq(quarter.mul(3)));
    assert.ok(remainder.maturesAt.eq(hold.lock.maturesAt));
    assert.equal(remainder.stakeOwner, hold.lock.stakeOwner);
    assert.equal((await v3.getProtection(hold.hash)).partiallyDisputed, true);
    // A second share claim is skipped, not reverted, so it never sinks a batch.
    const repeat = await mined(v3.submitDisputes([partial]));
    assert.deepEqual(repeat.events.filter((e) => e.event === "DisputeSkipped").map((e) => [e.args.intentHash, e.args.reason]),
      [[hold.hash, 1]]);
    assert.ok((await claim()).sub(before).eq(quarter));
    assert.ok((await vault.locks(hold.hash)).amount.eq(quarter.mul(3)));
    await mined(v3.submitDisputes([await dispute(hold, usd, disputeVerifier.address, paymentWitness)]));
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
    log("Quarter claims, a skipped repeat share and same-ID full disputes resolved both deferred and staked holds");

    const immediate = await open("held-now", v3);
    const valid = await heldProof(immediate, 0);
    for (const forged of [{ witness: outsider }, { verifyingContract: pins.unifiedPaymentVerifierV5 }, { type: "PaymentAttestation" }]) {
      await assert.rejects(v3.callStatic.proveHeldPayments([(await heldProof(immediate, 0, forged)).entry]), badSignature);
    }
    await assert.rejects(v3.callStatic.proveHeldPayments([(await heldProof(immediate, 0, { anchorFirst: true })).entry]),
      /UPV: Intent not fulfilled/);
    const invalidDispute = await dispute(immediate, usd, disputeVerifier.address, outsider);
    await assert.rejects(v3.callStatic.submitDisputes([invalidDispute]), badSignature);
    await assert.rejects(v3.callStatic.submitDisputes([{ ...invalidDispute, signatures: [valid.signature] }]), badSignature);
    await assertPaid(immediate, () => v3.proveHeldPayments([valid.entry]));
    assert.equal(await nrv3.intentHashByNullifier(valid.fresh), immediate.hash);
    const replay = await mined(v3.proveHeldPayments([valid.entry]));
    assert.deepEqual(replay.events.filter((e) => e.event === "ProofSkipped").map((e) => [e.args.intentHash, e.args.reason]),
      [[immediate.hash, 0]]);
    const scheduled = await open("held-later", v3);
    const unchanged = await mined(v3.proveHeldPayments([(await heldProof(scheduled, window)).entry]));
    const proven = unchanged.events.find((e) => e.event === "HeldPaymentProven");
    assert.ok(proven.args.dueAt.eq(scheduled.lock.maturesAt));
    assert.ok((await v3.getProtection(scheduled.hash)).releaseAt.eq(0));
    const sooner = await mined(v3.proveHeldPayments([(await heldProof(scheduled, 3600)).entry]));
    const future = (await provider.getBlock(sooner.blockNumber)).timestamp + 3600;
    assert.ok((await v3.getProtection(scheduled.hash)).releaseAt.eq(future));
    const payoutState = async () => Promise.all([
      token.balanceOf(scheduled.recipient), token.balanceOf(vault.address), claim(),
      vault.locks(scheduled.hash), vault.lockController(scheduled.hash), v3.getProtection(scheduled.hash),
    ]);
    const beforeRelease = await payoutState();
    const skipped = await mined(v3.release([scheduled.hash, immediate.hash]));
    // The scheduled hold is NOT_DUE (5). The immediate payout already closed its hold, so it is STALE (0).
    assert.deepEqual(skipped.events.filter((e) => e.event === "ReleaseSkipped").map((e) => [e.args.intentHash, e.args.reason]),
      [[scheduled.hash, 5], [immediate.hash, 0]]);
    assert.deepEqual(await payoutState(), beforeRelease);
    await assertClosed(v3, immediate.hash);
    await travel(future);
    await assertPaid(scheduled, () => v3.release([scheduled.hash]));
    assert.ok(scheduled.lock.maturesAt.gt(await clock()));
    log("Witness-signed held proofs released at once and on schedule; a full window changed nothing; " +
      "non-witness signers, other domains, the fulfilment type, a misplaced anchor and dispute reuse rejected; a replay was skipped");
    stillOpen = await open("survives-unmount", v3);
  });

  // A rollback never waits on degraded early release: unmount builds while PaymentVerifier lacks the rail.
  await mined(paymentVerifier.removePaymentMethod(method));
  assert.match(cli(["build", "unmount", "--out", batches]), /^WARN PaymentVerifier recorded payment methods: lacks recorded/m);
  assert.match(phase("mounted", 1), /^FAIL PaymentVerifier recorded payment methods/m);
  const [unmount] = batch("unmount");
  await mined(paymentVerifier.addPaymentMethod(method));
  await execute(unmount);
  phase("authorised");
  await withWitnesses("authorised", async () => { afterUnmount = await open("after-unmount", v2); });
  const refused = cli(["build", "deauthorise", "--out", batches], 1);
  assert.equal(refused.trim(), "Cannot deauthorise with open V3 protections: " + stillOpen.hash);
  await assertPaid(stillOpen, () => v3.connect(maker).waive([stillOpen.hash]));
  for (const call of batch("deauthorise")) await execute(call);
  await mined(o4.setSignalPolicy(originalSignalPolicy));
  phase("untouched");
  assert.deepEqual(await registry.getWriters(), originalWriters);
  assert.deepEqual(await nrv3.getWriters(), originalPaymentWriters);
  log("Unmount restored V2 routing; deauthorise waited for the last V3 hold and restored writer order");

  await travel(Math.max(...[v2Stake, v2Release, afterUnmount].map((h) => h.lock.maturesAt.toNumber())));
  const freeBefore = await vault.freeStake(v2Stake.taker);
  await mined(v2.release([v2Stake.hash, v2Release.hash, afterUnmount.hash]));
  assert.ok((await vault.freeStake(v2Stake.taker)).sub(freeBefore).eq(v2Stake.lock.amount));
  for (const hold of [v2Release, afterUnmount]) assert.ok((await token.balanceOf(hold.recipient)).eq(hold.net));
  for (const hold of [v2Stake, v2Release, afterUnmount]) await assertClosed(v2, hold.hash);
  log("Remaining V2 payouts released at maturity and locked stake returned to free stake");
}
