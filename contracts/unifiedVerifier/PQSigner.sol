// SPDX-License-Identifier: MIT
pragma solidity ^0.8.18;

import { ECDSA } from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import { IERC1271 } from "@openzeppelin/contracts/interfaces/IERC1271.sol";

import { SlhDsaSha2128s } from "../lib/SlhDsaSha2128s.sol";

/**
 * @title PQSigner
 * @notice One off-chain signer that holds two keys. A signature is valid only when it carries both a secp256k1
 * signature by `signer` and an SLH-DSA-SHA2-128s signature under `pqPublicKey`, over the same 32-byte hash.
 * @dev An ERC-1271 signer, so MultiAttestationVerifier takes it as a witness and IntentSignalPolicy as its gating
 * service with no change to either. Forging needs both keys: the secp256k1 half keeps today's guarantee and the
 * hash-based half holds if elliptic curves fall. A witness set is post-quantum only while every witness in it is a
 * PQSigner. Both keys are immutable; rotate by deploying another PQSigner and swapping it in.
 */
contract PQSigner is IERC1271 {

    /* ============ Constants ============ */

    uint256 private constant ECDSA_LENGTH = 65;

    /* ============ State Variables ============ */

    address public immutable signer;        // secp256k1 half
    bytes32 public immutable pqPublicKey;   // SLH-DSA-SHA2-128s half: PK.seed || PK.root

    /* ============ Constructor ============ */

    constructor(address _signer, bytes32 _pqPublicKey) {
        require(_signer != address(0), "PQSigner: zero signer");
        require(_pqPublicKey != bytes32(0), "PQSigner: zero public key");

        signer = _signer;
        pqPublicKey = _pqPublicKey;
    }

    /* ============ External Functions ============ */

    /**
     * @notice Checks a hybrid signature of `_hash`.
     * @param _hash      Hash both keys signed
     * @param _signature 65-byte secp256k1 signature followed by the 7,856-byte SLH-DSA-SHA2-128s signature
     * @return magicValue The ERC-1271 magic value when both signatures verify, `0xffffffff` otherwise
     */
    function isValidSignature(bytes32 _hash, bytes calldata _signature)
        external
        view
        override
        returns (bytes4 magicValue)
    {
        if (_signature.length != ECDSA_LENGTH + SlhDsaSha2128s.SIGNATURE_LENGTH) return 0xffffffff;

        (address recovered, ECDSA.RecoverError error) = ECDSA.tryRecover(_hash, _signature[:ECDSA_LENGTH]);
        if (error != ECDSA.RecoverError.NoError || recovered != signer) return 0xffffffff;

        if (!SlhDsaSha2128s.verify(pqPublicKey, _hash, _signature[ECDSA_LENGTH:])) return 0xffffffff;

        return IERC1271.isValidSignature.selector;
    }
}
