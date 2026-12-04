// SPDX-License-Identifier: MIT
pragma solidity ^0.8.18;

import {Test} from "forge-std/Test.sol";
import {SlhDsaSha2128sVectors} from "../fixtures/SlhDsaSha2128sVectors.sol";
import {SlhDsaSha2128sHarness} from "../mocks/SlhDsaSha2128sHarness.sol";

contract SlhDsaSha2128sFuzzTest is Test {
    SlhDsaSha2128sHarness internal harness = new SlhDsaSha2128sHarness();

    /// @notice No single flipped bit, anywhere in a valid signature, leaves it valid.
    function testFuzz_RejectsAnyFlippedBit(uint256 vectorIndex, uint256 byteIndex, uint8 bit) public {
        (bytes32 publicKey, bytes32 message, bytes memory signature) =
            SlhDsaSha2128sVectors.vector(bound(vectorIndex, 0, SlhDsaSha2128sVectors.COUNT - 1));

        signature[bound(byteIndex, 0, signature.length - 1)] ^= bytes1(uint8(1 << (bit % 8)));

        assertFalse(harness.verify(publicKey, message, signature));
    }

    /// @notice A valid signature verifies for its own message only.
    function testFuzz_RejectsAnyOtherMessage(uint256 vectorIndex, bytes32 otherMessage) public {
        (bytes32 publicKey, bytes32 message, bytes memory signature) =
            SlhDsaSha2128sVectors.vector(bound(vectorIndex, 0, SlhDsaSha2128sVectors.COUNT - 1));
        vm.assume(otherMessage != message);

        assertFalse(harness.verify(publicKey, otherMessage, signature));
    }
}
