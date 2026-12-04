// SPDX-License-Identifier: MIT
pragma solidity ^0.8.18;

import {Test} from "forge-std/Test.sol";
import {SlhDsaSha2128s} from "contracts/lib/SlhDsaSha2128s.sol";
import {SlhDsaSha2128sVectors} from "../../fixtures/SlhDsaSha2128sVectors.sol";
import {SlhDsaSha2128sHarness} from "../../mocks/SlhDsaSha2128sHarness.sol";

/// @notice The verifier against signatures made by noble post-quantum and by OpenSSL 3.5.
contract SlhDsaSha2128sTest is Test {
    uint256 internal constant SIGNATURE_LENGTH = 7856;
    /// @dev Signature layout: R, then 14 FORS trees of 13 nodes, then 7 layers of 35 WOTS+ chains and 9 auth nodes.
    uint256 internal constant FORS_OFFSET = 16;
    uint256 internal constant HYPERTREE_OFFSET = 2928;
    uint256 internal constant LAYER_LENGTH = 704;
    uint256 internal constant WOTS_LENGTH = 560;

    SlhDsaSha2128sHarness internal harness = new SlhDsaSha2128sHarness();

    function test_AcceptsEveryVector() public {
        for (uint256 i = 0; i < SlhDsaSha2128sVectors.COUNT; i++) {
            (bytes32 publicKey, bytes32 message, bytes memory signature) = SlhDsaSha2128sVectors.vector(i);
            assertEq(signature.length, SIGNATURE_LENGTH);
            assertTrue(harness.verify(publicKey, message, signature));
        }
    }

    function test_RejectsAnotherMessage() public {
        (bytes32 publicKey, bytes32 message, bytes memory signature) = SlhDsaSha2128sVectors.vector(0);
        assertFalse(harness.verify(publicKey, bytes32(uint256(message) ^ 1), signature));
    }

    function test_RejectsAnotherPublicKey() public {
        (bytes32 publicKey, bytes32 message, bytes memory signature) = SlhDsaSha2128sVectors.vector(0);
        // PK.seed is the high half and PK.root the low half; either one bit off must fail.
        assertFalse(harness.verify(bytes32(uint256(publicKey) ^ (1 << 255)), message, signature));
        assertFalse(harness.verify(bytes32(uint256(publicKey) ^ 1), message, signature));

        (bytes32 otherKey,,) = SlhDsaSha2128sVectors.vector(1);
        assertFalse(harness.verify(otherKey, message, signature));
    }

    function test_RejectsOneFlippedBitInEveryPartOfTheSignature() public {
        (bytes32 publicKey, bytes32 message, bytes memory signature) = SlhDsaSha2128sVectors.vector(3);

        _assertRejectsFlip(publicKey, message, signature, 0);                    // R
        _assertRejectsFlip(publicKey, message, signature, FORS_OFFSET);          // first FORS secret
        _assertRejectsFlip(publicKey, message, signature, FORS_OFFSET + 16);     // first FORS auth node
        _assertRejectsFlip(publicKey, message, signature, HYPERTREE_OFFSET - 1); // last FORS auth node
        for (uint256 layer = 0; layer < 7; layer++) {
            uint256 offset = HYPERTREE_OFFSET + layer * LAYER_LENGTH;
            _assertRejectsFlip(publicKey, message, signature, offset);                    // first WOTS+ chain
            _assertRejectsFlip(publicKey, message, signature, offset + WOTS_LENGTH - 1);  // last checksum chain
            _assertRejectsFlip(publicKey, message, signature, offset + WOTS_LENGTH);      // first auth node
            _assertRejectsFlip(publicKey, message, signature, offset + LAYER_LENGTH - 1); // last auth node
        }
    }

    function test_RejectsAnyOtherLength() public {
        (bytes32 publicKey, bytes32 message, bytes memory signature) = SlhDsaSha2128sVectors.vector(0);

        assertFalse(harness.verify(publicKey, message, ""));
        assertFalse(harness.verify(publicKey, message, _slice(signature, SIGNATURE_LENGTH - 1)));
        assertFalse(harness.verify(publicKey, message, abi.encodePacked(signature, bytes1(0))));
    }

    function test_GasOfOneVerification() public {
        for (uint256 i = 0; i < SlhDsaSha2128sVectors.COUNT; i++) {
            (bytes32 publicKey, bytes32 message, bytes memory signature) = SlhDsaSha2128sVectors.vector(i);
            uint256 gasBefore = gasleft();
            harness.verify(publicKey, message, signature);
            emit log_named_uint("SLH-DSA-SHA2-128s verify gas", gasBefore - gasleft());
        }
    }

    function _assertRejectsFlip(bytes32 publicKey, bytes32 message, bytes memory signature, uint256 index) internal {
        signature[index] ^= 0x01;
        assertFalse(harness.verify(publicKey, message, signature));
        signature[index] ^= 0x01;
    }

    function _slice(bytes memory data, uint256 length) internal pure returns (bytes memory out) {
        out = new bytes(length);
        for (uint256 i = 0; i < length; i++) out[i] = data[i];
    }
}
