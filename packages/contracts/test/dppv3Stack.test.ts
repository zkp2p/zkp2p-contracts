import * as fs from "fs";
import * as path from "path";
import { constants } from "ethers";
import { DPPV3_NAMES } from "../../../deployments/dppv3Release";
import base from "../../../deployments/outputs/baseContracts";
import baseStaging from "../../../deployments/outputs/baseStagingContracts";
import { SOURCE_ABI_ARTIFACTS } from "../scripts/extractors/abis";
import { mapNetworkAddresses } from "../scripts/extractors/addresses";

const sourceAbis = {
  DisputeProtectionPolicyV3: "contracts/hooks/DisputeProtectionPolicyV3.sol/DisputeProtectionPolicyV3.json",
  ReceiptVerifier: "contracts/unifiedVerifier/ReceiptVerifier.sol/ReceiptVerifier.json",
};
const verifier = fs.readFileSync(path.resolve(__dirname, "../scripts/verify-release.mjs"), "utf8");

// Reuse recorded addresses as fixtures for networks at different deployment stages.
function stackFixture({ contracts }: typeof base | typeof baseStaging) {
  return {
    EnclaveAttestationVerifier: contracts.MultiAttestationVerifier,
    DisputeVerifierV2ForDppV3: contracts.DisputeVerifierV2,
    ReceiptVerifier: contracts.UnifiedPaymentVerifierV5,
    DisputeProtectionPolicyV3: contracts.DisputeProtectionPolicyV2,
  };
}

describe("DPPV3 stack exports", () => {
  it("exports and verifies the source ABIs before deployment", () => {
    expect(SOURCE_ABI_ARTIFACTS).toEqual(expect.objectContaining(sourceAbis));
    for (const [name, artifact] of Object.entries(sourceAbis)) {
      expect(verifier).toContain(`${name}: "artifacts/${artifact}"`);
    }
  });

  it("omits an unrecorded stack while backfilling other staging-only names", () => {
    const staging = {
      ...stackFixture(baseStaging),
      StakeVaultBypass: baseStaging.contracts.StakeVaultBypass,
    };
    const names = Object.keys(staging);
    expect(mapNetworkAddresses({}, names)).toEqual({ StakeVaultBypass: constants.AddressZero });
    const stagingAddresses = mapNetworkAddresses(staging, names);
    for (const name of DPPV3_NAMES) expect(stagingAddresses[name]).toBe(staging[name].address);
  });

  it.each([base, baseStaging])("preserves every recorded address on $name when both networks record the stack", (network) => {
    const stack = stackFixture(network);
    const addresses = mapNetworkAddresses(stack, DPPV3_NAMES);
    for (const name of DPPV3_NAMES) {
      expect(addresses[name]).toBe(stack[name].address);
      expect(addresses[name]).not.toBe(constants.AddressZero);
    }
  });

  it("requires release verification to reject an unrecorded package address", () => {
    expect(verifier).toContain("${name}.${contractName} must be absent until this network records it");
  });

  it("omits the stack from both current deployment outputs", () => {
    const networks = [base, baseStaging];
    const names = new Set(networks.flatMap(({ contracts }) => Object.keys(contracts)));
    for (const { contracts } of networks) {
      const addresses = mapNetworkAddresses(contracts, names);
      for (const name of DPPV3_NAMES) expect(addresses).not.toHaveProperty(name);
    }
  });
});
