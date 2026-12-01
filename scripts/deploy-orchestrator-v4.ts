import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { BigNumber, Contract, ContractFactory, VoidSigner, Wallet, constants, providers, utils } from "ethers";
import type { HardhatRuntimeEnvironment } from "hardhat/types";
import { SourceVerificationError, verifySources } from "./verify-orchestrator-v4-source";
import { zeroImmutableValues } from "../deployments/canonicalDeployment";
import { STAGING_ALLOWANCE, STAGING_DPPV3, assertReleaseProvenance, releasePaths } from "./orchestrator-v4-provenance";

const ZERO = constants.AddressZero;
const REQUIRED_REGISTRY_OWNERS = ["OrchestratorRegistry", "PaymentVerifierRegistry", "NullifierRegistryV2", "DisputeNullifierRegistry"] as const;
export const NEW_CONTRACTS = {
  StakeVaultV2: "StakeVaultV2",
  AddressGroupRegistryV4: "AddressGroupRegistry",
  WhitelistPolicyV2: "WhitelistPolicyV2",
  IntentSignalPolicy: "IntentSignalPolicy",
  DisputeProtectionPolicyV2: "DisputeProtectionPolicyV2",
  UnifiedPaymentVerifierV4: "UnifiedPaymentVerifierV4",
  OrchestratorV4: "OrchestratorV4",
  ProtocolViewerV4: "ProtocolViewerV4",
} as const;
type NewName = keyof typeof NEW_CONTRACTS;
type Pin = { address: string; artifact: string; runtimeCodeHash: string; deploymentTransaction: string; deploymentBlock: number };
export type ReleaseConfig = {
  version: 1; environment: "base_staging" | "base"; chainId: number; signer: string; governance: string; gatingService: string;
  existing: Record<string, Pin>; stakeToken: string; protocolFee: string; protocolFeeRecipient: string;
  allowMultipleIntents: boolean; predecessorHook: string; paymentMethods: Array<{ method: string; currencies: string[] }>;
  retainedDisputeWriters: string[]; attestationWitnesses: string[]; attestationThreshold: string; baselineBlock: number;
  legacyDrainCheckpoints: Array<{ contract: string; intentCounter: string; indexedBlock: number }>;
  legacyWhitelistCheckpoint: { indexedBlock: number; enabled: Array<{ escrow: string; depositId: string; paymentMethod: string }> };
};
const UPV5_CUTOVER_PINS = ["nullifierRegistryV3", "unifiedPaymentVerifierV5", "disputeVerifierV2"] as const;
/** Reviewed staging changes made after activation: the bonded-release signal policy and arbitrator, added witnesses, retired predecessor, and the UPV5 cutover stack pinned by runtime code. */
export type StagingAllowance = { signalPolicy: { address: string; runtimeCodeHash: string }; arbitrator: { address: string; runtimeCodeHash: string }; attestationWitnesses: string[]; retiredPredecessor: { address: string }; upv5Cutover: Record<typeof UPV5_CUTOVER_PINS[number], { address: string; runtimeCodeHash: string }> };
type Receipt = { blockNumber: number; blockHash: string; transactionHash: string; gasUsed: string; effectiveGasPrice: string };
type Transaction = { step: string; hash: string; nonce: number; to: string | null; data: string; value: string; receipt: Receipt | null };
type NewContract = { address: string; artifact: string; constructorArguments: unknown[]; transactionHash: string; deploymentBlock: number; runtimeCodeHash: string };
export const DRAIN_QUERY = 'query { Intent(where:{status:{_eq:"SIGNALED"}},limit:1000){intentHash orchestratorAddress status} chain_metadata{latest_processed_block} }';
export type DrainEvidence = {
  pausedAtBlock: number; query: string;
  response: { data: { Intent: Array<{ intentHash: string; orchestratorAddress: string; status: string }>; chain_metadata: Array<{ latest_processed_block: number }> } };
  legacySignals: Record<string, Array<{ transactionHash: string; logIndex: number; unlock?: { transactionHash: string; logIndex: number } }>>;
};
type PrivateDeposit = { escrow: string; depositId: string };
type StagingPublicPrivateDepositAcceptance = {
  checkedAtBlock: number; predecessorPolicy: string; whitelistPolicy: string;
  acknowledgement: string; acceptedDeposits: PrivateDeposit[];
};
export type Manifest = {
  version: 1; sourceCommit: string; executionToolCommit?: string; configurationHash: string; configuration: ReleaseConfig;
  baseline: Awaited<ReturnType<typeof inspect>>; transactions: Transaction[]; activationDrainEvidence: DrainEvidence | null;
  contracts: Partial<Record<NewName, NewContract>>; verification: Record<string, unknown>; governanceTransactions: Array<{ to: string; data: string; value: string }>;
  stagingPublicPrivateDepositAcceptances?: StagingPublicPrivateDepositAcceptance[];
};
class ReleaseError extends Error {}
function check(condition: unknown, message: string): asserts condition { if (!condition) throw new ReleaseError(message); }
const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
const equal = (a: unknown, b: unknown): boolean => JSON.stringify(a).toLowerCase() === JSON.stringify(b).toLowerCase();
const hash = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function atomicJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
}

export function validateConfig(value: unknown): asserts value is ReleaseConfig {
  check(typeof value === "object" && value !== null, "Configuration must be an object");
  const c = value as ReleaseConfig;
  check(c.version === 1 && ["base_staging", "base"].includes(c.environment), "Unsupported release configuration");
  check(Number.isSafeInteger(c.chainId) && c.chainId > 0, "Invalid configured chain ID");
  for (const name of ["signer", "governance", "gatingService", "stakeToken", "protocolFeeRecipient", "predecessorHook"] as const)
    check(typeof c[name] === "string" && utils.isAddress(c[name]) && !same(c[name], ZERO), `Invalid configured ${name}`);
  if (c.environment === "base_staging") check(same(c.signer, c.governance), "Staging governance must be its verified signer");
  check(typeof c.protocolFee === "string" && /^\d+$/.test(c.protocolFee) && BigNumber.from(c.protocolFee).lte("50000000000000000"), "Invalid protocol fee");
  check(typeof c.allowMultipleIntents === "boolean", "Missing allowMultipleIntents setting");
  check(c.existing && typeof c.existing === "object", "Missing reused contract pins");
  for (const name of ["EscrowV2", "EscrowRegistry", "OrchestratorRegistry", "PaymentVerifierRegistry", "RelayerRegistry", "NullifierRegistryV2", "DisputeNullifierRegistry", "DisputeVerifier", "MultiAttestationVerifier", "OrchestratorV3", "UnifiedPaymentVerifierV3", "Orchestrator", "PredecessorWhitelistPolicy"]) {
    const pin = c.existing[name];
    check(pin && utils.isAddress(pin.address) && !same(pin.address, ZERO) && /^0x[\da-f]{64}$/i.test(pin.runtimeCodeHash), `Invalid ${name} pin`);
    check(typeof pin.artifact === "string" && /^0x[\da-f]{64}$/i.test(pin.deploymentTransaction) && Number.isSafeInteger(pin.deploymentBlock), `Missing ${name} provenance`);
  }
  check(Array.isArray(c.paymentMethods) && c.paymentMethods.length > 0, "Empty payment catalog");
  const bytes32 = (v: string): boolean => typeof v === "string" && /^0x[\da-f]{64}$/i.test(v);
  for (const method of c.paymentMethods) check(bytes32(method.method) && method.currencies.length > 0 && method.currencies.every(bytes32), "Invalid payment method/currency");
  check(new Set(c.paymentMethods.map((m) => m.method.toLowerCase())).size === c.paymentMethods.length, "Duplicate payment method");
  for (const list of [c.retainedDisputeWriters, c.attestationWitnesses]) check(Array.isArray(list) && list.length > 0 && list.every(utils.isAddress), "Invalid writer/witness list");
  check(typeof c.attestationThreshold === "string" && /^[1-9]\d*$/.test(c.attestationThreshold), "Invalid witness threshold");
  check(Array.isArray(c.legacyDrainCheckpoints) && c.legacyDrainCheckpoints.length > 0, "Missing reviewed legacy drain checkpoints");
  for (const checkpoint of c.legacyDrainCheckpoints) check(c.existing[checkpoint.contract] && /^\d+$/.test(checkpoint.intentCounter) && Number.isSafeInteger(checkpoint.indexedBlock), "Invalid legacy drain checkpoint");
  check(c.legacyDrainCheckpoints.some((checkpoint) => checkpoint.contract === "Orchestrator"), "V1 drain checkpoint is required");
  const privacy = c.legacyWhitelistCheckpoint;
  check(privacy && Number.isSafeInteger(privacy.indexedBlock) && privacy.indexedBlock > 0 && Array.isArray(privacy.enabled), "Missing reviewed private-deposit checkpoint");
  for (const row of privacy.enabled) check(utils.isAddress(row.escrow) && typeof row.depositId === "string" && /^\d+$/.test(row.depositId) && bytes32(row.paymentMethod), "Invalid private-deposit checkpoint row");
  check(new Set(privacy.enabled.map((row) => `${row.escrow.toLowerCase()}:${row.depositId}:${row.paymentMethod.toLowerCase()}`)).size === privacy.enabled.length, "Duplicate private-deposit checkpoint row");
}

