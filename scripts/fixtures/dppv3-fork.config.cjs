// Load the compiled release artifacts without evaluating the deployment config or its dotenv/signing setup.
require("hardhat-deploy");
const { resolve } = require("node:path");
module.exports = { paths: { root: resolve(__dirname, "../..") } };
