import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { utils } from "ethers";
import { DPPV3_BASE_RELEASE, DPPV3_BASE_STAGING_RELEASE } from "./parameters";
import { lower, nonzeroAddress, sameAddress } from "./upv5Cutover";

export enum Dppv3Network { Base = "base", BaseStaging = "base_staging" }
export enum Dppv3DeploymentName {
  EnclaveAttestationVerifier = "EnclaveAttestationVerifier",
  DisputeVerifierV2ForDppV3 = "DisputeVerifierV2ForDppV3",
  PaymentVerifier = "PaymentVerifier",
  DisputeProtectionPolicyV3 = "DisputeProtectionPolicyV3",
}
export enum Dppv3Phase { Untouched = "untouched", Authorised = "authorised", Mounted = "mounted" }
export enum Dppv3Batch { Authorise = "authorise", Mount = "mount", Unmount = "unmount", Deauthorise = "deauthorise" }
export enum Dppv3Target {
  StakeVaultV2 = "StakeVaultV2", DisputeNullifierRegistry = "DisputeNullifierRegistry", NullifierRegistryV3 = "NullifierRegistryV3",
  OrchestratorV4 = "OrchestratorV4",
}
export enum Dppv3Function {
  SetController = "setController(address,bool)", AddWriter = "addWritePermission(address)",
  RemoveWriter = "removeWritePermission(address)", SetSettlementPolicy = "setSettlementPolicy(address)",
}

function parse<T extends string>(values: readonly T[], input: string, label: string): T {
  const match = values.find((value) => value === input);
  if (!match) throw new Error(`Unsupported DPPV3 ${label}: ${input}`);
  return match;
}

export const parseDppv3Network = (value: string) => parse(Object.values(Dppv3Network), value, "network");
export const parseDppv3Batch = (value: string) => parse(Object.values(Dppv3Batch), value, "batch");
export const parseDppv3Phase = (value: string) => parse(Object.values(Dppv3Phase), value, "phase");

export interface Dppv3ReleasePins {
  chainId: number; pinnedBlock: number; controllerCheckpointBlock: number; stakeVaultV2DeploymentBlock: number;
  deployer: string; governance: string; orchestratorV4: string; stakeVaultV2: string; disputeProtectionPolicyV2: string;
  disputeVerifierV2: string; nullifierRegistryV3: string; unifiedPaymentVerifierV5: string; disputeNullifierRegistry: string;
  orchestratorRegistry: string; multiAttestationVerifier: string; stakeToken: string; enclaveSigner: string;
  retainedDisputeWriters: readonly string[]; retainedControllers: readonly string[]; attestationThreshold: number;
}

export function dppv3ReleasePins(network: Dppv3Network): Dppv3ReleasePins {
  return parseDppv3Network(network) === Dppv3Network.Base ? DPPV3_BASE_RELEASE : DPPV3_BASE_STAGING_RELEASE;
}

export const DPPV3_ARTIFACTS = {
  EnclaveAttestationVerifier: { source: "contracts/unifiedVerifier/MultiAttestationVerifier.sol", contract: "MultiAttestationVerifier" },
  DisputeVerifierV2ForDppV3: { source: "contracts/unifiedVerifier/DisputeVerifierV2.sol", contract: "DisputeVerifierV2" },
  PaymentVerifier: { source: "contracts/unifiedVerifier/PaymentVerifier.sol", contract: "PaymentVerifier" },
  DisputeProtectionPolicyV3: { source: "contracts/hooks/DisputeProtectionPolicyV3.sol", contract: "DisputeProtectionPolicyV3" },
} as const;

export const DPPV3_NAMES = Object.values(Dppv3DeploymentName);
export function mapDppv3Names<T>(fn: (name: Dppv3DeploymentName) => T): Record<Dppv3DeploymentName, T> {
  const names = Dppv3DeploymentName;
  return {
    EnclaveAttestationVerifier: fn(names.EnclaveAttestationVerifier), DisputeVerifierV2ForDppV3: fn(names.DisputeVerifierV2ForDppV3),
    PaymentVerifier: fn(names.PaymentVerifier), DisputeProtectionPolicyV3: fn(names.DisputeProtectionPolicyV3),
  };
}

