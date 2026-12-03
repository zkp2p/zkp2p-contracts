// SPDX-License-Identifier: MIT
pragma solidity ^0.8.18;

import { IAttestationVerifier } from "./IAttestationVerifier.sol";
import { IPaymentVerifierV2 } from "./IPaymentVerifierV2.sol";

/**
 * @notice Verifies attestation-service payment proofs: at fulfilment for the orchestrator, and later, for anyone, as
 * a fresh proof of an already fulfilled order's payment.
 */
interface IPaymentVerifierV3 is IPaymentVerifierV2 {
    event HeldAttestationVerifierUpdated(address indexed oldVerifier, address indexed newVerifier);

    /// @notice Verifier for fresh proofs of fulfilled orders. Any key it trusts can end holds early.
    function heldAttestationVerifier() external view returns (IAttestationVerifier);

    /**
     * @notice Verifies a signed proof of an already fulfilled order's payment and binds the proof's
     * nullifiers to that order. Anyone may call it. The proof is signed as
     * `HeldPaymentAttestation(bytes32 intentHash,uint256 releaseAmount,bytes32 dataHash)`, never as a fulfilment's
     * `PaymentAttestation`, under the same domain.
     * @dev The last nullifier must already be bound to `intentHash` by that order's fulfilment or an earlier held proof
     * of the same order. Every binding traces back to fulfilment. An unfulfilled intent has no bound nullifier to use.
     * The attestation service anchors on the order's day-0 evidence nullifier, which commits to the fulfilled terms.
     * Other nullifiers are bound now. A binding to another intent reverts. Repeating a proof preserves the bindings.
     * Reverts unless the proof verifies for `intentHash`, so a returned result is always a success for that intent.
     * `data` is ignored.
     * @param _verifyPaymentData The fulfilled intent and the fresh payment proof.
     * @return result Verified fields; the release amount is capped at the signed snapshot's intent amount.
     * @return settlementData Signed settlement data, returned uninterpreted.
     */
    function verifyHeldPayment(VerifyPaymentData calldata _verifyPaymentData)
        external
        returns (PaymentVerificationResultV2 memory result, bytes memory settlementData);
}
