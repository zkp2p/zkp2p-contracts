import { ONE_DAY_IN_SECONDS, ZERO, ONE_HOUR_IN_SECONDS } from "../utils/constants";
import { ether, usdc } from "../utils/common/units";

export const INTENT_EXPIRATION_PERIOD: any = {
  "localhost": ONE_HOUR_IN_SECONDS,
  "hardhat": ONE_HOUR_IN_SECONDS,
  "base": ONE_HOUR_IN_SECONDS,
  "base_staging": ONE_HOUR_IN_SECONDS,
};

export const PROTOCOL_TAKER_FEE: any = {
  "localhost": ether(.001),
  "hardhat": ether(.001),
  "base": ZERO,
  "base_staging": ZERO,
};

export const PROTOCOL_TAKER_FEE_RECIPIENT: any = {
  "localhost": "",
  "hardhat": "",
  "base": "0x0bC26FF515411396DD588Abd6Ef6846E04470227",
  "base_staging": "",
};

export const ESCROW_DUST_RECIPIENT: any = {
  "localhost": "",
  "hardhat": "",
  "base": "0x0bC26FF515411396DD588Abd6Ef6846E04470227",
  "base_staging": "",
};

export const ESCROW_DUST_THRESHOLD: any = {
  "localhost": usdc(0.1),
  "hardhat": usdc(0.1),
  "base": usdc(0.1),
  "base_staging": usdc(0.1),
};

export const MAX_INTENTS_PER_DEPOSIT: any = {
  "localhost": 100,
  "hardhat": 100,
  "base": 200,
  "base_staging": 200,
};

export const MULTI_SIG: any = {
  "localhost": "",
  "hardhat": "",
  "base": "0x0bC26FF515411396DD588Abd6Ef6846E04470227",
  "base_staging": "",
};

export const FX_RATE_UPDATER: Record<string, string> = {
  localhost: "",
  hardhat: "",
  base: "0xF27F6A0DC1798a582A280Fb87708E7438b9D2D8E",
  base_staging: "",
};

export const FX_RATE_FEEDS = [
  { pair: "INR/USD", deploymentName: "FxRateFeedInrUsd", description: "INR / USD",
    seedEnv: "FX_RATE_SEED_INR_USD", minAnswer: 800_000, maxAnswer: 1_400_000, localSeed: 1_041_667 },
  { pair: "CNY/USD", deploymentName: "FxRateFeedCnyUsd", description: "CNY / USD",
    seedEnv: "FX_RATE_SEED_CNY_USD", minAnswer: 10_000_000, maxAnswer: 20_000_000, localSeed: 14_880_952 },
] as const;

export const WITNESS_ADDRESS: any = {
  "localhost": "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
  "hardhat": "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
  "base": "0x5106A86819ED6Bb82c77CcBfC151250E1d369DbA",
  "base_staging": "0x4ab950AE1e3326578Bf7e643a2031E858aBa2927",
};

export const MULTI_WITNESS_ADDRESSES: Record<string, string[]> = {
  base: ["0xDB4Ed7FAF170F0f6493E3adaaCaaFaF47092c754"], // current AWS KMS signer
  base_staging: [
    "0x66649F896521b0fb487fE2077b4FBDA283d7f19a", // current AWS Nitro TEE signer
    "0x4ab950AE1e3326578Bf7e643a2031E858aBa2927", // staging attestation signer (SIGNER_MODE=local)
  ],
  localhost: ["0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"],
  hardhat: ["0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"],
};

export const MULTI_WITNESS_THRESHOLD: Record<string, number> = {
  base: 1,
  base_staging: 1,
  localhost: 1,
  hardhat: 1,
};

export const USDC: any = {
  "base": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  "base_staging": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"
};

// V2 Parameters
export const ESCROW_V2_INTENT_EXPIRATION_PERIOD: any = {
  "localhost": ONE_HOUR_IN_SECONDS,
  "hardhat": ONE_HOUR_IN_SECONDS,
  "base": ONE_HOUR_IN_SECONDS,
  "base_staging": ONE_HOUR_IN_SECONDS,
};

