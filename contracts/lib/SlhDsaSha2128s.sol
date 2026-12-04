// SPDX-License-Identifier: MIT
pragma solidity ^0.8.18;

/**
 * @title SlhDsaSha2128s
 * @notice Verifies a FIPS 205 SLH-DSA-SHA2-128s signature of a 32-byte message.
 * @dev SLH-DSA-SHA2-128s is the stateless hash-based signature NIST standardised in FIPS 205. Its security rests on
 * SHA-256 alone, and it is the parameter set whose every hash is one call to the SHA-256 precompile. This is the
 * pure variant with an empty context string (FIPS 205 Algorithm 24), so the signed bytes are `0x0000 || message`.
 * Parameters: n = 16, h = 63, d = 7, h' = 9, a = 12, k = 14, w = 16, len = 35, m = 30.
 */
library SlhDsaSha2128s {

    /// @dev R (16) + FORS (14 trees x 13 nodes x 16) + hypertree (7 layers x (35 chains + 9 auth nodes) x 16).
    uint256 internal constant SIGNATURE_LENGTH = 7856;

    /**
     * @param _publicKey PK.seed (high 16 bytes) followed by PK.root (low 16 bytes)
     * @param _message   Message the signer signed, here always a 32-byte digest
     * @param _signature The 7,856-byte signature
     * @return valid     True only for a signature of `_message` under `_publicKey`
     */
    function verify(bytes32 _publicKey, bytes32 _message, bytes calldata _signature) internal view returns (bool valid) {
        if (_signature.length != SIGNATURE_LENGTH) return false;

        assembly ("memory-safe") {
            // Every hash is SHA-256(PK.seed || 48 zero bytes || 22-byte compressed address || input), truncated to 16
            // bytes. `f` holds one- and two-node inputs; `t` holds the many-node inputs (FORS roots, WOTS+ public key).
            let f := mload(0x40)
            let t := add(f, 160)
            mstore(0x40, add(t, 704))

            let seedBlock := and(_publicKey, shl(128, 0xffffffffffffffffffffffffffffffff))
            mstore(f, seedBlock)
            mstore(add(f, 32), 0)
            mstore(t, seedBlock)
            mstore(add(t, 32), 0)

            // H_msg = MGF1-SHA-256(R || PK.seed || SHA-256(R || PK.seed || PK.root || 0x0000 || message), 30)
            let scratch := add(t, 64)
            mstore(scratch, calldataload(_signature.offset))
            mstore(add(scratch, 16), _publicKey)
            mstore(add(scratch, 48), 0)
            mstore(add(scratch, 50), _message)
            let ok := staticcall(gas(), 2, scratch, 82, 0, 32)
            mstore(add(scratch, 32), mload(0))
            mstore(add(scratch, 64), 0)
            ok := and(ok, staticcall(gas(), 2, scratch, 68, 0, 32))
            let digest := mload(0)

            // digest = 14 FORS indices of 12 bits, then the 54-bit tree index, then the 9-bit leaf index.
            let tree := and(shr(32, digest), 0x3fffffffffffff)
            let leaf := and(shr(16, digest), 0x1ff)
            let sigPtr := add(_signature.offset, 16)
            let node

            // FORS: each revealed secret hashes up its own tree to a root; the roots hash to the FORS public key.
            // Address = layer 0 | tree | type 3 (FORS_TREE) | key pair | tree height | tree index.
            {
                let adrs := or(or(shl(104, tree), shl(96, 3)), shl(64, leaf))
                for { let i := 0 } lt(i, 14) { i := add(i, 1) } {
                    let index := add(shl(12, i), and(shr(sub(244, mul(12, i)), digest), 0xfff))
                    mstore(add(f, 54), or(adrs, index))
                    mstore(add(f, 86), calldataload(sigPtr))
                    ok := and(ok, staticcall(gas(), 2, f, 102, 0, 32))
                    node := mload(0)
                    sigPtr := add(sigPtr, 16)

                    for { let j := 1 } lt(j, 13) { j := add(j, 1) } {
                        let isRight := and(index, 1)
                        index := shr(1, index)
                        mstore(add(f, 54), or(or(adrs, shl(32, j)), index))
                        switch isRight
                        case 0 {
                            mstore(add(f, 86), node)
                            mstore(add(f, 102), calldataload(sigPtr))
                        }
                        default {
                            mstore(add(f, 86), calldataload(sigPtr))
                            mstore(add(f, 102), node)
                        }
                        ok := and(ok, staticcall(gas(), 2, f, 118, 0, 32))
                        node := mload(0)
                        sigPtr := add(sigPtr, 16)
                    }
                    mstore(add(add(t, 86), shl(4, i)), node)
                }
                // Type 4 (FORS_ROOTS) compresses the 14 roots.
                mstore(add(t, 54), or(or(shl(104, tree), shl(96, 4)), shl(64, leaf)))
                ok := and(ok, staticcall(gas(), 2, t, 310, 0, 32))
                node := mload(0)
            }

            // Hypertree: seven XMSS layers. Each signs the node below with WOTS+ and proves that key's leaf.
            for { let layer := 0 } lt(layer, 7) { layer := add(layer, 1) } {
                let adrs := or(shl(168, layer), shl(104, tree))

                // WOTS+: 32 message digits and 3 checksum digits, base 16. Chain i runs from its digit up to 15.
                // Address = layer | tree | type 0 (WOTS_HASH) | key pair | chain | hash.
                let chainAdrs := or(adrs, shl(64, leaf))
                let checksum := 0
                for { let i := 0 } lt(i, 35) { i := add(i, 1) } {
                    let digit
                    switch lt(i, 32)
                    case 1 {
                        digit := and(shr(sub(252, shl(2, i)), node), 0xf)
                        checksum := add(checksum, sub(15, digit))
                    }
                    default {
                        digit := and(shr(shl(2, sub(34, i)), checksum), 0xf)
                    }
                    mstore(add(f, 54), or(chainAdrs, shl(32, i)))
                    mstore(add(f, 86), calldataload(sigPtr))
                    for { } lt(digit, 15) { digit := add(digit, 1) } {
                        mstore8(add(f, 85), digit)
                        ok := and(ok, staticcall(gas(), 2, f, 102, add(f, 86), 32))
                    }
                    mstore(add(add(t, 86), shl(4, i)), mload(add(f, 86)))
                    sigPtr := add(sigPtr, 16)
                }
                // Type 1 (WOTS_PK) compresses the 35 chain ends into the leaf.
                mstore(add(t, 54), or(or(adrs, shl(96, 1)), shl(64, leaf)))
                ok := and(ok, staticcall(gas(), 2, t, 646, 0, 32))
                node := mload(0)

                // Type 2 (TREE): nine authentication nodes up to this layer's root.
                adrs := or(adrs, shl(96, 2))
                for { let j := 1 } lt(j, 10) { j := add(j, 1) } {
                    let isRight := and(leaf, 1)
                    leaf := shr(1, leaf)
                    mstore(add(f, 54), or(or(adrs, shl(32, j)), leaf))
                    switch isRight
                    case 0 {
                        mstore(add(f, 86), node)
                        mstore(add(f, 102), calldataload(sigPtr))
                    }
                    default {
                        mstore(add(f, 86), calldataload(sigPtr))
                        mstore(add(f, 102), node)
                    }
                    ok := and(ok, staticcall(gas(), 2, f, 118, 0, 32))
                    node := mload(0)
                    sigPtr := add(sigPtr, 16)
                }

                leaf := and(tree, 0x1ff)
                tree := shr(9, tree)
            }

            valid := and(ok, eq(shr(128, node), and(_publicKey, 0xffffffffffffffffffffffffffffffff)))
        }
    }
}