export function validateStagingAllowance(value: unknown, c: ReleaseConfig): asserts value is StagingAllowance {
  check(typeof value === "object" && value !== null, "Staging allowance must be an object");
  check(c.environment === "base_staging", "Staging allowance is staging-only");
  const allowance = value as StagingAllowance;
  for (const name of ["signalPolicy", "arbitrator"] as const) {
    const pin = allowance[name];
    check(pin && utils.isAddress(pin.address) && !same(pin.address, ZERO) && /^0x[\da-f]{64}$/i.test(pin.runtimeCodeHash), `Invalid staging allowance ${name} pin`);
  }
  const witnesses = allowance.attestationWitnesses;
  check(Array.isArray(witnesses) && witnesses.every((w) => utils.isAddress(w) && !same(w, ZERO)) && new Set(witnesses.map((w) => w.toLowerCase())).size === witnesses.length, "Invalid staging allowance witnesses");
  const predecessor = allowance.retiredPredecessor;
  check(predecessor && utils.isAddress(predecessor.address) && !same(predecessor.address, ZERO) && same(predecessor.address, c.existing.OrchestratorV3.address), "Invalid staging allowance retired predecessor");
  const cutover = allowance.upv5Cutover;
  check(typeof cutover === "object" && cutover !== null && UPV5_CUTOVER_PINS.every((name) => {
    const pin = cutover[name];
    return pin && utils.isAddress(pin.address) && !same(pin.address, ZERO) && /^0x[\da-f]{64}$/i.test(pin.runtimeCodeHash);
  }) && new Set(UPV5_CUTOVER_PINS.map((name) => cutover[name].address.toLowerCase())).size === UPV5_CUTOVER_PINS.length, "Invalid staging allowance UPV5 cutover pins");
}

/**
 * Staging's UPV5 cutover moved every route from UPV4 to UPV5, the sole payment-writer role from UPV4 on
 * NullifierRegistryV2 to UPV5 on NullifierRegistryV3, and DisputeProtectionPolicyV2 to DisputeVerifierV2.
 * All or nothing: false while none of it has happened, so the release checks apply exactly; true only for the
 * complete cutover onto the pinned, correctly wired stack; any partial state fails. `dppv3PaymentVerifier` is the
 * pinned DPPV3 PaymentVerifier, if any: the DPPV3 authorise batch appends it to NullifierRegistryV3's writers after
 * UPV5, and verifyStagingDppv3 then requires that exact list for authorised and mounted.
 */
async function assertStagingUpv5Cutover(hre: HardhatRuntimeEnvironment, m: Manifest, pins: StagingAllowance["upv5Cutover"], live: Awaited<ReturnType<typeof inspect>>, dppv3PaymentVerifier?: string): Promise<boolean> {
  const c = m.configuration, provider = hre.ethers.provider, at = { blockTag: live.blockNumber };
  for (const name of UPV5_CUTOVER_PINS)
    check(same(utils.keccak256(await provider.getCode(pins[name].address, live.blockNumber)), pins[name].runtimeCodeHash), `Staging allowance ${name} bytecode differs from its pin`);
  const policy = m.contracts.DisputeProtectionPolicyV2; check(policy, "Missing deployed DisputeProtectionPolicyV2");
  const owned = ["function owner() view returns(address)"], verifiers = ["function nullifierRegistry() view returns(address)", "function attestationVerifier() view returns(address)"];
  const registry = new Contract(pins.nullifierRegistryV3.address, [...owned, "function predecessor() view returns(address)", "function getWriters() view returns(address[])"], provider);
  const upv5 = new Contract(pins.unifiedPaymentVerifierV5.address, [...owned, ...verifiers, "function orchestratorRegistry() view returns(address)", "function getPaymentMethods() view returns(bytes32[])"], provider);
  const disputeVerifier = new Contract(pins.disputeVerifierV2.address, [...owned, ...verifiers, "function pendingOwner() view returns(address)"], provider);
  const writers: string[] = await registry.getWriters(at);
  const routed = live.paymentMethods.filter((route) => same(route.verifier, upv5.address)).length;
  const selected = same(await new Contract(policy.address, ["function disputeVerifier() view returns(address)"], provider).disputeVerifier(at), disputeVerifier.address);
  if (live.nullifierWriters.length > 0 && writers.length === 0 && routed === 0 && !selected) return false;
  check(live.nullifierWriters.length === 0 && writers.some((writer) => same(writer, upv5.address)) && routed === live.paymentMethods.length && selected, "Staging UPV5 cutover is incomplete");
  check(writers.length === 1 || (dppv3PaymentVerifier !== undefined && equal(writers, [upv5.address, dppv3PaymentVerifier])),
    "UPV5 must be the only NullifierRegistryV3 writer, or be followed by the pinned DPPV3 PaymentVerifier");
  const expectedFields: Array<[Contract, string, string]> = [
    [registry, "predecessor", c.existing.NullifierRegistryV2.address], [registry, "owner", c.governance],
    [upv5, "nullifierRegistry", registry.address], [upv5, "orchestratorRegistry", c.existing.OrchestratorRegistry.address], [upv5, "attestationVerifier", c.existing.MultiAttestationVerifier.address], [upv5, "owner", c.governance],
    [disputeVerifier, "nullifierRegistry", registry.address], [disputeVerifier, "attestationVerifier", c.existing.MultiAttestationVerifier.address], [disputeVerifier, "owner", c.governance], [disputeVerifier, "pendingOwner", ZERO],
  ];
  for (const [contract, field, expected] of expectedFields) check(same(await contract[field](at), expected), `${contract.address} ${field} mismatch`);
  check(equal(await upv5.getPaymentMethods(at), c.paymentMethods.map((method) => method.method)), "UPV5 method catalog mismatch");
  return true;
}

const DPPV3_CONTRACTS = ["disputeVerifierV2ForDppV3", "paymentVerifier", "disputeProtectionPolicyV3"] as const;
type Dppv3Stack = Record<typeof DPPV3_CONTRACTS[number], Pick<Pin, "address" | "runtimeCodeHash">>;
type StagingDppv3 = { version: 1; environment: "base_staging"; chainId: number; stack: Dppv3Stack | null };
export enum Dppv3State { Untouched = "untouched", Authorised = "authorised", Mounted = "mounted" }
type StagingDppv3Receipt = StagingDppv3 & ({ state: Dppv3State.Untouched } | { state: Dppv3State.Authorised | Dppv3State.Mounted; stack: Dppv3Stack });

export function validateStagingDppv3(value: unknown, c: ReleaseConfig, allowance: StagingAllowance, deployed: Manifest["contracts"]): asserts value is StagingDppv3 {
  const invalid = "Invalid staging DPPV3 pins";
  const hasKeys = (obj: unknown, keys: readonly string[]): boolean => typeof obj === "object" && obj !== null && !Array.isArray(obj)
    && Object.keys(obj).length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(obj, key));
  const validAddress = (address: unknown): address is string => typeof address === "string" && utils.isHexString(address, 20) && utils.isAddress(address) && !same(address, ZERO);
  check(c.environment === "base_staging" && hasKeys(value, ["version", "environment", "chainId", "stack"]), invalid);
  const pins = value as StagingDppv3;
  check(pins.version === 1 && pins.environment === "base_staging" && pins.chainId === c.chainId, invalid);
  const stack = pins.stack;
  if (stack === null) return;
  check(hasKeys(stack, DPPV3_CONTRACTS), invalid);
  const occupied = new Set([
    ...Object.values(c.existing).map((pin) => pin.address), ...Object.values(deployed).map((pin) => pin.address),
    ...UPV5_CUTOVER_PINS.map((name) => allowance.upv5Cutover[name].address), allowance.signalPolicy.address, allowance.arbitrator.address,
  ].map((address) => address.toLowerCase()));
  for (const name of DPPV3_CONTRACTS) {
    const pin = stack[name];
    check(hasKeys(pin, ["address", "runtimeCodeHash"]) && validAddress(pin.address) && !occupied.has(pin.address.toLowerCase())
      && typeof pin.runtimeCodeHash === "string" && utils.isHexString(pin.runtimeCodeHash, 32), invalid);
    occupied.add(pin.address.toLowerCase());
  }
}

/**
 * Staging authorises DisputeProtectionPolicyV3 as a vault controller and dispute writer, and its PaymentVerifier as a
 * NullifierRegistryV3 writer, then mounts V3 on O4. Exactly three states verify; any other combination fails. With no
 * pinned stack the unchanged release checks allow only untouched.
 */