export const ESCROW_V2_MAX_INTENTS_PER_DEPOSIT: any = {
  "localhost": 100,
  "hardhat": 100,
  "base": 200,
  "base_staging": 200,
};

export const ESCROW_V2_DUST_THRESHOLD: any = {
  "localhost": usdc(0.1),
  "hardhat": usdc(0.1),
  "base": usdc(0.1),
  "base_staging": usdc(0.1),
};

export const ESCROW_V2_DUST_RECIPIENT: any = {
  "localhost": "",
  "hardhat": "",
  "base": "0x0bC26FF515411396DD588Abd6Ef6846E04470227",
  "base_staging": "",
};

export const ORCHESTRATOR_V2_PROTOCOL_FEE: any = {
  "localhost": ether(.001),
  "hardhat": ether(.001),
  "base": ZERO,
  "base_staging": ZERO,
};

export const ORCHESTRATOR_V2_PROTOCOL_FEE_RECIPIENT: any = {
  "localhost": "",
  "hardhat": "",
  "base": "0x0bC26FF515411396DD588Abd6Ef6846E04470227",
  "base_staging": "",
};

// V3 lifecycle stack parameters. Base staging and production use the ratified 14-day dispute protection policy.
export const STAKE_VAULT_CONTROLLER_CHANGE_DELAY = ONE_DAY_IN_SECONDS.mul(2);

export const DISPUTE_RISK_WINDOW: any = {
  "localhost": ONE_DAY_IN_SECONDS.mul(14),
  "hardhat": ONE_DAY_IN_SECONDS.mul(14),
  "base": ONE_DAY_IN_SECONDS.mul(14),
  "base_staging": ONE_DAY_IN_SECONDS.mul(14),
};

// Active unified payment-method set mounted on UnifiedPaymentVerifierV3.
export const ACTIVE_PAYMENT_METHODS: string[] = [
  "alipay",
  "chime",
  "venmo",
  "revolut",
  "cashapp",
  "wise",
  "mercadopago",
  "zelle",
  "monzo",
  "paypal",
];

export const BASE_ACTIVE_PAYMENT_METHODS: string[] = [
  ...ACTIVE_PAYMENT_METHODS,
  "upi",
  "xmoney",
  "monobank",
];

