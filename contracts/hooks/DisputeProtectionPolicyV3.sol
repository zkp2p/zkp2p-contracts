// SPDX-License-Identifier: MIT

pragma solidity ^0.8.18;

import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/security/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {IDisputeProtectionPolicyV3} from "../interfaces/IDisputeProtectionPolicyV3.sol";
import {IDisputeVerifier} from "../interfaces/IDisputeVerifier.sol";
import {IIntentSettlementPolicy} from "../interfaces/IIntentSettlementPolicy.sol";
import {INullifierRegistry} from "../interfaces/INullifierRegistry.sol";
import {IOrchestratorRegistry} from "../interfaces/IOrchestratorRegistry.sol";
import {IPaymentVerifierV3} from "../interfaces/IPaymentVerifierV3.sol";
import {IPaymentVerifierV2} from "../interfaces/IPaymentVerifierV2.sol";
import {IStakeVaultV2} from "../interfaces/IStakeVaultV2.sol";

/**
 * @title DisputeProtectionPolicyV3
 * @notice Settles OrchestratorV4 payouts against the taker's stake, or defers them, for the signed dispute window.
 * A proven dispute pays the maker only the unpaid share of the release. A hold settled with a nonzero hold reason
 * ends early on an enclave-signed fresh proof of the same order's payment whose own dispute window ends sooner;
 * the PaymentVerifier checks it and ties the fresh payment to the order. A depositor can
 * waive their own protection at any time. Anyone can put their own stake behind a deferred payout, which then goes to
 * its recipient while the stake stays locked until the hold's maturity.
 * @dev DisputeProtectionPolicyV2 plus the settled release amount, which makes share disputes possible, and a releaseAt
 * per protection, set by a held payment proof, which makes it due at min(lock maturity, releaseAt). A share dispute pays the maker's
 * share and relocks the paid remainder until maturity, so the paid part stays disputable; a full dispute stays
 * possible until the protection is paid out. The StakeVaultV2 lock under the intent hash holds owner, amount and
 * maturity. Canonical USDC only.
 */
