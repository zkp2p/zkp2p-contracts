// SPDX-License-Identifier: MIT
pragma solidity ^0.8.18;

import {IDisputeVerifier} from "./IDisputeVerifier.sol";
import {IIntentSettlementPolicy} from "./IIntentSettlementPolicy.sol";
import {IPaymentVerifierV2} from "./IPaymentVerifierV2.sol";
import {IStakeVaultV2} from "./IStakeVaultV2.sol";

/// @notice Selects dispute collateral, settles share disputes and ends holds early on fresh payment proofs.
/// Zero windows and non-stake tokens pay now without a record or event.
interface IDisputeProtectionPolicyV3 is IIntentSettlementPolicy {
    /// @dev View of a protection. The first three fields keep DisputeProtectionPolicyV2's positions, so positional
    /// readers of V2's tuple stay correct. The StakeVaultV2 lock with id intentHash holds the owner, amount and
    /// maturity; after a share dispute it holds only the relocked remainder.
    struct Protection {
        address depositor;        // paid on a proven dispute
        bool deferredPayout;      // the lock holds the recipient's net payout rather than stake
        bytes32 paymentMethod;    // the dispute and held payment proofs must be for this method
        uint64 releaseAt;         // early-release time a held payment proof set; zero until one does
        uint256 releaseAmount;    // settled release amount; the unit of a share dispute's claim
        bool partiallyDisputed;   // a share dispute paid the maker and relocked the remainder until maturity
        bytes32 holdReason;       // opaque second settlement word; zero means no held payment proof ends the hold
    }

    /// @notice Why `proveHeldPayments`, `submitDisputes` or `backWithStake` skipped an entry. Skipped evidence is not
    /// verified.
    enum SkipReason {
        STALE,                    // no open protection: never opened, already released or disputed in full
        PARTIALLY_DISPUTED,       // a share dispute relocked the remainder until maturity; no proof releases it early and
                                  // no second share dispute takes from it
        MATURED,                  // a share dispute that leaves a remainder at or after maturity, or a proof or backing of
                                  // a hold that is already due
        NOT_DEFERRED,             // a backing of a hold that stake already backs
        NOT_RELEASABLE            // a proof for a hold settled without a hold reason, which runs to maturity
    }

    event ProtectionOpened(bytes32 indexed intentHash, address indexed depositor);
    event ProtectionReleased(bytes32 indexed intentHash);
    event ProtectionWaived(bytes32 indexed intentHash, address indexed depositor);
    event WaiveSkipped(bytes32 indexed intentHash);
    event DisputeResolved(bytes32 indexed intentHash, address indexed stakeOwner, address indexed depositor, uint256 compensatedAmount, bytes32 disputeId);
    event RemainderRelocked(bytes32 indexed intentHash, address indexed owner, uint256 amount, uint64 maturesAt);
    event DisputeSkipped(bytes32 indexed intentHash, SkipReason reason);
    event ProtectionBacked(bytes32 indexed intentHash, address indexed stakeOwner, uint256 amount);
    event BackingSkipped(bytes32 indexed intentHash, SkipReason reason);
    event DisputeVerifierUpdated(address indexed previousVerifier, address indexed newVerifier);
    /// @dev `dueAt` is the hold's due time after the proof: unchanged when the proof's window ends no sooner.
    event HeldPaymentProven(bytes32 indexed intentHash, uint64 dueAt);
    event ProofSkipped(bytes32 indexed intentHash, SkipReason reason);
    event EarlyPayoutFailed(bytes32 indexed intentHash);
    event PaymentVerifierUpdated(address indexed previousVerifier, address indexed newVerifier);

    error ZeroAddress();
    error InvalidContract(address dependency);
    error UnauthorizedOrchestrator(address caller);
    error ProtectionNotFound(bytes32 intentHash);
    error UnauthorizedDepositor(bytes32 intentHash, address caller);
    /// @dev `maturesAt` is the protection's due time, min(lock maturity, releaseAt).
    error NotMatured(uint64 maturesAt, uint64 currentTime);
    error InvalidDisputeWindow(uint256 window);
    error ZeroClaim();
    error ProtectionMatured(bytes32 intentHash, uint64 maturesAt);
    error AlreadyPartiallyDisputed(bytes32 intentHash);
    error OwnershipRenunciationDisabled();
    error PaymentMethodMismatch(bytes32 intentHash, bytes32 expected, bytes32 actual);
    error ReleaseNotCovered(bytes32 intentHash, uint256 releaseAmount, uint256 provenAmount);

    /// @notice Returns the collateral vault.
    function stakeVault() external view returns (IStakeVaultV2);

    /**
     * @notice Returns the open protection for an intent; zero after release or a dispute that took the whole lock.
     * @param _intentHash Protected intent.
     */
    function getProtection(bytes32 _intentHash) external view returns (Protection memory);

    /**
     * @notice Releases every listed protection that is due, at min(lock maturity, releaseAt). Stake, a
     * taker's or a backer's, returns to its owner's free stake; a deferred payout is transferred to its recipient, so
     * recipients that cannot call the vault still get paid.
     * @dev Callers size batches for the block gas limit and any per-transaction gas cap.
     * @param _intentHashes Protected intents to release; the call reverts if any is missing or not yet due.
     */
    function release(bytes32[] calldata _intentHashes) external;