// Lane 47: routes are pinned from Base block 53209611; UPV4 is pinned from the deployment below.
export const UPV4_BASE_RELEASE = {
  pinnedBlock: 53209611,
  chainId: 8453,
  deployer: "0x41123d6419C7b8e44157f6F3b0088442116641eC",
  safe: "0x0bC26FF515411396DD588Abd6Ef6846E04470227",
  orchestratorRegistry: "0xBe9fED15ED7A4B915C03EFcEcb9662739C3382A9",
  nullifierRegistryV2: "0x5455e761b866dfa6A2f5Dc6d6525825bf9C09aeB",
  multiAttestationVerifier: "0x9Fe920b24e50e6a6362BA71a1BeB502A99c402d5",
  paymentVerifierRegistry: "0x2b82D24437ff66Fb173eabDfD67ee2ACeb8bEb1e",
  unifiedPaymentVerifierV3: "0xC6F4a193576C60892a47e111Bb5706c30162502B",
  orchestratorV3: "0x014025fDE093f8701d86e9f38e2C3a9b779cb5c7",
  unifiedPaymentVerifierV4: "0x7bE50E6206a9b3AdF36dbEAFac0e45Cc03A72048",
  deployment: {
    transactionHash: "0xa6fa3ce43ca5352460be4ce917709f17d60fda677fa48a1fbc6f081902dcf931",
    blockNumber: 53210472,
    blockTimestamp: 1793210291,
    deployerNonce: 117,
    ownershipTransferTransactionHash: "0xa9abe1334345ea502e059c769db50bc31153d229c8f05e85e01d5c1d8ff54ce6",
    ownershipTransferBlock: 53210497,
    sourceSha: "646898f2afa2d0e114a7f44e96fc6222aa1c7a91",
  },
  cutoverSafeNonce: 86,
  cutoverSafeTxHash: "0xe22ba698b10018c270a658525412b5e9cd81db2a4f42f9dd58983b639a2f8c70",
  signedCutover: {
    multiSendCallOnly: "0xA1dabEF33b3B82c7814B6D82A79e50F4AC44102B",
    safeTxHash: "0x710ad4142115590996a2e9bc30af493252ad2a0a4a9e00b947d666277c447057",
    url: "https://app.safe.global/transactions/tx?safe=base:0x0bC26FF515411396DD588Abd6Ef6846E04470227&id=multisig_0x0bC26FF515411396DD588Abd6Ef6846E04470227_0x710ad4142115590996a2e9bc30af493252ad2a0a4a9e00b947d666277c447057",
  },
  multiSendCallOnlyCodehash: "0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad",
  paymentRoutes: [
    { method: "alipay", currencies: ["CNY"] },
    { method: "chime", currencies: ["USD"] },
    { method: "venmo", currencies: ["USD"] },
    { method: "revolut", currencies: [
      "USD", "EUR", "GBP", "SGD", "NZD", "AUD", "CAD", "JPY", "HKD", "MXN", "SAR", "AED",
      "THB", "TRY", "PLN", "CHF", "ZAR", "CNY", "CZK", "DKK", "HUF", "NOK", "RON", "SEK",
    ] },
    { method: "cashapp", currencies: ["USD"] },
    { method: "wise", currencies: [
      "USD", "CNY", "EUR", "GBP", "AUD", "NZD", "CAD", "AED", "CHF", "ZAR", "SGD", "ILS",
      "HKD", "JPY", "PLN", "TRY", "IDR", "KES", "MYR", "MXN", "THB", "VND", "UGX", "CZK",
      "DKK", "HUF", "INR", "NOK", "PHP", "RON", "SEK",
    ] },
    { method: "mercadopago", currencies: ["ARS"] },
    { method: "zelle", currencies: ["USD"] },
    { method: "monzo", currencies: ["GBP"] },
    { method: "paypal", currencies: ["USD", "EUR", "GBP", "SGD", "NZD", "AUD", "CAD"] },
    { method: "upi", currencies: ["INR"] },
    { method: "xmoney", currencies: ["USD"] },
    { method: "monobank", currencies: ["UAH"] },
  ],
} as const;

// Lane 49 (UPV5 cutover): the predecessors each network's NullifierRegistryV3, UnifiedPaymentVerifierV5 and
// DisputeVerifierV2 bind to, read at Base block 61639236. Deployed addresses come only from deployment records.
// Base routes are UPV4_BASE_RELEASE.paymentRoutes, unchanged on-chain at that block.
export const UPV5_BASE_RELEASE = {
  pinnedBlock: 61639236,
  chainId: 8453,
  deployer: "0x41123d6419C7b8e44157f6F3b0088442116641eC",
  governance: "0x0bC26FF515411396DD588Abd6Ef6846E04470227",
  orchestratorRegistry: "0xBe9fED15ED7A4B915C03EFcEcb9662739C3382A9",
  multiAttestationVerifier: "0x9Fe920b24e50e6a6362BA71a1BeB502A99c402d5",
  paymentVerifierRegistry: "0x2b82D24437ff66Fb173eabDfD67ee2ACeb8bEb1e",
  nullifierRegistryV2: "0x5455e761b866dfa6A2f5Dc6d6525825bf9C09aeB",
  unifiedPaymentVerifierV4: "0x7bE50E6206a9b3AdF36dbEAFac0e45Cc03A72048",
  // NullifierRegistryV2 writers at the pinned block: UPV3, then UPV4.
  retiredNullifierWriters: [
    "0xC6F4a193576C60892a47e111Bb5706c30162502B",
    "0x7bE50E6206a9b3AdF36dbEAFac0e45Cc03A72048",
  ],
  disputeProtectionPolicyV2: "0xB49Fa38C6Bb3C8C51ddb13711BB213cDD9DB1799",
  disputeVerifier: "0x30d4947f005653637005eed991005119D9eB2f34",
  // The live DisputeVerifier's attestation verifier, which DisputeVerifierV2 keeps.
  disputeAttestationVerifier: "0x9Fe920b24e50e6a6362BA71a1BeB502A99c402d5",
} as const;

