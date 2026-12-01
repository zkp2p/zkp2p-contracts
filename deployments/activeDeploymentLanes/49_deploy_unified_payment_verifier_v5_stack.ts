import * as assert from "node:assert/strict";
import { Contract } from "ethers";
import type { HardhatRuntimeEnvironment } from "hardhat/types";
import type { DeployFunction, Deployment } from "hardhat-deploy/types";

import {
  LIVE_FLAGS, TAG, Upv5AttestationCheck, Upv5OwnershipStage, Upv5StackBindings, assertUpv5RoutesActive, assertUpv5Stack,
  createUpv5StackLane, readUpv5Stack,
} from "../../deploy/49_deploy_unified_payment_verifier_v5_stack";
import { assertDeploymentMatchesChain } from "../canonicalDeployment";
import { recordedDppv3PaymentVerifier, upv5NullifierWriters } from "../dppv3Release";
import { UPV5_DEPLOYMENT_NAMES, Upv5DeploymentName, Upv5Network, lower, sameAddress, upv5ReleasePins } from "../upv5Cutover";

export { TAG, LIVE_FLAGS };

const READ_ABI = {
  registry: ["function getPaymentMethods() view returns (bytes32[])", "function getVerifier(bytes32) view returns (address)"],
  writers: ["function getWriters() view returns (address[])"],
  methods: ["function getPaymentMethods() view returns (bytes32[])"],
};

// createUpv5StackLane always assigns skip; DeployFunction only types it as optional.
const historicalLane = createUpv5StackLane() as DeployFunction & { skip: (hre: HardhatRuntimeEnvironment) => Promise<boolean> };

const read = (hre: HardhatRuntimeEnvironment, address: string, abi: string[]) => new Contract(address, abi, hre.ethers.provider);

/** NullifierRegistryV3's writers with lane 50's PaymentVerifier, which the DPPV3 authorise batch adds, read as UPV5's. */
function upv5Writers(hre: HardhatRuntimeEnvironment, writers: string[], upv5: string): string[] {
  const network = hre.deployments.getNetworkName();
  return upv5NullifierWriters(writers, upv5, recordedDppv3PaymentVerifier(hre.config.paths.deployments, network));
}

async function stackRecords(hre: HardhatRuntimeEnvironment): Promise<Record<Upv5DeploymentName, Deployment> | null> {
  const found = await Promise.all(UPV5_DEPLOYMENT_NAMES.map((name) => hre.deployments.getOrNull(name)));
  if (found.every((record) => record === null)) return null;
  const [NullifierRegistryV3, UnifiedPaymentVerifierV5, DisputeVerifierV2] = found;
  if (!NullifierRegistryV3 || !UnifiedPaymentVerifierV5 || !DisputeVerifierV2) {
    const missing = UPV5_DEPLOYMENT_NAMES.filter((_, index) => found[index] === null);
    throw new Error(`UPV5 stack records incomplete (missing ${missing.join(", ")}); resume with DEPLOY_ACTIVE_TAG=${TAG}`);
  }
  return { NullifierRegistryV3, UnifiedPaymentVerifierV5, DisputeVerifierV2 };
}

function expectedArgs(name: Upv5DeploymentName, bindings: Upv5StackBindings, governance: string, nullifierRegistryV3: string) {
  if (name === Upv5DeploymentName.NullifierRegistryV3) return [bindings.nullifierRegistryV2];
  if (name === Upv5DeploymentName.UnifiedPaymentVerifierV5) {
    return [bindings.orchestratorRegistry, nullifierRegistryV3, bindings.attestationVerifier];
  }
  return [governance, nullifierRegistryV3, bindings.disputeAttestationVerifier];
}

/**
 * Lane 49's untagged re-verification, unchanged except that NullifierRegistryV3 may also list lane 50's
 * PaymentVerifier after UPV5. Like the historical check, it reads only bindings that cannot change, governance
 * ownership, and that each attestation verifier is deployed, and never obtains an account.
 */