export async function verifyStagingDppv3(hre: HardhatRuntimeEnvironment, m: Manifest, value: unknown, live: Awaited<ReturnType<typeof inspect>>, allowance: StagingAllowance, cutoverComplete: boolean): Promise<StagingDppv3Receipt> {
  const c = m.configuration;
  validateStagingDppv3(value, c, allowance, m.contracts);
  const stack = value.stack;
  if (stack === null) return { state: Dppv3State.Untouched, ...value };
  const provider = hre.ethers.provider, at = { blockTag: live.blockNumber };
  for (const name of DPPV3_CONTRACTS) {
    const code = await provider.getCode(stack[name].address, live.blockNumber);
    check(code !== "0x" && same(utils.keccak256(code), stack[name].runtimeCodeHash), `Staging DPPV3 ${name} bytecode differs from its pin`);
  }
  const { OrchestratorV4, StakeVaultV2, DisputeProtectionPolicyV2 } = m.contracts;
  check(OrchestratorV4 && StakeVaultV2 && DisputeProtectionPolicyV2, "Missing deployed O4 dispute stack");
  const v2 = DisputeProtectionPolicyV2.address, v3 = stack.disputeProtectionPolicyV3.address;
  const vault = new Contract(StakeVaultV2.address, ["function isController(address) view returns(bool)"], provider);
  const o4 = new Contract(OrchestratorV4.address, ["function settlementPolicy() view returns(address)"], provider);
  const [selected, v2Controller, v3Controller] = await Promise.all([o4.settlementPolicy(at), vault.isController(v2, at), vault.isController(v3, at)]);
  const writers = [...c.retainedDisputeWriters, v2], paymentVerifier = stack.paymentVerifier.address;
  const { nullifierRegistryV3, unifiedPaymentVerifierV5, disputeVerifierV2 } = allowance.upv5Cutover;
  const registryV3 = new Contract(nullifierRegistryV3.address, ["function getWriters() view returns(address[])"], provider);
  const paymentWriters: string[] = await registryV3.getWriters(at);
  const paymentWriter = paymentWriters.some((writer) => same(writer, paymentVerifier));
  const invalidState = "Staging DPPV3 state is not untouched, authorised or mounted";
  check(v2Controller && !writers.some((writer) => same(writer, v3)), invalidState);
  if (same(selected, v2) && !v3Controller && equal(live.disputeWriters, writers) && !paymentWriter) return { state: Dppv3State.Untouched, ...value };
  check(v3Controller && paymentWriter && equal(live.disputeWriters, [...writers, v3]) && (same(selected, v2) || same(selected, v3)), invalidState);
  check(cutoverComplete, "Staging DPPV3 requires the complete UPV5 cutover");
  // UPV5 keeps fulfilling every order; PaymentVerifier only ties held proofs to fulfilled orders.
  check(equal(paymentWriters, [unifiedPaymentVerifierV5.address, paymentVerifier]), invalidState);

  const checkAddresses = async (address: string, fields: Record<string, string>) => {
    const contract = new Contract(address, Object.keys(fields).map((field) => `function ${field}() view returns(address)`), provider);
    for (const [field, expected] of Object.entries(fields)) check(same(await contract[field](at), expected), `${address} ${field} mismatch`);
  };
  const owned = { owner: c.governance, pendingOwner: ZERO };
  // Validation already rejected colliding pins, so these fields keep V2's dispute verifier, V3's and the PaymentVerifier distinct.
  await checkAddresses(v2, { disputeVerifier: disputeVerifierV2.address });
  await checkAddresses(v3, { stakeVault: vault.address, disputeVerifier: stack.disputeVerifierV2ForDppV3.address, paymentVerifier,
    disputeNullifierRegistry: c.existing.DisputeNullifierRegistry.address, orchestratorRegistry: c.existing.OrchestratorRegistry.address, ...owned });
  // Disputes, fulfilment and held proofs all trust UPV5's MultiAttestationVerifier, so support's key can also end holds.
  const attestor = c.existing.MultiAttestationVerifier.address, registry = nullifierRegistryV3.address;
  await checkAddresses(stack.disputeVerifierV2ForDppV3.address, { nullifierRegistry: registry, attestationVerifier: attestor, ...owned });
  // Single-step Ownable, so no pendingOwner.
  await checkAddresses(paymentVerifier, { nullifierRegistry: registry, orchestratorRegistry: c.existing.OrchestratorRegistry.address,
    attestationVerifier: attestor, heldAttestationVerifier: attestor, owner: c.governance });
  return { state: same(selected, v3) ? Dppv3State.Mounted : Dppv3State.Authorised, ...value, stack };
}

async function existing(hre: HardhatRuntimeEnvironment, c: ReleaseConfig, name: string): Promise<Contract> {
  const pin = c.existing[name];
  return new Contract(pin.address, (await hre.artifacts.readArtifact(pin.artifact)).abi, hre.ethers.provider);
}

/** One pinned read produces both the rollback baseline and actionable permission errors. */
export async function inspect(hre: HardhatRuntimeEnvironment, c: ReleaseConfig) {
  validateConfig(c);
  const provider = hre.ethers.provider;
  check((await provider.getNetwork()).chainId === c.chainId, "RPC chain ID differs from configuration");
  const block = await provider.getBlock("latest");
  const at = { blockTag: block.number };
  const contracts: Record<string, { address: string; runtimeCodeHash: string; owner: string }> = {};
  for (const [name, pin] of Object.entries(c.existing)) {
    const code = await provider.getCode(pin.address, block.number);
    check(code !== "0x" && same(utils.keccak256(code), pin.runtimeCodeHash), `${name} bytecode differs from pinned deployment`);
    const contract = await existing(hre, c, name);
    contracts[name] = { address: pin.address, runtimeCodeHash: utils.keccak256(code), owner: await contract.owner(at) };
  }
  const pvr = await existing(hre, c, "PaymentVerifierRegistry");
  const paymentMethods = [];
  for (const method of await pvr.getPaymentMethods(at)) paymentMethods.push({ method, currencies: await pvr.getCurrencies(method, at), verifier: await pvr.getVerifier(method, at) });
  const escrow = await existing(hre, c, "EscrowV2"), escrowRegistry = await existing(hre, c, "EscrowRegistry");
  const o3 = await existing(hre, c, "OrchestratorV3"), attestor = await existing(hre, c, "MultiAttestationVerifier");
  const disputeVerifier = await existing(hre, c, "DisputeVerifier"), verifier = await existing(hre, c, "UnifiedPaymentVerifierV3");
  const legacyOrchestrators = [];
  for (const checkpoint of c.legacyDrainCheckpoints) {
    const legacy = await existing(hre, c, checkpoint.contract);
    legacyOrchestrators.push({ contract: checkpoint.contract, paused: await legacy.paused(at), intentCounter: (await legacy.intentCounter(at)).toString() });
  }
  return {
    blockNumber: block.number, blockHash: block.hash, contracts, paymentMethods,
    requiredOwnershipChanges: REQUIRED_REGISTRY_OWNERS.filter((name) => !same(contracts[name].owner, c.governance)).map((name) => ({ name, address: contracts[name].address, owner: contracts[name].owner, requiredOwner: c.governance })),
    nullifierWriters: await (await existing(hre, c, "NullifierRegistryV2")).getWriters(at) as string[],
    disputeWriters: await (await existing(hre, c, "DisputeNullifierRegistry")).getWriters(at) as string[],
    escrow: { chainId: (await escrow.chainId(at)).toString(), orchestratorRegistry: await escrow.orchestratorRegistry(at), paymentVerifierRegistry: await escrow.paymentVerifierRegistry(at), registered: await escrowRegistry.isWhitelistedEscrow(escrow.address, at), intentExpirationPeriod: (await escrow.intentExpirationPeriod(at)).toString() },
    predecessor: { registered: await (await existing(hre, c, "OrchestratorRegistry")).isOrchestrator(o3.address, at), lifecycleHook: await o3.lifecycleHook(at), whitelistPolicy: await new Contract(c.predecessorHook, ["function whitelistPolicy() view returns(address)"], provider).whitelistPolicy(at), escrowRegistry: await o3.escrowRegistry(at), paymentVerifierRegistry: await o3.paymentVerifierRegistry(at), relayerRegistry: await o3.relayerRegistry(at), protocolFee: (await o3.protocolFee(at)).toString(), protocolFeeRecipient: await o3.protocolFeeRecipient(at), allowMultipleIntents: await o3.allowMultipleIntents(at), paused: await o3.paused(at) },
    attestation: { witnesses: await attestor.witnesses(at), threshold: (await attestor.requiredSignatures(at)).toString() },
    disputeVerifier: { nullifierRegistry: await disputeVerifier.nullifierRegistry(at), attestationVerifier: await disputeVerifier.attestationVerifier(at) },
    paymentVerifier: { orchestratorRegistry: await verifier.orchestratorRegistry(at), nullifierRegistry: await verifier.nullifierRegistry(at), attestationVerifier: await verifier.attestationVerifier(at) },
    legacyOrchestrators,
    signer: { address: c.signer, balanceWei: (await provider.getBalance(c.signer, block.number)).toString(), nonce: await provider.getTransactionCount(c.signer, block.number), pendingNonce: await provider.getTransactionCount(c.signer, "pending") },
  };
}

function assertRegistryOwnership(snapshot: Awaited<ReturnType<typeof inspect>>): void {
  check(snapshot.requiredOwnershipChanges.length === 0, `Activation ownership missing: ${snapshot.requiredOwnershipChanges.map((x) => `${x.name} owner ${x.owner}; requires ${x.requiredOwner}`).join("; ")}`);
}

