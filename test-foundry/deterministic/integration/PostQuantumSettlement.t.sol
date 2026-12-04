// SPDX-License-Identifier: MIT
pragma solidity ^0.8.18;

import {IntentSignalPolicy} from "contracts/hooks/IntentSignalPolicy.sol";
import {INullifierRegistry} from "contracts/interfaces/INullifierRegistry.sol";
import {INullifierRegistryV2} from "contracts/interfaces/INullifierRegistryV2.sol";
import {IOrchestratorV4} from "contracts/interfaces/IOrchestratorV4.sol";
import {IPaymentVerifierV2} from "contracts/interfaces/IPaymentVerifierV2.sol";
import {NullifierRegistry} from "contracts/registries/NullifierRegistry.sol";
import {NullifierRegistryV2} from "contracts/registries/NullifierRegistryV2.sol";
import {NullifierRegistryV3} from "contracts/registries/NullifierRegistryV3.sol";
import {MultiAttestationVerifier} from "contracts/unifiedVerifier/MultiAttestationVerifier.sol";
import {PaymentVerifier} from "contracts/unifiedVerifier/PaymentVerifier.sol";
import {PQSigner} from "contracts/unifiedVerifier/PQSigner.sol";
import {OrchestratorV4Fixture} from "../helpers/OrchestratorV4Fixture.sol";
import {PQSignatures} from "../helpers/PQSignatures.sol";

/**
 * @notice OrchestratorV4 end to end with every signature post-quantum: IntentSignalPolicy takes a PQSigner as its
 * gating service and PaymentVerifier a MultiAttestationVerifier whose only witnesses are PQSigners (enclave and
 * support). Neither contract is changed. Signatures are real: secp256k1 from the cheatcode, SLH-DSA through ffi.
 */
