// SPDX-License-Identifier: MIT
pragma solidity ^0.8.18;

import {IDisputeVerifier} from "./IDisputeVerifier.sol";
import {IIntentSettlementPolicy} from "./IIntentSettlementPolicy.sol";
import {IReceiptVerifier} from "./IReceiptVerifier.sol";
import {IStakeVaultV2} from "./IStakeVaultV2.sol";

/// @notice Selects dispute collateral, settles share disputes and releases holds early on confirmed receipts.
/// Zero windows and non-stake tokens pay now without a record or event.
interface IDisputeProtectionPolicyV3 is IIntentSettlementPolicy {
    /// @dev View of a protection. The first three fields keep DisputeProtectionPolicyV2's positions, so positional
    /// readers of V2's tuple stay correct. The StakeVaultV2 lock with id intentHash holds the owner, amount and
    /// maturity; after a share dispute it holds only the relocked remainder.
    struct Protection {
        address depositor;        // paid on a proven dispute
        bool deferredPayout;      // the lock holds the recipient's net payout rather than stake
        bytes32 paymentMethod;    // selects the dispute and receipt verification rules
        uint64 releaseAt;         // confirmed early-release time; zero until a receipt is confirmed
        uint256 releaseAmount;    // settled release amount; the unit of a share dispute's claim
        bool partiallyDisputed;   // a share dispute paid the maker and relocked the remainder until maturity
        bytes32 holdReason;       // opaque second settlement word; zero disables receipt confirmation
    }

    /// @notice Why `confirmReceipts`, `submitDisputes` or `backWithStake` skipped an entry. Skipped evidence is not
    /// verified.
    enum SkipReason {
        STALE,                    // no open protection: never opened, already released or disputed in full
        ALREADY_CONFIRMED,        // the protection already holds a confirmed releaseAt
        PARTIALLY_DISPUTED,       // a share dispute relocked the remainder until maturity; no receipt releases it and no
                                  // second share dispute takes from it
        MATURED,                  // a share dispute that leaves a remainder at or after maturity, or a backing of a hold
                                  // that is already due
        NOT_DEFERRED              // a backing of a hold that stake already backs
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
    event ReceiptConfirmed(bytes32 indexed intentHash, uint64 releaseAt);
    event ReceiptSkipped(bytes32 indexed intentHash, SkipReason reason);
    event ReceiptPayoutFailed(bytes32 indexed intentHash);
    event ReceiptVerifierUpdated(address indexed previousVerifier, address indexed newVerifier);

    error ZeroAddress();
    error InvalidContract(address dependency);
    error UnauthorizedOrchestrator(address caller);
    error ProtectionNotFound(bytes32 intentHash);
    error UnauthorizedDepositor(bytes32 intentHash, address caller);
    /// @dev `maturesAt` is the protection's due time, min(lock maturity, confirmed releaseAt).
    error NotMatured(uint64 maturesAt, uint64 currentTime);
    error InvalidDisputeWindow(uint256 window);
    error ZeroClaim();
    error ProtectionMatured(bytes32 intentHash, uint64 maturesAt);
    error AlreadyPartiallyDisputed(bytes32 intentHash);
    error OwnershipRenunciationDisabled();

    /// @notice Returns the collateral vault.
    function stakeVault() external view returns (IStakeVaultV2);

    /**
     * @notice Returns the open protection for an intent; zero after release or a dispute that took the whole lock.
     * @param _intentHash Protected intent.
     */
    function getProtection(bytes32 _intentHash) external view returns (Protection memory);

    /**
     * @notice Releases every listed protection that is due, at min(lock maturity, confirmed releaseAt). Stake, a
     * taker's or a backer's, returns to its owner's free stake; a deferred payout is transferred to its recipient, so
     * recipients that cannot call the vault still get paid.
     * @dev Callers size batches for the block gas limit and any per-transaction gas cap.
     * @param _intentHashes Protected intents to release; the call reverts if any is missing or not yet due.
     */
    function release(bytes32[] calldata _intentHashes) external;

    /**
     * @notice Records enclave-signed receipt confirmations so their protections release early, and pays out at once
     * each one whose signed releaseAt has passed.
     * @dev Per entry: no open protection emits `ReceiptSkipped(STALE)`; a partially disputed one emits
     * `ReceiptSkipped(PARTIALLY_DISPUTED)`, so a receipt signed before the dispute cannot release the remainder;
     * one already holding a releaseAt emits `ReceiptSkipped(ALREADY_CONFIRMED)`.
     * Skipped entries are not verified, so a skip is not evidence of anything. Otherwise the
     * receipt must match the protection's payment method and nonzero hold reason. An invalid receipt, including
     * one for a protection without a reason, reverts the whole call. A due payout the vault cannot make keeps the
     * releaseAt and emits `ReceiptPayoutFailed` instead of reverting. A confirmed receipt never blocks a dispute.
     * Callers size batches for the block gas limit and any per-transaction gas cap.
     * @param _receipts Signed receipt confirmations, one per protected intent.
     */
    function confirmReceipts(IReceiptVerifier.ReceiptAttestation[] calldata _receipts) external;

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
     * every way: a dispute pays the maker from it, and a release, receipt or waive unlocks it. It locks the release
     * amount, or the relocked remainder after a share dispute, so the maker is never covered by less. What it locks is
     * read when the call lands: a share dispute mined first lowers it, and the backer then backs a hold already proven
     * partly unpaid. The hold's maturity, hold reason and confirmed releaseAt are unchanged.
     * Per entry: no open protection emits `BackingSkipped(STALE)`; one that stake already backs emits
     * `BackingSkipped(NOT_DEFERRED)`; one that `release` can already pay, at its maturity or its confirmed releaseAt,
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
     * disputed; the protection stays open, marked partially disputed, with any confirmed releaseAt cleared, and no
     * receipt can release it early. A share dispute that leaves a remainder must land before maturity and consumes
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