export function assertBaseline(c: ReleaseConfig, snapshot: Awaited<ReturnType<typeof inspect>>, manifest?: Manifest, completedActivationSteps?: string[]): void {
  const a = (name: string): string => c.existing[name].address;
  check(snapshot.escrow.chainId === String(c.chainId) && snapshot.escrow.registered && same(snapshot.escrow.orchestratorRegistry, a("OrchestratorRegistry")) && same(snapshot.escrow.paymentVerifierRegistry, a("PaymentVerifierRegistry")), "Existing escrow is incompatible with reused registries");
  check(snapshot.predecessor.registered && !snapshot.predecessor.paused && same(snapshot.predecessor.lifecycleHook, c.predecessorHook), "O3 registration, pause or lifecycle hook changed");
  check(same(snapshot.predecessor.whitelistPolicy, a("PredecessorWhitelistPolicy")), "Predecessor whitelist policy changed");
  check(same(snapshot.predecessor.escrowRegistry, a("EscrowRegistry")) && same(snapshot.predecessor.paymentVerifierRegistry, a("PaymentVerifierRegistry")) && same(snapshot.predecessor.relayerRegistry, a("RelayerRegistry")), "O3 reused registry wiring changed");
  for (const verifier of [snapshot.paymentVerifier, snapshot.disputeVerifier]) check(same(verifier.nullifierRegistry, a("NullifierRegistryV2")) && same(verifier.attestationVerifier, a("MultiAttestationVerifier")), "Reused verifier dependency wiring changed");
  check(same(snapshot.paymentVerifier.orchestratorRegistry, a("OrchestratorRegistry")), "Predecessor UPV orchestrator registry changed");
  check(snapshot.predecessor.protocolFee === c.protocolFee && same(snapshot.predecessor.protocolFeeRecipient, c.protocolFeeRecipient) && snapshot.predecessor.allowMultipleIntents === c.allowMultipleIntents, "Predecessor fee or intent configuration changed");
  check(equal(snapshot.attestation.witnesses, c.attestationWitnesses) && snapshot.attestation.threshold === c.attestationThreshold, "Attestation witnesses or threshold changed");
  const freshVerifier = manifest?.contracts.UnifiedPaymentVerifierV4?.address;
  const freshPolicy = manifest?.contracts.DisputeProtectionPolicyV2?.address;
  if (completedActivationSteps) {
    const done = new Set(completedActivationSteps);
    const expectedRoutes = c.paymentMethods.filter(({ method }) => !done.has(`remove-route:${method}`) || done.has(`add-route:${method}`)).map(({ method, currencies }) => ({ method, currencies, verifier: done.has(`add-route:${method}`) ? freshVerifier : a("UnifiedPaymentVerifierV3") }));
    const expectedWriters = [...(done.has("retire-payment-writer") ? [] : [a("UnifiedPaymentVerifierV3")]), ...(done.has("authorize-payment-writer") ? [freshVerifier] : [])];
    const expectedDisputes = [...c.retainedDisputeWriters, ...(done.has("authorize-policy-writer") ? [freshPolicy] : [])];
    check(equal(snapshot.paymentMethods, expectedRoutes), "Payment registry differs from the confirmed activation prefix");
    check(equal(snapshot.nullifierWriters, expectedWriters), "Payment writers differ from the confirmed activation prefix");
    check(equal(snapshot.disputeWriters, expectedDisputes), "Dispute writers differ from the confirmed activation prefix");
    return;
  }
  check(equal(snapshot.paymentMethods.map(({ method, currencies }) => ({ method, currencies })), c.paymentMethods), "Payment catalog or currency order changed");
  for (const method of snapshot.paymentMethods) check(same(method.verifier, a("UnifiedPaymentVerifierV3")) || (freshVerifier && same(method.verifier, freshVerifier)), `Unrecognized payment verifier for ${method.method}`);
  const expectedNullifiers = [a("UnifiedPaymentVerifierV3"), ...(freshVerifier ? [freshVerifier] : [])];
  check(snapshot.nullifierWriters.length > 0 && snapshot.nullifierWriters.every((w) => expectedNullifiers.some((x) => same(w, x))), "Unexpected payment nullifier writer");
  if (!freshVerifier) check(equal(snapshot.nullifierWriters, expectedNullifiers), "Predecessor payment nullifier writer missing");
  check(c.retainedDisputeWriters.every((w) => snapshot.disputeWriters.some((x) => same(w, x))) && snapshot.disputeWriters.every((w) => c.retainedDisputeWriters.some((x) => same(w, x)) || (freshPolicy && same(w, freshPolicy))), "Dispute writer set changed");
}

/** The read-only fresh-release check is identical to the first deployment gate. */
export function assertFreshDeploymentPreflight(c: ReleaseConfig, snapshot: Awaited<ReturnType<typeof inspect>>): void {
  if (c.environment === "base") assertRegistryOwnership(snapshot);
  assertBaseline(c, snapshot);
  check(snapshot.signer.nonce === snapshot.signer.pendingNonce, "Signer has pending transactions");
}

/** Write the signed transaction before sending. An interrupted run only rebroadcasts these exact bytes. */
export class TransactionJournal<M extends Pick<Manifest, "transactions"> & { configuration: Pick<ReleaseConfig, "chainId"> } = Manifest> {
  constructor(readonly path: string, readonly manifest: M, readonly wallet: Wallet | VoidSigner) {}
  save(): void { atomicJson(this.path, this.manifest); }
  async execute(step: string, request: providers.TransactionRequest): Promise<Transaction> {
    const provider = this.wallet.provider; check(provider, "Transaction signer provider is unavailable");
    let transaction = this.manifest.transactions.find((tx) => tx.step === step);
    const to = request.to ? utils.getAddress(String(request.to)) : null, data = String(request.data), value = BigNumber.from(request.value || 0).toString();
    const requestToSign = { ...(to === null ? {} : { to }), data, value };
    if (transaction) check(equal([transaction.to, transaction.data, transaction.value], [to, data, value]), `Resumed transaction differs: ${step}`);
    else {
      const nonce = await provider.getTransactionCount(this.wallet.address, "latest");
      check(nonce === await provider.getTransactionCount(this.wallet.address, "pending"), "Signer has an unrelated pending transaction");
      const gas = await provider.estimateGas({ ...requestToSign, from: this.wallet.address });
      const rpc = provider as providers.JsonRpcProvider;
      check(typeof rpc.send === "function", "Deployment requires a JSON-RPC fee provider");
      const [block, gasPrice, priority] = await Promise.all([provider.getBlock("latest"), provider.getGasPrice(), rpc.send("eth_maxPriorityFeePerGas", [])]);
      const maxPriorityFeePerGas = BigNumber.from(priority);
      check(block.baseFeePerGas && maxPriorityFeePerGas.gte(0) && maxPriorityFeePerGas.lte(gasPrice), "RPC priority fee exceeds its complete gas-price recommendation");
      // ethers v5's default 1.5 gwei tip is unsuitable for Base; use the RPC's explicit priority quote.
      const maxFeePerGas = block.baseFeePerGas.mul(2).add(maxPriorityFeePerGas);
      const unsigned = await this.wallet.populateTransaction({ ...requestToSign, nonce, type: 2, gasLimit: gas.mul(12).div(10), maxFeePerGas, maxPriorityFeePerGas, chainId: this.manifest.configuration.chainId });
      const raw = await this.wallet.signTransaction(unsigned);
      transaction = { step, hash: utils.keccak256(raw), nonce, to, data, value, receipt: null };
      atomicJson(`${this.path}.pending`, { hash: transaction.hash, raw });
      this.manifest.transactions.push(transaction);
      this.save();
    }
    if (!transaction.receipt) {
      let receipt = await provider.getTransactionReceipt(transaction.hash);
      if (!receipt) {
        check(existsSync(`${this.path}.pending`), `Missing signed journal for ${transaction.hash}; recover its receipt before continuing`);
        const pending = JSON.parse(readFileSync(`${this.path}.pending`, "utf8")) as { hash: string; raw: string };
        check(pending.hash === transaction.hash && utils.keccak256(pending.raw) === transaction.hash, "Pending transaction journal hash mismatch");
        const onchain = await provider.getTransaction(transaction.hash);
        if (!onchain) {
          check(await provider.getTransactionCount(this.wallet.address, "latest") === transaction.nonce, `Nonce consumed without expected receipt: ${transaction.hash}`);
          await provider.sendTransaction(pending.raw);
        }
        receipt = await provider.waitForTransaction(transaction.hash, 1, 180_000);
      }
      check(receipt && receipt.status === 1, `Transaction unconfirmed or reverted: ${transaction.hash}`);
      transaction.receipt = { blockNumber: receipt.blockNumber, blockHash: receipt.blockHash, transactionHash: receipt.transactionHash, gasUsed: receipt.gasUsed.toString(), effectiveGasPrice: receipt.effectiveGasPrice.toString() };
      this.save();
      if (existsSync(`${this.path}.pending`)) unlinkSync(`${this.path}.pending`);
    }
    const confirmed = await provider.getTransactionReceipt(transaction.hash);
    check(confirmed && confirmed.status === 1 && confirmed.blockHash === transaction.receipt.blockHash, `Recorded transaction is no longer canonical: ${transaction.hash}`);
    return transaction;
  }
}

async function assertRuntime(hre: HardhatRuntimeEnvironment, address: string, artifactName: string): Promise<string> {
  const artifact = await hre.deployments.getExtendedArtifact(artifactName);
  const code = await hre.ethers.provider.getCode(address);
  const references = artifact.evm?.deployedBytecode?.immutableReferences || {};
  check(typeof artifact.deployedBytecode === "string", `${artifactName} compiler runtime is unavailable`);
  check(code !== "0x" && zeroImmutableValues(code, references) === zeroImmutableValues(artifact.deployedBytecode, references), `${artifactName} deployed bytecode does not match compiler output`);
  return utils.keccak256(code);
}