contract PostQuantumSettlementTest is OrchestratorV4Fixture, PQSignatures {
    string internal constant THRESHOLD_ERROR = "ThresholdSigVerifierUtils: Not enough valid witness signatures";
    bytes32 internal constant PAYMENT_TYPEHASH =
        keccak256("PaymentAttestation(bytes32 intentHash,uint256 releaseAmount,bytes32 dataHash)");
    bytes32 internal constant HELD_TYPEHASH =
        keccak256("HeldPaymentAttestation(bytes32 intentHash,uint256 releaseAmount,bytes32 dataHash)");

    uint256 internal constant ENCLAVE_KEY = 0xA11CE;
    uint256 internal constant SUPPORT_KEY = 0x5A9;
    uint256 internal constant ATTACKER_KEY = 0xBAD;
    bytes32 internal constant PAYMENT_ID = keccak256("payment-id");
    bytes32 internal constant FRESH_PAYMENT_ID = keccak256("fresh-payment-id");
    bytes32 internal constant DAY0_KEY = keccak256("day-0-key");
    bytes32 internal constant FRESH_KEY = keccak256("fresh-key");

    NullifierRegistryV3 internal nullifierRegistry;
    MultiAttestationVerifier internal attestationVerifier;
    PaymentVerifier internal paymentVerifier;

    function setUp() public override {
        super.setUp();

        address[] memory witnesses = new address[](2);
        witnesses[0] = address(new PQSigner(vm.addr(ENCLAVE_KEY), ENCLAVE_PQ_PUBLIC_KEY));
        witnesses[1] = address(new PQSigner(vm.addr(SUPPORT_KEY), SUPPORT_PQ_PUBLIC_KEY));
        attestationVerifier = new MultiAttestationVerifier(witnesses, 1);

        nullifierRegistry = new NullifierRegistryV3(
            new NullifierRegistryV2(INullifierRegistry(address(new NullifierRegistry())))
        );
        paymentVerifier = new PaymentVerifier(
            orchestratorRegistry, INullifierRegistryV2(address(nullifierRegistry)), attestationVerifier, attestationVerifier
        );
        nullifierRegistry.addWritePermission(address(paymentVerifier));
        paymentVerifier.addPaymentMethod(METHOD);

        bytes32[] memory currencies = new bytes32[](1);
        currencies[0] = USD;
        paymentVerifierRegistry.removePaymentMethod(METHOD);
        paymentVerifierRegistry.addPaymentMethod(METHOD, address(paymentVerifier), currencies);

        orchestrator.setSignalPolicy(
            new IntentSignalPolicy(address(new PQSigner(gatingService, GATING_PQ_PUBLIC_KEY)), whitelist)
        );
    }

    function test_FixedPublicKeysBelongToTheirSeeds() public {
        assertEq(_pqPublicKey(ENCLAVE_PQ_SEED), ENCLAVE_PQ_PUBLIC_KEY);
        assertEq(_pqPublicKey(SUPPORT_PQ_SEED), SUPPORT_PQ_PUBLIC_KEY);
        assertEq(_pqPublicKey(GATING_PQ_SEED), GATING_PQ_PUBLIC_KEY);
    }

    /* ============ Gating ============ */

    function test_SignalNeedsBothHalvesOfTheGatingSignature() public {
        IOrchestratorV4.SignalIntentParams memory params = _defaultParams();
        bytes32 digest = _gatingDigest(taker, params);
        bytes memory secp256k1Half = _secp256k1Sign(gatingServiceKey, digest);

        // Today's signature: the gating key alone.
        params.gatingServiceSignature = secp256k1Half;
        vm.expectRevert(IntentSignalPolicy.InvalidSignature.selector);
        _signalRaw(taker, params);

        // A forger who has the secp256k1 key but not the hash-based one.
        params.gatingServiceSignature = abi.encodePacked(secp256k1Half, _pqSign(ENCLAVE_PQ_SEED, digest));
        vm.expectRevert(IntentSignalPolicy.InvalidSignature.selector);
        _signalRaw(taker, params);

        // The hash-based key without the secp256k1 one.
        params.gatingServiceSignature = _hybridSign(ATTACKER_KEY, GATING_PQ_SEED, digest);
        vm.expectRevert(IntentSignalPolicy.InvalidSignature.selector);
        _signalRaw(taker, params);

        bytes32 intentHash = _intentHash(orchestrator.intentCounter());
        params.gatingServiceSignature = abi.encodePacked(secp256k1Half, _pqSign(GATING_PQ_SEED, digest));
        uint256 gasBefore = gasleft();
        _signalRaw(taker, params);
        emit log_named_uint("signalIntent gas, hybrid gating signature", gasBefore - gasleft());
        assertEq(orchestrator.getIntent(intentHash).owner, taker);
    }

    /* ============ Fulfilment ============ */

    function test_OnlyAHybridProofFromAWitnessReleasesFunds() public {
        bytes32 intentHash = _signalHybrid();
        (bytes32 digest, bytes memory data) = _attestation(PAYMENT_TYPEHASH, intentHash, PAYMENT_ID, _keys(DAY0_KEY));
        bytes memory secp256k1Half = _secp256k1Sign(ENCLAVE_KEY, digest);
        uint256 takerBalance = token.balanceOf(taker);

        // Today's proof: the enclave's secp256k1 signature alone.
        vm.expectRevert(bytes(THRESHOLD_ERROR));
        _fulfil(intentHash, data, secp256k1Half);

        // A forged proof: the enclave's secp256k1 key is broken, the hash-based half is the forger's own key.
        vm.expectRevert(bytes(THRESHOLD_ERROR));
        _fulfil(intentHash, data, abi.encodePacked(secp256k1Half, _pqSign(GATING_PQ_SEED, digest)));

        // One witness's secp256k1 key with the other witness's hash-based key.
        bytes memory enclavePqHalf = _pqSign(ENCLAVE_PQ_SEED, digest);
        vm.expectRevert(bytes(THRESHOLD_ERROR));
        _fulfil(intentHash, data, abi.encodePacked(_secp256k1Sign(SUPPORT_KEY, digest), enclavePqHalf));

        assertEq(token.balanceOf(taker), takerBalance);
        assertFalse(nullifierRegistry.isNullified(DAY0_KEY));

        uint256 gasBefore = gasleft();
        _fulfil(intentHash, data, abi.encodePacked(secp256k1Half, enclavePqHalf));
        emit log_named_uint("fulfillIntent gas, hybrid proof", gasBefore - gasleft());

        assertEq(token.balanceOf(taker), takerBalance + INTENT_AMOUNT);
        assertEq(nullifierRegistry.intentHashByNullifier(DAY0_KEY), intentHash);
    }

    function test_SupportWitnessReleasesFundsWithItsOwnHybridProof() public {
        bytes32 intentHash = _signalHybrid();
        (bytes32 digest, bytes memory data) = _attestation(PAYMENT_TYPEHASH, intentHash, PAYMENT_ID, _keys(DAY0_KEY));
        uint256 takerBalance = token.balanceOf(taker);

        _fulfil(intentHash, data, _hybridSign(SUPPORT_KEY, SUPPORT_PQ_SEED, digest));

        assertEq(token.balanceOf(taker), takerBalance + INTENT_AMOUNT);
    }

    /* ============ Held proofs ============ */

    function test_HeldProofNeedsAHybridSignature() public {
        bytes32 intentHash = _signalHybrid();
        (bytes32 digest, bytes memory data) = _attestation(PAYMENT_TYPEHASH, intentHash, PAYMENT_ID, _keys(DAY0_KEY));
        _fulfil(intentHash, data, _hybridSign(ENCLAVE_KEY, ENCLAVE_PQ_SEED, digest));

        (digest, data) = _attestation(HELD_TYPEHASH, intentHash, FRESH_PAYMENT_ID, _keys(FRESH_KEY, DAY0_KEY));

        vm.expectRevert(bytes(THRESHOLD_ERROR));
        paymentVerifier.verifyHeldPayment(_verifyData(intentHash, data, _secp256k1Sign(ENCLAVE_KEY, digest)));

        (IPaymentVerifierV2.PaymentVerificationResultV2 memory result,) = paymentVerifier.verifyHeldPayment(
            _verifyData(intentHash, data, _hybridSign(ENCLAVE_KEY, ENCLAVE_PQ_SEED, digest))
        );
        assertTrue(result.success);
        assertEq(nullifierRegistry.intentHashByNullifier(FRESH_KEY), intentHash);
    }

    /* ============ Helpers ============ */

    function _signalHybrid() internal returns (bytes32 intentHash) {
        IOrchestratorV4.SignalIntentParams memory params = _defaultParams();
        params.gatingServiceSignature = _hybridSign(gatingServiceKey, GATING_PQ_SEED, _gatingDigest(taker, params));
        intentHash = _intentHash(orchestrator.intentCounter());
        _signalRaw(taker, params);
    }

    /// @dev The hash IntentSignalPolicy hands its gating service: the personal-sign hash of the packed intent terms.
    function _gatingDigest(address caller, IOrchestratorV4.SignalIntentParams memory params)
        internal
        view
        returns (bytes32)
    {
        bytes32 messageHash = keccak256(
            abi.encodePacked(
                address(orchestrator),
                params.escrow,
                params.depositId,
                params.amount,
                caller,
                params.to,
                params.paymentMethod,
                params.fiatCurrency,
                params.conversionRate,
                _referralHash(params.referralFees),
                params.signatureExpiration,
                block.chainid,
                params.payerCommitment
            )
        );
        return keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", messageHash));
    }

    /// @dev The payment data for the live intent, and the EIP-712 digest a witness signs for it.
    function _attestation(bytes32 typehash, bytes32 intentHash, bytes32 paymentId, bytes32[] memory nullifiers)
        internal
        view
        returns (bytes32 digest, bytes memory data)
    {
        IOrchestratorV4.Intent memory intent = orchestrator.getIntent(intentHash);
        data = abi.encode(
            IPaymentVerifierV2.PaymentDetails({
                method: METHOD,
                payeeId: PAYEE,
                amount: INTENT_AMOUNT,
                currency: USD,
                timestamp: block.timestamp * 1000,
                paymentId: paymentId
            }),
            IPaymentVerifierV2.IntentSnapshot({
                intentHash: intentHash,
                amount: INTENT_AMOUNT,
                paymentMethod: METHOD,
                fiatCurrency: USD,
                payeeDetails: PAYEE,
                conversionRate: CONVERSION_RATE,
                // O4 deletes a fulfilled intent, and a held proof's snapshot is not compared with a live one.
                signalTimestamp: intent.owner == address(0) ? block.timestamp : intent.timestamp,
                timestampBuffer: 0,
                payerCommitmentHash: bytes32(0),
                owner: taker
            }),
            bytes(""),
            nullifiers
        );
        bytes32 structHash = keccak256(abi.encode(typehash, intentHash, INTENT_AMOUNT, keccak256(data)));
        digest = keccak256(abi.encodePacked("\x19\x01", paymentVerifier.DOMAIN_SEPARATOR(), structHash));
    }

    function _paymentProof(bytes32 intentHash, bytes memory data, bytes memory signature)
        internal
        pure
        returns (bytes memory)
    {
        bytes[] memory signatures = new bytes[](1);
        signatures[0] = signature;
        return abi.encode(
            PaymentVerifier.PaymentAttestation({
                intentHash: intentHash,
                releaseAmount: INTENT_AMOUNT,
                dataHash: keccak256(data),
                signatures: signatures,
                data: data,
                metadata: ""
            })
        );
    }

    function _verifyData(bytes32 intentHash, bytes memory data, bytes memory signature)
        internal
        pure
        returns (IPaymentVerifierV2.VerifyPaymentData memory)
    {
        return IPaymentVerifierV2.VerifyPaymentData({
            intentHash: intentHash, paymentProof: _paymentProof(intentHash, data, signature), data: ""
        });
    }

    function _fulfil(bytes32 intentHash, bytes memory data, bytes memory signature) internal {
        orchestrator.fulfillIntent(
            IOrchestratorV4.FulfillIntentParams({
                paymentProof: _paymentProof(intentHash, data, signature), intentHash: intentHash, verificationData: ""
            })
        );
    }

    function _keys(bytes32 a) internal pure returns (bytes32[] memory keys) {
        keys = new bytes32[](1);
        keys[0] = a;
    }

    function _keys(bytes32 a, bytes32 b) internal pure returns (bytes32[] memory keys) {
        keys = new bytes32[](2);
        keys[0] = a;
        keys[1] = b;
    }
}
