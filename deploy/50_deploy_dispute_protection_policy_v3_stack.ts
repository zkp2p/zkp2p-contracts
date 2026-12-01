import * as assert from "node:assert/strict";
import { Contract } from "ethers";
import type { ContractTransaction } from "ethers";
import type { HardhatRuntimeEnvironment } from "hardhat/types";
import type { DeployFunction } from "hardhat-deploy/types";
import { assertDeploymentMatchesChain } from "../deployments/canonicalDeployment";
import {
  DPPV3_ARTIFACTS, DPPV3_NAMES, Dppv3Addresses, Dppv3DeploymentName, Dppv3Network, Dppv3Phase, assertDppv3Addresses,
  assertPinnedRecords, dppv3Record, dppv3ReleasePins, expectedDppv3Args, mapDppv3Names, matchesDppv3Args, readDppv3Records,
  recordedPaymentMethods,
} from "../deployments/dppv3Release";
import {
  evaluateDppv3Predecessors, loadDppv3Artifact, readDppv3Predecessors, requireDppv3Checks, resolveGovernance, verifyDppv3,
} from "../deployments/dppv3Verification";
import { waitForDeploymentDelay } from "../deployments/helpers";
import { lower, sameAddress } from "../deployments/upv5Cutover";
import { RETIRED_DEPLOYERS } from "../utils/deployerKeys";

export const TAG = "50_deploy_dispute_protection_policy_v3_stack";
export const LIVE_FLAGS = {
  base: "ENABLE_BASE_DPPV3_STACK_DEPLOYMENT", base_staging: "ENABLE_STAGING_DPPV3_STACK_DEPLOYMENT",
} as const;

function liveNetwork(hre: HardhatRuntimeEnvironment) {
  return Object.values(Dppv3Network).find((network) => network === hre.deployments.getNetworkName());
}

async function verifyRecordedStack(hre: HardhatRuntimeEnvironment, network: Dppv3Network) {
  const dir = hre.config.paths.deployments;
  const records = readDppv3Records(dir, network);
  if (!records) return;
  assertPinnedRecords(dir, network);
  const pins = dppv3ReleasePins(network), provider = hre.ethers.provider;
  assert.equal((await provider.getNetwork()).chainId, pins.chainId, "Base chainId mismatch");
  const blockTag = await provider.getBlockNumber();
  const addresses = mapDppv3Names((name) => records[name].address);
  for (const name of DPPV3_NAMES) {
    const record = await hre.deployments.get(name);
    assert.ok(sameAddress(record.address, addresses[name]), `${name} deployment address mismatch`);
    await assertDeploymentMatchesChain(hre, record, name, DPPV3_ARTIFACTS[name].contract, blockTag);
    assert.ok(matchesDppv3Args(records[name].args, expectedDppv3Args(name, pins, addresses)), `${name} record args mismatch`);
    const contract = new Contract(record.address, record.abi, provider);
    assert.ok(sameAddress(await contract.owner({ blockTag }), pins.governance), `${name} owner mismatch`);
    if (name === Dppv3DeploymentName.DisputeProtectionPolicyV3) {
      for (const [field, expected] of Object.entries({ stakeVault: pins.stakeVaultV2,
        disputeNullifierRegistry: pins.disputeNullifierRegistry, orchestratorRegistry: pins.orchestratorRegistry })) {
        assert.ok(sameAddress(await contract[field]({ blockTag }), expected), `${name} ${field} mismatch`);
      }
    }
    if (name === Dppv3DeploymentName.DisputeVerifierV2ForDppV3 || name === Dppv3DeploymentName.PaymentVerifier) {
      assert.ok(sameAddress(await contract.nullifierRegistry({ blockTag }), pins.nullifierRegistryV3), `${name} nullifierRegistry mismatch`);
    }
    if (name === Dppv3DeploymentName.PaymentVerifier) {
      assert.ok(sameAddress(await contract.orchestratorRegistry({ blockTag }), pins.orchestratorRegistry), `${name} orchestratorRegistry mismatch`);
    }
  }
}