function pinnedContracts(pins: Dppv3ReleasePins) {
  return {
    OrchestratorV4: pins.orchestratorV4, StakeVaultV2: pins.stakeVaultV2, DisputeProtectionPolicyV2: pins.disputeProtectionPolicyV2,
    DisputeVerifierV2: pins.disputeVerifierV2, NullifierRegistryV3: pins.nullifierRegistryV3,
    UnifiedPaymentVerifierV5: pins.unifiedPaymentVerifierV5, DisputeNullifierRegistry: pins.disputeNullifierRegistry,
    OrchestratorRegistry: pins.orchestratorRegistry, MultiAttestationVerifier: pins.multiAttestationVerifier,
  };
}

export function assertDppv3Addresses(pins: Dppv3ReleasePins, addresses: string[]): void {
  const values = [...Object.values(pinnedContracts(pins)), pins.stakeToken, ...pins.retainedControllers,
    ...pins.retainedDisputeWriters, pins.enclaveSigner, pins.deployer, ...addresses];
  if (!sameAddress(pins.governance, pins.deployer)) values.push(pins.governance);
  const checked = values.map((value) => nonzeroAddress(value, "DPPV3 address"));
  if (new Set(checked).size !== checked.length) throw new Error("Duplicate DPPV3 address");
}

export function assertPinnedRecords(deploymentsDir: string, network: Dppv3Network): void {
  const pins = dppv3ReleasePins(network);
  assertDppv3Addresses(pins, []);
  for (const [name, expected] of Object.entries(pinnedContracts(pins))) {
    const record: { address: string } = JSON.parse(readFileSync(resolve(deploymentsDir, network, name + ".json"), "utf8"));
    if (!sameAddress(nonzeroAddress(record.address, name), expected)) throw new Error(`${network}/${name} differs from pin`);
  }
}

/** What lane 50 records with PaymentVerifier's deployment: the UPV5 payment methods it committed to give it. */
export interface Dppv3PaymentVerifierData { paymentMethods: string[] }
export interface Dppv3Record {
  address: string; args: unknown[]; transactionHash: string; receipt: { blockNumber: number };
  linkedData?: Dppv3PaymentVerifierData;
}
export type Dppv3Records = Record<Dppv3DeploymentName, Dppv3Record>;

function paymentVerifierData(value: unknown): Dppv3PaymentVerifierData {
  const methods: unknown = typeof value === "object" && value !== null && "paymentMethods" in value ? value.paymentMethods : null;
  if (!Array.isArray(methods) || methods.length === 0 ||
      !methods.every((method): method is string => typeof method === "string" && utils.isHexString(method, 32)) ||
      new Set(methods.map(lower)).size !== methods.length) {
    throw new Error("PaymentVerifier: missing recorded payment methods");
  }
  return { paymentMethods: methods };
}

export function dppv3Record(name: Dppv3DeploymentName, record: {
  address: string; args?: unknown[]; transactionHash?: string; receipt?: { blockNumber: number }; linkedData?: unknown;
}): Dppv3Record {
  const { address, args, transactionHash, receipt } = record;
  if (!Array.isArray(args) || !transactionHash || !utils.isHexString(transactionHash, 32) ||
      !receipt || !Number.isSafeInteger(receipt.blockNumber) || receipt.blockNumber < 0) {
    throw new Error(`${name}: missing deployment evidence`);
  }
  const evidence = { address: nonzeroAddress(address, name), args, transactionHash, receipt: { blockNumber: receipt.blockNumber } };
  return name === Dppv3DeploymentName.PaymentVerifier ? { ...evidence, linkedData: paymentVerifierData(record.linkedData) } : evidence;
}

export function recordedPaymentMethods(records: Dppv3Records): string[] {
  const data = records.PaymentVerifier.linkedData;
  if (!data) throw new Error("PaymentVerifier: missing recorded payment methods");
  return data.paymentMethods;
}

