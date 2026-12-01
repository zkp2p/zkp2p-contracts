import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Contract, constants, providers, utils } from "ethers";
import type { Artifact, BuildInfo, DebugFile } from "hardhat/types";
import { zeroImmutableValues } from "./canonicalDeployment";
import {
  DPPV3_ARTIFACTS, DPPV3_NAMES, Dppv3DeploymentName, Dppv3Grantees, Dppv3Phase, Dppv3Records, Dppv3ReleasePins,
  dppv3Addresses, expectedDppv3Args, expectedDppv3Authorities, mapDppv3Names, matchesDppv3Args, recordedPaymentMethods,
} from "./dppv3Release";
import { lower, sameAddress } from "./upv5Cutover";

export interface Dppv3Artifact {
  bytecode: string; deployedBytecode: string; abi: ConstructorParameters<typeof utils.Interface>[0];
  immutableReferences: Parameters<typeof zeroImmutableValues>[1];
}
export type Dppv3Artifacts = Record<Dppv3DeploymentName, Dppv3Artifact>;

export function loadDppv3Artifact(root: string, name: Dppv3DeploymentName): Dppv3Artifact {
  const { source, contract } = DPPV3_ARTIFACTS[name];
  const dir = resolve(root, "artifacts", source);
  try {
    const artifact: Artifact = JSON.parse(readFileSync(resolve(dir, contract + ".json"), "utf8"));
    const debug: DebugFile = JSON.parse(readFileSync(resolve(dir, contract + ".dbg.json"), "utf8"));
    const build: BuildInfo = JSON.parse(readFileSync(resolve(dir, debug.buildInfo), "utf8"));
    const { bytecode, deployedBytecode } = build.output.contracts[source][contract].evm;
    if (!bytecode.object || artifact.bytecode !== "0x" + bytecode.object || artifact.deployedBytecode !== "0x" + deployedBytecode.object) {
      throw new Error("inconsistent build info");
    }
    return { bytecode: artifact.bytecode, deployedBytecode: artifact.deployedBytecode, abi: artifact.abi,
      immutableReferences: deployedBytecode.immutableReferences ?? {} };
  } catch (error) {
    throw new Error(`${name}: run yarn compile (${error instanceof Error ? error.message : String(error)})`);
  }
}

const controllerEvents = new utils.Interface(["event ControllerUpdated(address indexed controller, bool authorized)"]);
const protectionEvents = new utils.Interface(["event ProtectionOpened(bytes32 indexed intentHash, address indexed depositor)"]);
const RANGE = 50_000;
const CONCURRENCY = 4;

async function readLogs(provider: providers.Provider, address: string, topic: string, from: number, to: number) {
  const logs: providers.Log[] = [];
  for (let start = from; start <= to; start += RANGE * CONCURRENCY) {
    const ranges: Array<Promise<providers.Log[]>> = [];
    for (let i = start; i <= to && ranges.length < CONCURRENCY; i += RANGE) {
      ranges.push(provider.getLogs({ address, topics: [topic], fromBlock: i, toBlock: Math.min(i + RANGE - 1, to) }));
    }
    for (const page of await Promise.all(ranges)) {
      for (const log of page) logs.push(log);
    }
  }
  return logs.sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
}

export async function scanControllers(provider: providers.Provider, vault: string, checkpointControllers: readonly string[],
  fromBlock: number, toBlock: number): Promise<string[]> {
  if (toBlock < fromBlock - 1) throw new Error("block precedes controller checkpoint");
  const members = new Set(checkpointControllers.map(lower));
  const seen = new Set(members);
  const logs = await readLogs(provider, vault, controllerEvents.getEventTopic("ControllerUpdated"), fromBlock, toBlock);
  for (const log of logs) {
    const { controller, authorized } = controllerEvents.parseLog(log).args;
    const address = lower(controller);
    seen.add(address);
    if (authorized) members.add(address);
    else members.delete(address);
  }
  const contract = new Contract(vault, ["function isController(address) view returns (bool)"], provider);
  for (const address of seen) {
    if (await contract.isController(address, { blockTag: toBlock }) !== members.has(address)) {
      throw new Error(`ControllerUpdated history disagrees with isController(${address}) at ${toBlock}`);
    }
  }
  return [...members].map(utils.getAddress);
}