async function deployOrResume(hre: HardhatRuntimeEnvironment, network: Dppv3Network, block: number, upv5Methods: string[]) {
  const pins = dppv3ReleasePins(network);
  const addresses: Partial<Dppv3Addresses> = {};
  const existing = await Promise.all(DPPV3_NAMES.map((name) => hre.deployments.getOrNull(name)));
  for (const [index, record] of existing.entries()) {
    if (!record) continue;
    const name = DPPV3_NAMES[index];
    addresses[name] = dppv3Record(name, record).address;
  }
  assertDppv3Addresses(pins, Object.values(addresses));
  for (const [index, record] of existing.entries()) {
    if (!record) continue;
    const name = DPPV3_NAMES[index];
    assert.ok(matchesDppv3Args(record.args, expectedDppv3Args(name, pins, addresses)), `${name} record args mismatch`);
    await assertDeploymentMatchesChain(hre, record, name, DPPV3_ARTIFACTS[name].contract, block);
  }
  for (const [index, name] of DPPV3_NAMES.entries()) {
    if (existing[index]) continue;
    const args = expectedDppv3Args(name, pins, addresses);
    const linkedData = name === Dppv3DeploymentName.PaymentVerifier ? { paymentMethods: [...upv5Methods] } : undefined;
    const record = await hre.deployments.deploy(name, {
      contract: DPPV3_ARTIFACTS[name].contract, from: pins.deployer, args, log: true, linkedData,
    });
    addresses[name] = record.address;
    assertDppv3Addresses(pins, Object.values(addresses));
    await waitForDeploymentDelay(hre);
  }
  const records = readDppv3Records(hre.config.paths.deployments, network);
  assert.ok(records, "Missing lane 50 records after deployment");
  return records;
}

async function send(hre: HardhatRuntimeEnvironment, pending: Promise<ContractTransaction>, label: string) {
  assert.equal((await (await pending).wait()).status, 1, `${label} failed`);
  await waitForDeploymentDelay(hre);
}

const includes = (methods: string[], method: string) => methods.some((candidate) => lower(candidate) === lower(method));

/**
 * While the deployer still owns PaymentVerifier, gives it exactly UPV5's payment methods (resuming a partial copy) and
 * requires its set to equal UPV5's live set, and to hold every method lane 50 recorded, before any handover. Once
 * governance owns it, method drift is governance's to fix and `yarn dppv3` reports it.
 */
async function fillPaymentVerifier(hre: HardhatRuntimeEnvironment, paymentVerifier: Contract, upv5: Contract,
  upv5Methods: string[], recorded: string[], deployer: string, governance: string) {
  let blockTag = await hre.ethers.provider.getBlockNumber();
  const owner: string = await paymentVerifier.owner({ blockTag });
  if (!sameAddress(owner, deployer)) {
    assert.ok(sameAddress(owner, governance), "PaymentVerifier owner mismatch");
    return;
  }
  const current: string[] = await paymentVerifier.getPaymentMethods({ blockTag });
  assert.ok(current.every((method) => includes(upv5Methods, method)), "PaymentVerifier has a payment method UnifiedPaymentVerifierV5 lacks");
  const signer = paymentVerifier.connect(await hre.ethers.getSigner(deployer));
  for (const method of upv5Methods.filter((candidate) => !includes(current, candidate))) {
    await send(hre, signer.addPaymentMethod(method), `PaymentVerifier.addPaymentMethod(${method})`);
  }
  blockTag = await hre.ethers.provider.getBlockNumber();
  const [held, live]: string[][] = await Promise.all([paymentVerifier.getPaymentMethods({ blockTag }), upv5.getPaymentMethods({ blockTag })]);
  assert.ok(held.length === live.length && live.every((method) => includes(held, method)),
    "PaymentVerifier's payment methods must equal UnifiedPaymentVerifierV5's before the handover; rerun the lane");
  assert.ok(recorded.every((method) => includes(held, method)), "PaymentVerifier lacks a payment method lane 50 recorded");
}

