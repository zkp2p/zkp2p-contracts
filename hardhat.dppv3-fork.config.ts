import "@nomiclabs/hardhat-ethers";
import "hardhat-deploy";
import type { HardhatUserConfig } from "hardhat/config";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";

const endpoint = new URL(process.env.DPPV3_FORK_URL ?? "");
if (endpoint.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname)) {
  throw new Error("DPPV3_FORK_URL must be a loopback HTTP endpoint");
}

if (!process.env.DPPV3_FORK_DEPLOYMENTS) throw new Error("DPPV3_FORK_DEPLOYMENTS is required");
const deployments = realpathSync(process.env.DPPV3_FORK_DEPLOYMENTS);
const fromRoot = relative(realpathSync(__dirname), deployments);
if (!(fromRoot === ".." || fromRoot.startsWith(".." + sep) || isAbsolute(fromRoot))) {
  throw new Error("DPPV3_FORK_DEPLOYMENTS must be outside the repository");
}

const fork = { url: endpoint.href, accounts: "remote", chainId: 8453 } as const;
const config: HardhatUserConfig = {
  solidity: { compilers: [{ version: "0.8.18", settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true } }] },
  networks: { base: fork, base_staging: fork },
  paths: { deployments },
};
export default config;