export async function verifyRecordedUpv5Stack(hre: HardhatRuntimeEnvironment, network: Upv5Network): Promise<boolean> {
  const records = await stackRecords(hre);
  if (!records) return false;
  const pins = upv5ReleasePins(network);
  const blockTag = await hre.ethers.provider.getBlockNumber();
  for (const name of UPV5_DEPLOYMENT_NAMES) await assertDeploymentMatchesChain(hre, records[name], name, name, blockTag);
  const bindings: Upv5StackBindings = {
    orchestratorRegistry: pins.orchestratorRegistry, nullifierRegistryV2: pins.nullifierRegistryV2,
    attestationVerifier: pins.multiAttestationVerifier, disputeAttestationVerifier: pins.disputeAttestationVerifier,
    upv4Methods: [],
  };
  for (const name of UPV5_DEPLOYMENT_NAMES) {
    const args = expectedArgs(name, bindings, pins.governance, records.NullifierRegistryV3.address);
    assert.deepEqual((records[name].args ?? []).map((arg: unknown) => lower(String(arg))), args.map(lower), `${name} record args mismatch`);
  }
  const registry = read(hre, pins.paymentVerifierRegistry, READ_ABI.registry);
  const methods: string[] = await registry.getPaymentMethods({ blockTag });
  const verifiers: string[] = await Promise.all(methods.map((method) => registry.getVerifier(method, { blockTag })));
  const routed = methods.filter((_, index) => sameAddress(verifiers[index], records.UnifiedPaymentVerifierV5.address));
  const snapshot = await readUpv5Stack(hre, records, blockTag);
  const writers = upv5Writers(hre, snapshot.nullifierRegistryV3.writers, records.UnifiedPaymentVerifierV5.address);
  assertUpv5Stack({ ...snapshot, nullifierRegistryV3: { ...snapshot.nullifierRegistryV3, writers } }, bindings, pins.chainId,
    pins.deployer, pins.governance, Upv5OwnershipStage.Handover, routed, Upv5AttestationCheck.Deployed);
  return true;
}

/** Lane 49's `upv5RoutesActive`, accepting lane 50's PaymentVerifier as NullifierRegistryV3's writer after UPV5. */
export async function upv5RoutesActive(hre: HardhatRuntimeEnvironment): Promise<boolean> {
  const record = await hre.deployments.getOrNull(Upv5DeploymentName.UnifiedPaymentVerifierV5);
  if (!record) return false;
  const v3Record = await hre.deployments.get(Upv5DeploymentName.NullifierRegistryV3);
  const options = { blockTag: await hre.ethers.provider.getBlockNumber() };
  const registry = read(hre, (await hre.deployments.get("PaymentVerifierRegistry")).address, READ_ABI.registry);
  const registryMethods: string[] = await registry.getPaymentMethods(options);
  const routedVerifiers: string[] = await Promise.all(registryMethods.map((method) => registry.getVerifier(method, options)));
  if (registryMethods.length > 0 && !routedVerifiers.some((verifier) => sameAddress(verifier, record.address))) return false;
  const writers = async (address: string): Promise<string[]> => read(hre, address, READ_ABI.writers).getWriters(options);
  const legacy = await hre.deployments.getOrNull("NullifierRegistry");
  return assertUpv5RoutesActive({
    routedVerifiers, registryMethods,
    upv5Methods: await read(hre, record.address, READ_ABI.methods).getPaymentMethods(options),
    nullifierRegistryV2Writers: await writers((await hre.deployments.get("NullifierRegistryV2")).address),
    nullifierRegistryV3Writers: upv5Writers(hre, await writers(v3Record.address), record.address),
    legacyNullifierWriters: legacy ? await writers(legacy.address) : [],
  }, record.address);
}

/**
 * Lane 49 executed on Base staging and Base on 2026-11-25 and is pinned. This wrapper is mounted under its filename.
 * Untagged runs on those networks use the re-verification above; everything else (tagged runs, flag misuse, local
 * networks) delegates to the historical lane, whose tagged re-run still requires UPV5 to be V3's only writer.
 */
const lane: DeployFunction = async (hre) => historicalLane(hre);
lane.skip = async (hre) => {
  const network = Object.values(Upv5Network).find((candidate) => candidate === hre.deployments.getNetworkName());
  if (!network || process.env.DEPLOY_ACTIVE_TAG === TAG || process.env[LIVE_FLAGS[network]] !== undefined) {
    return historicalLane.skip(hre);
  }
  await verifyRecordedUpv5Stack(hre, network);
  return true;
};
lane.tags = historicalLane.tags;

export default lane;