export async function deploySuite(hre: HardhatRuntimeEnvironment, journal: TransactionJournal): Promise<void> {
  const m = journal.manifest, c = m.configuration;
  check(same(journal.wallet.address, c.signer), "Signer differs from configured migrated deployer");
  const snapshot = await inspect(hre, c);
  if (c.environment === "base") assertRegistryOwnership(snapshot);
  assertBaseline(c, snapshot, m);
  const a = (name: string): string => c.existing[name].address;
  const fresh = (name: NewName): string => { const record = m.contracts[name]; check(record, `${name} has not been deployed`); return record.address; };
  async function deploy(name: NewName, args: unknown[]): Promise<void> {
    const artifactName = NEW_CONTRACTS[name], artifact = await hre.artifacts.readArtifact(artifactName);
    const factory = new ContractFactory(artifact.abi, artifact.bytecode, journal.wallet);
    const tx = await journal.execute(`deploy:${name}`, factory.getDeployTransaction(...args));
    check(tx.receipt, `${name} receipt missing`);
    const address = utils.getContractAddress({ from: c.signer, nonce: tx.nonce });
    const runtimeCodeHash = await assertRuntime(hre, address, artifactName);
    m.contracts[name] = { address, artifact: artifactName, constructorArguments: args, transactionHash: tx.hash, deploymentBlock: tx.receipt.blockNumber, runtimeCodeHash };
    journal.save();
    // Keep standard Hardhat records for verification and package extraction. Historical records remain separate.
    await hre.deployments.save(name, { ...await hre.deployments.getExtendedArtifact(artifactName), address, args, transactionHash: tx.hash, receipt: await hre.ethers.provider.getTransactionReceipt(tx.hash) });
  }
  async function call(name: NewName, method: string, args: unknown[]): Promise<void> {
    const contract = new Contract(fresh(name), (await hre.artifacts.readArtifact(NEW_CONTRACTS[name])).abi);
    await journal.execute(`${name}:${method}`, { to: contract.address, data: contract.interface.encodeFunctionData(method, args) });
  }
  await deploy("StakeVaultV2", [c.signer, c.stakeToken]);
  await deploy("AddressGroupRegistryV4", []);
  await deploy("WhitelistPolicyV2", [fresh("AddressGroupRegistryV4")]);
  await deploy("IntentSignalPolicy", [c.gatingService, fresh("WhitelistPolicyV2")]);
  await deploy("DisputeProtectionPolicyV2", [c.signer, fresh("StakeVaultV2"), a("DisputeVerifier"), a("DisputeNullifierRegistry"), a("OrchestratorRegistry")]);
  await call("StakeVaultV2", "setController", [fresh("DisputeProtectionPolicyV2"), true]);
  await deploy("UnifiedPaymentVerifierV4", [a("OrchestratorRegistry"), a("NullifierRegistryV2"), a("MultiAttestationVerifier")]);
  const upv = new Contract(fresh("UnifiedPaymentVerifierV4"), (await hre.artifacts.readArtifact("UnifiedPaymentVerifierV4")).abi);
  for (const { method } of c.paymentMethods) await journal.execute(`verifier-method:${method}`, { to: upv.address, data: upv.interface.encodeFunctionData("addPaymentMethod", [method]) });
  await deploy("OrchestratorV4", [c.signer, a("EscrowRegistry"), a("PaymentVerifierRegistry"), c.protocolFee, c.protocolFeeRecipient]);
  await call("OrchestratorV4", "setSignalPolicy", [fresh("IntentSignalPolicy")]);
  await call("OrchestratorV4", "setSettlementPolicy", [fresh("DisputeProtectionPolicyV2")]);
  await deploy("ProtocolViewerV4", []);
  if (!same(c.signer, c.governance)) for (const name of ["StakeVaultV2", "DisputeProtectionPolicyV2", "UnifiedPaymentVerifierV4", "OrchestratorV4"] as const) await call(name, "transferOwnership", [c.governance]);
  await verifySuite(hre, journal, false);
}

export async function activationTransactions(hre: HardhatRuntimeEnvironment, m: Manifest) {
  const c = m.configuration, transactions: Array<{ step: string; to: string; data: string; value: string }> = [];
  const fresh = (name: NewName): string => { const record = m.contracts[name]; check(record, `${name} has not been deployed`); return record.address; };
  async function append(step: string, address: string, artifact: string, method: string, args: unknown[]) {
    const iface = new utils.Interface((await hre.artifacts.readArtifact(artifact)).abi);
    transactions.push({ step, to: address, data: iface.encodeFunctionData(method, args), value: "0" });
  }
  if (!same(c.signer, c.governance)) for (const name of ["StakeVaultV2", "DisputeProtectionPolicyV2"] as const) await append(`accept:${name}`, fresh(name), name, "acceptOwnership", []);
  await append("authorize-policy-writer", c.existing.DisputeNullifierRegistry.address, "NullifierRegistry", "addWritePermission", [fresh("DisputeProtectionPolicyV2")]);
  await append("authorize-payment-writer", c.existing.NullifierRegistryV2.address, "NullifierRegistryV2", "addWritePermission", [fresh("UnifiedPaymentVerifierV4")]);
  // Remove backwards before rebuilding: forward remove/add changes this swap-and-pop registry's order.
  for (const { method } of [...c.paymentMethods].reverse()) {
    await append(`remove-route:${method}`, c.existing.PaymentVerifierRegistry.address, "PaymentVerifierRegistry", "removePaymentMethod", [method]);
  }
  for (const { method, currencies } of c.paymentMethods) {
    await append(`add-route:${method}`, c.existing.PaymentVerifierRegistry.address, "PaymentVerifierRegistry", "addPaymentMethod", [method, fresh("UnifiedPaymentVerifierV4"), currencies]);
  }
  await append("retire-payment-writer", c.existing.NullifierRegistryV2.address, "NullifierRegistryV2", "removeWritePermission", [c.existing.UnifiedPaymentVerifierV3.address]);
  await append("register-orchestrator", c.existing.OrchestratorRegistry.address, "OrchestratorRegistry", "addOrchestrator", [fresh("OrchestratorV4")]);
  return transactions;
}

export function assertStagingPublicDepositAcknowledgement(environment: string, acknowledgement: string | undefined): void {
  if (acknowledgement === undefined) return;
  check(environment === "base_staging", "Public private-deposit acknowledgement is staging-only; forbidden on base");
  check(/^[1-9]\d*$/.test(acknowledgement), "O4_STAGING_ACCEPT_PUBLIC_PRIVATE_DEPOSITS must be the exact positive decimal count of private deposits accepted as public");
}

export async function activate(hre: HardhatRuntimeEnvironment, journal: TransactionJournal, acknowledgement?: string): Promise<void> {
  const c = journal.manifest.configuration;
  assertStagingPublicDepositAcknowledgement(c.environment, acknowledgement);
  check(c.environment === "base_staging" && same(journal.wallet.address, c.governance), "Direct activation is staging-only; production uses its Safe batch");
  assertRegistryOwnership(await inspect(hre, c));
  await assertDrainEvidence(hre, c, journal.manifest.activationDrainEvidence);
  await assertPrivateDepositsPreserved(hre, journal, { acknowledgement });
  const transactions = await activationTransactions(hre, journal.manifest);
  const started = transactions.some((tx) => journal.manifest.transactions.some((entry) => entry.step === tx.step));
  if (!started) await verifySuite(hre, journal, false);
  const completed: string[] = [];
  for (const tx of transactions) {
    const recorded = journal.manifest.transactions.find((entry) => entry.step === tx.step);
    if (!recorded) break;
    // Reconcile receipts only. A signed-but-unsent transaction must wait for the prefix preflight below.
    if (!await hre.ethers.provider.getTransactionReceipt(recorded.hash)) break;
    await journal.execute(tx.step, tx);
    completed.push(tx.step);
  }
  check(!transactions.slice(completed.length + 1).some((tx) => journal.manifest.transactions.some((entry) => entry.step === tx.step)), "Activation journal is not a contiguous prefix");
  const assertActivationState = async (): Promise<void> => {
    const snapshot = await inspect(hre, c);
    assertRegistryOwnership(snapshot);
    assertLegacyDrained(c, snapshot);
    assertBaseline(c, snapshot, journal.manifest, completed);
    const o4 = journal.manifest.contracts.OrchestratorV4; check(o4, "O4 is missing");
    const registered = await (await existing(hre, c, "OrchestratorRegistry")).isOrchestrator(o4.address);
    check(registered === completed.includes("register-orchestrator"), "O4 registration differs from the confirmed activation prefix");
  };
  await assertActivationState();
  // No writes to the old orchestrator, escrow, deposits, relayer registry or old dispute policies.
  for (const tx of transactions.slice(completed.length)) {
    if (tx.step === "register-orchestrator") await assertPrivateDepositsPreserved(hre, journal, { acknowledgement });
    await journal.execute(tx.step, tx);
    completed.push(tx.step);
    await assertActivationState();
  }
  await verifySuite(hre, journal, true);
}

