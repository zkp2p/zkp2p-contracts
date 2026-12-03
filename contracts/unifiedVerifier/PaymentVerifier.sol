// SPDX-License-Identifier: MIT
pragma solidity ^0.8.18;

import { BaseUnifiedPaymentVerifierV3 } from "./BaseUnifiedPaymentVerifierV3.sol";
import { INullifierRegistryV2 } from "../interfaces/INullifierRegistryV2.sol";
import { IAttestationVerifier } from "../interfaces/IAttestationVerifier.sol";
import { ERC165Checker } from "@openzeppelin/contracts/utils/introspection/ERC165Checker.sol";
import { IOrchestratorV4 } from "../interfaces/IOrchestratorV4.sol";
import { IOrchestratorRegistry } from "../interfaces/IOrchestratorRegistry.sol";
import { IPaymentVerifierV2 } from "../interfaces/IPaymentVerifierV2.sol";
import { IPaymentVerifierV3 } from "../interfaces/IPaymentVerifierV3.sol";

/**
 * @title PaymentVerifier
 * @notice Preserves V5 payment verification for OrchestratorV4 and consumes every nullifier the attestation signs for a payment, so
 * two proofs of the same transfer that share a nullifier cannot both settle.
 *
 * Key features:
 * - Supports OrchestratorV4 at fulfilment and fresh held payment proofs afterwards
 * - Supports multiple payment methods, each with custom configuration
 * - Uses AttestationVerifier to validate offchain payment attestations
 * - Ensures trust anchor integrity for off-chain verification processes
 * - Verifies standardized payment details against provided data
 * - Consumes the signed nullifiers as given, all bound to the same intent
 * @dev attestation.data is `abi.encode(PaymentDetails, IntentSnapshot, bytes settlementData, bytes32[] nullifiers)`,
 * signed under this deployment's EIP-712 domain. settlementData is opaque here and to OrchestratorV4; the
 * settlement policy decodes it.
 * @dev The attestation service derives the nullifiers and owns what they mean. It must scope each one to its
 * payment method, keep the derivation of every existing identifier kind unchanged so settled payments stay
 * spent, and give every proof route for a transfer a common nullifier. This contract does not hash or interpret
 * them. `PaymentDetails.paymentId` is the receipt's identifier only; replay protection rests on the nullifiers.
 */
