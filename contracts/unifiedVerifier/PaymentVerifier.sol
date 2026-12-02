// SPDX-License-Identifier: MIT
pragma solidity ^0.8.18;

import { ERC165Checker } from "@openzeppelin/contracts/utils/introspection/ERC165Checker.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";

import { BaseUnifiedPaymentVerifierV3 } from "./BaseUnifiedPaymentVerifierV3.sol";
import { IAttestationVerifier } from "../interfaces/IAttestationVerifier.sol";
import { INullifierRegistryV2 } from "../interfaces/INullifierRegistryV2.sol";
import { IOrchestratorRegistry } from "../interfaces/IOrchestratorRegistry.sol";
import { IOrchestratorV4 } from "../interfaces/IOrchestratorV4.sol";
import { IPaymentVerifierV3 } from "../interfaces/IPaymentVerifierV3.sol";

/**
 * @title PaymentVerifier
 * @notice Checks attestation-service payment proofs twice over: when OrchestratorV4 fulfils an intent, and afterwards,
 * for anyone, as a fresh proof of that order's payment, which ties the fresh payment's nullifiers to the order.
 * @dev Succeeds UnifiedPaymentVerifierV5 and writes to the same NullifierRegistryV3. The attestation format and the
 * EIP-712 domain name and version are V5's; only the verifying contract differs. A held proof signs
 * `HeldPaymentAttestation(bytes32 intentHash,uint256 releaseAmount,bytes32 dataHash)` instead of `PaymentAttestation`,
 * so neither kind can pass as the other. attestation.data is
 * `abi.encode(PaymentDetails, IntentSnapshot, bytes settlementData, bytes32[] nullifiers)`.
 * Both paths share decoding, field checks and the signature check, and differ in what ties a proof to its intent:
 * - fulfilment: the snapshot matches the orchestrator's live intent, and every nullifier is unused;
 * - held proof: its last nullifier is already bound to the intent, which only its fulfilment binds, and the signer is
 *   one `heldAttestationVerifier` trusts, which governance can set apart from fulfilment's. Its other nullifiers are
 *   bound now.
 * A held proof carries a bound nullifier, so it can never fulfil an intent, and a fulfilment proof of an unfulfilled
 * intent carries none, so it can never pass as a held proof. The attestation service puts the order's day-0 evidence
 * nullifier last, which commits to every term the order was fulfilled on, so a held proof also cannot restate them.
 * @dev The attestation service derives the nullifiers and owns what they mean. It must scope each one to its
 * payment method, keep the derivation of every existing identifier kind unchanged so settled payments stay
 * spent, and give every proof route for a transfer a common nullifier. This contract does not hash or interpret
 * them. `PaymentDetails.paymentId` is the receipt's identifier only; replay protection rests on the nullifiers.
 */
