import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { providers } from "ethers";
import {
  assertDppv3Batch, dppv3BatchFilename, renderDppv3Batch, serializeDppv3Batch, serializeDppv3BatchSidecar,
} from "../deployments/dppv3Batch";
import {
  DPPV3_ARTIFACTS, DPPV3_BATCHES, DPPV3_NAMES, Dppv3Batch, Dppv3DeploymentName, Dppv3Network, Dppv3Phase, Dppv3Records,
  assertPinnedRecords, buildDppv3Calls, dppv3Addresses, dppv3ReleasePins, encodeDppv3Call, expectedDppv3Args, mapDppv3Names,
  parseDppv3Batch, parseDppv3Network, parseDppv3Phase, readDppv3Records,
} from "../deployments/dppv3Release";
import {
  GovernanceKind, classifyDppv3Phase, dppv3Warnings, evaluateDppv3Predecessors, evaluateDppv3Stack, findOpenProtections,
  formatDppv3Checks, loadDppv3Artifact, relaxForRollback, readDppv3Predecessors, readDppv3Snapshot, requireDppv3Checks, resolveGovernance, verifyDppv3,
} from "../deployments/dppv3Verification";
import { installSafeArtifactPair } from "../deployments/safeArtifacts";
import { sameAddress, simulateUpv5Call } from "../deployments/upv5Cutover";
import type { Upv5SafeBatch } from "../deployments/upv5SafeBatch";
import { buildSafeTransaction, safeTransactionHash } from "./proposeSafeBatchChunks";
import { simulateBatchFromSafe } from "./upv5SafeBatches";

const ROOT = resolve(__dirname, "..");
const DEFAULT_OUT = resolve(ROOT, "deployments/outputs/safe-batches");
enum Command { Plan = "plan", Verify = "verify", Build = "build", Check = "check", Hash = "hash" }

function integer(value: string, label: string) {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error(`Invalid ${label}: ${value}`);
  return Number(value);
}

export function parseDppv3Cli(argv: string[]) {
  const [rawNetwork, verb, ...args] = argv;
  const network = parseDppv3Network(rawNetwork);
  const command = Object.values(Command).find((candidate) => candidate === verb);
  if (!command) throw new Error("Usage: dppv3 <base|base_staging> <plan|verify|build|check|hash> [options]");
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    rpc: { type: "string" }, block: { type: "string" }, records: { type: "string" },
    phase: { type: "string" }, "from-deployment": { type: "boolean" }, out: { type: "string" }, "created-at": { type: "string" },
  } as const });
  if ((values.phase !== undefined && command !== Command.Verify) ||
      (values["from-deployment"] && command !== Command.Plan && command !== Command.Verify) ||
      (values.out !== undefined && command !== Command.Build && command !== Command.Check) ||
      (values["created-at"] !== undefined && command !== Command.Build)) throw new Error(`Invalid option for ${command}`);
  const batchCommand = command === Command.Build || command === Command.Check || command === Command.Hash;
  const count = command === Command.Hash ? 2 : Number(batchCommand);
  if (positionals.length !== count) throw new Error(`Usage: ${command} expects ${count} positional arguments`);
  return { network, command, batch: batchCommand ? parseDppv3Batch(positionals[0]) : undefined,
    phase: command === Command.Verify ? parseDppv3Phase(values.phase ?? "") : undefined,
    nonce: command === Command.Hash ? integer(positionals[1], "Safe nonce") : undefined,
    block: values.block === undefined ? undefined : integer(values.block, "block"), fromDeployment: values["from-deployment"] === true,
    rpc: values.rpc ?? process.env.BASE_RPC_URL ?? "https://base-rpc.publicnode.com", recordsDir: values.records ?? resolve(ROOT, "deployments"),
    out: values.out ?? DEFAULT_OUT, createdAt: values["created-at"] === undefined ? undefined : integer(values["created-at"], "createdAt") };
}

export async function assertNoOpenDppv3Protections(provider: providers.Provider, records: Dppv3Records, block: number) {
  const policy = records.DisputeProtectionPolicyV3;
  const receipt = await provider.getTransactionReceipt(policy.transactionHash);
  if (!receipt?.contractAddress || receipt.status !== 1 || !sameAddress(receipt.contractAddress, policy.address) ||
      receipt.blockNumber !== policy.receipt.blockNumber) throw new Error("V3 deployment receipt mismatch");
  const open = await findOpenProtections(provider, policy.address, receipt.blockNumber, block);
  if (open.length) throw new Error(`Cannot deauthorise with open V3 protections: ${open.join(", ")}`);
}

export function hashDppv3Batch(network: Dppv3Network, batch: Dppv3Batch, records: Dppv3Records, nonce: number) {
  const pins = dppv3ReleasePins(network);
  const calls = buildDppv3Calls(batch, pins, dppv3Addresses(pins, records))
    .map((call) => ({ ...encodeDppv3Call(call), operation: 0 }));
  const multi = buildSafeTransaction(calls, nonce);
  const transaction = calls.length === 1 ? { ...multi, ...calls[0] } : multi;
  return { transaction, safeTxHash: safeTransactionHash(transaction, pins.governance) };
}