// Base staging governance is the deployer EOA, so its cutover is direct transactions. Its NullifierRegistryV2
// writers are read live and every one is removed.
export const UPV5_BASE_STAGING_RELEASE = {
  pinnedBlock: 61639236,
  chainId: 8453,
  deployer: "0x41123d6419C7b8e44157f6F3b0088442116641eC",
  governance: "0x41123d6419C7b8e44157f6F3b0088442116641eC",
  orchestratorRegistry: "0xfA6384EB6176cfEC049540526A3d2126C3666d8A",
  multiAttestationVerifier: "0x9855a39aC5975069632e91160d8712CBfF19e864",
  paymentVerifierRegistry: "0x2261416DA54C85f975C73FA56EF4D2D6b0aEF7Cc",
  nullifierRegistryV2: "0x2eb43d6C7c7Ec4220Aa6B8735BC053824a71778C",
  unifiedPaymentVerifierV4: "0x7Da43ba0F85cfb64733216C4A2288f80dFfe1EAb",
  disputeProtectionPolicyV2: "0x0d5a9162161d195577A3a3458524574bb462ccDc",
  disputeVerifier: "0x973578148c5Fd49b9f68B50B26066555325AC708",
  disputeAttestationVerifier: "0x9855a39aC5975069632e91160d8712CBfF19e864",
} as const;

/** Lane 50 was read at Base block 64431078. Before each deploy, re-confirm enclaveSigner against
 * expectedSigner at the environment's attestation-service /attestation endpoint: the live
 * MultiAttestationVerifier, which V3's dispute and payment verifiers use, must list it. */
export const DPPV3_BASE_RELEASE = {
  chainId: 8453,
  pinnedBlock: 64431078,
  controllerCheckpointBlock: 64431078,
  deployer: "0x41123d6419C7b8e44157f6F3b0088442116641eC",
  governance: "0x0bC26FF515411396DD588Abd6Ef6846E04470227",
  orchestratorV4: "0x74c55679268FAfB493864915aD16A320AB8c40Ba",
  stakeVaultV2: "0x4aDE08EC1098D0d8856dd7bbBBc7789794089A97",
  stakeVaultV2DeploymentBlock: 53251251,
  disputeProtectionPolicyV2: "0xB49Fa38C6Bb3C8C51ddb13711BB213cDD9DB1799",
  disputeVerifierV2: "0x5CB92c837910F3a449303d051cAE1bdbde0CF6A8",
  nullifierRegistryV3: "0x082a0BfbA45767E9ceae9477ac93220320391A4c",
  unifiedPaymentVerifierV5: "0xeBF99d9acD577B548faac0324238ED787c87579B",
  disputeNullifierRegistry: "0xA845615b5203F7a21321DdF5e3a1ca024D93a443",
  orchestratorRegistry: "0xBe9fED15ED7A4B915C03EFcEcb9662739C3382A9",
  multiAttestationVerifier: "0x9Fe920b24e50e6a6362BA71a1BeB502A99c402d5",
  stakeToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  retainedDisputeWriters: ["0xbF4B769dB70DBEc89b6b2c44988304a7aD2de4Fc"],
  retainedControllers: [],
  enclaveSigner: "0xE078D93bFdd87A8c5C5cCA5905DCbA0Dd7A1F0BD",
} as const;

