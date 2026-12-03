// SPDX-License-Identifier: MIT
pragma solidity ^0.8.18;

import {IDisputeVerifier} from "./IDisputeVerifier.sol";
import {IIntentSettlementPolicy} from "./IIntentSettlementPolicy.sol";
import {IPaymentVerifierV2} from "./IPaymentVerifierV2.sol";
import {IStakeVaultV2} from "./IStakeVaultV2.sol";

/// @notice Selects dispute collateral, settles share disputes and ends holds early on fresh payment proofs.
/// Zero windows and non-stake tokens pay now without a record or event.
/// @dev Each batch entry ends in exactly one outcome event for the requested operation. State-based skips are
/// unverified and provide no evidence. If an eligible entry reverts, including for invalid evidence, a failed vault
/// payout or insufficient stake, the whole batch rolls back. Size batches for the block gas limit.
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
    }

    /// @notice Why `release`, `proveHeldPayments`, `submitDisputes` or `backWithStake` skipped an entry.
    enum SkipReason {
        STALE,                    // no open protection: never opened, already released or disputed in full
        PARTIALLY_DISPUTED,       // a share dispute relocked the remainder until maturity; no proof releases it early and
                                  // no second share dispute takes from it
        MATURED,                  // a share dispute that leaves a remainder at or after maturity, or a proof or backing of
                                  // a hold that is already due
        NOT_DEFERRED,             // a backing of a hold that stake already backs
        NOT_DUE                   // a release of a hold that is not yet due
    }

    event ProtectionOpened(bytes32 indexed intentHash, address indexed depositor);
    event ProtectionReleased(bytes32 indexed intentHash);
    event ReleaseSkipped(bytes32 indexed intentHash, SkipReason reason);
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
    event PaymentVerifierUpdated(address indexed previousVerifier, address indexed newVerifier);

    error ZeroAddress();
    error InvalidContract(address dependency);
    error UnauthorizedOrchestrator(address caller);
    error UnauthorizedDepositor(bytes32 intentHash, address caller);
    error InvalidDisputeWindow(uint256 window);
    error OwnershipRenunciationDisabled();
    error PaymentMethodMismatch(bytes32 intentHash, bytes32 expected, bytes32 actual);
    error ReleaseNotCovered(bytes32 intentHash, uint256 releaseAmount, uint256 provenAmount);

    /// @notice Returns the collateral vault.
    function stakeVault() external view returns (IStakeVaultV2);

    /// @notice Returns the open protection for an intent. Closed or unknown intents return a zeroed record.
    function getProtection(bytes32 _intentHash) external view returns (Protection memory);

    /// @notice Releases a hold at maturity or its earlier proven release time. Stake returns to its owner and a
    /// deferred payout goes to its recipient. Skips a missing protection or a hold that is not yet due.
    function release(bytes32[] calldata _intentHashes) external;

    /// @notice Anyone may prove a held payment for the same method that covers the settled release amount.
    /// The proof binds its nullifiers to the order and shortens the hold to its signed window if that ends sooner.
    /// A zero window pays out immediately. A proof that leaves the protection open does not block a dispute.
    /// @dev Skips missing, partially disputed or already due holds. HeldPaymentProven reports the resulting due time.
    function proveHeldPayments(IPaymentVerifierV2.VerifyPaymentData[] calldata _proofs) external;

    /// @notice A depositor may waive their own protection and immediately release the remaining lock.
    /// Existing awards stay claimable. Closed or unknown entries are skipped. Another depositor's open entry reverts.
    function waive(bytes32[] calldata _intentHashes) external;

    /// @notice Pays the deferred recipient now and locks the caller's free stake at the original maturity.
    /// Backs the release amount, or the remaining lock after a share dispute, preserving any early release time.
    /// Skips missing, already backed or already due holds.
    function backWithStake(bytes32[] calldata _intentHashes) external;

    /// @notice Credits the depositor with the whole remaining lock, or for RELEASE_SHARE_CURRENCY,
    /// ⌈lock × min(paymentAmount, releaseAmount) ÷ releaseAmount⌉, with paymentAmount in release-amount units.
    /// @dev Only a surviving remainder triggers RemainderRelocked. It stays locked until maturity with releaseAt cleared.
    /// Skips missing holds, repeat share disputes and shares that would leave a remainder at or after maturity.
    /// A zero share claim reverts only if the entry reaches resolution.
    function submitDisputes(IDisputeVerifier.DisputeAttestation[] calldata _attestations) external;
}