export async function runDppv3(args: ReturnType<typeof parseDppv3Cli>, provider: providers.JsonRpcProvider) {
  const { network, command, batch, recordsDir, out, fromDeployment } = args;
  const pins = dppv3ReleasePins(network);
  if ((await provider.getNetwork()).chainId !== pins.chainId) throw new Error("Base chainId mismatch");
  assertPinnedRecords(recordsDir, network);
  const records = readDppv3Records(recordsDir, network);
  const block = args.block ?? await provider.getBlockNumber();
  const loadArtifacts = () => mapDppv3Names((name) => loadDppv3Artifact(ROOT, name));
  if (command === Command.Plan) {
    if (!records) {
      const snapshot = await readDppv3Predecessors(provider, pins, block, fromDeployment);
      const governance = await resolveGovernance(provider, snapshot.o4Owner, block);
      const checks = evaluateDppv3Predecessors(snapshot, pins, Dppv3Phase.Untouched, null);
      console.log(formatDppv3Checks(checks));
      console.log(`block=${block} governance=${JSON.stringify(governance)}`);
      for (const name of DPPV3_NAMES) {
        const inputs = expectedDppv3Args(name, pins, Dppv3DeploymentName);
        console.log(`${name} = ${DPPV3_ARTIFACTS[name].contract}(${inputs.map((arg) => JSON.stringify(arg)).join(", ")})`);
      }
      requireDppv3Checks(checks);
      return;
    }
    const artifacts = loadArtifacts();
    const snapshot = await readDppv3Snapshot(provider, pins, records, artifacts, block, fromDeployment);
    const governance = await resolveGovernance(provider, snapshot.o4Owner, block);
    const grantees = dppv3Addresses(pins, records);
    const phase = classifyDppv3Phase(snapshot, pins, grantees);
    console.log(`block=${block} phase=${phase ?? "unrecognised"} governance=${JSON.stringify(governance)}`);
    const checks = [...evaluateDppv3Predecessors(snapshot, pins, phase ?? Dppv3Phase.Untouched, grantees),
      ...evaluateDppv3Stack(snapshot, pins, records, artifacts)];
    console.log(formatDppv3Checks(checks));
    if (!phase) throw new Error("unrecognised DPPV3 phase");
    requireDppv3Checks(checks);
    const next = { untouched: Dppv3Batch.Authorise, authorised: Dppv3Batch.Mount, mounted: Dppv3Batch.Unmount }[phase];
    console.log(`${next}:\n${buildDppv3Calls(next, pins, grantees).map((call) => call.description).join("\n")}`);
    return;
  }
  if (!records) throw new Error("DPPV3 records missing; deploy lane 50 first");
  if (args.phase) {
    const result = await verifyDppv3(provider, pins, records, loadArtifacts(), args.phase, block, fromDeployment);
    console.log(`block=${block} governance=${JSON.stringify(result.governance)}\n${formatDppv3Checks(result.checks)}`);
    requireDppv3Checks(result.checks);
    return;
  }
  if (!batch) throw new Error("DPPV3 batch missing");
  const governance = command === Command.Build
    ? await verifyDppv3(provider, pins, records, loadArtifacts(), DPPV3_BATCHES[batch].from, block).then((result) => {
      const checks = DPPV3_BATCHES[batch].rollback ? relaxForRollback(result.checks) : result.checks;
      const warnings = dppv3Warnings(checks);
      if (warnings.length) console.log(formatDppv3Checks(warnings));
      requireDppv3Checks(checks);
      return result.governance;
    }) : await resolveGovernance(provider, pins.governance, block);
  if (batch === Dppv3Batch.Deauthorise) await assertNoOpenDppv3Protections(provider, records, block);
  if (command === Command.Hash) {
    if (governance.kind !== GovernanceKind.Safe || args.nonce === undefined) throw new Error("hash requires Safe governance and nonce");
    console.log(JSON.stringify(hashDppv3Batch(network, batch, records, args.nonce), null, 2));
    return;
  }
  const fileName = dppv3BatchFilename(network, batch, governance.kind);
  const batchPath = resolve(out, fileName), sidecarPath = batchPath.replace(/\.json$/, ".sha256.json");
  if (command === Command.Check) {
    const contents = readFileSync(batchPath, "utf8");
    const file: ReturnType<typeof renderDppv3Batch> = JSON.parse(contents);
    const rows = assertDppv3Batch(file, network, batch, records, governance.kind);
    const expected = serializeDppv3Batch(renderDppv3Batch(network, batch, records, governance.kind,
      file.version === "1.0" ? file.createdAt : 0));
    if (contents !== expected || readFileSync(sidecarPath, "utf8") !== serializeDppv3BatchSidecar(fileName, expected)) {
      throw new Error(`${fileName}: bytes differ from fresh render`);
    }
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  let createdAt = args.createdAt;
  if (createdAt === undefined && governance.kind === GovernanceKind.Safe && existsSync(batchPath)) {
    const existing: Upv5SafeBatch = JSON.parse(readFileSync(batchPath, "utf8"));
    createdAt = existing.createdAt;
  }
  const file = renderDppv3Batch(network, batch, records, governance.kind, createdAt ?? Date.now());
  const rows = assertDppv3Batch(file, network, batch, records, governance.kind);
  const calls = file.version === "1.0" ? file.transactions : file.calls;
  if (governance.kind === GovernanceKind.Safe && calls.length > 1) {
    await simulateBatchFromSafe(provider, calls, pins.governance, block);
  } else {
    for (const call of calls) await simulateUpv5Call(provider, pins.governance, call, block);
  }
  const contents = serializeDppv3Batch(file);
  mkdirSync(out, { recursive: true });
  const installed = installSafeArtifactPair({ batchPath, sidecarPath, supersededDir: resolve(out, "superseded"), supersededSuffix: randomUUID(),
    batchContents: contents, sidecarContents: serializeDppv3BatchSidecar(fileName, contents) });
  console.log(`${fileName}: ${installed}\n${JSON.stringify(rows, null, 2)}`);
}

if (require.main === module) {
  const main = async () => {
    const args = parseDppv3Cli(process.argv.slice(2));
    await runDppv3(args, new providers.StaticJsonRpcProvider(args.rpc));
  };
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
