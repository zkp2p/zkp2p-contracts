const { ContractFactory, utils } = require("ethers");
const { DisputeProtectionPolicyV3, PaymentVerifier } = require("./dppv3-artifacts.json");
const DisputeVerifierV2 = require("../../deployments/base_staging/DisputeVerifierV2.json");

/**
 * The V3 stack as lane 50 deploys it on staging, where the deployer is governance: both verifiers read the live
 * MultiAttestationVerifier, and PaymentVerifier gets the release's payment methods and stays with the deployer.
 */
async function deployDppv3Stack(manifest, upv5, deployer, overrides = {}) {
  const c = manifest.configuration;
  async function deploy({ abi, bytecode }, ...args) {
    return (await new ContractFactory(abi, bytecode, deployer).deploy(...args)).deployed();
  }
  const registry = upv5.nullifierRegistryV3.address, attestor = c.existing.MultiAttestationVerifier.address;
  const disputeVerifierV2ForDppV3 = await deploy(DisputeVerifierV2, c.governance, overrides.disputeRegistry ?? registry, attestor);
  const paymentVerifier = await deploy(PaymentVerifier, overrides.paymentOrchestratorRegistry ?? c.existing.OrchestratorRegistry.address,
    overrides.paymentRegistry ?? registry, attestor, attestor);
  for (const { method } of c.paymentMethods) await (await paymentVerifier.addPaymentMethod(method)).wait();
  const disputeProtectionPolicyV3 = await deploy(DisputeProtectionPolicyV3, c.governance, overrides.stakeVault ?? manifest.contracts.StakeVaultV2.address,
    disputeVerifierV2ForDppV3.address, paymentVerifier.address, overrides.disputeNullifierRegistry ?? c.existing.DisputeNullifierRegistry.address,
    overrides.orchestratorRegistry ?? c.existing.OrchestratorRegistry.address);
  const contracts = { disputeVerifierV2ForDppV3, paymentVerifier, disputeProtectionPolicyV3 };
  const stack = {};
  for (const [name, contract] of Object.entries(contracts))
    stack[name] = { address: contract.address, runtimeCodeHash: utils.keccak256(await deployer.provider.getCode(contract.address)) };
  return { contracts, pins: { version: 1, environment: "base_staging", chainId: c.chainId, stack } };
}

module.exports = { deployDppv3Stack };
