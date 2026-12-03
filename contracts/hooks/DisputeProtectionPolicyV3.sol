// SPDX-License-Identifier: MIT

pragma solidity ^0.8.18;

import {IIntentSettlementPolicy} from "../interfaces/IIntentSettlementPolicy.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/security/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {IDisputeProtectionPolicyV3} from "../interfaces/IDisputeProtectionPolicyV3.sol";
import {IDisputeVerifier} from "../interfaces/IDisputeVerifier.sol";
import {INullifierRegistry} from "../interfaces/INullifierRegistry.sol";
import {IOrchestratorRegistry} from "../interfaces/IOrchestratorRegistry.sol";
import {IPaymentVerifierV3} from "../interfaces/IPaymentVerifierV3.sol";
import {IPaymentVerifierV2} from "../interfaces/IPaymentVerifierV2.sol";
import {IStakeVaultV2} from "../interfaces/IStakeVaultV2.sol";

/**
 * @title DisputeProtectionPolicyV3
 * @notice Settles OrchestratorV4 payouts against the taker's stake, or defers them, for the signed dispute window.
 * A share dispute pays the maker the unpaid share and relocks any remainder until maturity. Any other dispute
 * pays the whole remaining lock. A fresh payment proof signed by a key the held-proof verifier trusts can shorten
 * the hold. The PaymentVerifier ties the proof to the order.
 * A depositor can waive their protection at any time. Anyone can back a deferred payout with their own stake
 * to pay the recipient immediately. The StakeVaultV2 lock holds the owner, amount and maturity. Canonical USDC only.
 */