export async function findOpenProtections(provider: providers.Provider, v3: string, fromBlock: number, toBlock: number) {
  if (fromBlock > toBlock) throw new Error("block precedes V3 deployment");
  const logs = await readLogs(provider, v3, protectionEvents.getEventTopic("ProtectionOpened"), fromBlock, toBlock);
  const hashes = new Set(logs.map((log): string => protectionEvents.parseLog(log).args.intentHash));
  const contract = new Contract(v3, [
    "function getProtection(bytes32) view returns (tuple(address depositor,bool,bytes32,uint64,uint256,bool,bytes32))",
  ], provider);
  const open: string[] = [];
  for (const hash of hashes) {
    const { depositor } = await contract.getProtection(hash, { blockTag: toBlock });
    if (!sameAddress(depositor, constants.AddressZero)) open.push(hash);
  }
  return open;
}

export enum GovernanceKind { Eoa = "EOA", Safe = "Safe" }
export type Dppv3Governance = { kind: GovernanceKind.Eoa } |
  { kind: GovernanceKind.Safe; threshold: number; owners: string[]; nonce: number };

export async function resolveGovernance(provider: providers.Provider, owner: string, block: number): Promise<Dppv3Governance> {
  if (await provider.getCode(owner, block) === "0x") return { kind: GovernanceKind.Eoa };
  const safe = new Contract(owner, ["function getThreshold() view returns (uint256)", "function getOwners() view returns (address[])",
    "function nonce() view returns (uint256)"], provider);
  const options = { blockTag: block };
  try {
    const [threshold, owners, nonce] = await Promise.all([safe.getThreshold(options), safe.getOwners(options), safe.nonce(options)]);
    if (threshold.isZero() || threshold.gt(owners.length)) throw new Error("invalid owner threshold");
    return { kind: GovernanceKind.Safe, threshold: threshold.toNumber(), owners, nonce: nonce.toNumber() };
  } catch (error) {
    throw new Error(`Governance ${owner} is not a supported Safe: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const POLICY_IMMUTABLES = ["stakeVault", "disputeNullifierRegistry", "orchestratorRegistry"] as const;
const addressAbi = (...fields: string[]) => fields.map((field) => `function ${field}() view returns (address)`);
const writersAbi = "function getWriters() view returns (address[])";
const witnessesAbi = "function witnesses() view returns (address[])";
const methodsAbi = "function getPaymentMethods() view returns (bytes32[])";

export interface Dppv3Predecessors {
  block: number; o4Owner: string; settlementPolicy: string; paused: boolean; registered: boolean;
  vaultOwner: string; vaultPendingOwner: string; stakeToken: string; controllers: string[];
  v2Owner: string; v2PendingOwner: string; v2Vault: string; v2DisputeRegistry: string; v2OrchestratorRegistry: string;
  v2DisputeVerifier: string; v2VerifierOwner: string; disputeRegistryOwner: string; disputeWriters: string[];
  upv5NullifierRegistry: string; upv5AttestationVerifier: string; upv5Methods: string[]; paymentWriters: string[];
  liveWitnesses: string[];
}

export async function readDppv3Predecessors(provider: providers.Provider, pins: Dppv3ReleasePins, block: number,
  fromDeployment = false): Promise<Dppv3Predecessors> {
  if (block < pins.controllerCheckpointBlock) throw new Error("block precedes controller checkpoint");
  const at = (address: string, abi: string[]) => new Contract(address, abi, provider);
  const options = { blockTag: block };
  const o4 = at(pins.orchestratorV4, [...addressAbi("owner", "settlementPolicy"), "function paused() view returns (bool)"]);
  const vault = at(pins.stakeVaultV2, addressAbi("owner", "pendingOwner", "stakeToken"));
  const v2 = at(pins.disputeProtectionPolicyV2, addressAbi("owner", "pendingOwner", "disputeVerifier", ...POLICY_IMMUTABLES));
  const disputeRegistry = at(pins.disputeNullifierRegistry, [...addressAbi("owner"), writersAbi]);
  const orchestrators = at(pins.orchestratorRegistry, ["function isOrchestrator(address) view returns (bool)"]);
  const upv5 = at(pins.unifiedPaymentVerifierV5, [...addressAbi("nullifierRegistry", "attestationVerifier"), methodsAbi]);
  const v2DisputeVerifier: string = await v2.disputeVerifier(options);
  return {
    block, o4Owner: await o4.owner(options), settlementPolicy: await o4.settlementPolicy(options), paused: await o4.paused(options),
    registered: await orchestrators.isOrchestrator(pins.orchestratorV4, options),
    vaultOwner: await vault.owner(options), vaultPendingOwner: await vault.pendingOwner(options), stakeToken: await vault.stakeToken(options),
    controllers: await scanControllers(provider, pins.stakeVaultV2, fromDeployment ? [] : [pins.disputeProtectionPolicyV2, ...pins.retainedControllers],
      fromDeployment ? pins.stakeVaultV2DeploymentBlock : pins.controllerCheckpointBlock + 1, block),
    v2Owner: await v2.owner(options), v2PendingOwner: await v2.pendingOwner(options), v2Vault: await v2.stakeVault(options),
    v2DisputeRegistry: await v2.disputeNullifierRegistry(options), v2OrchestratorRegistry: await v2.orchestratorRegistry(options),
    v2DisputeVerifier, v2VerifierOwner: await at(v2DisputeVerifier, addressAbi("owner")).owner(options),
    disputeRegistryOwner: await disputeRegistry.owner(options), disputeWriters: await disputeRegistry.getWriters(options),
    upv5NullifierRegistry: await upv5.nullifierRegistry(options), upv5AttestationVerifier: await upv5.attestationVerifier(options),
    upv5Methods: await upv5.getPaymentMethods(options),
    paymentWriters: await at(pins.nullifierRegistryV3, [writersAbi]).getWriters(options),
    liveWitnesses: await at(pins.multiAttestationVerifier, [witnessesAbi]).witnesses(options),
  };
}

/** A failing Warning check is printed as WARN and never blocks a command. */
export enum Dppv3Severity { Required = "required", Warning = "warning" }
export interface Dppv3Check { name: string; ok: boolean; detail: string; severity: Dppv3Severity }

function check(name: string, ok: boolean, detail: string, severity = Dppv3Severity.Required): Dppv3Check {
  return { name, ok, detail, severity };
}

export enum Dppv3MethodCheck {
  Recorded = "PaymentVerifier recorded payment methods", Upv5 = "PaymentVerifier has UPV5's payment methods",
}

export enum Dppv3AttestationPinCheck {
  Upv5 = "UnifiedPaymentVerifierV5 attestationVerifier", PaymentVerifier = "PaymentVerifier attestationVerifier",
}

/**
 * A rollback batch (unmount, deauthorise) never waits on drift that only degrades early release or leaves a pin stale.
 * A payment method PaymentVerifier lacks only makes held proofs on that rail revert ("UPV: Invalid payment method"),
 * and a rotated fulfilment attestation verifier (UPV5's or PaymentVerifier's) only outdates the
 * `multiAttestationVerifier` pin. Rollbacks report both kinds as warnings; every other command still fails on them.
 */
export function relaxForRollback(checks: Dppv3Check[]): Dppv3Check[] {
  const relaxed: string[] = [...Object.values(Dppv3MethodCheck), ...Object.values(Dppv3AttestationPinCheck)];
  return checks.map((result) => relaxed.includes(result.name) ? { ...result, severity: Dppv3Severity.Warning } : result);
}
function addressCheck(name: string, actual: string, expected: string) {
  return check(name, sameAddress(actual, expected), `${actual} (expected ${expected})`);
}
function addressesCheck(name: string, actual: string[], expected: string[], ordered = true) {
  const left = actual.map(lower);
  const right = expected.map(lower);
  if (!ordered) {
    left.sort();
    right.sort();
  }
  return check(name, left.length === right.length && left.every((a, i) => a === right[i]),
    `[${actual.join(", ")}] (expected [${expected.join(", ")}])`);
}

function authorityChecks(snapshot: Dppv3Predecessors, pins: Dppv3ReleasePins, phase: Dppv3Phase, grantees: Dppv3Grantees | null) {
  const expected = expectedDppv3Authorities(phase, pins, grantees);
  return [addressesCheck("StakeVaultV2 controllers", snapshot.controllers, expected.controllers, false),
    addressesCheck("DisputeNullifierRegistry writers", snapshot.disputeWriters, expected.disputeWriters),
    addressesCheck("NullifierRegistryV3 writers", snapshot.paymentWriters, expected.paymentWriters),
    addressCheck("OrchestratorV4 settlementPolicy", snapshot.settlementPolicy, expected.settlementPolicy)];
}

export function classifyDppv3Phase(snapshot: Dppv3Predecessors, pins: Dppv3ReleasePins, grantees: Dppv3Grantees | null) {
  const phases = grantees === null ? [Dppv3Phase.Untouched] : Object.values(Dppv3Phase);
  return phases.find((phase) => authorityChecks(snapshot, pins, phase, grantees).every((result) => result.ok)) ?? null;
}

export function evaluateDppv3Predecessors(s: Dppv3Predecessors, pins: Dppv3ReleasePins, phase: Dppv3Phase,
  grantees: Dppv3Grantees | null) {
  return [
    addressCheck("OrchestratorV4 owner", s.o4Owner, pins.governance), addressCheck("StakeVaultV2 owner", s.vaultOwner, pins.governance),
    addressCheck("DisputeProtectionPolicyV2 owner", s.v2Owner, pins.governance),
    addressCheck("DisputeVerifierV2 owner", s.v2VerifierOwner, pins.governance),
    addressCheck("DisputeNullifierRegistry owner", s.disputeRegistryOwner, pins.governance),
    addressCheck("StakeVaultV2 pendingOwner", s.vaultPendingOwner, constants.AddressZero),
    addressCheck("DisputeProtectionPolicyV2 pendingOwner", s.v2PendingOwner, constants.AddressZero),
    check("OrchestratorV4 registered", s.registered, String(s.registered)), check("OrchestratorV4 unpaused", !s.paused, `paused=${s.paused}`),
    addressCheck("DisputeProtectionPolicyV2 stakeVault", s.v2Vault, pins.stakeVaultV2),
    addressCheck("DisputeProtectionPolicyV2 disputeNullifierRegistry", s.v2DisputeRegistry, pins.disputeNullifierRegistry),
    addressCheck("DisputeProtectionPolicyV2 orchestratorRegistry", s.v2OrchestratorRegistry, pins.orchestratorRegistry),
    addressCheck("DisputeProtectionPolicyV2 disputeVerifier", s.v2DisputeVerifier, pins.disputeVerifierV2),
    addressCheck("StakeVaultV2 stakeToken", s.stakeToken, pins.stakeToken),
    addressCheck("UnifiedPaymentVerifierV5 nullifierRegistry", s.upv5NullifierRegistry, pins.nullifierRegistryV3),
    addressCheck(Dppv3AttestationPinCheck.Upv5, s.upv5AttestationVerifier, pins.multiAttestationVerifier),
    check("UnifiedPaymentVerifierV5 payment methods", s.upv5Methods.length > 0, `${s.upv5Methods.length} methods`),
    check("Live enclave witness", s.liveWitnesses.some((w) => sameAddress(w, pins.enclaveSigner)), s.liveWitnesses.join(", ")),
    ...authorityChecks(s, pins, phase, grantees),
  ];
}

interface DeploymentEvidence {
  code: string;
  transaction: Pick<providers.TransactionResponse, "from" | "to" | "data"> | null;
  receipt: Pick<providers.TransactionReceipt, "blockNumber" | "status" | "contractAddress" | "transactionHash"> | null;
}

interface DisputeVerifierBindings {
  nullifierRegistry: string; attestationVerifier: string;
  domain: { name: string; version: string; chainId: number; verifyingContract: string };
}
interface PaymentVerifierBindings {
  nullifierRegistry: string; orchestratorRegistry: string; attestationVerifier: string; heldAttestationVerifier: string;
  methods: string[]; domainSeparator: string;
}
interface PolicyBindings {
  stakeVault: string; disputeNullifierRegistry: string; orchestratorRegistry: string; disputeVerifier: string; paymentVerifier: string;
}
const TWO_STEP_OWNED = [Dppv3DeploymentName.DisputeVerifierV2ForDppV3, Dppv3DeploymentName.DisputeProtectionPolicyV3] as const;
interface StackBindings {
  owners: Record<Dppv3DeploymentName, string>;
  pendingOwners: Record<typeof TWO_STEP_OWNED[number], string>;
  policy: PolicyBindings; dispute: DisputeVerifierBindings; payment: PaymentVerifierBindings; witnesses: string[]; threshold: number;
}
export interface Dppv3Snapshot extends Dppv3Predecessors {
  evidence: Record<Dppv3DeploymentName, DeploymentEvidence>;
  bindings: StackBindings | null;
}

function runtimeMatches(code: string, artifact: Dppv3Artifact) {
  return code !== "0x" && code.length === artifact.deployedBytecode.length &&
    zeroImmutableValues(code, artifact.immutableReferences) === zeroImmutableValues(artifact.deployedBytecode, artifact.immutableReferences);
}

export async function readDppv3Snapshot(provider: providers.Provider, pins: Dppv3ReleasePins, records: Dppv3Records,
  artifacts: Dppv3Artifacts, block: number, fromDeployment = false): Promise<Dppv3Snapshot> {
  const readEvidence = async (name: Dppv3DeploymentName): Promise<DeploymentEvidence> => {
    const record = records[name];
    const [code, transaction, receipt] = await Promise.all([provider.getCode(record.address, block),
      provider.getTransaction(record.transactionHash), provider.getTransactionReceipt(record.transactionHash)]);
    return { code, transaction, receipt };
  };
  const read = await Promise.all(DPPV3_NAMES.map(readEvidence));
  const evidence = mapDppv3Names((name) => read[DPPV3_NAMES.indexOf(name)]);
  const bytecodeMatches = DPPV3_NAMES.every((name) => runtimeMatches(evidence[name].code, artifacts[name]));
  const predecessors = await readDppv3Predecessors(provider, pins, block, fromDeployment);
  if (!bytecodeMatches) {
    return { ...predecessors, evidence, bindings: null };
  }
  const contracts = mapDppv3Names((name) => new Contract(records[name].address, artifacts[name].abi, provider));
  const options = { blockTag: block };
  const v3 = contracts.DisputeProtectionPolicyV3;
  const dv = contracts.DisputeVerifierV2ForDppV3, pv = contracts.PaymentVerifier, mav = contracts.EnclaveAttestationVerifier;
  const [, name, version, chainId, verifyingContract] = await dv.eip712Domain(options);
  return { ...predecessors, evidence, bindings: {
    owners: { EnclaveAttestationVerifier: await mav.owner(options), DisputeVerifierV2ForDppV3: await dv.owner(options),
      PaymentVerifier: await pv.owner(options), DisputeProtectionPolicyV3: await v3.owner(options) },
    pendingOwners: { DisputeVerifierV2ForDppV3: await dv.pendingOwner(options), DisputeProtectionPolicyV3: await v3.pendingOwner(options) },
    policy: { stakeVault: await v3.stakeVault(options), disputeNullifierRegistry: await v3.disputeNullifierRegistry(options),
      orchestratorRegistry: await v3.orchestratorRegistry(options), disputeVerifier: await v3.disputeVerifier(options),
      paymentVerifier: await v3.paymentVerifier(options) },
    dispute: { nullifierRegistry: await dv.nullifierRegistry(options), attestationVerifier: await dv.attestationVerifier(options),
      domain: { name, version, chainId: chainId.toNumber(), verifyingContract } },
    payment: { nullifierRegistry: await pv.nullifierRegistry(options), orchestratorRegistry: await pv.orchestratorRegistry(options),
      attestationVerifier: await pv.attestationVerifier(options), heldAttestationVerifier: await pv.heldAttestationVerifier(options),
      methods: await pv.getPaymentMethods(options), domainSeparator: await pv.DOMAIN_SEPARATOR(options) },
    witnesses: await mav.witnesses(options), threshold: Number(await mav.requiredSignatures(options)),
  } };
}

export function evaluateDppv3Stack(snapshot: Dppv3Snapshot, pins: Dppv3ReleasePins, records: Dppv3Records, artifacts: Dppv3Artifacts) {
  const addresses = dppv3Addresses(pins, records);
  const checks = DPPV3_NAMES.map((name) => check(`${name} runtime bytecode`, runtimeMatches(snapshot.evidence[name].code, artifacts[name]),
    `artifact ${DPPV3_ARTIFACTS[name].contract} at ${addresses[name]}`));
  for (const name of DPPV3_NAMES) {
    const { transaction, receipt } = snapshot.evidence[name];
    const args = expectedDppv3Args(name, pins, addresses);
    const artifact = artifacts[name], record = records[name];
    const input = utils.hexConcat([artifact.bytecode, new utils.Interface(artifact.abi).encodeDeploy(args)]);
    checks.push(
      check(`${name} creation sender`, !!transaction && sameAddress(transaction.from, pins.deployer), transaction?.from ?? "missing transaction"),
      check(`${name} creation target`, transaction?.to === null, String(transaction?.to)),
      check(`${name} creation input`, transaction?.data.toLowerCase() === lower(input), record.transactionHash),
      check(`${name} receipt status`, receipt?.status === 1, String(receipt?.status)),
      check(`${name} receipt address`, !!receipt?.contractAddress && sameAddress(receipt.contractAddress, record.address), String(receipt?.contractAddress)),
      check(`${name} receipt block`, !!receipt && receipt.blockNumber === record.receipt.blockNumber && receipt.blockNumber <= snapshot.block,
        `receipt=${receipt?.blockNumber} record=${record.receipt.blockNumber} snapshot=${snapshot.block}`),
      check(`${name} receipt hash`, !!receipt && lower(receipt.transactionHash) === lower(record.transactionHash), String(receipt?.transactionHash)),
      check(`${name} record args`, matchesDppv3Args(record.args, args), JSON.stringify(record.args)),
    );
  }
  const b = snapshot.bindings;
  if (!b) {
    if (checks.every((result) => result.ok)) throw new Error("missing DPPV3 stack bindings");
    return checks;
  }
  for (const name of DPPV3_NAMES) checks.push(addressCheck(`${name} owner`, b.owners[name], pins.governance));
  for (const name of TWO_STEP_OWNED) checks.push(addressCheck(`${name} pendingOwner`, b.pendingOwners[name], constants.AddressZero));
  const { dispute, payment } = b;
  const lacking = (wanted: string[]) => wanted.filter((method) => !payment.methods.some((held) => lower(held) === lower(method)));
  const lostMethods = lacking(recordedPaymentMethods(records)), newMethods = lacking(snapshot.upv5Methods);
  const paymentDomain = utils._TypedDataEncoder.hashDomain({ name: "UnifiedPaymentVerifier", version: "1", chainId: pins.chainId,
    verifyingContract: addresses.PaymentVerifier });
  checks.push(
    addressCheck("V3 stakeVault", b.policy.stakeVault, pins.stakeVaultV2),
    addressCheck("V3 disputeNullifierRegistry", b.policy.disputeNullifierRegistry, pins.disputeNullifierRegistry),
    addressCheck("V3 orchestratorRegistry", b.policy.orchestratorRegistry, pins.orchestratorRegistry),
    addressCheck("V3 disputeVerifier", b.policy.disputeVerifier, addresses.DisputeVerifierV2ForDppV3),
    addressCheck("V3 paymentVerifier", b.policy.paymentVerifier, addresses.PaymentVerifier),
    addressCheck("DisputeVerifierV2ForDppV3 nullifierRegistry", dispute.nullifierRegistry, pins.nullifierRegistryV3),
    addressCheck("DisputeVerifierV2ForDppV3 attestationVerifier", dispute.attestationVerifier, addresses.EnclaveAttestationVerifier),
    check("DisputeVerifierV2ForDppV3 EIP-712 domain", dispute.domain.name === "ZKP2P DisputeVerifier" && dispute.domain.version === "1" &&
      dispute.domain.chainId === pins.chainId && sameAddress(dispute.domain.verifyingContract, addresses.DisputeVerifierV2ForDppV3),
    JSON.stringify(dispute.domain)),
    addressCheck("PaymentVerifier nullifierRegistry", payment.nullifierRegistry, pins.nullifierRegistryV3),
    addressCheck("PaymentVerifier orchestratorRegistry", payment.orchestratorRegistry, pins.orchestratorRegistry),
    addressCheck(Dppv3AttestationPinCheck.PaymentVerifier, payment.attestationVerifier, pins.multiAttestationVerifier),
    addressCheck("PaymentVerifier heldAttestationVerifier", payment.heldAttestationVerifier, addresses.EnclaveAttestationVerifier),
    check("PaymentVerifier distinct attestation verifiers", !sameAddress(payment.attestationVerifier, payment.heldAttestationVerifier),
      `${payment.attestationVerifier}, ${payment.heldAttestationVerifier}`),
    check(Dppv3MethodCheck.Recorded, lostMethods.length === 0, lostMethods.length === 0
      ? `holds all ${recordedPaymentMethods(records).length} methods lane 50 recorded` : `lacks recorded [${lostMethods.join(", ")}]`),
    check(Dppv3MethodCheck.Upv5, newMethods.length === 0, newMethods.length === 0 ? "holds every UPV5 method"
      : `lacks UPV5's [${newMethods.join(", ")}]: held proofs on those rails revert until governance adds them`, Dppv3Severity.Warning),
    check("PaymentVerifier EIP-712 domain", lower(payment.domainSeparator) === paymentDomain, `${payment.domainSeparator} (expected ${paymentDomain})`),
  );
  const verifiers = [snapshot.v2DisputeVerifier, b.policy.disputeVerifier, b.policy.paymentVerifier];
  checks.push(check("Distinct live verifiers", new Set(verifiers.map(lower)).size === 3, verifiers.join(", ")),
    addressesCheck("EnclaveAttestationVerifier witnesses", b.witnesses, [pins.enclaveSigner]),
    check("EnclaveAttestationVerifier threshold", b.threshold === 1, String(b.threshold)));
  return checks;
}

const status = ({ ok, severity }: Dppv3Check) => ok ? "PASS" : severity === Dppv3Severity.Warning ? "WARN" : "FAIL";

export function formatDppv3Checks(checks: Dppv3Check[]) {
  return checks.map((result) => `${status(result)} ${result.name}: ${result.detail}`).join("\n");
}

export function dppv3Warnings(checks: Dppv3Check[]) {
  return checks.filter((result) => !result.ok && result.severity === Dppv3Severity.Warning);
}

export function requireDppv3Checks(checks: Dppv3Check[]): void {
  const failures = checks.filter((result) => !result.ok && result.severity === Dppv3Severity.Required);
  if (failures.length) throw new Error(formatDppv3Checks(failures));
}

export async function verifyDppv3(provider: providers.Provider, pins: Dppv3ReleasePins, records: Dppv3Records,
  artifacts: Dppv3Artifacts, phase: Dppv3Phase, block: number, fromDeployment = false) {
  const snapshot = await readDppv3Snapshot(provider, pins, records, artifacts, block, fromDeployment);
  const checks = [...evaluateDppv3Predecessors(snapshot, pins, phase, dppv3Addresses(pins, records)),
    ...evaluateDppv3Stack(snapshot, pins, records, artifacts)];
  return { checks, block, governance: await resolveGovernance(provider, snapshot.o4Owner, block) };
}