contract DisputeProtectionPolicyV3 is IDisputeProtectionPolicyV3, Ownable2Step, ReentrancyGuard {
    /* ============ Structs ============ */

    /// @dev Storage layout of a protection; the first four fields share one slot, so recording a releaseAt rewrites a
    /// warm slot instead of initializing a new one. `getProtection` returns it in V2's leading order.
    struct ProtectionRecord {
        address depositor;
        bool deferredPayout;
        bool partiallyDisputed;
        uint64 releaseAt;
        bytes32 paymentMethod;
        uint256 releaseAmount;
        bytes32 holdReason;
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
    /// @dev The first signed word is the dispute window. If a complete second word is present, it is the opaque
    /// hold reason. Later bytes are ignored. Zero windows and non-stake tokens pay now.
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
            releaseAmount: _context.releaseAmount,
            holdReason: _context.settlementData.length >= 64 ? bytes32(_context.settlementData[32:64]) : bytes32(0)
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
            _closeAndPay(intentHash, protection.deferredPayout);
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
            (bool skipped, SkipReason reason) = _backingSkip(protection, maturesAt);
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

    /// @inheritdoc IDisputeProtectionPolicyV3
    function submitDispute(IDisputeVerifier.DisputeAttestation calldata _attestation) external override nonReentrant {
        if (protections[_attestation.intentHash].depositor == address(0)) {
            revert ProtectionNotFound(_attestation.intentHash);
        }
        _submitDispute(_attestation);
    }

    /// @inheritdoc IDisputeProtectionPolicyV3
    function submitDisputes(IDisputeVerifier.DisputeAttestation[] calldata _attestations) external override nonReentrant {
        for (uint256 i = 0; i < _attestations.length; i++) {
            (bool skipped, SkipReason reason) = _disputeSkip(_attestations[i]);
            if (skipped) {
                emit DisputeSkipped(_attestations[i].intentHash, reason);
            } else {
                _submitDispute(_attestations[i]);
            }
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
     * @notice GOVERNANCE ONLY: Replaces the verifier for future held payment proofs. It must write to the nullifier
     * registry that payment methods are routed through, or no proof finds its order's fulfilment. Rotating it
     * invalidates proofs signed for the previous verifier but not yet submitted.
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
            partiallyDisputed: protection.partiallyDisputed,
            holdReason: protection.holdReason
        });
    }

    /* ============ Internal Functions ============ */

    /// @dev Reads the claim from the `DisputeDetails` head of the evidence data. The verifier has already checked
    /// that data against the signed hash, and `DisputeDetails` is static, so it is the head of every layout a
    /// DisputeVerifier accepts. Right after `resolveLock` the remainder is the lock owner's free stake (the taker's
    /// stake owner, a backer, or the payout recipient that `fundLock` credited), so relocking it cannot fail for lack
    /// of stake.
    function _submitDispute(IDisputeVerifier.DisputeAttestation calldata _attestation) internal {
        bytes32 intentHash = _attestation.intentHash;
        ProtectionRecord memory protection = protections[intentHash];
        (bytes32 disputeId, bytes32 disputeNullifier) =
            disputeVerifier.verifyDispute(_attestation, protection.paymentMethod);
        IDisputeVerifier.DisputeDetails memory details =
            abi.decode(_attestation.data, (IDisputeVerifier.DisputeDetails));

        (address lockOwner, uint256 lockAmount, uint64 maturesAt) = stakeVault.locks(intentHash);
        uint256 compensatedAmount = lockAmount;
        if (details.paymentCurrency == RELEASE_SHARE_CURRENCY) {
            if (protection.partiallyDisputed) revert AlreadyPartiallyDisputed(intentHash);
            compensatedAmount = _shareOf(lockAmount, protection.releaseAmount, details.paymentAmount);
            if (compensatedAmount == 0) revert ZeroClaim();
        }
        uint256 remainder = lockAmount - compensatedAmount;
        if (remainder != 0 && block.timestamp >= maturesAt) revert ProtectionMatured(intentHash, maturesAt);

        if (remainder == 0) {
            delete protections[intentHash];
        } else {
            ProtectionRecord storage record = protections[intentHash];
            record.partiallyDisputed = true;
            record.releaseAt = 0;
            disputeNullifier = keccak256(abi.encode(RELEASE_SHARE_CURRENCY, disputeNullifier));
        }

        disputeNullifierRegistry.addNullifier(disputeNullifier);
        IStakeVaultV2.Claim[] memory claims = new IStakeVaultV2.Claim[](1);
        claims[0] = IStakeVaultV2.Claim({beneficiary: protection.depositor, amount: compensatedAmount});
        stakeVault.resolveLock(intentHash, claims);
        if (remainder != 0) stakeVault.lockStake(lockOwner, intentHash, remainder, maturesAt);

        emit DisputeResolved(intentHash, lockOwner, protection.depositor, compensatedAmount, disputeId);
        if (remainder != 0) emit RemainderRelocked(intentHash, lockOwner, remainder, maturesAt);
    }

    /// @dev Whether a batch entry describes a hold that can no longer take it, as another transaction may have left it.
    /// The entry is not verified yet, and a skip changes nothing.
    function _disputeSkip(IDisputeVerifier.DisputeAttestation calldata _attestation)
        internal view returns (bool skipped, SkipReason reason)
    {
        ProtectionRecord storage protection = protections[_attestation.intentHash];
        if (protection.depositor == address(0)) return (true, SkipReason.STALE);

        IDisputeVerifier.DisputeDetails memory details =
            abi.decode(_attestation.data, (IDisputeVerifier.DisputeDetails));
        if (details.paymentCurrency != RELEASE_SHARE_CURRENCY) return (false, reason);
        if (protection.partiallyDisputed) return (true, SkipReason.PARTIALLY_DISPUTED);

        (, uint256 lockAmount, uint64 maturesAt) = stakeVault.locks(_attestation.intentHash);
        bool leavesRemainder = _shareOf(lockAmount, protection.releaseAmount, details.paymentAmount) != lockAmount;
        if (leavesRemainder && block.timestamp >= maturesAt) return (true, SkipReason.MATURED);
    }

    /// @dev Whether stake can no longer replace a hold's deferred payout.
    function _backingSkip(ProtectionRecord storage _protection, uint64 _maturesAt)
        internal view returns (bool skipped, SkipReason reason)
    {
        if (_protection.depositor == address(0)) return (true, SkipReason.STALE);
        if (!_protection.deferredPayout) return (true, SkipReason.NOT_DEFERRED);
        if (block.timestamp >= _dueAt(_protection, _maturesAt)) return (true, SkipReason.MATURED);
    }

    /// @dev When anyone may release the hold: the release time a held payment proof set when that is earlier, else its
    /// maturity.
    function _dueAt(ProtectionRecord storage _protection, uint64 _maturesAt) internal view returns (uint64) {
        uint64 releaseAt = _protection.releaseAt;
        return releaseAt != 0 && releaseAt < _maturesAt ? releaseAt : _maturesAt;
    }

    function _release(bytes32 _intentHash) internal {
        ProtectionRecord storage protection = protections[_intentHash];
        if (protection.depositor == address(0)) revert ProtectionNotFound(_intentHash);

        (,, uint64 maturesAt) = stakeVault.locks(_intentHash);
        uint64 dueAt = _dueAt(protection, maturesAt);
        if (block.timestamp < dueAt) revert NotMatured(dueAt, uint64(block.timestamp));

        _closeAndPay(_intentHash, protection.deferredPayout);
    }

    function _closeAndPay(bytes32 _intentHash, bool _deferredPayout) internal {
        delete protections[_intentHash];
        if (_deferredPayout) {
            stakeVault.payOutLock(_intentHash);
        } else {
            stakeVault.unlockStake(_intentHash);
        }
        emit ProtectionReleased(_intentHash);
    }

    /**
     * @dev Skips, unverified, entries whose protection state decides them, so one never sinks a keeper's batch. A
     * verified proof moves the release to now plus its own window when that is sooner than the current due time; a
     * zero window pays out now, unless the vault cannot make the payout.
     */
    function _proveHeldPayment(IPaymentVerifierV2.VerifyPaymentData calldata _proof) internal {
        bytes32 intentHash = _proof.intentHash;
        ProtectionRecord storage protection = protections[intentHash];
        (,, uint64 maturesAt) = stakeVault.locks(intentHash);
        (bool skipped, SkipReason reason) = _proofSkip(protection, maturesAt);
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

        uint64 dueAt = _dueAt(protection, maturesAt);
        uint256 window = abi.decode(settlementData, (uint256));
        if (window >= dueAt - block.timestamp) {
            emit HeldPaymentProven(intentHash, dueAt);
            return;
        }
        uint64 releaseAt = uint64(block.timestamp + window);
        emit HeldPaymentProven(intentHash, releaseAt);
        if (window == 0) {
            if (_tryPayOut(intentHash)) return;
            emit EarlyPayoutFailed(intentHash);
        }
        protection.releaseAt = releaseAt;
    }

    /// @dev Whether a hold can no longer end early: a share dispute fixed the remainder's maturity, it was settled
    /// without a hold reason (a default chargeback hold), or `release` can already pay it.
    function _proofSkip(ProtectionRecord storage _protection, uint64 _maturesAt)
        internal view returns (bool skipped, SkipReason reason)
    {
        if (_protection.depositor == address(0)) return (true, SkipReason.STALE);
        if (_protection.partiallyDisputed) return (true, SkipReason.PARTIALLY_DISPUTED);
        if (_protection.holdReason == bytes32(0)) return (true, SkipReason.NOT_RELEASABLE);
        if (block.timestamp >= _dueAt(_protection, _maturesAt)) return (true, SkipReason.MATURED);
    }

    /**
     * @dev Closes the protection and hands the whole lock to its owner. If the vault call fails, for example because
     * the payout recipient cannot receive the token, the protection is restored and false returned.
     */
    function _tryPayOut(bytes32 _intentHash) internal returns (bool paid) {
        ProtectionRecord memory protection = protections[_intentHash];
        delete protections[_intentHash];
        if (protection.deferredPayout) {
            try stakeVault.payOutLock(_intentHash) {
                paid = true;
            } catch {}
        } else {
            try stakeVault.unlockStake(_intentHash) {
                paid = true;
            } catch {}
        }

        if (paid) {
            emit ProtectionReleased(_intentHash);
        } else {
            protections[_intentHash] = protection;
        }
    }

    /**
     * @dev The maker's share of a lock for a share dispute. The claim is capped at the release amount, so the
     * rounded-up result never exceeds the lock. An open protection always has a nonzero release amount, because the
     * vault rejects zero-amount locks.
     */
    function _shareOf(uint256 _lockAmount, uint256 _releaseAmount, uint256 _claim) internal pure returns (uint256) {
        return Math.mulDiv(_lockAmount, Math.min(_claim, _releaseAmount), _releaseAmount, Math.Rounding.Up);
    }

    function _maturity(uint64 _window) internal view returns (uint64) {
        return uint64(block.timestamp) + _window;
    }

    function _validateDependency(address _dependency) internal view {
        if (_dependency == address(0)) revert ZeroAddress();
        if (_dependency.code.length == 0) revert InvalidContract(_dependency);
    }
}