contract DisputeProtectionPolicyV3 is IDisputeProtectionPolicyV3, Ownable2Step, ReentrancyGuard {
    /* ============ Structs ============ */

    /// @dev `getProtection` returns V2's leading field order.
    struct ProtectionRecord {
        address depositor;
        bool deferredPayout;
        bool partiallyDisputed;
        uint64 releaseAt;
        bytes32 paymentMethod;
        uint256 releaseAmount;
    }

    /* ============ Constants ============ */

    uint64 public constant MAX_DISPUTE_WINDOW = 180 days;

    /// @notice Dispute currency whose `paymentAmount` is the maker's claim in release-amount (USDC base) units.
    bytes32 public constant RELEASE_SHARE_CURRENCY = keccak256("PEER_RELEASE_SHARE");

    /* ============ State Variables ============ */

    /// @notice Stake custody and lock accounting controlled by this policy.
    IStakeVaultV2 public immutable override stakeVault;

    /// @notice Replay registry for payment-method-scoped dispute nullifiers and their partial-share keys.
    INullifierRegistry public immutable disputeNullifierRegistry;

    /// @notice Orchestrators allowed to call the settlement callbacks.
    IOrchestratorRegistry public immutable orchestratorRegistry;

    /// @notice Verifier used to validate signed dispute evidence. Must be an instance no other policy uses, because a
    /// share claim verified for this policy would pay a whole lock on a policy that ignores the claimed amount.
    IDisputeVerifier public disputeVerifier;

    /// @notice Verifier that checks fresh payment proofs of fulfilled orders and ties them to their order.
    IPaymentVerifierV3 public paymentVerifier;

    /// @dev Open protections keyed by globally unique intent hash; deleted on release or a whole-lock dispute.
    mapping(bytes32 => ProtectionRecord) internal protections;

    /* ============ Constructor ============ */

    /**
     * @notice Creates the policy; authorize it as a vault controller and a dispute-nullifier writer before use.
     * @param _owner Governance owner for policy and dependency configuration.
     * @param _stakeVault Vault holding and locking taker collateral.
     * @param _disputeVerifier Deployed verifier for signed dispute evidence, used by no other policy.
     * @param _paymentVerifier Deployed PaymentVerifier, which checks held payment proofs.
     * @param _disputeNullifierRegistry Dedicated registry that rejects reused dispute nullifiers.
     * @param _orchestratorRegistry Registry of orchestrators allowed to call the settlement callbacks.
     */
    constructor(
        address _owner,
        IStakeVaultV2 _stakeVault,
        IDisputeVerifier _disputeVerifier,
        IPaymentVerifierV3 _paymentVerifier,
        INullifierRegistry _disputeNullifierRegistry,
        IOrchestratorRegistry _orchestratorRegistry
    ) {
        if (_owner == address(0)) revert ZeroAddress();
        _validateDependency(address(_stakeVault));
        _validateDependency(address(_disputeVerifier));
        _validateDependency(address(_paymentVerifier));
        _validateDependency(address(_disputeNullifierRegistry));
        _validateDependency(address(_orchestratorRegistry));
        stakeVault = _stakeVault;
        disputeVerifier = _disputeVerifier;
        paymentVerifier = _paymentVerifier;
        disputeNullifierRegistry = _disputeNullifierRegistry;
        orchestratorRegistry = _orchestratorRegistry;
        _transferOwnership(_owner);
    }

    /* ============ Modifiers ============ */

    modifier onlyOrchestrator() {
        if (!orchestratorRegistry.isOrchestrator(msg.sender)) revert UnauthorizedOrchestrator(msg.sender);
        _;
    }

    /* ============ Lifecycle Functions ============ */

    /// @inheritdoc IIntentSettlementPolicy
    /// @dev Signed settlement data starts with `abi.encode(uint256 disputeWindow)`. Later bytes are ignored.
    /// Zero windows and non-stake tokens pay now.
    function settleIntent(SettlementContext calldata _context)
        external override onlyOrchestrator returns (address deferralVault)
    {
        uint256 window = abi.decode(_context.settlementData, (uint256));
        if (window > MAX_DISPUTE_WINDOW) revert InvalidDisputeWindow(window);
        if (window == 0) return address(0);
        if (_context.token != address(stakeVault.stakeToken())) return address(0);

        address stakeOwner = stakeVault.stakeOwnerOf(_context.taker);
        bool staked = stakeVault.freeStake(stakeOwner) >= _context.releaseAmount;
        protections[_context.intentHash] = ProtectionRecord({
            depositor: _context.depositor,
            deferredPayout: !staked,
            partiallyDisputed: false,
            releaseAt: 0,
            paymentMethod: _context.paymentMethod,
            releaseAmount: _context.releaseAmount
        });
        if (staked) {
            stakeVault.lockStake(stakeOwner, _context.intentHash, _context.releaseAmount, _maturity(uint64(window)));
        } else {
            deferralVault = address(stakeVault);
        }
        emit ProtectionOpened(_context.intentHash, _context.depositor);
    }

    /// @inheritdoc IIntentSettlementPolicy
    function onDeferredPayoutFunded(SettlementContext calldata _context) external override onlyOrchestrator nonReentrant {
        uint64 window = uint64(abi.decode(_context.settlementData, (uint256)));
        stakeVault.fundLock(_context.recipient, _context.intentHash, _context.netAmount, _maturity(window));
    }

    /* ============ Protection Functions ============ */

    /// @inheritdoc IDisputeProtectionPolicyV3
    function release(bytes32[] calldata _intentHashes) external override nonReentrant {
        for (uint256 i = 0; i < _intentHashes.length; i++) {
            _release(_intentHashes[i]);
        }
    }

    /// @inheritdoc IDisputeProtectionPolicyV3
    function submitDisputes(IDisputeVerifier.DisputeAttestation[] calldata _attestations) external override nonReentrant {
        for (uint256 i = 0; i < _attestations.length; i++) {
            _submitDispute(_attestations[i]);
        }
    }

    /// @dev Resolution uses the claim from the DisputeDetails head the verifier checked. After resolveLock the
    /// remainder is the lock owner's free stake, so relocking it cannot fail for lack of stake.
    function _submitDispute(IDisputeVerifier.DisputeAttestation calldata _attestation) internal {
        bytes32 intentHash = _attestation.intentHash;
        ProtectionRecord storage protection = protections[intentHash];
        address depositor = protection.depositor;
        if (depositor == address(0)) {
            emit DisputeSkipped(intentHash, SkipReason.STALE);
            return;
        }

        IDisputeVerifier.DisputeDetails memory details =
            abi.decode(_attestation.data, (IDisputeVerifier.DisputeDetails));
        (address stakeOwner, uint256 lockAmount, uint64 maturesAt) = stakeVault.locks(intentHash);
        uint256 compensatedAmount = lockAmount;
        if (details.paymentCurrency == RELEASE_SHARE_CURRENCY) {
            if (protection.partiallyDisputed) {
                emit DisputeSkipped(intentHash, SkipReason.PARTIALLY_DISPUTED);
                return;
            }
            compensatedAmount = _shareOf(lockAmount, protection.releaseAmount, details.paymentAmount);
            if (compensatedAmount != lockAmount && block.timestamp >= maturesAt) {
                emit DisputeSkipped(intentHash, SkipReason.MATURED);
                return;
            }
        }

        (bytes32 disputeId, bytes32 disputeNullifier) =
            disputeVerifier.verifyDispute(_attestation, protection.paymentMethod);
        uint256 remainder = lockAmount - compensatedAmount;
        if (remainder == 0) {
            delete protections[intentHash];
        } else {
            protection.partiallyDisputed = true;
            protection.releaseAt = 0;
            disputeNullifier = keccak256(abi.encode(RELEASE_SHARE_CURRENCY, disputeNullifier));
        }

        disputeNullifierRegistry.addNullifier(disputeNullifier);
        IStakeVaultV2.Claim[] memory claims = new IStakeVaultV2.Claim[](1);
        claims[0] = IStakeVaultV2.Claim({beneficiary: depositor, amount: compensatedAmount});
        stakeVault.resolveLock(intentHash, claims);

        emit DisputeResolved(intentHash, stakeOwner, depositor, compensatedAmount, disputeId);
        if (remainder != 0) {
            stakeVault.lockStake(stakeOwner, intentHash, remainder, maturesAt);
            emit RemainderRelocked(intentHash, stakeOwner, remainder, maturesAt);
        }
    }

    /// @inheritdoc IDisputeProtectionPolicyV3
    function proveHeldPayments(IPaymentVerifierV2.VerifyPaymentData[] calldata _proofs) external override nonReentrant {
        for (uint256 i = 0; i < _proofs.length; i++) {
            _proveHeldPayment(_proofs[i]);
        }
    }

    /// @inheritdoc IDisputeProtectionPolicyV3
    function waive(bytes32[] calldata _intentHashes) external override nonReentrant {
        for (uint256 i = 0; i < _intentHashes.length; i++) {
            bytes32 intentHash = _intentHashes[i];
            ProtectionRecord storage protection = protections[intentHash];
            address depositor = protection.depositor;
            if (depositor == address(0)) {
                emit WaiveSkipped(intentHash);
                continue;
            }
            if (msg.sender != depositor) revert UnauthorizedDepositor(intentHash, msg.sender);

            emit ProtectionWaived(intentHash, depositor);
            _closeProtection(intentHash, protection.deferredPayout);
        }
    }

    /// @inheritdoc IDisputeProtectionPolicyV3
    /// @dev A staked lock backs the release amount, as one opened at settlement does; after a share dispute only the
    /// relocked remainder is left to back. The payout leaves before the stake is locked because both use the intent's
    /// lock id; a backer without enough free stake reverts the whole call, payout included.
    function backWithStake(bytes32[] calldata _intentHashes) external override nonReentrant {
        for (uint256 i = 0; i < _intentHashes.length; i++) {
            bytes32 intentHash = _intentHashes[i];
            ProtectionRecord storage protection = protections[intentHash];
            (, uint256 lockAmount, uint64 maturesAt) = stakeVault.locks(intentHash);
            (bool skipped, SkipReason reason) = _shouldSkipBacking(protection, maturesAt);
            if (skipped) {
                emit BackingSkipped(intentHash, reason);
                continue;
            }
            uint256 backing = protection.partiallyDisputed ? lockAmount : protection.releaseAmount;

            protection.deferredPayout = false;
            stakeVault.payOutLock(intentHash);
            stakeVault.lockStake(msg.sender, intentHash, backing, maturesAt);
            emit ProtectionBacked(intentHash, msg.sender, backing);
        }
    }

    /* ============ Governance Functions ============ */

    /**
     * @notice GOVERNANCE ONLY: Replaces the verifier used for future dispute submissions. Never share it with
     * another policy (see `disputeVerifier`).
     * @param _verifier New non-zero deployed dispute verifier.
     */
    function setDisputeVerifier(address _verifier) external onlyOwner {
        _validateDependency(_verifier);
        address previousVerifier = address(disputeVerifier);
        disputeVerifier = IDisputeVerifier(_verifier);
        emit DisputeVerifierUpdated(previousVerifier, _verifier);
    }

    /**
     * @notice GOVERNANCE ONLY: Replaces the verifier for held payment proofs. It must read the bindings fulfilment
     * wrote and be able to write to that registry to bind new keys. Rotation invalidates unsubmitted proofs signed
     * for the previous verifier through this policy.
     * @param _verifier New non-zero deployed PaymentVerifier.
     */
    function setPaymentVerifier(address _verifier) external onlyOwner {
        _validateDependency(_verifier);
        address previousVerifier = address(paymentVerifier);
        paymentVerifier = IPaymentVerifierV3(_verifier);
        emit PaymentVerifierUpdated(previousVerifier, _verifier);
    }

    /**
     * @notice Disables ownership renunciation so governed safety controls cannot become unreachable.
     */
    function renounceOwnership() public view override onlyOwner {
        revert OwnershipRenunciationDisabled();
    }

    /* ============ View Functions ============ */

    /// @inheritdoc IDisputeProtectionPolicyV3
    function getProtection(bytes32 _intentHash) external view override returns (Protection memory) {
        ProtectionRecord storage protection = protections[_intentHash];
        return Protection({
            depositor: protection.depositor,
            deferredPayout: protection.deferredPayout,
            paymentMethod: protection.paymentMethod,
            releaseAt: protection.releaseAt,
            releaseAmount: protection.releaseAmount,
            partiallyDisputed: protection.partiallyDisputed
        });
    }

    /* ============ Internal Functions ============ */

    function _release(bytes32 _intentHash) internal {
        ProtectionRecord storage protection = protections[_intentHash];
        if (protection.depositor == address(0)) {
            emit ReleaseSkipped(_intentHash, SkipReason.STALE);
            return;
        }

        (,, uint64 maturesAt) = stakeVault.locks(_intentHash);
        if (block.timestamp < _dueAt(protection, maturesAt)) {
            emit ReleaseSkipped(_intentHash, SkipReason.NOT_DUE);
            return;
        }

        _closeProtection(_intentHash, protection.deferredPayout);
    }

    /// @dev Deletes the record, calls payOutLock for a deferred payout or unlockStake for stake, then emits ProtectionReleased.
    function _closeProtection(bytes32 _intentHash, bool _deferredPayout) internal {
        delete protections[_intentHash];
        if (_deferredPayout) {
            stakeVault.payOutLock(_intentHash);
        } else {
            stakeVault.unlockStake(_intentHash);
        }
        emit ProtectionReleased(_intentHash);
    }

    /// @dev Whether stake can no longer replace a hold's deferred payout.
    function _shouldSkipBacking(ProtectionRecord storage _protection, uint64 _maturesAt)
        internal view returns (bool skipped, SkipReason reason)
    {
        if (_protection.depositor == address(0)) return (true, SkipReason.STALE);
        if (!_protection.deferredPayout) return (true, SkipReason.NOT_DEFERRED);
        if (block.timestamp >= _dueAt(_protection, _maturesAt)) return (true, SkipReason.MATURED);
    }

    /// @dev A hold is due at its proven release time, or at maturity if no proof shortened it.
    function _dueAt(ProtectionRecord storage _protection, uint64 _maturesAt) internal view returns (uint64) {
        uint64 releaseAt = _protection.releaseAt;
        return releaseAt == 0 ? _maturesAt : releaseAt;
    }

    /// @dev State-based skips happen before verification. An eligible entry that reverts rolls back the batch.
    function _proveHeldPayment(IPaymentVerifierV2.VerifyPaymentData calldata _proof) internal {
        bytes32 intentHash = _proof.intentHash;
        ProtectionRecord storage protection = protections[intentHash];
        (,, uint64 maturesAt) = stakeVault.locks(intentHash);
        uint64 dueAt = _dueAt(protection, maturesAt);
        (bool skipped, SkipReason reason) = _shouldSkipProof(protection, dueAt);
        if (skipped) {
            emit ProofSkipped(intentHash, reason);
            return;
        }

        (IPaymentVerifierV2.PaymentVerificationResultV2 memory result, bytes memory settlementData) =
            paymentVerifier.verifyHeldPayment(_proof);
        if (result.payment.method != protection.paymentMethod) {
            revert PaymentMethodMismatch(intentHash, protection.paymentMethod, result.payment.method);
        }
        if (result.releaseAmount < protection.releaseAmount) {
            revert ReleaseNotCovered(intentHash, protection.releaseAmount, result.releaseAmount);
        }

        uint256 window = abi.decode(settlementData, (uint256));
        if (window >= dueAt - block.timestamp) {
            emit HeldPaymentProven(intentHash, dueAt);
            return;
        }
        uint64 releaseAt = uint64(block.timestamp + window);
        emit HeldPaymentProven(intentHash, releaseAt);
        if (window == 0) {
            _closeProtection(intentHash, protection.deferredPayout);
        } else {
            protection.releaseAt = releaseAt;
        }
    }

    /// @dev Skip verification when no protection is open, a share dispute fixed the remainder's maturity,
    /// or the hold is already due.
    function _shouldSkipProof(ProtectionRecord storage _protection, uint64 _dueTime)
        internal view returns (bool skipped, SkipReason reason)
    {
        if (_protection.depositor == address(0)) return (true, SkipReason.STALE);
        if (_protection.partiallyDisputed) return (true, SkipReason.PARTIALLY_DISPUTED);
        if (block.timestamp >= _dueTime) return (true, SkipReason.MATURED);
    }

    /**
     * @dev The maker's share of a lock for a share dispute. The claim is capped at the release amount, so the
     * rounded-up result never exceeds the lock. An open protection always has a nonzero release amount, because the
     * vault rejects zero-amount locks.
     */
    function _shareOf(uint256 _lockAmount, uint256 _releaseAmount, uint256 _claim) internal pure returns (uint256) {
        return Math.mulDiv(_lockAmount, Math.min(_claim, _releaseAmount), _releaseAmount, Math.Rounding.Up);
    }

    function _validateDependency(address _dependency) internal view {
        if (_dependency == address(0)) revert ZeroAddress();
        if (_dependency.code.length == 0) revert InvalidContract(_dependency);
    }

    function _maturity(uint64 _window) internal view returns (uint64) {
        return uint64(block.timestamp) + _window;
    }
}