async function handOver(hre: HardhatRuntimeEnvironment, contract: Contract, name: Dppv3DeploymentName, deployer: string, governance: string) {
  const owner: string = await contract.owner({ blockTag: await hre.ethers.provider.getBlockNumber() });
  if (sameAddress(owner, governance)) return;
  assert.ok(sameAddress(owner, deployer), `${name} owner mismatch`);
  await send(hre, contract.connect(await hre.ethers.getSigner(deployer)).transferOwnership(governance), `${name} ownership transfer`);
}

export function createDppv3StackLane(): DeployFunction {
  const func: DeployFunction = async (hre) => {
    const network = liveNetwork(hre);
    if (!network) return;
    assert.equal(process.env.DEPLOY_ACTIVE_TAG, TAG, `Lane 50 requires DEPLOY_ACTIVE_TAG=${TAG}`);
    assert.equal(process.env[LIVE_FLAGS[network]], "true", `Lane 50 on ${network} requires ${LIVE_FLAGS[network]}=true`);
    const pins = dppv3ReleasePins(network), provider = hre.ethers.provider;
    assert.equal((await provider.getNetwork()).chainId, pins.chainId, "Base chainId mismatch");
    const [deployer] = await hre.getUnnamedAccounts();
    assert.ok(deployer, "No deployer configured");
    assert.ok(!RETIRED_DEPLOYERS.some((retired) => sameAddress(retired, deployer)), "Lane 50 refuses a retired deployer");
    assert.ok(sameAddress(deployer, pins.deployer), "Lane 50 deployer mismatch");
    assertPinnedRecords(hre.config.paths.deployments, network);
    const artifacts = mapDppv3Names((name) => loadDppv3Artifact(hre.config.paths.root, name));
    const block = await provider.getBlockNumber();
    const snapshot = await readDppv3Predecessors(provider, pins, block);
    requireDppv3Checks(evaluateDppv3Predecessors(snapshot, pins, Dppv3Phase.Untouched, null));
    await resolveGovernance(provider, snapshot.o4Owner, block);

    const records = await deployOrResume(hre, network, block, snapshot.upv5Methods);
    const contracts = mapDppv3Names((name) => new Contract(records[name].address, artifacts[name].abi, provider));
    const upv5 = new Contract(pins.unifiedPaymentVerifierV5, ["function getPaymentMethods() view returns (bytes32[])"], provider);
    await fillPaymentVerifier(hre, contracts.PaymentVerifier, upv5, snapshot.upv5Methods, recordedPaymentMethods(records), deployer,
      pins.governance);
    if (!sameAddress(deployer, pins.governance)) {
      for (const name of [Dppv3DeploymentName.EnclaveAttestationVerifier, Dppv3DeploymentName.PaymentVerifier]) {
        await handOver(hre, contracts[name], name, deployer, pins.governance);
      }
    }
    const result = await verifyDppv3(provider, pins, records, artifacts, Dppv3Phase.Untouched, await provider.getBlockNumber());
    requireDppv3Checks(result.checks);
  };
  func.skip = async (hre) => {
    const network = liveNetwork(hre);
    if (!network) return true;
    if (process.env.DEPLOY_ACTIVE_TAG === TAG) return false;
    if (Object.values(LIVE_FLAGS).some((flag) => process.env[flag] !== undefined)) {
      throw new Error(`Lane 50 deployment flags require DEPLOY_ACTIVE_TAG=${TAG}`);
    }
    await verifyRecordedStack(hre, network);
    return true;
  };
  func.tags = [TAG, "DisputeProtectionPolicyV3Stack"];
  return func;
}

export default createDppv3StackLane();
