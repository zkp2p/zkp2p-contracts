// Test-only SLH-DSA-SHA2-128s signer for Foundry's vm.ffi.
//   node test-foundry/ffi/slh-dsa.mjs public-key <48-byte seed hex>
//   node test-foundry/ffi/slh-dsa.mjs sign <48-byte seed hex> <32-byte message hex>
import { slh_dsa_sha2_128s } from "@noble/post-quantum/slh-dsa.js";

const bytes = (hex, length) => {
  const value = Buffer.from(hex.replace(/^0x/, ""), "hex");
  if (value.length !== length) throw new Error(`expected ${length} bytes, got ${value.length}`);
  return new Uint8Array(value);
};

const [command, seedHex, messageHex] = process.argv.slice(2);
const { publicKey, secretKey } = slh_dsa_sha2_128s.keygen(bytes(seedHex, 48));
if (command === "public-key") {
  process.stdout.write(`0x${Buffer.from(publicKey).toString("hex")}`);
} else if (command === "sign") {
  process.stdout.write(`0x${Buffer.from(slh_dsa_sha2_128s.sign(bytes(messageHex, 32), secretKey)).toString("hex")}`);
} else {
  throw new Error(`unknown command ${command}`);
}