/** Discover all private liquidity; only explicit staging activation may record a public exception. */
export async function assertPrivateDepositsPreserved(hre: HardhatRuntimeEnvironment, journal: TransactionJournal, options: { acknowledgement?: string; verifyRecordedAcceptance?: boolean } = {}): Promise<void> {
  const m = journal.manifest, c = m.configuration, checkpoint = c.legacyWhitelistCheckpoint;
  assertStagingPublicDepositAcknowledgement(c.environment, options.acknowledgement);
  check(c.environment === "base_staging" || !m.stagingPublicPrivateDepositAcceptances?.length, "Recorded public private-deposit acceptance is staging-only; forbidden on base");
  check(options.acknowledgement === undefined || !options.verifyRecordedAcceptance, "Verification cannot record a new private-deposit acknowledgement");
  const policy = await existing(hre, c, "PredecessorWhitelistPolicy");
  const fresh = m.contracts.WhitelistPolicyV2; check(fresh, "Fresh whitelist policy is missing");
  const whitelist = new Contract(fresh.address, (await hre.artifacts.readArtifact("WhitelistPolicyV2")).abi, hre.ethers.provider);
  const block = await hre.ethers.provider.getBlockNumber(), at = { blockTag: block };
  check(checkpoint.indexedBlock <= block, "Private-deposit checkpoint is ahead of the selected chain");
  const candidates = new Map<string, { escrow: string; depositId: string; paymentMethod: string }>();
  for (const row of checkpoint.enabled) {
    check(await policy.enabled(row.escrow, row.depositId, row.paymentMethod, { blockTag: checkpoint.indexedBlock }), "Private-deposit checkpoint differs from on-chain policy");
    candidates.set(`${row.escrow.toLowerCase()}:${row.depositId}:${row.paymentMethod.toLowerCase()}`, row);
  }
  // A depositor may enable another private method while the release waits. Include every later event.
  for (let fromBlock = checkpoint.indexedBlock + 1; fromBlock <= block; fromBlock += 1000) {
    const events = await policy.queryFilter(policy.filters.EnabledUpdated(), fromBlock, Math.min(fromBlock + 999, block));
    for (const event of events) {
      const args = policy.interface.parseLog(event).args;
      const row = { escrow: args.escrow as string, depositId: args.depositId.toString(), paymentMethod: args.paymentMethod as string };
      candidates.set(`${row.escrow.toLowerCase()}:${row.depositId}:${row.paymentMethod.toLowerCase()}`, row);
    }
  }
  const privateDeposits = new Map<string, { escrow: string; depositId: string }>();
  for (const row of candidates.values()) if (await policy.enabled(row.escrow, row.depositId, row.paymentMethod, at))
    privateDeposits.set(`${row.escrow.toLowerCase()}:${row.depositId}`, { escrow: row.escrow, depositId: row.depositId });
  const required: PrivateDeposit[] = [], deleted: PrivateDeposit[] = [], missing: PrivateDeposit[] = [];
  for (const deposit of privateDeposits.values()) {
    const escrow = new Contract(deposit.escrow, (await hre.artifacts.readArtifact("EscrowV2")).abi, hre.ethers.provider);
    // Escrow IDs are monotonic. Deleted deposits cannot be re-created or funded again.
    if (same((await escrow.getDeposit(deposit.depositId, at)).depositor, ZERO)) { deleted.push(deposit); continue; }
    required.push(deposit);
    if (!await whitelist.enabled(deposit.escrow, deposit.depositId, at)) missing.push(deposit);
  }
  if (options.acknowledgement !== undefined) {
    check(options.acknowledgement === String(missing.length), `O4_STAGING_ACCEPT_PUBLIC_PRIVATE_DEPOSITS count mismatch: discovered ${missing.length} private deposits not enabled on WhitelistPolicyV2`);
    (m.stagingPublicPrivateDepositAcceptances ??= []).push({ checkedAtBlock: block, predecessorPolicy: policy.address, whitelistPolicy: fresh.address, acknowledgement: options.acknowledgement, acceptedDeposits: missing });
  } else {
    const acceptance = options.verifyRecordedAcceptance ? m.stagingPublicPrivateDepositAcceptances?.slice(-1)[0] : undefined;
    if (acceptance) {
      assertStagingPublicDepositAcknowledgement(c.environment, acceptance.acknowledgement);
      check(Number.isSafeInteger(acceptance.checkedAtBlock) && acceptance.checkedAtBlock > 0 && acceptance.checkedAtBlock <= block && same(acceptance.predecessorPolicy, policy.address) && same(acceptance.whitelistPolicy, fresh.address) && acceptance.acknowledgement === String(acceptance.acceptedDeposits.length), "Recorded staging private-deposit acceptance differs from this suite");
    }
    const unaccepted = missing.filter((deposit) => !acceptance?.acceptedDeposits.some((accepted) => same(accepted.escrow, deposit.escrow) && accepted.depositId === deposit.depositId));
    check(unaccepted.length === 0, `Existing private deposits require their depositors to enable WhitelistPolicyV2: ${unaccepted.map((deposit) => `${deposit.escrow}:${deposit.depositId}`).join(", ")}`);
  }
  m.verification.privateDeposits = { checkedAtBlock: block, predecessorPolicy: policy.address, requiredDeposits: required, deletedDeposits: deleted, acceptedPublicDeposits: missing };
  journal.save();
}

export async function assertReleasedLegacyLock(escrow: Contract, signal: utils.Result, unlock: unknown, signalBlock: number, signalLogIndex: number, pausedAtBlock: number, currentBlock: number): Promise<void> {
  check(typeof unlock === "object" && unlock !== null, "Nonempty V1 record requires an authenticated escrow unlock");
  const ref = unlock as { transactionHash: string; logIndex: number };
  check(/^0x[\da-f]{64}$/i.test(ref.transactionHash) && Number.isSafeInteger(ref.logIndex) && ref.logIndex >= 0, "Malformed legacy unlock reference");
  const receipt = await escrow.provider.getTransactionReceipt(ref.transactionHash);
  check(receipt && receipt.status === 1 && receipt.blockHash !== constants.HashZero && receipt.blockNumber <= pausedAtBlock, "Legacy unlock receipt is absent, unsealed, reverted or after pause");
  check((await escrow.provider.getBlock(receipt.blockNumber)).hash === receipt.blockHash, "Legacy unlock receipt is not canonical");
  check(receipt.blockNumber > signalBlock || (receipt.blockNumber === signalBlock && ref.logIndex > signalLogIndex), "Legacy unlock does not follow its signal");
  const log = receipt.logs.find((entry) => entry.logIndex === ref.logIndex);
  check(log && same(log.address, escrow.address) && log.topics[0] === escrow.interface.getEventTopic("FundsUnlocked"), "Legacy unlock reference does not identify the expected escrow event");
  const released = escrow.interface.parseLog(log).args;
  check(released.intentHash === signal.intentHash && released.depositId.eq(signal.depositId) && released.amount.eq(signal.amount), "Legacy unlock differs from the authentic signal");
  for (const blockTag of [pausedAtBlock, currentBlock]) {
    const [lock, hashes] = await Promise.all([escrow.getDepositIntent(signal.depositId, signal.intentHash, { blockTag }), escrow.getDepositIntentHashes(signal.depositId, { blockTag })]);
    check(lock.intentHash === constants.HashZero && lock.amount.isZero() && lock.timestamp.isZero() && lock.expiryTime.isZero() && !hashes.includes(signal.intentHash), "Legacy escrow still has an intent lock");
  }
}

export async function assertLegacyIntentInventory(legacy: Contract, signals: unknown, counter: string, pausedAtBlock: number, currentBlock: number): Promise<void> {
  check(Array.isArray(signals) && BigNumber.from(counter).eq(signals.length), "Legacy signal inventory does not cover the full on-chain counter");
  const hashes = new Set<string>();
  for (let offset = 0; offset < signals.length; offset += 16) {
    const batch = await Promise.all(signals.slice(offset, offset + 16).map(async (signal: { transactionHash: string; logIndex: number; unlock?: unknown }) => {
      check(signal && /^0x[\da-f]{64}$/i.test(signal.transactionHash) && Number.isSafeInteger(signal.logIndex) && signal.logIndex >= 0, "Malformed legacy signal reference");
      const receipt = await legacy.provider.getTransactionReceipt(signal.transactionHash);
      check(receipt && receipt.status === 1 && receipt.blockHash !== constants.HashZero && receipt.blockNumber <= pausedAtBlock, "Legacy signal receipt is absent, unsealed, reverted or after pause");
      check((await legacy.provider.getBlock(receipt.blockNumber)).hash === receipt.blockHash, "Legacy signal receipt is not canonical");
      const log = receipt.logs.find((entry) => entry.logIndex === signal.logIndex);
      check(log && same(log.address, legacy.address) && log.topics[0] === legacy.interface.getEventTopic("IntentSignaled"), "Legacy signal reference does not identify the expected event");
      const creation = legacy.interface.parseLog(log).args, intentHash: string = creation.intentHash;
      const [atPause, current] = await Promise.all([legacy.getIntent(intentHash, { blockTag: pausedAtBlock }), legacy.getIntent(intentHash, { blockTag: currentBlock })]);
      if (!same(atPause.owner, ZERO) || !same(current.owner, ZERO)) {
        // This historical escrow called only its then-current orchestrator when pruning.
        // Authentic unlocked V1 records can remain as orphans after the escrow lock is deleted.
        check(same(legacy.address, "0xF9b9CD27Deea496B960b3cb5221b514705fCaF5e") && same(creation.escrow, "0x5C2a8D9246777eE4501B6C426a8B8C7635C7b5b5"), "Legacy intent remains open on chain");
        for (const intent of [atPause, current]) if (!same(intent.owner, ZERO)) check(same(intent.owner, creation.owner) && same(intent.escrow, creation.escrow) && intent.depositId.eq(creation.depositId) && intent.amount.eq(creation.amount), "Nonempty legacy intent differs from its authentic signal");
        const record = JSON.parse(readFileSync(resolve("deployments/base_staging/Escrow.json"), "utf8"));
        for (const block of [pausedAtBlock, currentBlock]) check(utils.keccak256(await legacy.provider.getCode(creation.escrow, block)) === "0x2dcb883e6acaf1c3f7499edbdb5126f7cdba47733d1c4adb0caf4e9fd738ce77", "Historical escrow runtime differs from the reviewed deployment");
        await assertReleasedLegacyLock(new Contract(creation.escrow, record.abi, legacy.provider), creation, signal.unlock, receipt.blockNumber, signal.logIndex, pausedAtBlock, currentBlock);
      }
      return intentHash.toLowerCase();
    }));
    for (const intentHash of batch) { check(!hashes.has(intentHash), "Duplicate legacy intent in drain inventory"); hashes.add(intentHash); }
  }
}