export const DPPV3_BASE_STAGING_RELEASE = {
  chainId: 8453,
  pinnedBlock: 64431078,
  controllerCheckpointBlock: 64431078,
  deployer: "0x41123d6419C7b8e44157f6F3b0088442116641eC",
  governance: "0x41123d6419C7b8e44157f6F3b0088442116641eC",
  orchestratorV4: "0xd03674d06FB9d66C7F1dc9c8D45ADd314B604F2c",
  stakeVaultV2: "0xe6314251979b6185c6a1A265de82460EB180821c",
  stakeVaultV2DeploymentBlock: 53196135,
  disputeProtectionPolicyV2: "0x0d5a9162161d195577A3a3458524574bb462ccDc",
  disputeVerifierV2: "0xa78bFd7582c9E6a03E42f91d72924B0d5A8D313b",
  nullifierRegistryV3: "0x301f236d276343BdBf82605Dd48a9298472aADdA",
  unifiedPaymentVerifierV5: "0x4f29Ca5c9c4DBB35381cc39eAb620453eFBCF4AF",
  disputeNullifierRegistry: "0xE0B05a9655AF0f31E32904267baa50FbC7f217ea",
  orchestratorRegistry: "0xfA6384EB6176cfEC049540526A3d2126C3666d8A",
  multiAttestationVerifier: "0x9855a39aC5975069632e91160d8712CBfF19e864",
  stakeToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  retainedDisputeWriters: [
    "0x484fA07F085eb66bb7C2b649Ea9d5894b2B6681c", "0x1a9C442E3Ae99fB08313242fCdA601431027B39C",
    "0x9dfB75e0ef06Bf757176c5bE3C9537c6ccdB5215",
  ],
  /** The staging bonded-release arbitrator, authorised at block 53472830. */
  retainedControllers: ["0x3CC27551f5722b88CbB8f84a17b05b751039F3c3"],
  enclaveSigner: "0x66649F896521b0fb487fE2077b4FBDA283d7f19a",
} as const;

// Base staging can carry a reviewed payment-method candidate before the
// separately approved production activation. Keep the production list above
// unchanged until that boundary is explicitly authorized.
export const BASE_STAGING_ACTIVE_PAYMENT_METHODS: string[] = [
  ...ACTIVE_PAYMENT_METHODS,
  "monobank",
  "mercury",
  "upi",
  "xmoney",
];

export function getActivePaymentMethods(network: string): string[] {
  if (network === "base_staging") return BASE_STAGING_ACTIVE_PAYMENT_METHODS;
  if (network === "base") return BASE_ACTIVE_PAYMENT_METHODS;
  return ACTIVE_PAYMENT_METHODS;
}

// Only payment methods with a chargeback mechanism receive dispute protection.
export const DISPUTABLE_PAYMENT_METHODS: string[] = [
  "paypal",
  "venmo",
];

// Payment methods governance removed from dispute protection after lane 39 configured them. Lane 42 zeroed
// their risk windows on both live networks (Base Safe nonce 80 on 2026-08-28; Base staging deployer write on
// 2026-09-02) and now skips everywhere; DISPUTABLE_PAYMENT_METHODS and the evidence exclude them.
export const RETIRED_DISPUTABLE_PAYMENT_METHODS: string[] = [
  "cashapp",
];

export const ORCHESTRATOR_V3_PROTOCOL_FEE: any = {
  "localhost": ether(.001),
  "hardhat": ether(.001),
  "base": ZERO,
  "base_staging": ZERO,
};

export const ORCHESTRATOR_V3_PROTOCOL_FEE_RECIPIENT: any = {
  "localhost": "",
  "hardhat": "",
  "base": "0x0bC26FF515411396DD588Abd6Ef6846E04470227",
  "base_staging": "",
};

// Initial hourly fee for the standalone IntentGuardian, denominated in basis points of the
// locked intent amount. Governance can update this value on the deployed guardian.
export const INTENT_GUARDIAN_EXTENSION_FEE_BPS_PER_HOUR: Record<string, number> = {
  localhost: 1,
  hardhat: 1,
  base_staging: 1,
  base: 1,
};

// Pyth Network contract addresses
export const PYTH_CONTRACT: any = {
  "localhost": "",
  "base": "0x8250f4aF4B972684F7b336503E2D6dFeDeB1487a",
  "base_staging": "0x8250f4aF4B972684F7b336503E2D6dFeDeB1487a",
};

// For Goerli and localhost
export const USDC_MINT_AMOUNT = usdc(1000000);
export const USDC_RECIPIENT = "0x84e113087C97Cd80eA9D78983D4B8Ff61ECa1929";

export const DEPLOY_TX_DELAY_MS: any = {
  localhost: 0,
  hardhat: 0,
  base: 8000,
  base_staging: 5000,
};
