// SPDX-License-Identifier: MIT
pragma solidity ^0.8.18;

import {Test} from "forge-std/Test.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";

import {MultiAttestationVerifier} from "contracts/unifiedVerifier/MultiAttestationVerifier.sol";
import {PQSigner} from "contracts/unifiedVerifier/PQSigner.sol";
import {SlhDsaSha2128sVectors} from "../../fixtures/SlhDsaSha2128sVectors.sol";

/**
 * @notice PQSigner accepts a signature only when its secp256k1 half and its SLH-DSA half both verify, alone and as
 * a MultiAttestationVerifier witness. The SLH-DSA halves are the fixed vectors, so each vector's message is the hash.
 */
contract PQSignerTest is Test {
    string internal constant THRESHOLD_ERROR = "ThresholdSigVerifierUtils: Not enough valid witness signatures";
    bytes4 internal constant MAGIC_VALUE = 0x1626ba7e;
    bytes4 internal constant INVALID = 0xffffffff;
    uint256 internal constant SIGNER_KEY = 0xA11CE;
    uint256 internal constant OTHER_KEY = 0xB0B;

    bytes32 internal publicKey;
    bytes32 internal hash;
    bytes internal pqSignature;
    PQSigner internal signer;

    function setUp() public {
        (publicKey, hash, pqSignature) = SlhDsaSha2128sVectors.vector(0);
        signer = new PQSigner(vm.addr(SIGNER_KEY), publicKey);
    }

    function test_StoresBothKeys() public {
        assertEq(signer.signer(), vm.addr(SIGNER_KEY));
        assertEq(signer.pqPublicKey(), publicKey);
    }

    function test_ConstructorRejectsAMissingKey() public {
        vm.expectRevert("PQSigner: zero signer");
        new PQSigner(address(0), publicKey);
        vm.expectRevert("PQSigner: zero public key");
        new PQSigner(vm.addr(SIGNER_KEY), bytes32(0));
    }

    function test_AcceptsBothHalvesOverTheSameHash() public {
        assertEq(signer.isValidSignature(hash, _hybrid(SIGNER_KEY, hash, pqSignature)), MAGIC_VALUE);
        assertEq(MAGIC_VALUE, IERC1271.isValidSignature.selector);
    }

    function test_RejectsAClassicalOnlySignature() public {
        assertEq(signer.isValidSignature(hash, _secp256k1(SIGNER_KEY, hash)), INVALID);
    }

    function test_RejectsAPostQuantumOnlySignature() public {
        assertEq(signer.isValidSignature(hash, pqSignature), INVALID);
    }

    function test_RejectsAnotherSecp256k1Key() public {
        assertEq(signer.isValidSignature(hash, _hybrid(OTHER_KEY, hash, pqSignature)), INVALID);
    }

    function test_RejectsAMalformedSecp256k1Half() public {
        bytes memory signature = abi.encodePacked(bytes32(0), bytes32(0), uint8(27), pqSignature);
        assertEq(signer.isValidSignature(hash, signature), INVALID);
    }

    function test_RejectsATamperedPostQuantumHalf() public {
        bytes memory tampered = pqSignature;
        tampered[4000] ^= 0x01;
        assertEq(signer.isValidSignature(hash, _hybrid(SIGNER_KEY, hash, tampered)), INVALID);
    }

    /// @dev The quantum forger's case: a real secp256k1 signature, but the hash-based half is by another key.
    function test_RejectsAPostQuantumHalfByAnotherKey() public {
        (, bytes32 otherHash, bytes memory otherSignature) = SlhDsaSha2128sVectors.vector(1);
        assertEq(signer.isValidSignature(otherHash, _hybrid(SIGNER_KEY, otherHash, otherSignature)), INVALID);
    }

    function test_RejectsASignatureOfAnotherHash() public {
        bytes32 otherHash = keccak256("other");
        // Both halves signed `hash`.
        assertEq(signer.isValidSignature(otherHash, _hybrid(SIGNER_KEY, hash, pqSignature)), INVALID);
        // Only the secp256k1 half signed `otherHash`.
        assertEq(signer.isValidSignature(otherHash, _hybrid(SIGNER_KEY, otherHash, pqSignature)), INVALID);
    }

    function test_RejectsHalvesInTheWrongOrderOrWithExtraBytes() public {
        bytes memory secp256k1Signature = _secp256k1(SIGNER_KEY, hash);
        assertEq(signer.isValidSignature(hash, abi.encodePacked(pqSignature, secp256k1Signature)), INVALID);
        assertEq(signer.isValidSignature(hash, abi.encodePacked(secp256k1Signature, pqSignature, bytes1(0))), INVALID);
        assertEq(signer.isValidSignature(hash, ""), INVALID);
    }

    /* ============ As a MultiAttestationVerifier witness ============ */

    function test_WitnessSetOfPQSignersAcceptsOnlyHybridSignatures() public {
        MultiAttestationVerifier verifier = new MultiAttestationVerifier(_witnesses(address(signer)), 1);

        assertTrue(verifier.verify(hash, _signatures(_hybrid(SIGNER_KEY, hash, pqSignature)), ""));

        vm.expectRevert(bytes(THRESHOLD_ERROR));
        verifier.verify(hash, _signatures(_secp256k1(SIGNER_KEY, hash)), "");

        bytes memory tampered = pqSignature;
        tampered[0] ^= 0x01;
        vm.expectRevert(bytes(THRESHOLD_ERROR));
        verifier.verify(hash, _signatures(_hybrid(SIGNER_KEY, hash, tampered)), "");
    }

    function test_EachWitnessAnswersForItsOwnKeysOnly() public {
        (bytes32 otherPublicKey, bytes32 otherHash, bytes memory otherSignature) = SlhDsaSha2128sVectors.vector(1);
        PQSigner other = new PQSigner(vm.addr(OTHER_KEY), otherPublicKey);
        address[] memory witnesses = new address[](2);
        witnesses[0] = address(signer);
        witnesses[1] = address(other);
        MultiAttestationVerifier verifier = new MultiAttestationVerifier(witnesses, 1);

        assertTrue(verifier.verify(otherHash, _signatures(_hybrid(OTHER_KEY, otherHash, otherSignature)), ""));

        // One witness's secp256k1 key with the other witness's hash-based key is neither of them.
        vm.expectRevert(bytes(THRESHOLD_ERROR));
        verifier.verify(otherHash, _signatures(_hybrid(SIGNER_KEY, otherHash, otherSignature)), "");
    }

    function test_GasOfOneHybridCheck() public {
        bytes memory signature = _hybrid(SIGNER_KEY, hash, pqSignature);
        uint256 gasBefore = gasleft();
        signer.isValidSignature(hash, signature);
        emit log_named_uint("PQSigner.isValidSignature gas", gasBefore - gasleft());
    }

    /* ============ Helpers ============ */

    function _secp256k1(uint256 key, bytes32 signedHash) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, signedHash);
        return abi.encodePacked(r, s, v);
    }

    function _hybrid(uint256 key, bytes32 signedHash, bytes memory pqHalf) internal pure returns (bytes memory) {
        return abi.encodePacked(_secp256k1(key, signedHash), pqHalf);
    }

    function _witnesses(address witness) internal pure returns (address[] memory witnesses) {
        witnesses = new address[](1);
        witnesses[0] = witness;
    }

    function _signatures(bytes memory signature) internal pure returns (bytes[] memory signatures) {
        signatures = new bytes[](1);
        signatures[0] = signature;
    }
}