export async function assertDrainEvidence(hre: HardhatRuntimeEnvironment, c: ReleaseConfig, value: unknown): Promise<void> {
  check(typeof value === "object" && value !== null, "Post-pause indexer drain evidence is required before activation");
  const evidence = value as DrainEvidence;
  check(Number.isSafeInteger(evidence.pausedAtBlock) && evidence.pausedAtBlock > 0, "Invalid pause observation block");
  check(typeof evidence.query === "string" && evidence.query.replace(/\s/g, "") === DRAIN_QUERY.replace(/\s/g, ""), "Drain query must enumerate all signaled intents");
  const data = evidence.response?.data;
  check(data && Array.isArray(data.Intent) && data.Intent.length < 1000 && Array.isArray(data.chain_metadata) && data.chain_metadata.length === 1, "Drain response is incomplete or paginated");
  const indexedBlock = data.chain_metadata[0].latest_processed_block;
  check(Number.isSafeInteger(indexedBlock) && indexedBlock >= evidence.pausedAtBlock, "Indexer drain evidence predates the pause observation");
  for (const intent of data.Intent) {
    check(utils.isAddress(intent.orchestratorAddress) && /^0x[\da-f]{64}$/i.test(intent.intentHash) && intent.status === "SIGNALED", "Malformed drain intent row");
    check(!c.legacyDrainCheckpoints.some((checkpoint) => same(c.existing[checkpoint.contract].address, intent.orchestratorAddress)), "Retired orchestrator still has a signaled intent");
  }
  const snapshot = await inspect(hre, c); assertLegacyDrained(c, snapshot);
  check(indexedBlock <= snapshot.blockNumber, "Indexer drain height is ahead of the selected chain");
  for (const checkpoint of c.legacyDrainCheckpoints) {
    const legacy = await existing(hre, c, checkpoint.contract);
    const at = { blockTag: evidence.pausedAtBlock };
    check(await legacy.paused(at), `${checkpoint.contract} was not paused at the drain observation block`);
    check((await legacy.intentCounter(at)).toString() === checkpoint.intentCounter, `${checkpoint.contract} counter differs at the pause observation`);
    const unpauses = await hre.ethers.provider.getLogs({ address: legacy.address, fromBlock: evidence.pausedAtBlock, toBlock: snapshot.blockNumber, topics: [utils.id("Unpaused(address)")] });
    check(unpauses.length === 0, `${checkpoint.contract} was unpaused after the drain observation; recheck the indexed drain`);
    // The existing staging indexer never indexed the obsolete Oct16 O4. Authenticate every
    // distinct signal against receipts and the monotonic counter, then read each actual intent.
    check(evidence.legacySignals && typeof evidence.legacySignals === "object", "Complete on-chain legacy signal inventories are required");
    const record = JSON.parse(readFileSync(resolve(`deployments/${c.environment}/${checkpoint.contract}.json`), "utf8"));
    const historical = new Contract(legacy.address, record.abi, hre.ethers.provider);
    await assertLegacyIntentInventory(historical, evidence.legacySignals[checkpoint.contract], checkpoint.intentCounter, evidence.pausedAtBlock, snapshot.blockNumber);
  }
}

export async function recordDrainEvidence(hre: HardhatRuntimeEnvironment, journal: TransactionJournal, evidence: unknown): Promise<void> {
  await assertDrainEvidence(hre, journal.manifest.configuration, evidence);
  journal.manifest.activationDrainEvidence = evidence as DrainEvidence; journal.save();
}

function assertLegacyDrained(c: ReleaseConfig, snapshot: Awaited<ReturnType<typeof inspect>>): void {
  for (const checkpoint of c.legacyDrainCheckpoints) {
    const legacy = snapshot.legacyOrchestrators.find((record) => record.contract === checkpoint.contract);
    check(legacy && legacy.paused, `${checkpoint.contract} must be paused before the shared verifier cutover`);
    check(legacy.intentCounter === checkpoint.intentCounter, `${checkpoint.contract} intent counter changed after its zero-open-intent checkpoint; drain and review again`);
  }
}

export async function verifySuite(hre: HardhatRuntimeEnvironment, journal: TransactionJournal, active: boolean, allowance?: StagingAllowance, stagingDppv3?: unknown): Promise<void> {
  const m = journal.manifest, c = m.configuration;
  check(stagingDppv3 === undefined || (c.environment === "base_staging" && active && allowance !== undefined), "DPPV3 verification requires active staging and its allowance");
  if (allowance !== undefined) validateStagingAllowance(allowance, c);
  const live = await inspect(hre, c);
  if (allowance) for (const name of ["signalPolicy", "arbitrator"] as const)
    check(same(utils.keccak256(await hre.ethers.provider.getCode(allowance[name].address, live.blockNumber)), allowance[name].runtimeCodeHash), `Staging allowance ${name} bytecode differs from its pin`);
  const upv4 = m.contracts.UnifiedPaymentVerifierV4?.address;
  let dppv3PaymentVerifier: string | undefined;
  if (stagingDppv3 !== undefined && allowance !== undefined) {
    validateStagingDppv3(stagingDppv3, c, allowance, m.contracts);
    dppv3PaymentVerifier = stagingDppv3.stack?.paymentVerifier.address;
  }
  const cutover = allowance && upv4 && await assertStagingUpv5Cutover(hre, m, allowance.upv5Cutover, live, dppv3PaymentVerifier) ? allowance.upv5Cutover : undefined;
  const dppv3 = stagingDppv3 === undefined || allowance === undefined ? undefined : await verifyStagingDppv3(hre, m, stagingDppv3, live, allowance, cutover !== undefined);
  // Normalize only reviewed staging differences; every other baseline field must still match exactly.
  const snapshot = allowance ? {
    ...live,
    // The validated predecessor may be unregistered; its pause state and lifecycle hook stay exact.
    predecessor: { ...live.predecessor, registered: live.predecessor.registered === false ? true : live.predecessor.registered },
    // After the complete cutover UPV5 holds UPV4's routes and sole writer role. Map both back to UPV4 so the checks
    // below still pin the catalog, its currency order and every other writer exactly.
    paymentMethods: cutover && upv4 ? live.paymentMethods.map((route) => ({ ...route, verifier: upv4 })) : live.paymentMethods,
    nullifierWriters: cutover && upv4 ? [upv4] : live.nullifierWriters.filter((writer) => !same(writer, allowance.arbitrator.address)),
    attestation: { ...live.attestation, witnesses: live.attestation.witnesses.filter((witness: string) => !allowance.attestationWitnesses.some((added) => same(witness, added))) },
    // The classification already proved the exact ordered writer list; drop only V3's final entry.
    disputeWriters: dppv3 && dppv3.state !== Dppv3State.Untouched ? live.disputeWriters.slice(0, -1) : live.disputeWriters,
  } : live;
  if (active || c.environment === "base") assertRegistryOwnership(snapshot);
  assertBaseline(c, snapshot, m);
  const contracts = {} as Record<NewName, Contract>;
  for (const name of Object.keys(NEW_CONTRACTS) as NewName[]) {
    const record = m.contracts[name]; check(record, `Missing deployed ${name}`);
    check(same(await assertRuntime(hre, record.address, record.artifact), record.runtimeCodeHash), `${name} runtime changed`);
    const tx = await hre.ethers.provider.getTransaction(record.transactionHash);
    const artifact = await hre.artifacts.readArtifact(record.artifact);
    check(tx && same(tx.from, c.signer) && tx.to === null && tx.data === new ContractFactory(artifact.abi, artifact.bytecode).getDeployTransaction(...record.constructorArguments).data, `${name} constructor transaction differs`);
    contracts[name] = new Contract(record.address, artifact.abi, hre.ethers.provider);
  }
  const o = contracts.OrchestratorV4, v = contracts.UnifiedPaymentVerifierV4, p = contracts.DisputeProtectionPolicyV2, vault = contracts.StakeVaultV2, signal = contracts.IntentSignalPolicy;
  // The bonded-release policy may replace the release policy only with the same gating service and whitelist.
  const policy = allowance && same(await o.signalPolicy(), allowance.signalPolicy.address) ? signal.attach(allowance.signalPolicy.address) : signal;
  const expectedFields: Array<[Contract, string, string]> = [
    [o, "signalPolicy", policy.address], [o, "settlementPolicy", dppv3?.state === Dppv3State.Mounted ? dppv3.stack.disputeProtectionPolicyV3.address : p.address],
    [o, "escrowRegistry", c.existing.EscrowRegistry.address], [o, "paymentVerifierRegistry", c.existing.PaymentVerifierRegistry.address],
    [policy, "gatingService", c.gatingService], [policy, "whitelistPolicy", contracts.WhitelistPolicyV2.address],
    [o, "protocolFeeRecipient", c.protocolFeeRecipient], [vault, "stakeToken", c.stakeToken], [p, "stakeVault", vault.address],
    [p, "disputeVerifier", cutover ? cutover.disputeVerifierV2.address : c.existing.DisputeVerifier.address], [p, "disputeNullifierRegistry", c.existing.DisputeNullifierRegistry.address], [p, "orchestratorRegistry", c.existing.OrchestratorRegistry.address],
    [v, "orchestratorRegistry", c.existing.OrchestratorRegistry.address], [v, "nullifierRegistry", c.existing.NullifierRegistryV2.address], [v, "attestationVerifier", c.existing.MultiAttestationVerifier.address],
    [contracts.WhitelistPolicyV2, "groupRegistry", contracts.AddressGroupRegistryV4.address],
  ];
  for (const [contract, field, expected] of expectedFields) check(same(await contract[field](), expected), `${contract.address} ${field} mismatch`);
  check((await o.protocolFee()).eq(c.protocolFee) && !await o.paused(), "O4 fee or pause mismatch");
  check(await vault.isController(p.address), "Policy is not the vault controller");
  check(equal(await v.getPaymentMethods(), c.paymentMethods.map((method) => method.method)), "UPV4 method catalog mismatch");
  for (const contract of [o, v, vault, p]) {
    const twoStep = same(contract.address, vault.address) || same(contract.address, p.address);
    const pending = !active && twoStep && !same(c.signer, c.governance);
    check(same(await contract.owner(), pending ? c.signer : c.governance), `${contract.address} owner mismatch`);
    if (twoStep) check(same(await contract.pendingOwner(), pending ? c.governance : ZERO), `${contract.address} pending owner mismatch`);
  }
  const registered = await (await existing(hre, c, "OrchestratorRegistry")).isOrchestrator(o.address);
  check(registered === active, "O4 registration does not match release phase");
  if (active) {
    await assertDrainEvidence(hre, c, m.activationDrainEvidence);
    await assertPrivateDepositsPreserved(hre, journal, { verifyRecordedAcceptance: true });
    check(snapshot.paymentMethods.every((method) => same(method.verifier, v.address)), "Not all payment routes select UPV4");
    check(equal(snapshot.nullifierWriters, [v.address]), "UPV4 must be the only payment nullifier writer");
    check(equal(snapshot.disputeWriters, [...c.retainedDisputeWriters, p.address]), "Policy writer missing or predecessor writer changed");
  }
  m.verification = { ...m.verification, verifiedAtBlock: snapshot.blockNumber, active, bytecode: true, constructors: true, wiring: true, newContractOwnership: true, governance: snapshot.requiredOwnershipChanges.length === 0, pendingRegistryOwnership: snapshot.requiredOwnershipChanges, paymentCatalog: true, escrowCompatible: true, predecessorPreserved: true };
  if (dppv3) m.verification.dppv3 = dppv3;
  journal.save();
}

