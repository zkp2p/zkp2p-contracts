// SPDX-License-Identifier: MIT
pragma solidity ^0.8.18;

import {Test} from "forge-std/Test.sol";

/// @notice Signs test hashes with SLH-DSA-SHA2-128s through `test-foundry/ffi/slh-dsa.mjs`, about 1.4 s a signature.
abstract contract PQSignatures is Test {
    /// @dev 48-byte key generation seeds, and the public keys (PK.seed || PK.root) they derive.
    bytes internal constant ENCLAVE_PQ_SEED =
        hex"84a2e428f9e76748a30f952a5efd40888b1ba1db7259e360eaa5834048f196b3ee7216344ebbd619d575b11566df939f";
    bytes32 internal constant ENCLAVE_PQ_PUBLIC_KEY = 0xee7216344ebbd619d575b11566df939f5c9ab3a40ec84591696ff30db1bd758e;
    bytes internal constant SUPPORT_PQ_SEED =
        hex"950ae634f96b14007d17638d473401f85338f8be4b85390d7477d9ed877ae77824dea83c3b7637d0a0195e5137eff2ee";
    bytes32 internal constant SUPPORT_PQ_PUBLIC_KEY = 0x24dea83c3b7637d0a0195e5137eff2eef17a316ddd4b7b2b76244dc37dbffbf5;
    bytes internal constant GATING_PQ_SEED =
        hex"2fe9f75c212bcead6c30691d0a1e9f3289d9f3c9985451a983bf4c3a7380a3a67ecf53b0e04b3a4b7c0badfc9c457c24";
    bytes32 internal constant GATING_PQ_PUBLIC_KEY = 0x7ecf53b0e04b3a4b7c0badfc9c457c24b73b134d9f9cffc790b14b4bb3ae9665;

    function _pqPublicKey(bytes memory seed) internal returns (bytes32) {
        string[] memory command = new string[](4);
        command[0] = "node";
        command[1] = "test-foundry/ffi/slh-dsa.mjs";
        command[2] = "public-key";
        command[3] = vm.toString(seed);
        return bytes32(vm.ffi(command));
    }

    function _pqSign(bytes memory seed, bytes32 hash) internal returns (bytes memory) {
        string[] memory command = new string[](5);
        command[0] = "node";
        command[1] = "test-foundry/ffi/slh-dsa.mjs";
        command[2] = "sign";
        command[3] = vm.toString(seed);
        command[4] = vm.toString(hash);
        return vm.ffi(command);
    }

    function _secp256k1Sign(uint256 key, bytes32 hash) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, hash);
        return abi.encodePacked(r, s, v);
    }

    /// @dev The form PQSigner accepts: the 65-byte secp256k1 signature, then the SLH-DSA signature of the same hash.
    function _hybridSign(uint256 key, bytes memory seed, bytes32 hash) internal returns (bytes memory) {
        return abi.encodePacked(_secp256k1Sign(key, hash), _pqSign(seed, hash));
    }
}