    /**
     * @notice Ends holds early on enclave-signed fresh proofs of their orders' payments. Each proof is an ordinary
     * payment proof of the same order, checked by `paymentVerifier().verifyHeldPayment`, which also ties the fresh
     * payment's nullifiers to the order. Its own dispute window decides: the hold becomes due at now plus that window
     * when that is sooner, and a zero window pays out now.
     * @dev Per entry: no open protection emits `ProofSkipped(STALE)`; a partially disputed one emits
     * `ProofSkipped(PARTIALLY_DISPUTED)`, so a proof signed before the dispute cannot release the remainder; one settled
     * without a hold reason emits `ProofSkipped(NOT_RELEASABLE)`, so a default chargeback hold always runs to maturity;
     * one already due emits `ProofSkipped(MATURED)`. Skipped entries are not verified, so a skip is not evidence of
     * anything. Otherwise an invalid proof, one for another payment method, or one whose capped release amount is
     * below the protection's reverts the whole call. A proof whose window ends no sooner changes nothing but still
     * emits `HeldPaymentProven` with the unchanged due time. A payout the vault cannot make keeps the releaseAt and
     * emits `EarlyPayoutFailed` instead of reverting; `release` pays it later. A proof never blocks a dispute.
     * Anyone may call it. Callers size batches for the block gas limit and any per-transaction gas cap.
     * @param _proofs One fresh payment proof per protected intent; each entry's `data` is ignored.
     */
    function proveHeldPayments(IPaymentVerifierV2.VerifyPaymentData[] calldata _proofs) external;

    /**
     * @notice Irreversibly gives up the caller's own dispute protection. Immediately unlocks the remaining stake
     * for its owner or transfers the remaining deferred payout to its recipient, regardless of maturity or releaseAt.
     * @dev Existing depositor claims remain claimable. Waiving consumes no dispute nullifier, and evidence filed
     * later reverts with `ProtectionNotFound`. Closed or unknown entries emit `WaiveSkipped`. An open entry belonging
     * to another depositor or a failed vault payout reverts the entire batch.
     * @param _intentHashes Protected intents to waive.
     */
    function waive(bytes32[] calldata _intentHashes) external;

    /**
     * @notice Replaces each listed hold's deferred payout with the caller's own free stake: the recipient is paid now,
     * and the stake is locked until the hold's original maturity.
     * @dev Anyone may back a hold, with stake they deposited themselves. The stake then takes the payout's place in
     * every way: a dispute pays the maker from it, and a release, held payment proof or waive unlocks it. It locks the release
     * amount, or the relocked remainder after a share dispute, so the maker is never covered by less. What it locks is
     * read when the call lands: a share dispute mined first lowers it, and the backer then backs a hold already proven
     * partly unpaid. The hold's maturity, hold reason and releaseAt are unchanged.
     * Per entry: no open protection emits `BackingSkipped(STALE)`; one that stake already backs emits
     * `BackingSkipped(NOT_DEFERRED)`; one that `release` can already pay, at its maturity or its releaseAt,
     * emits `BackingSkipped(MATURED)`. Not enough free stake, or a recipient that cannot be paid, reverts the whole
     * call. Callers size batches for the block gas limit and any per-transaction gas cap.
     * @param _intentHashes Protected intents whose deferred payout to replace.
     */
    function backWithStake(bytes32[] calldata _intentHashes) external;

    /**
     * @notice Resolves valid dispute evidence into an immediately claimable depositor award.
     * @dev A share dispute (`paymentCurrency == RELEASE_SHARE_CURRENCY`) signs the maker's claim in release-amount
     * units in `paymentAmount` and pays ⌈lock × min(claim, releaseAmount) ÷ releaseAmount⌉. The paid remainder is
     * relocked for the lock owner until the original maturity, so a later reversal of the paid part can still be
     * disputed; the protection stays open, marked partially disputed, with any releaseAt cleared, and no
     * held payment proof can release it early. A share dispute that leaves a remainder must land before maturity and consumes
     * `keccak256(abi.encode(RELEASE_SHARE_CURRENCY, disputeNullifier))`, preserving the verifier's plain nullifier
     * for a full dispute with the same dispute ID. Every dispute that closes the protection consumes the plain
     * nullifier. A protection takes one share dispute only. Any other currency pays the whole remaining lock and
     * closes the protection, until it is released.
     * @param _attestation Signed dispute evidence for a settled intent.
     */
    function submitDispute(IDisputeVerifier.DisputeAttestation calldata _attestation) external;

    /**
     * @notice Resolves each listed dispute as `submitDispute` does, in order.
     * @dev Per entry: no open protection emits `DisputeSkipped(STALE)`; a share dispute on a protection that already
     * took one emits `DisputeSkipped(PARTIALLY_DISPUTED)`; a share dispute that leaves a remainder at or after maturity
     * emits `DisputeSkipped(MATURED)`. Skipped entries are not verified, so a skip is not evidence of anything, and
     * success does not mean every entry resolved: callers read `DisputeResolved` per intent. Any other entry
     * `submitDispute` would refuse reverts the whole call. Awards are credited, not transferred, so no
     * depositor can make another's entry fail. Callers size batches for the block gas limit and any per-transaction
     * gas cap.
     * @param _attestations Signed dispute evidence, one per settled intent.
     */
    function submitDisputes(IDisputeVerifier.DisputeAttestation[] calldata _attestations) external;
}