export function readDppv3Records(deploymentsDir: string, network: Dppv3Network): Dppv3Records | null {
  const files = mapDppv3Names((name) => resolve(deploymentsDir, network, name + ".json"));
  const present = DPPV3_NAMES.filter((name) => existsSync(files[name]));
  if (present.length === 0) return null;
  if (present.length !== DPPV3_NAMES.length) throw new Error(`${network}: partial DPPV3 records; resume lane 50`);
  const records = mapDppv3Names((name) => dppv3Record(name, JSON.parse(readFileSync(files[name], "utf8"))));
  dppv3Addresses(dppv3ReleasePins(network), records);
  return records;
}

/** Lane 50's PaymentVerifier on a live network, or null until lane 50 records the stack there. */
export function recordedDppv3PaymentVerifier(deploymentsDir: string, network: string): string | null {
  const live = Object.values(Dppv3Network).find((candidate) => candidate === network);
  return live ? readDppv3Records(deploymentsDir, live)?.PaymentVerifier.address ?? null : null;
}

/**
 * NullifierRegistryV3's writers as the UPV5 cutover checks judge them. The DPPV3 authorise batch appends lane 50's
 * PaymentVerifier after UPV5, so exactly `[UPV5, PaymentVerifier]` reads as `[UPV5]`; every other set, including the
 * reverse order or a third writer, is returned unchanged for those checks to reject.
 */
export function upv5NullifierWriters(writers: readonly string[], upv5: string, paymentVerifier: string | null): string[] {
  const authorised = paymentVerifier !== null && writers.length === 2 && sameAddress(writers[0], upv5) &&
    sameAddress(writers[1], paymentVerifier);
  return authorised ? [writers[0]] : [...writers];
}

export type Dppv3Addresses = Record<Dppv3DeploymentName, string>;
/** The two lane 50 contracts the governance batches grant authority to. */
export type Dppv3Grantees = Pick<Dppv3Addresses, Dppv3DeploymentName.DisputeProtectionPolicyV3 | Dppv3DeploymentName.PaymentVerifier>;
const granteeAddresses = (grantees: Dppv3Grantees) => [grantees.DisputeProtectionPolicyV3, grantees.PaymentVerifier];

export function dppv3Addresses(pins: Dppv3ReleasePins, records: Dppv3Records): Dppv3Addresses {
  const addresses = mapDppv3Names((name) => records[name].address);
  assertDppv3Addresses(pins, Object.values(addresses));
  return addresses;
}

export function expectedDppv3Args(name: Dppv3DeploymentName, pins: Dppv3ReleasePins, addresses: Partial<Dppv3Addresses>) {
  const dependency = (record: Dppv3DeploymentName): string => {
    const address = addresses[record];
    if (!address) throw new Error(`${name}: missing ${record} record`);
    return address;
  };
  switch (name) {
    case Dppv3DeploymentName.EnclaveAttestationVerifier: return [[pins.enclaveSigner], pins.attestationThreshold];
    case Dppv3DeploymentName.DisputeVerifierV2ForDppV3:
      return [pins.governance, pins.nullifierRegistryV3, dependency(Dppv3DeploymentName.EnclaveAttestationVerifier)];
    case Dppv3DeploymentName.PaymentVerifier: return [pins.orchestratorRegistry, pins.nullifierRegistryV3, pins.multiAttestationVerifier,
      dependency(Dppv3DeploymentName.EnclaveAttestationVerifier)];
    case Dppv3DeploymentName.DisputeProtectionPolicyV3: return [pins.governance, pins.stakeVaultV2,
      dependency(Dppv3DeploymentName.DisputeVerifierV2ForDppV3), dependency(Dppv3DeploymentName.PaymentVerifier),
      pins.disputeNullifierRegistry, pins.orchestratorRegistry];
  }
}

export function matchesDppv3Args(actual: unknown, expected: unknown): boolean {
  if (Array.isArray(expected)) return Array.isArray(actual) && actual.length === expected.length &&
    expected.every((item, index) => matchesDppv3Args(actual[index], item));
  if (typeof expected === "number") return expected === actual || String(expected) === actual;
  return typeof expected === "string" && typeof actual === "string" && lower(actual) === lower(expected);
}

