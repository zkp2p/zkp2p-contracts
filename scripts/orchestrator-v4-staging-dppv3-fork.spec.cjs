const assert = require("node:assert/strict");
const { test } = require("node:test");

// Decide before loading Hardhat/config/dotenv. Never discover a fork URL from a local file.
test("staging DPPV3 deployment, authorisation, mount and reversal on a local anvil fork", {
  skip: process.env.O4_DPPV3_FORK_RPC_URL ? false : "O4_DPPV3_FORK_RPC_URL is unset",
}, async () => {
  // Every write below is impersonated. Refuse anything but a local anvil before the first request.
  const url = new URL(process.env.O4_DPPV3_FORK_RPC_URL);
  assert.ok(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname), "O4_DPPV3_FORK_RPC_URL must be a local anvil");
  const { Contract, VoidSigner, providers, utils } = require("ethers");
  const provider = new providers.StaticJsonRpcProvider({ url: url.href, timeout: 900_000 }, 8453);
  assert.match(await provider.send("web3_clientVersion", []), /^anvil\//, "O4_DPPV3_FORK_RPC_URL must be anvil");
  assert.equal(Number(await provider.send("eth_chainId", [])), 8453, "Expected a Base fork");
  require("ts-node/register/transpile-only");
  process.env.HARDHAT_CONFIG = require.resolve("./fixtures/dppv3-fork.config.cjs");
  process.env.HARDHAT_NETWORK = "hardhat";
  // Only the provider is the fork's; artifacts, records and the configuration are this checkout's.
  const hre = require("hardhat"), fork = { ...hre, ethers: { provider } };
  const { mkdtempSync, readFileSync, rmSync } = require("node:fs");
  const { tmpdir } = require("node:os");
  const { join } = require("node:path");
  const { inspect, verifySuite, verifyStagingDppv3, TransactionJournal } = require("./deploy-orchestrator-v4.ts");
  const { STAGING_ALLOWANCE } = require("./orchestrator-v4-provenance.ts");
  const { deployDppv3Stack } = require("./fixtures/dppv3-stack.cjs");
  const manifest = JSON.parse(readFileSync("deployments/outputs/orchestrator-v4-base_staging.json")), c = manifest.configuration;
  const allowance = JSON.parse(readFileSync(STAGING_ALLOWANCE));
  const directory = mkdtempSync(join(tmpdir(), "o4-staging-dppv3-fork-"));
  const restore = await provider.send("evm_snapshot", []);
  const mined = async (transaction) => assert.equal((await (await transaction).wait()).status, 1);
  try {
    await provider.send("anvil_impersonateAccount", [c.governance]);
    await provider.send("anvil_setBalance", [c.governance, utils.hexValue(utils.parseEther("10"))]);
    const owner = provider.getSigner(c.governance);
    const { pins } = await deployDppv3Stack(manifest, allowance.upv5Cutover, owner);
    const v3 = pins.stack.disputeProtectionPolicyV3.address, v2 = manifest.contracts.DisputeProtectionPolicyV2.address;
    const paymentVerifier = pins.stack.paymentVerifier.address;
    const vault = new Contract(manifest.contracts.StakeVaultV2.address, ["function setController(address,bool)"], owner);
    const writable = ["function addWritePermission(address)", "function removeWritePermission(address)"];
    const writers = new Contract(c.existing.DisputeNullifierRegistry.address, writable, owner);
    const paymentWriters = new Contract(allowance.upv5Cutover.nullifierRegistryV3.address, writable, owner);
    const o4 = new Contract(manifest.contracts.OrchestratorV4.address, ["function setSettlementPolicy(address)"], owner);
    const invalid = /Staging DPPV3 state is not untouched, authorised or mounted/;
    const classify = async () => verifyStagingDppv3(fork, manifest, pins, await inspect(fork, c), allowance, true);
    // The whole read-only staging gate, with and without the V3 pins.
    const run = async (value) => {
      const journal = new TransactionJournal(join(directory, "base_staging.verification"), structuredClone(manifest), new VoidSigner(c.signer, provider));
      await verifySuite(fork, journal, true, allowance, value);
      return journal.manifest.verification.dppv3;
    };
    const verify = async (state) => {
      assert.deepEqual(await run(pins), { state, ...pins });
      console.log(`Staging DPPV3 fork verification: ${state}`);
    };
    const unpinned = { ...pins, stack: null };
    await verify("untouched");
    await mined(vault.setController(v3, true));
    await assert.rejects(classify(), invalid);
    await mined(writers.addWritePermission(v3));
    for (const value of [undefined, unpinned]) await assert.rejects(run(value), /Dispute writer set changed/);
    await assert.rejects(classify(), invalid);
    await mined(paymentWriters.addWritePermission(paymentVerifier));
    for (const value of [undefined, unpinned]) await assert.rejects(run(value), /UPV5 must be the only NullifierRegistryV3 writer/);
    await verify("authorised");
    await mined(o4.setSettlementPolicy(v3));
    for (const value of [undefined, unpinned]) await assert.rejects(run(value), /UPV5 must be the only NullifierRegistryV3 writer/);
    await verify("mounted");
    await mined(o4.setSettlementPolicy(v2));
    assert.equal((await classify()).state, "authorised");
    await mined(paymentWriters.removeWritePermission(paymentVerifier));
    await assert.rejects(classify(), invalid);
    await mined(writers.removeWritePermission(v3));
    await assert.rejects(classify(), invalid);
    await mined(vault.setController(v3, false));
    await verify("untouched");
  } finally {
    try { await provider.send("anvil_stopImpersonatingAccount", [c.governance]); }
    finally {
      assert.equal(await provider.send("evm_revert", [restore]), true);
      rmSync(directory, { recursive: true, force: true });
    }
  }
});