async function main(): Promise<void> {
  const [environment, action, evidencePath] = process.argv.slice(2);
  check(["base_staging", "base"].includes(environment) && ["inspect", "deploy", "activate", "prepare-governance", "verify", "verify-source", "record-drain"].includes(action), "Usage: deploy-orchestrator-v4.ts base_staging|base inspect|deploy|activate|prepare-governance|verify|verify-source|record-drain [EVIDENCE_JSON]");
  const acknowledgement = process.env.O4_STAGING_ACCEPT_PUBLIC_PRIVATE_DEPOSITS;
  assertStagingPublicDepositAcknowledgement(environment, acknowledgement);
  check(acknowledgement === undefined || action === "activate", "O4_STAGING_ACCEPT_PUBLIC_PRIVATE_DEPOSITS is only accepted by activate");
  process.env.HARDHAT_NETWORK = environment;
  const hre = require("hardhat") as HardhatRuntimeEnvironment;
  const configPath = resolve(`deployments/orchestrator-v4/${environment}.json`);
  const c: unknown = JSON.parse(readFileSync(configPath, "utf8")); validateConfig(c);
  check(c.environment === environment && c.chainId === 8453, "Live deployment requires the selected environment on Base 8453");
  const manifestPath = resolve(`deployments/outputs/orchestrator-v4-${environment}.json`);
  if (action === "inspect") {
    const snapshot = await inspect(hre, c);
    atomicJson(`${manifestPath}.preflight`, snapshot);
    if (!existsSync(manifestPath)) {
      assertFreshDeploymentPreflight(c, snapshot);
      const sourceCommit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      assertReleaseProvenance(sourceCommit, undefined, environment);
    }
    console.log(JSON.stringify(snapshot, null, 2));
    return;
  }
  let wallet: Wallet | VoidSigner;
  if (action === "deploy" || action === "activate") {
    const keyName = environment === "base_staging" ? "STAGING_DEPLOYER_KEY" : "O4_PRODUCTION_DEPLOYER_KEY";
    const key = process.env[keyName]; check(key, `${keyName} is unavailable; no fallback signer is permitted`);
    wallet = new Wallet(key.startsWith("0x") ? key : `0x${key}`, hre.ethers.provider);
    check(same(wallet.address, c.signer), "Derived signer differs from the verified configuration");
  } else wallet = new VoidSigner(c.signer, hre.ethers.provider);
  const paths = releasePaths(environment), protectedPaths = [...paths.deployed, ...paths.execution];
  for (const path of ["scripts/deploy-orchestrator-v4.ts", "scripts/verify-orchestrator-v4-source.ts", `deployments/orchestrator-v4/${environment}.json`])
    execFileSync("git", ["cat-file", "-e", `HEAD:${path}`], { stdio: "pipe" });
  execFileSync("git", ["diff", "--exit-code", "HEAD", "--", ...protectedPaths], { stdio: "pipe" });
  const sourceCommit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  await hre.run("compile", { quiet: true });
  mkdirSync(dirname(manifestPath), { recursive: true });
  const lockPath = `${manifestPath}.lock`;
  const lock = openSync(lockPath, "wx", 0o600);
  try {
    let manifest: Manifest;
    if (existsSync(manifestPath)) {
      manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest;
      check(manifest.version === 1 && manifest.configurationHash === hash(c), "Manifest configuration differs; do not overwrite or start a duplicate release");
      assertReleaseProvenance(manifest.sourceCommit, manifest.executionToolCommit, environment);
    } else {
      check(action === "deploy", "No deployment manifest exists; run deploy first");
      const baseline = await inspect(hre, c);
      assertFreshDeploymentPreflight(c, baseline);
      manifest = { version: 1, sourceCommit, configurationHash: hash(c), configuration: c, baseline, transactions: [], activationDrainEvidence: null, contracts: {}, verification: {}, governanceTransactions: [] };
    }
    const journal = new TransactionJournal(action === "verify" ? `${manifestPath}.verification` : manifestPath, manifest, wallet);
    manifest.verification.executionToolCommit = manifest.executionToolCommit === undefined ? manifest.sourceCommit : manifest.executionToolCommit;
    if (action === "deploy") await deploySuite(hre, journal);
    if (action === "record-drain") {
      check(evidencePath, "record-drain requires the post-pause indexer evidence JSON");
      await recordDrainEvidence(hre, journal, JSON.parse(readFileSync(evidencePath, "utf8")));
    }
    if (action === "activate") await activate(hre, journal, acknowledgement);
    if (action === "prepare-governance") {
      check(environment === "base", "Governance batch is only for Base production");
      await verifySuite(hre, journal, false);
      await assertDrainEvidence(hre, c, manifest.activationDrainEvidence);
      await assertPrivateDepositsPreserved(hre, journal);
      manifest.governanceTransactions = await activationTransactions(hre, manifest); journal.save();
      console.log("Unsigned Safe calls recorded; no governance transaction submitted.");
    }
    // Read-only verification alone applies the reviewed staging allowance; deploy and activation stay exact.
    let allowance: StagingAllowance | undefined;
    if (environment === "base_staging") {
      const value: unknown = JSON.parse(readFileSync(resolve(STAGING_ALLOWANCE), "utf8"));
      validateStagingAllowance(value, c); allowance = value;
    }
    const activeVerification = action === "verify" || (action === "verify-source" && manifest.verification.active === true);
    const stagingDppv3: unknown = environment === "base_staging" && activeVerification ? JSON.parse(readFileSync(resolve(STAGING_DPPV3), "utf8")) : undefined;
    if (action === "verify") await verifySuite(hre, journal, true, allowance, stagingDppv3);
    if (action === "verify-source") {
      const apiKey = process.env.ETHERSCAN_API_KEY; check(apiKey, "ETHERSCAN_API_KEY is unavailable");
      await verifySuite(hre, journal, manifest.verification.active === true, allowance, stagingDppv3);
      manifest.verification.sources = await verifySources(hre, manifest, apiKey); journal.save();
    }
    console.log(JSON.stringify({ manifest: journal.path, sourceCommit: manifest.sourceCommit, contracts: manifest.contracts, verification: manifest.verification }, null, 2));
  } finally { closeSync(lock); unlinkSync(lockPath); }
}

if (require.main === module) main().catch((error: unknown) => {
  // RPC errors may contain authenticated URLs or environment details; only our credential-free boundary errors are printed.
  console.error(error instanceof ReleaseError || error instanceof SourceVerificationError ? error.message : "Release failed. Inspect the recorded transaction hashes and rerun inspect; no alternate signer will be used.");
  process.exitCode = 1;
});