export function expectedDppv3Authorities(phase: Dppv3Phase, pins: Dppv3ReleasePins, grantees: Dppv3Grantees | null) {
  parseDppv3Phase(phase);
  assertDppv3Addresses(pins, grantees === null ? [] : granteeAddresses(grantees));
  const controllers = [pins.disputeProtectionPolicyV2, ...pins.retainedControllers];
  const disputeWriters = [...pins.retainedDisputeWriters, pins.disputeProtectionPolicyV2];
  const paymentWriters = [pins.unifiedPaymentVerifierV5];
  let settlementPolicy = pins.disputeProtectionPolicyV2;
  if (phase !== Dppv3Phase.Untouched) {
    if (!grantees) throw new Error(`${phase} requires the V3 and PaymentVerifier addresses`);
    const v3 = grantees.DisputeProtectionPolicyV3;
    controllers.push(v3);
    disputeWriters.push(v3);
    paymentWriters.push(grantees.PaymentVerifier);
    if (phase === Dppv3Phase.Mounted) settlementPolicy = v3;
  }
  return { controllers, disputeWriters, paymentWriters, settlementPolicy };
}

/** Rollbacks (unmount, deauthorise) never wait on PaymentVerifier's payment methods: see DPPV3_METHOD_CHECKS. */
export const DPPV3_BATCHES = {
  authorise: { from: Dppv3Phase.Untouched, to: Dppv3Phase.Authorised, rollback: false },
  mount: { from: Dppv3Phase.Authorised, to: Dppv3Phase.Mounted, rollback: false },
  unmount: { from: Dppv3Phase.Mounted, to: Dppv3Phase.Authorised, rollback: true },
  deauthorise: { from: Dppv3Phase.Authorised, to: Dppv3Phase.Untouched, rollback: true },
} as const;

export interface Dppv3Call {
  to: string; target: Dppv3Target; signature: Dppv3Function; args: Array<string | boolean>; description: string;
}

export const DPPV3_INTERFACES = {
  StakeVaultV2: new utils.Interface([`function ${Dppv3Function.SetController}`]),
  DisputeNullifierRegistry: new utils.Interface([`function ${Dppv3Function.AddWriter}`, `function ${Dppv3Function.RemoveWriter}`]),
  NullifierRegistryV3: new utils.Interface([`function ${Dppv3Function.AddWriter}`, `function ${Dppv3Function.RemoveWriter}`]),
  OrchestratorV4: new utils.Interface([`function ${Dppv3Function.SetSettlementPolicy}`]),
};

export function buildDppv3Calls(batch: Dppv3Batch, pins: Dppv3ReleasePins, grantees: Dppv3Grantees): Dppv3Call[] {
  parseDppv3Batch(batch);
  assertDppv3Addresses(pins, granteeAddresses(grantees));
  const { DisputeProtectionPolicyV3: v3, PaymentVerifier: paymentVerifier } = grantees;
  const targets = pinnedContracts(pins);
  const call = (target: Dppv3Target, signature: Dppv3Function, ...args: Array<string | boolean>): Dppv3Call =>
    ({ to: targets[target], target, signature, args, description: `${target}.${signature.split("(")[0]}(${args.join(", ")})` });
  const grant = batch === Dppv3Batch.Authorise;
  if (grant || batch === Dppv3Batch.Deauthorise) {
    const writer = grant ? Dppv3Function.AddWriter : Dppv3Function.RemoveWriter;
    const calls = [call(Dppv3Target.StakeVaultV2, Dppv3Function.SetController, v3, grant),
      call(Dppv3Target.DisputeNullifierRegistry, writer, v3), call(Dppv3Target.NullifierRegistryV3, writer, paymentVerifier)];
    return grant ? calls : calls.reverse();
  }
  return [call(Dppv3Target.OrchestratorV4, Dppv3Function.SetSettlementPolicy,
    batch === Dppv3Batch.Mount ? v3 : pins.disputeProtectionPolicyV2)];
}

export function encodeDppv3Call(call: Dppv3Call) {
  return { to: call.to, value: "0" as const, data: DPPV3_INTERFACES[call.target].encodeFunctionData(call.signature, call.args) };
}