contract PaymentVerifier is IPaymentVerifierV3, BaseUnifiedPaymentVerifierV3 {

    /* ============ Constants ============ */

    uint256 private constant MAX_TIMESTAMP_BUFFER = 48 * 60 * 60 * 1000; // 48 hours, in milliseconds

    bytes32 private constant DOMAIN_TYPEHASH = keccak256(
        "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
    );

    bytes32 private constant PAYMENT_ATTESTATION_TYPEHASH = keccak256(
        "PaymentAttestation(bytes32 intentHash,uint256 releaseAmount,bytes32 dataHash)"
    );

    /// @dev Held proofs sign their own type, so a fulfilment proof, whose snapshot only a live intent checks, can never
    /// pass as one, and a held proof can never fulfil.
    bytes32 private constant HELD_PAYMENT_ATTESTATION_TYPEHASH = keccak256(
        "HeldPaymentAttestation(bytes32 intentHash,uint256 releaseAmount,bytes32 dataHash)"
    );

    /* ============ State Variables ============ */

    bytes32 public immutable DOMAIN_SEPARATOR;

    /// @inheritdoc IPaymentVerifierV3
    IAttestationVerifier public override heldAttestationVerifier;

    /* ============ Constructor ============ */

    /**
     * @param _orchestratorRegistry Registry of orchestrators allowed to fulfil.
     * @param _nullifierRegistry NullifierRegistryV3, declared through the V2 interface the shared base uses; it exposes
     * `isNullified`, `addNullifier` and `intentHashByNullifier` with the same signatures.
     * @param _attestationVerifier Verifier for fulfilment proofs.
     * @param _heldAttestationVerifier Verifier for held proofs; any key it trusts can end holds early.
     */
    constructor(
        IOrchestratorRegistry _orchestratorRegistry,
        INullifierRegistryV2 _nullifierRegistry,
        IAttestationVerifier _attestationVerifier,
        IAttestationVerifier _heldAttestationVerifier
    ) BaseUnifiedPaymentVerifierV3(_orchestratorRegistry, _nullifierRegistry, _attestationVerifier) {
        require(address(_heldAttestationVerifier).code.length != 0, "UPV: Invalid held attestation verifier");
        heldAttestationVerifier = _heldAttestationVerifier;
        DOMAIN_SEPARATOR = keccak256(
            abi.encode(
                DOMAIN_TYPEHASH,
                keccak256(bytes("UnifiedPaymentVerifier")),
                keccak256(bytes("1")),
                block.chainid,
                address(this)
            )
        );
    }

    /* ============ External Functions ============ */

    /**
     * ONLY ORCHESTRATOR: Verifies the payment proof that fulfils an OrchestratorV4 intent and spends its nullifiers.
     * @param _verifyPaymentData The intent being fulfilled and its payment proof.
     * @return result Verified fields; the release amount is capped at the intent amount.
     * @return settlementData Signed settlement data, returned uninterpreted.
     */
    function verifyPayment(VerifyPaymentData calldata _verifyPaymentData)
        external
        override
        onlyOrchestrator()
        returns (PaymentVerificationResultV2 memory result, bytes memory settlementData)
    {
        bytes32[] memory nullifiers;
        (result, settlementData, nullifiers) =
            _verify(_verifyPaymentData, attestationVerifier, PAYMENT_ATTESTATION_TYPEHASH);
        _validateAgainstLiveIntent(result.intent);

        for (uint256 i = 0; i < nullifiers.length; i++) {
            _validateAndAddNullifier(nullifiers[i], result.intentHash);
        }

        emit PaymentVerified(
            result.intentHash,
            result.payment.method,
            result.payment.currency,
            result.payment.amount,
            result.payment.timestamp,
            result.payment.paymentId,
            result.payment.payeeId
        );
    }

    /// @inheritdoc IPaymentVerifierV3
    function verifyHeldPayment(VerifyPaymentData calldata _verifyPaymentData)
        external
        override
        returns (PaymentVerificationResultV2 memory result, bytes memory settlementData)
    {
        require(_verifyPaymentData.intentHash != bytes32(0), "UPV: Invalid intent hash");
        bytes32[] memory nullifiers;
        (result, settlementData, nullifiers) =
            _verify(_verifyPaymentData, heldAttestationVerifier, HELD_PAYMENT_ATTESTATION_TYPEHASH);
        _bindToFulfilledIntent(nullifiers, result.intentHash);

        emit HeldPaymentVerified(
            result.intentHash,
            result.payment.method,
            result.payment.currency,
            result.payment.amount,
            result.payment.timestamp,
            result.payment.paymentId,
            result.payment.payeeId
        );
    }

    /**
     * ONLY OWNER: Replaces the verifier for held proofs, for example to trust fewer keys than fulfilment: a key it
     * trusts can end holds early.
     * @param _newVerifier New deployed attestation verifier.
     */
    function setHeldAttestationVerifier(address _newVerifier) external onlyOwner {
        address oldVerifier = address(heldAttestationVerifier);
        require(_newVerifier.code.length != 0, "UPV: Invalid held attestation verifier");
        require(_newVerifier != oldVerifier, "UPV: Same verifier");

        heldAttestationVerifier = IAttestationVerifier(_newVerifier);
        emit HeldAttestationVerifierUpdated(oldVerifier, _newVerifier);
    }

    /* ============ Internal Functions ============ */

    /**
     * Decodes the proof and checks everything both paths require: its fields, its snapshot's own consistency and
     * its signature over `_typehash` under `_verifier`. Checks nothing about the intent's state.
     */
    function _verify(VerifyPaymentData calldata _verifyPaymentData, IAttestationVerifier _verifier, bytes32 _typehash)
        internal
        view
        returns (PaymentVerificationResultV2 memory result, bytes memory settlementData, bytes32[] memory nullifiers)
    {
        PaymentAttestation memory attestation = abi.decode(_verifyPaymentData.paymentProof, (PaymentAttestation));
        require(attestation.intentHash == _verifyPaymentData.intentHash, "UPV: Attestation hash mismatch");
        require(attestation.releaseAmount != 0, "UPV: Invalid release amount");

        PaymentDetails memory payment;
        IntentSnapshot memory snapshot;
        (payment, snapshot, settlementData, nullifiers) =
            abi.decode(attestation.data, (PaymentDetails, IntentSnapshot, bytes, bytes32[]));
        require(isPaymentMethod[payment.method], "UPV: Invalid payment method");
        require(payment.method == snapshot.paymentMethod, "UPV: Payment method mismatch");
        require(payment.paymentId != bytes32(0), "UPV: Invalid payment ID");
        require(payment.amount != 0, "UPV: Invalid payment amount");
        require(payment.currency != bytes32(0), "UPV: Invalid payment currency");
        require(nullifiers.length != 0, "UPV: No nullifiers");
        require(snapshot.intentHash == attestation.intentHash, "UPV: Snapshot hash mismatch");
        require(snapshot.timestampBuffer <= MAX_TIMESTAMP_BUFFER, "UPV: Snapshot timestamp buffer exceeds maximum");

        require(keccak256(attestation.data) == attestation.dataHash, "UPV: Data hash mismatch");
        require(
            _verifier.verify(_digest(attestation, _typehash), attestation.signatures, attestation.data),
            "UPV: Invalid attestation"
        );

        result = PaymentVerificationResultV2({
            success: true,
            intentHash: attestation.intentHash,
            releaseAmount: Math.min(attestation.releaseAmount, snapshot.amount),
            attestedReleaseAmount: attestation.releaseAmount,
            payment: payment,
            intent: snapshot
        });
    }

    function _digest(PaymentAttestation memory _attestation, bytes32 _typehash) internal view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(
                _typehash,
                _attestation.intentHash,
                _attestation.releaseAmount,
                _attestation.dataHash
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR, structHash));
    }

    /**
     * Checks the signed snapshot against the calling OrchestratorV4's live intent. Older orchestrators ignore the
     * signed settlement data, so they are refused.
     */
    function _validateAgainstLiveIntent(IntentSnapshot memory _snapshot) internal view {
        require(
            ERC165Checker.supportsInterface(msg.sender, type(IOrchestratorV4).interfaceId),
            "UPV: Unsupported orchestrator"
        );
        IOrchestratorV4.Intent memory intent = IOrchestratorV4(msg.sender).getIntent(_snapshot.intentHash);
        bytes32 payerCommitmentHash = intent.payerCommitment.length == 0 ? bytes32(0) : keccak256(intent.payerCommitment);

        require(_snapshot.payeeDetails == intent.payeeId, "UPV: Snapshot payee mismatch");
        require(_snapshot.amount == intent.amount, "UPV: Snapshot amount mismatch");
        require(_snapshot.paymentMethod == intent.paymentMethod, "UPV: Snapshot method mismatch");
        require(_snapshot.fiatCurrency == intent.fiatCurrency, "UPV: Snapshot currency mismatch");
        require(_snapshot.conversionRate == intent.conversionRate, "UPV: Snapshot rate mismatch");
        require(_snapshot.signalTimestamp == intent.timestamp, "UPV: Snapshot timestamp mismatch");
        require(_snapshot.payerCommitmentHash == payerCommitmentHash, "UPV: Snapshot payer commitment mismatch");
        require(_snapshot.owner == intent.owner, "UPV: Snapshot owner mismatch");
    }

    /**
     * Binds a held proof's nullifiers to its intent. Before any write, the last nullifier must already be bound to
     * `_intentHash` by the order's fulfilment or an earlier held proof of the same order. Every binding traces back
     * to fulfilment. An unfulfilled intent has no bound nullifier to use. The attestation service anchors on the order's
     * day-0 evidence nullifier, which commits to the fulfilled terms (payee, amounts, owner), not on a payment ID that
     * another proof of the same order could share. The rest are bound now, and one bound elsewhere reverts. Nullifiers
     * already bound to the intent are skipped, so the same proof can be verified again.
     */
    function _bindToFulfilledIntent(bytes32[] memory _nullifiers, bytes32 _intentHash) internal {
        uint256 anchor = _nullifiers.length - 1;
        require(nullifierRegistry.intentHashByNullifier(_nullifiers[anchor]) == _intentHash, "UPV: Intent not fulfilled");

        for (uint256 i = 0; i < anchor; i++) {
            if (nullifierRegistry.intentHashByNullifier(_nullifiers[i]) != _intentHash) {
                _validateAndAddNullifier(_nullifiers[i], _intentHash);
            }
        }
    }
}
