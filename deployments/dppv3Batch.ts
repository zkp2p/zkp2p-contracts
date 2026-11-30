import * as assert from "node:assert/strict";
import { utils } from "ethers";
import {
  DPPV3_INTERFACES, Dppv3Batch, Dppv3Network, Dppv3Records, buildDppv3Calls, dppv3Addresses, dppv3ReleasePins, encodeDppv3Call,
} from "./dppv3Release";
import { GovernanceKind } from "./dppv3Verification";
import { lower, nonzeroAddress } from "./upv5Cutover";
import { Upv5SafeBatch, serializeUpv5SafeBatchSidecar } from "./upv5SafeBatch";

export interface Dppv3CallList {
  version: 1; network: Dppv3Network; chainId: number; batch: Dppv3Batch; from: string;
  calls: Array<{ index: number; to: string; value: "0"; data: string; description: string }>;
}

export function dppv3BatchFilename(network: Dppv3Network, batch: Dppv3Batch, kind: GovernanceKind) {
  return `${network}_dppv3_${batch}${kind === GovernanceKind.Eoa ? ".calls" : ""}.json`;
}

export function renderDppv3Batch(network: Dppv3Network, batch: Dppv3Batch, records: Dppv3Records,
  kind: GovernanceKind, createdAt: number): Upv5SafeBatch | Dppv3CallList {
  const pins = dppv3ReleasePins(network);
  const calls = buildDppv3Calls(batch, pins, dppv3Addresses(pins, records).DisputeProtectionPolicyV3);
  if (kind === GovernanceKind.Eoa) {
    return { version: 1, network, chainId: pins.chainId, batch, from: pins.governance,
      calls: calls.map((call, index) => ({ index, ...encodeDppv3Call(call), description: call.description })) };
  }
  if (!Number.isSafeInteger(createdAt) || createdAt < 0) throw new Error("createdAt: invalid");
  return {
    version: "1.0", chainId: String(pins.chainId), createdAt,
    meta: { name: `Base DPPV3 ${batch}`, description: calls.map((call) => call.description).join("; "),
      txBuilderVersion: "1.16.5", createdFromSafeAddress: pins.governance, createdFromOwnerAddress: "" },
    transactions: calls.map((call) => ({ ...encodeDppv3Call(call), contractMethod: null, contractInputsValues: null })),
  };
}

export function decodeDppv3Batch(file: Upv5SafeBatch | Dppv3CallList, network: Dppv3Network, batch: Dppv3Batch,
  records: Dppv3Records) {
  const pins = dppv3ReleasePins(network);
  const expected = buildDppv3Calls(batch, pins, dppv3Addresses(pins, records).DisputeProtectionPolicyV3);
  const transactions = file.version === "1.0" ? file.transactions : file.calls;
  assert.equal(transactions.length, expected.length, "call count mismatch");
  return transactions.map((tx, index) => {
    const call = expected[index];
    assert.equal(tx.value, "0", `transaction[${index}].value`);
    assert.equal(nonzeroAddress(tx.to, "target"), call.to, `transaction[${index}]: unexpected target`);
    const iface = DPPV3_INTERFACES[call.target];
    const decoded = iface.parseTransaction({ data: tx.data });
    assert.equal(decoded.signature, call.signature, `transaction[${index}]: unexpected selector`);
    assert.equal(iface.encodeFunctionData(decoded.functionFragment, decoded.args), lower(tx.data), "noncanonical or trailing calldata");
    assert.equal(lower(tx.data), encodeDppv3Call(call).data, `transaction[${index}]: unexpected arguments`);
    return { index, to: utils.getAddress(tx.to), target: call.target, function: decoded.signature, args: Array.from(decoded.args) };
  });
}

export function assertDppv3Batch(file: Upv5SafeBatch | Dppv3CallList, network: Dppv3Network, batch: Dppv3Batch,
  records: Dppv3Records, kind: GovernanceKind) {
  const rows = decodeDppv3Batch(file, network, batch, records);
  assert.deepEqual(file, renderDppv3Batch(network, batch, records, kind, file.version === "1.0" ? file.createdAt : 0),
    "batch differs from release records");
  return rows;
}

export const serializeDppv3BatchSidecar = serializeUpv5SafeBatchSidecar;
export function serializeDppv3Batch(file: Upv5SafeBatch | Dppv3CallList) {
  return JSON.stringify(file, null, 2) + "\n";
}
