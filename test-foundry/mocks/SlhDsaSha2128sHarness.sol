// SPDX-License-Identifier: MIT
pragma solidity ^0.8.18;

import {SlhDsaSha2128s} from "contracts/lib/SlhDsaSha2128s.sol";

contract SlhDsaSha2128sHarness {
    function verify(bytes32 publicKey, bytes32 message, bytes calldata signature) external view returns (bool) {
        return SlhDsaSha2128s.verify(publicKey, message, signature);
    }
}