contract PaymentVerifier is IPaymentVerifierV3, BaseUnifiedPaymentVerifierV3 {

    /* ============ Constants ============ */

    // Max timestamp buffer
    uint256 private constant MAX_TIMESTAMP_BUFFER = 48 * 60 * 60 * 1000; // 48 hours

    // EIP-712 Domain Separator
    bytes32 private constant DOMAIN_TYPEHASH = keccak256(
        "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
    );

    // EIP-712 Type Hash for PaymentAttestation
    bytes32 private constant PAYMENT_ATTESTATION_TYPEHASH = keccak256(
        "PaymentAttestation(bytes32 intentHash,uint256 releaseAmount,bytes32 dataHash)"
    );

    /// @dev Held proofs sign their own type, so a fulfilment proof, whose snapshot only a live intent checks, can never
    /// pass as one, and a held proof can never fulfil.
    bytes32 private constant HELD_PAYMENT_ATTESTATION_TYPEHASH = keccak256(
        "HeldPaymentAttestation(bytes32 intentHash,uint256 releaseAmount,bytes32 dataHash)"
    );

    /* ============ State Variables ============ */

    // EIP-712 Domain Separator (computed once at deployment)
    bytes32 public immutable DOMAIN_SEPARATOR;

    /// @inheritdoc IPaymentVerifierV3
    IAttestationVerifier public override heldAttestationVerifier;

    /* ============ Events ============ */

    /**
     * @notice Capture and emit payment details for offchain reconciliation
     */
    event PaymentVerified(
        bytes32 indexed intentHash,
        bytes32 indexed method,
        bytes32 indexed currency,
        uint256 amount,
        uint256 timestamp,
        bytes32 paymentId,
        bytes32 payeeId
    );

    /* ============ Structs ============ */

    struct PaymentAttestation {
        bytes32 intentHash;       // Binds the payment to the intent on Orchestrator
        uint256 releaseAmount;    // Final token amount to release on-chain after FX
        bytes32 dataHash;         // Hash of the additional data to verify integrity
        bytes[] signatures;       // Array of signatures from witnesses
        bytes data;               // Data for verification
        bytes metadata;           // Additional metadata; isn't signed by the witnesses
    }

    /* ============ Constructor ============ */

    /**
     * @dev `_nullifierRegistry` is a NullifierRegistryV3, declared through the V2 interface the shared base uses.
     * The base calls only `isNullified` and `addNullifier`, which V3 exposes with the same signatures; the
     * V2-only views do not exist there. Held proofs also read V3 bindings through `intentHashByNullifier`.
     */
    constructor(
        IOrchestratorRegistry _orchestratorRegistry,
        INullifierRegistryV2 _nullifierRegistry,
        IAttestationVerifier _attestationVerifier,
        IAttestationVerifier _heldAttestationVerifier
    ) BaseUnifiedPaymentVerifierV3(
        _orchestratorRegistry,
        _nullifierRegistry,
        _attestationVerifier
    ) {
        require(address(_heldAttestationVerifier).code.length != 0, "UPV: Invalid held attestation verifier");
        heldAttestationVerifier = _heldAttestationVerifier;

        // Compute EIP-712 domain separator
        DOMAIN_SEPARATOR = keccak256(
            abi.encode(
                DOMAIN_TYPEHASH,
                keccak256(bytes("UnifiedPaymentVerifier")), // name
                keccak256(bytes("1")),                      // version
                block.chainid,                              // chainId
                address(this)                               // verifyingContract
            )
        );
    }

    /* ============ External Functions ============ */

    /**
     * ONLY ORCHESTRATOR: Verifies a standardized payment attestation generated by the attestation service.
     * NOTE: This contract has write permissions on nullifier registry, and nullifies the payment after verification.
     * Hence only Orchestrator can call this function to prevent griefing.
     *
     * @param _verifyPaymentData Payment proof and intent details required for verification
     * @return result Fully static verified result with the V1 three-word prefix and uncapped attested amount
     * @return settlementData Signed settlement data, returned uninterpreted
     * @dev Ensure the orchestrator verifies the intent exists before calling this function
     */
    function verifyPayment(
        IPaymentVerifierV2.VerifyPaymentData calldata _verifyPaymentData
    )
        external
        override
        onlyOrchestrator()
        returns (IPaymentVerifierV2.PaymentVerificationResultV2 memory result, bytes memory settlementData)
    {
        PaymentAttestation memory attestation = _decodeAttestation(_verifyPaymentData);

        PaymentDetails memory paymentDetails;
        IntentSnapshot memory intentSnapshot;
        bytes32[] memory nullifiers;
        (paymentDetails, intentSnapshot, settlementData, nullifiers) = _decodeAttestationPayload(attestation.data);
        _validatePaymentFields(paymentDetails, intentSnapshot, nullifiers);

        _validateIntentSnapshot(_verifyPaymentData.intentHash, intentSnapshot, true);

        bool isValid = _verifyAttestation(attestation, attestationVerifier, PAYMENT_ATTESTATION_TYPEHASH);
        require(isValid, "UPV: Invalid attestation");

        // Nullify the payment to prevent double-spending
        _nullifyPayment(nullifiers, attestation.intentHash);

        _emitPaymentDetails(attestation.intentHash, paymentDetails);

        uint256 releaseAmount = _calculateReleaseAmount(attestation.releaseAmount, intentSnapshot.amount);
        result = IPaymentVerifierV2.PaymentVerificationResultV2({
            success: true,
            intentHash: attestation.intentHash,
            releaseAmount: releaseAmount,
            attestedReleaseAmount: attestation.releaseAmount,
            payment: paymentDetails,
            intent: intentSnapshot
        });
    }

    /// @inheritdoc IPaymentVerifierV3
    function verifyHeldPayment(VerifyPaymentData calldata _verifyPaymentData)
        external
        override
        returns (PaymentVerificationResultV2 memory result, bytes memory settlementData)
    {
        require(_verifyPaymentData.intentHash != bytes32(0), "UPV: Invalid intent hash");
        PaymentAttestation memory attestation = _decodeAttestation(_verifyPaymentData);
        bytes32[] memory nullifiers;
        (result.payment, result.intent, settlementData, nullifiers) = _decodeAttestationPayload(attestation.data);
        _validatePaymentFields(result.payment, result.intent, nullifiers);
        _validateIntentSnapshot(_verifyPaymentData.intentHash, result.intent, false);

        bool isValid = _verifyAttestation(attestation, heldAttestationVerifier, HELD_PAYMENT_ATTESTATION_TYPEHASH);
        require(isValid, "UPV: Invalid attestation");
        _bindToFulfilledIntent(nullifiers, attestation.intentHash);

        result.success = true;
        result.intentHash = attestation.intentHash;
        result.releaseAmount = _calculateReleaseAmount(attestation.releaseAmount, result.intent.amount);
        result.attestedReleaseAmount = attestation.releaseAmount;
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

    function _decodeAttestation(IPaymentVerifierV2.VerifyPaymentData calldata _verifyPaymentData)
        internal pure returns (PaymentAttestation memory attestation)
    {
        attestation = abi.decode(_verifyPaymentData.paymentProof, (PaymentAttestation));
        require(attestation.intentHash == _verifyPaymentData.intentHash, "UPV: Attestation hash mismatch");
        require(attestation.releaseAmount != 0, "UPV: Invalid release amount");
    }

    function _decodeAttestationPayload(bytes memory paymentData)
        internal
        pure
        returns (
            PaymentDetails memory paymentDetails,
            IntentSnapshot memory intentSnapshot,
            bytes memory settlementData,
            bytes32[] memory nullifiers
        )
    {
        (paymentDetails, intentSnapshot, settlementData, nullifiers) =
            abi.decode(paymentData, (PaymentDetails, IntentSnapshot, bytes, bytes32[]));
    }

    function _validatePaymentFields(
        PaymentDetails memory paymentDetails,
        IntentSnapshot memory intentSnapshot,
        bytes32[] memory nullifiers
    ) internal view {
        require(isPaymentMethod[paymentDetails.method], "UPV: Invalid payment method");
        require(paymentDetails.method == intentSnapshot.paymentMethod, "UPV: Payment method mismatch");
        require(paymentDetails.paymentId != bytes32(0), "UPV: Invalid payment ID");
        require(paymentDetails.amount != 0, "UPV: Invalid payment amount");
        require(paymentDetails.currency != bytes32(0), "UPV: Invalid payment currency");
        require(nullifiers.length != 0, "UPV: No nullifiers");
    }

    /**
     * Verifies the EIP-712 attestation using the attestation verifier. Also verifies the integrity of the
     * verify payment data using the data hash attached to the attestation.
     */
    function _verifyAttestation(
        PaymentAttestation memory attestation,
        IAttestationVerifier verifier,
        bytes32 typehash
    ) internal view returns (bool) {
        bytes32 structHash = keccak256(
            abi.encode(
                typehash,
                attestation.intentHash,
                attestation.releaseAmount,
                attestation.dataHash
            )
        );

        bytes32 digest = keccak256(
            abi.encodePacked(
                "\x19\x01",
                DOMAIN_SEPARATOR,
                structHash
            )
        );

        // Verify data integrity - the data hash must match what was signed
        require(
            keccak256(attestation.data) == attestation.dataHash,
            "UPV: Data hash mismatch"
        );

        bool isValid = verifier.verify(
            digest,
            attestation.signatures,
            attestation.data
        );

        return isValid;
    }

    /**
     * Reads intent data from the Orchestrator and checks them against the intent data provided by the
     * attestation verifier.
     */
    function _validateIntentSnapshot(
        bytes32 intentHash,
        IntentSnapshot memory snapshot,
        bool checkLiveIntent
    ) internal view {
        require(snapshot.intentHash == intentHash, "UPV: Snapshot hash mismatch");

        if (checkLiveIntent) {
            require(ERC165Checker.supportsInterface(msg.sender, type(IOrchestratorV4).interfaceId), "UPV: Unsupported orchestrator");
            IOrchestratorV4.Intent memory intentV4 = IOrchestratorV4(msg.sender).getIntent(intentHash);
            _validateSnapshotAgainstIntent(
                snapshot,
                intentV4.payeeId,
                intentV4.amount,
                intentV4.paymentMethod,
                intentV4.fiatCurrency,
                intentV4.conversionRate,
                intentV4.timestamp,
                intentV4.payerCommitment.length == 0 ? bytes32(0) : keccak256(intentV4.payerCommitment),
                intentV4.owner
            );
        }

        require(snapshot.timestampBuffer <= MAX_TIMESTAMP_BUFFER, "UPV: Snapshot timestamp buffer exceeds maximum");
    }

    function _validateSnapshotAgainstIntent(
        IntentSnapshot memory snapshot,
        bytes32 payeeId,
        uint256 amount,
        bytes32 paymentMethod,
        bytes32 fiatCurrency,
        uint256 conversionRate,
        uint256 signalTimestamp,
        bytes32 payerCommitmentHash,
        address intentOwner
    ) internal pure {
        require(snapshot.payeeDetails == payeeId, "UPV: Snapshot payee mismatch");
        require(snapshot.amount == amount, "UPV: Snapshot amount mismatch");
        require(snapshot.paymentMethod == paymentMethod, "UPV: Snapshot method mismatch");
        require(snapshot.fiatCurrency == fiatCurrency, "UPV: Snapshot currency mismatch");
        require(snapshot.conversionRate == conversionRate, "UPV: Snapshot rate mismatch");
        require(snapshot.signalTimestamp == signalTimestamp, "UPV: Snapshot timestamp mismatch");
        require(snapshot.payerCommitmentHash == payerCommitmentHash, "UPV: Snapshot payer commitment mismatch");
        require(snapshot.owner == intentOwner, "UPV: Snapshot owner mismatch");
    }

    /**
     * Nullifies a payment to prevent double-spending
     * @dev Consumes every signed nullifier for the intent. One spent or repeated nullifier reverts the whole
     * settlement, so no nullifier of a rejected payment is consumed.
     */
    function _nullifyPayment(bytes32[] memory nullifiers, bytes32 intentHash) internal {
        for (uint256 i = 0; i < nullifiers.length; i++) {
            _validateAndAddNullifier(nullifiers[i], intentHash);
        }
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

    /**
     * Calculates the release amount for an intent by capping the release amount to the intent amount
     */
    function _calculateReleaseAmount(uint256 releaseAmount, uint256 intentAmount) internal pure returns (uint256) {
        if (releaseAmount > intentAmount) {
            return intentAmount;
        }
        return releaseAmount;
    }

    /**
     * Emits the payment details for offchain reconciliation
     */
    function _emitPaymentDetails(bytes32 intentHash, PaymentDetails memory paymentDetails) internal {
        emit PaymentVerified(
            intentHash,                 // Tie the payment details to the intent hash
            paymentDetails.method,
            paymentDetails.currency,
            paymentDetails.amount,
            paymentDetails.timestamp,
            paymentDetails.paymentId,
            paymentDetails.payeeId
        );
    }
}
