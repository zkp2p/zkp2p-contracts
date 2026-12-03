// SPDX-License-Identifier: MIT
pragma solidity ^0.8.18;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {EscrowV2} from "contracts/EscrowV2.sol";
import {IEscrowV2} from "contracts/interfaces/IEscrowV2.sol";
import {DisputeProtectionPolicyV3} from "contracts/hooks/DisputeProtectionPolicyV3.sol";
import {IDisputeProtectionPolicyV3 as P} from "contracts/interfaces/IDisputeProtectionPolicyV3.sol";
import {IDisputeVerifier} from "contracts/interfaces/IDisputeVerifier.sol";
import {IIntentSettlementPolicy as S} from "contracts/interfaces/IIntentSettlementPolicy.sol";
import {IStakeVaultV2} from "contracts/interfaces/IStakeVaultV2.sol";
import {StakeVaultV2} from "contracts/StakeVaultV2.sol";
import {USDCMock} from "contracts/mocks/USDCMock.sol";
import {NullifierRegistry} from "contracts/registries/NullifierRegistry.sol";
import {NullifierRegistryV2} from "contracts/registries/NullifierRegistryV2.sol";
import {NullifierRegistryV3} from "contracts/registries/NullifierRegistryV3.sol";
import {OrchestratorRegistry} from "contracts/registries/OrchestratorRegistry.sol";
import {DisputeVerifierV2} from "contracts/unifiedVerifier/DisputeVerifierV2.sol";
import {PaymentVerifier} from "contracts/unifiedVerifier/PaymentVerifier.sol";
import {INullifierRegistryV2} from "contracts/interfaces/INullifierRegistryV2.sol";
import {AttestationVerifierMock} from "../../mocks/AttestationVerifierMock.sol";
import {BlacklistTokenMock} from "../../mocks/BlacklistTokenMock.sol";
import {PayoutHookTokenMock} from "../../mocks/PayoutHookTokenMock.sol";
import {ReentrantPayoutRecipientMock} from "../../mocks/ReentrantPayoutRecipientMock.sol";

/// @notice A payout recipient with no code path into the vault.
contract VaultUnawareRecipient {}

contract DisputeProtectionPolicyV3Test is Test {

    /// @dev A single dispute is a list of one.
    function _one(IDisputeVerifier.DisputeAttestation memory attestation)
        internal
        pure
        returns (IDisputeVerifier.DisputeAttestation[] memory list)
    {
        list = new IDisputeVerifier.DisputeAttestation[](1);
        list[0] = attestation;
    }

    function _submit(IDisputeVerifier.DisputeAttestation memory attestation) internal {
        policy.submitDisputes(_one(attestation));
    }

    event ProtectionOpened(bytes32 indexed intentHash, address indexed depositor);
    event ReleaseSkipped(bytes32 indexed intentHash, P.SkipReason reason);
    event ProtectionReleased(bytes32 indexed intentHash);
    event ProtectionWaived(bytes32 indexed intentHash, address indexed depositor);
    event WaiveSkipped(bytes32 indexed intentHash);
    event DisputeResolved(
        bytes32 indexed intentHash,
        address indexed stakeOwner,
        address indexed depositor,
        uint256 compensatedAmount,
        bytes32 disputeId
    );
    event RemainderRelocked(bytes32 indexed intentHash, address indexed owner, uint256 amount, uint64 maturesAt);
    event DisputeSkipped(bytes32 indexed intentHash, P.SkipReason reason);
    event ProtectionBacked(bytes32 indexed intentHash, address indexed stakeOwner, uint256 amount);
    event BackingSkipped(bytes32 indexed intentHash, P.SkipReason reason);
    event DisputeVerifierUpdated(address indexed previousVerifier, address indexed newVerifier);

    uint64 internal constant START = 1000;
    uint64 internal constant WINDOW = 14 days;
    uint64 internal constant MATURES_AT = START + WINDOW;
    uint256 internal constant GROSS = 100e6;
    uint256 internal constant NET = 99.05e6;
    uint256 internal constant DEFERRED_SHARE = 23_772_000; // ⌈99.05 × 24 ÷ 100⌉ USDC, exact
    bytes32 internal constant METHOD = keccak256("paypal");
    bytes32 internal constant USD = keccak256("USD");
    bytes32 internal constant SHARE = keccak256("PEER_RELEASE_SHARE");
    bytes32 internal constant ID = keccak256("intent");
    bytes32 internal constant ID2 = keccak256("second");
    bytes32 internal constant REVERSAL_ID = keccak256("reversal-case");
    address internal constant TAKER = address(0x11);
    address internal constant RECIPIENT = address(0x22);
    address internal constant DEPOSITOR = address(0x33);
    address internal constant STRANGER = address(0x44);
    address internal constant BACKER = address(0x55);
    string internal constant REENTRANT_CALL = "ReentrancyGuard: reentrant call";
    string internal constant BLACKLISTED = "Blacklistable: account is blacklisted";

    IERC20 internal token;
    StakeVaultV2 internal vault;
    DisputeProtectionPolicyV3 internal policy;
    DisputeVerifierV2 internal verifier;
    PaymentVerifier internal paymentVerifier;
    NullifierRegistry internal disputes;
    NullifierRegistryV3 internal payments;
    OrchestratorRegistry internal orchestrators;

    function setUp() public {
        vm.warp(START);
        _deploy(new USDCMock(100_000e6, "USDC", "USDC"));
    }

    /* ============ Harness ============ */

    function _deploy(IERC20 _token) internal {
        token = _token;
        vault = new StakeVaultV2(address(this), token);
        payments = new NullifierRegistryV3(new NullifierRegistryV2(new NullifierRegistry()));
        payments.addWritePermission(address(this));
        disputes = new NullifierRegistry();
        verifier = new DisputeVerifierV2(address(this), payments, new AttestationVerifierMock());
        orchestrators = new OrchestratorRegistry();
        orchestrators.addOrchestrator(address(this));
        paymentVerifier = new PaymentVerifier(
            orchestrators, INullifierRegistryV2(address(payments)), new AttestationVerifierMock(), new AttestationVerifierMock()
        );
        policy = new DisputeProtectionPolicyV3(address(this), vault, verifier, paymentVerifier, disputes, orchestrators);
        disputes.addWritePermission(address(policy));
        vault.setController(address(policy), true);
    }

    function _context(bytes32 id, address recipient) internal view returns (S.SettlementContext memory) {
        return S.SettlementContext(
            id, address(token), TAKER, recipient, DEPOSITOR, METHOD, GROSS, NET, abi.encode(uint256(WINDOW))
        );
    }

    function _stake(address owner, uint256 amount) internal {
        token.transfer(owner, amount);
        vm.startPrank(owner);
        token.approve(address(vault), amount);
        vault.depositStake(amount);
        vm.stopPrank();
    }

    function _settleStaked(bytes32 id) internal {
        _stake(TAKER, GROSS);
        assertEq(policy.settleIntent(_context(id, RECIPIENT)), address(0));
    }

    function _settleDeferred(bytes32 id, address recipient) internal {
        S.SettlementContext memory context = _context(id, recipient);
        assertEq(policy.settleIntent(context), address(vault));
        token.transfer(address(vault), NET);
        policy.onDeferredPayoutFunded(context);
    }

    function _disputeId(bytes32 id) internal pure returns (bytes32) {
        return keccak256(abi.encode("dispute", id));
    }

    function _dispute(bytes32 id, uint256 amount, bytes32 currency)
        internal
        returns (IDisputeVerifier.DisputeAttestation memory)
    {
        return _dispute(id, amount, currency, _disputeId(id));
    }

    function _dispute(bytes32 id, uint256 amount, bytes32 currency, bytes32 disputeId)
        internal
        returns (IDisputeVerifier.DisputeAttestation memory)
    {
        bytes32 nullifier = keccak256(abi.encode("payment", id));
        if (payments.intentHashByNullifier(nullifier) == bytes32(0)) payments.addNullifier(nullifier, id);
        bytes32[] memory candidates = new bytes32[](1);
        candidates[0] = nullifier;
        bytes memory data = abi.encode(
            IDisputeVerifier.DisputeDetails(METHOD, keccak256("payment-id"), disputeId, amount, currency), candidates
        );
        return IDisputeVerifier.DisputeAttestation(id, keccak256(data), new bytes[](0), data);
    }

    function _assertOpen(bytes32 id, bool open) internal view {
        assertEq(policy.getProtection(id).depositor != address(0), open);
    }

    function _assertPartiallyDisputed(bytes32 id, bool deferredPayout) internal view {
        P.Protection memory protection = policy.getProtection(id);
        assertEq(protection.depositor, DEPOSITOR);
        assertEq(protection.deferredPayout, deferredPayout);
        assertEq(protection.paymentMethod, METHOD);
        assertEq(protection.releaseAt, 0);
        assertEq(protection.releaseAmount, GROSS);
        assertTrue(protection.partiallyDisputed);
    }

    function _assertLock(bytes32 id, address owner, uint256 amount, uint256 maturesAt) internal view {
        (address lockOwner, uint256 lockAmount, uint64 lockMaturity) = vault.locks(id);
        assertEq(lockOwner, owner);
        assertEq(lockAmount, amount);
        assertEq(lockMaturity, maturesAt);
    }

    /// @dev The vault holds exactly its liabilities and the policy holds nothing.
    function _assertNothingStranded() internal view {
        assertEq(token.balanceOf(address(vault)), vault.totalAccounted());
        assertEq(token.balanceOf(address(policy)), 0);
        assertEq(vault.claimable(address(policy)), 0);
    }

    function _expectReleaseSkip(bytes32 id, P.SkipReason reason) internal {
        vm.expectEmit(true, false, false, true, address(policy));
        emit ReleaseSkipped(id, reason);
    }

    function _ids(bytes32 id) internal pure returns (bytes32[] memory ids) {
        ids = new bytes32[](1);
        ids[0] = id;
    }

    /* ============ Settlement ============ */

    function test_SettleStoresReleaseAmountOnStakedLock() public {
        _stake(TAKER, GROSS);
        vm.expectEmit(true, true, false, true, address(policy));
        emit ProtectionOpened(ID, DEPOSITOR);
        assertEq(policy.settleIntent(_context(ID, RECIPIENT)), address(0));

        P.Protection memory protection = policy.getProtection(ID);
        assertEq(protection.depositor, DEPOSITOR);
        assertFalse(protection.deferredPayout);
        assertEq(protection.paymentMethod, METHOD);
        assertEq(protection.releaseAt, 0);
        assertEq(protection.releaseAmount, GROSS);
        assertFalse(protection.partiallyDisputed);
        _assertLock(ID, TAKER, GROSS, MATURES_AT);
    }

    function test_SettleStoresReleaseAmountOnDeferredPayout() public {
        vm.recordLogs();
        _settleDeferred(ID, RECIPIENT);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 policyLogCount;
        for (uint256 index; index < logs.length; ++index) {
            if (logs[index].emitter == address(policy)) ++policyLogCount;
        }
        assertEq(policyLogCount, 1);

        P.Protection memory protection = policy.getProtection(ID);
        assertEq(protection.depositor, DEPOSITOR);
        assertTrue(protection.deferredPayout);
        assertEq(protection.paymentMethod, METHOD);
        assertEq(protection.releaseAt, 0);
        assertEq(protection.releaseAmount, GROSS);
        assertFalse(protection.partiallyDisputed);
        _assertLock(ID, RECIPIENT, NET, MATURES_AT);
    }

    /// @dev A reader that decodes V2's `(depositor, deferredPayout, paymentMethod)` positionally stays correct.
    function test_GetProtectionKeepsV2LeadingOrder() public {
        _settleDeferred(ID, RECIPIENT);
        (bool success, bytes memory returned) =
            address(policy).staticcall(abi.encodeWithSignature("getProtection(bytes32)", ID));
        assertTrue(success);
        assertEq(returned.length, 6 * 32);
        (address depositor, bool deferredPayout, bytes32 paymentMethod) = abi.decode(returned, (address, bool, bytes32));
        assertEq(depositor, DEPOSITOR);
        assertTrue(deferredPayout);
        assertEq(paymentMethod, METHOD);
    }

    function test_SettlementZeroWindowCreatesNoRecord() public {
        S.SettlementContext memory context = _context(ID, RECIPIENT);
        context.settlementData = abi.encode(uint256(0));
        vm.recordLogs();
        vm.record();
        assertEq(policy.settleIntent(context), address(0));
        (, bytes32[] memory writes) = vm.accesses(address(policy));
        assertEq(writes.length, 0);
        assertEq(vm.getRecordedLogs().length, 0);
        _assertOpen(ID, false);
    }

    function test_NonStakeTokenCreatesNoRecord() public {
        S.SettlementContext memory context = _context(ID, RECIPIENT);
        context.token = STRANGER;
        vm.recordLogs();
        assertEq(policy.settleIntent(context), address(0));
        assertEq(vm.getRecordedLogs().length, 0);
        _assertOpen(ID, false);
    }

    function test_SettlementWindowBounded() public {
        S.SettlementContext memory context = _context(ID, RECIPIENT);
        context.settlementData = abi.encode(uint256(180 days + 1));
        vm.expectRevert(abi.encodeWithSelector(P.InvalidDisputeWindow.selector, 180 days + 1));
        policy.settleIntent(context);
        assertEq(policy.MAX_DISPUTE_WINDOW(), 180 days);

        _stake(TAKER, GROSS);
        context.settlementData = abi.encode(uint256(180 days));
        policy.settleIntent(context);
        _assertLock(ID, TAKER, GROSS, START + 180 days);
    }

    function test_LifecycleEntrypointsRequireAuthorizedOrchestrator() public {
        S.SettlementContext memory context = _context(ID, RECIPIENT);
        vm.startPrank(STRANGER);
        vm.expectRevert(abi.encodeWithSelector(P.UnauthorizedOrchestrator.selector, STRANGER));
        policy.settleIntent(context);
        vm.expectRevert(abi.encodeWithSelector(P.UnauthorizedOrchestrator.selector, STRANGER));
        policy.onDeferredPayoutFunded(context);
        vm.stopPrank();
    }

    /* ============ Full disputes: whole lock (V2 parity) ============ */

    function test_FiatDisputeOnStakePaysWholeLock() public {
        _settleStaked(ID);
        IDisputeVerifier.DisputeAttestation memory attestation = _dispute(ID, 100, USD);
        vm.expectEmit(true, true, true, true, address(policy));
        emit DisputeResolved(ID, TAKER, DEPOSITOR, GROSS, _disputeId(ID));
        _submit(attestation);

        assertEq(vault.claimable(DEPOSITOR), GROSS);
        assertEq(vault.stakeBalance(TAKER), 0);
        _assertOpen(ID, false);
        _assertLock(ID, address(0), 0, 0);
        assertTrue(disputes.isNullified(keccak256(abi.encodePacked(METHOD, _disputeId(ID)))));
        _assertNothingStranded();
    }

    function test_FiatDisputeOnDeferredPaysWholeLock() public {
        _settleDeferred(ID, RECIPIENT);
        IDisputeVerifier.DisputeAttestation memory attestation = _dispute(ID, 1, USD);
        vm.recordLogs();
        _submit(attestation);

        assertEq(vault.claimable(DEPOSITOR), NET);
        assertEq(vault.stakeBalance(RECIPIENT), 0);
        assertEq(token.balanceOf(RECIPIENT), 0);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 index; index < logs.length; ++index) {
            assertTrue(logs[index].topics[0] != RemainderRelocked.selector);
        }
        _assertOpen(ID, false);
        _assertNothingStranded();
    }

    /// @dev A full dispute stays possible after maturity until the protection is released.
    function test_FiatDisputeAfterMaturityBeforeReleaseSucceeds() public {
        _settleDeferred(ID, RECIPIENT);
        IDisputeVerifier.DisputeAttestation memory attestation = _dispute(ID, 1, USD);
        vm.warp(MATURES_AT + 1 days);
        _submit(attestation);
        assertEq(vault.claimable(DEPOSITOR), NET);
        _assertOpen(ID, false);
    }

    /* ============ Share disputes ============ */

    function test_ShareDisputeOnStakePaysShareAndRelocksTheRest() public {
        _settleStaked(ID);
        IDisputeVerifier.DisputeAttestation memory attestation = _dispute(ID, 24e6, SHARE);
        vm.expectEmit(true, true, true, true, address(policy));
        emit DisputeResolved(ID, TAKER, DEPOSITOR, 24e6, _disputeId(ID));
        vm.expectEmit(true, true, false, true, address(policy));
        emit RemainderRelocked(ID, TAKER, GROSS - 24e6, MATURES_AT);
        _submit(attestation);

        assertEq(vault.claimable(DEPOSITOR), 24e6);
        assertEq(vault.stakeBalance(TAKER), GROSS - 24e6);
        assertEq(vault.lockedStake(TAKER), GROSS - 24e6);
        assertEq(vault.freeStake(TAKER), 0);
        assertEq(token.balanceOf(TAKER), 0);
        _assertLock(ID, TAKER, GROSS - 24e6, MATURES_AT);
        _assertPartiallyDisputed(ID, false);
        bytes32 plainNullifier = keccak256(abi.encodePacked(METHOD, _disputeId(ID)));
        assertTrue(disputes.isNullified(keccak256(abi.encode(SHARE, plainNullifier))));
        assertFalse(disputes.isNullified(plainNullifier));
        _assertNothingStranded();
    }

    /// @dev Spec example: ₹8,000 order, 96 USDC locked, ₹6,000 arrived; the enclave signs ⌈96 × 2,000 ÷ 8,000⌉ = 24.
    /// The other 72 stays locked until maturity, then returns to the stake owner.
    function test_SpecExampleHonestPartialPaymentPaysMakerTwentyFour() public {
        _stake(TAKER, 96e6);
        S.SettlementContext memory context = _context(ID, RECIPIENT);
        context.releaseAmount = 96e6;
        policy.settleIntent(context);

        _submit(_dispute(ID, 24e6, SHARE));
        assertEq(vault.claimable(DEPOSITOR), 24e6);
        assertEq(vault.freeStake(TAKER), 0);
        _assertLock(ID, TAKER, 72e6, MATURES_AT);

        vm.warp(MATURES_AT);
        policy.release(_ids(ID));
        assertEq(vault.freeStake(TAKER), 72e6);
        _assertOpen(ID, false);
    }

    /// @dev Same order on delegated stake: the lock, the relocked remainder and the release all belong to the stake owner.
    function test_DelegatedStakePaysMakerTwentyFourAndReleasesRemainderToStakeOwner() public {
        address stakeOwner = makeAddr("stake owner");
        _stake(stakeOwner, 96e6);
        vm.prank(stakeOwner);
        vault.setTakerAuthorization(TAKER, true);
        vm.prank(TAKER);
        vault.selectStakeOwner(stakeOwner);
        S.SettlementContext memory context = _context(ID, RECIPIENT);
        context.releaseAmount = 96e6;
        context.netAmount = 96e6;
        assertEq(policy.settleIntent(context), address(0));
        _assertLock(ID, stakeOwner, 96e6, MATURES_AT);

        _submit(_dispute(ID, 24e6, SHARE));
        assertEq(vault.claimable(DEPOSITOR), 24e6);
        assertEq(vault.freeStake(TAKER), 0);
        _assertLock(ID, stakeOwner, 72e6, MATURES_AT);

        vm.warp(MATURES_AT);
        policy.release(_ids(ID));
        assertEq(vault.freeStake(stakeOwner), 72e6);
        assertEq(vault.stakeBalance(TAKER), 0);
        _assertLock(ID, address(0), 0, 0);
        _assertOpen(ID, false);
    }

    function test_ShareDisputeOnDeferredRelocksRemainderForRecipient() public {
        _stake(RECIPIENT, 10e6);
        _settleDeferred(ID, RECIPIENT);
        IDisputeVerifier.DisputeAttestation memory attestation = _dispute(ID, 24e6, SHARE);
        vm.expectEmit(true, true, true, true, address(policy));
        emit DisputeResolved(ID, RECIPIENT, DEPOSITOR, DEFERRED_SHARE, _disputeId(ID));
        vm.expectEmit(true, true, false, true, address(policy));
        emit RemainderRelocked(ID, RECIPIENT, NET - DEFERRED_SHARE, MATURES_AT);
        vm.prank(STRANGER);
        _submit(attestation);

        assertEq(vault.claimable(DEPOSITOR), DEFERRED_SHARE);
        assertEq(token.balanceOf(RECIPIENT), 0);
        assertEq(vault.stakeBalance(RECIPIENT), 10e6 + NET - DEFERRED_SHARE);
        assertEq(vault.freeStake(RECIPIENT), 10e6);
        _assertLock(ID, RECIPIENT, NET - DEFERRED_SHARE, MATURES_AT);
        _assertPartiallyDisputed(ID, true);
        _assertNothingStranded();

        vm.warp(MATURES_AT);
        policy.release(_ids(ID));
        assertEq(token.balanceOf(RECIPIENT), NET - DEFERRED_SHARE);
        assertEq(vault.stakeBalance(RECIPIENT), 10e6);
        _assertOpen(ID, false);
        _assertNothingStranded();
    }

    function test_ReleaseAfterShareDisputePaysOnlyRemainderAtMaturity() public {
        address recipient = address(new VaultUnawareRecipient());
        _settleDeferred(ID, recipient);
        _settleStaked(ID2);
        _submit(_dispute(ID, 24e6, SHARE));
        _submit(_dispute(ID2, 24e6, SHARE));
        bytes32[] memory ids = new bytes32[](2);
        ids[0] = ID;
        ids[1] = ID2;

        vm.warp(MATURES_AT - 1);
        _expectReleaseSkip(ID, P.SkipReason.NOT_DUE);
        _expectReleaseSkip(ID2, P.SkipReason.NOT_DUE);
        policy.release(ids);

        vm.warp(MATURES_AT);
        policy.release(ids);
        assertEq(token.balanceOf(recipient), NET - DEFERRED_SHARE);
        assertEq(vault.stakeBalance(recipient), 0);
        assertEq(vault.freeStake(TAKER), GROSS - 24e6);
        assertEq(vault.lockedStake(TAKER), 0);
        assertEq(vault.claimable(DEPOSITOR), DEFERRED_SHARE + 24e6);
        _assertOpen(ID, false);
        _assertOpen(ID2, false);
        _assertNothingStranded();
    }

    /// @dev The maker's favour: ⌈99.05e6 × 33,333,333 ÷ 100e6⌉ = 33,016,667, where floor would give 33,016,666.
    function test_ShareDisputeRoundsUpForTheMaker() public {
        _settleDeferred(ID, RECIPIENT);
        _submit(_dispute(ID, 33_333_333, SHARE));
        assertEq(vault.claimable(DEPOSITOR), 33_016_667);
        _assertLock(ID, RECIPIENT, NET - 33_016_667, MATURES_AT);

        _settleDeferred(ID2, RECIPIENT);
        _submit(_dispute(ID2, 1, SHARE));
        assertEq(vault.claimable(DEPOSITOR), 33_016_667 + 1);
        _assertLock(ID2, RECIPIENT, NET - 1, MATURES_AT);
        _assertNothingStranded();
    }

    function test_ShareAtOrAboveReleasePaysWholeLockNeverMore() public {
        uint256[3] memory shares = [GROSS, GROSS + 1, type(uint256).max];
        for (uint256 index; index < shares.length; ++index) {
            bytes32 stakedId = keccak256(abi.encode("staked", index));
            bytes32 deferredId = keccak256(abi.encode("deferred", index));
            _settleStaked(stakedId);
            _settleDeferred(deferredId, RECIPIENT);

            uint256 claimableBefore = vault.claimable(DEPOSITOR);
            _submit(_dispute(stakedId, shares[index], SHARE));
            assertEq(vault.claimable(DEPOSITOR) - claimableBefore, GROSS);
            assertEq(vault.stakeBalance(TAKER), 0);
            _assertOpen(stakedId, false);
            bytes32 plainNullifier = keccak256(abi.encodePacked(METHOD, _disputeId(stakedId)));
            assertTrue(disputes.isNullified(plainNullifier));
            assertFalse(disputes.isNullified(keccak256(abi.encode(SHARE, plainNullifier))));

            _submit(_dispute(deferredId, shares[index], SHARE));
            assertEq(vault.claimable(DEPOSITOR) - claimableBefore, GROSS + NET);
            _assertOpen(deferredId, false);
            _assertLock(deferredId, address(0), 0, 0);
        }
        assertEq(token.balanceOf(RECIPIENT), 0);
        _assertNothingStranded();
    }

    /// @dev Maturity bars only a share dispute that must relock a remainder; a share claim of the whole lock leaves
    /// nothing to relock and is allowed until release, like a full dispute.
    function test_PartialShareDisputeAtOrAfterMaturityIsSkipped() public {
        _settleDeferred(ID, RECIPIENT);
        IDisputeVerifier.DisputeAttestation memory partialClaim = _dispute(ID, 24e6, SHARE);

        vm.warp(MATURES_AT);
        _expectSkip(ID, P.SkipReason.MATURED);
        _submit(partialClaim);
        vm.warp(MATURES_AT + 30 days);
        _expectSkip(ID, P.SkipReason.MATURED);
        _submit(partialClaim);
        _assertLock(ID, RECIPIENT, NET, MATURES_AT);

        _submit(_dispute(ID, GROSS, SHARE, keccak256("whole")));
        assertEq(vault.claimable(DEPOSITOR), NET);
        _assertOpen(ID, false);
    }

    function test_PartialShareDisputeOneSecondBeforeMaturitySucceeds() public {
        _settleStaked(ID);
        IDisputeVerifier.DisputeAttestation memory partialClaim = _dispute(ID, 24e6, SHARE);
        vm.warp(MATURES_AT - 1);
        _submit(partialClaim);
        _assertLock(ID, TAKER, GROSS - 24e6, MATURES_AT);
    }

    function test_SecondShareDisputeIsSkipped() public {
        _settleDeferred(ID, RECIPIENT);
        _submit(_dispute(ID, 24e6, SHARE));

        IDisputeVerifier.DisputeAttestation memory another = _dispute(ID, 10e6, SHARE, keccak256("another-scan"));
        _expectSkip(ID, P.SkipReason.PARTIALLY_DISPUTED);
        _submit(another);
        IDisputeVerifier.DisputeAttestation memory whole = _dispute(ID, GROSS, SHARE, keccak256("whole"));
        _expectSkip(ID, P.SkipReason.PARTIALLY_DISPUTED);
        _submit(whole);

        assertEq(vault.claimable(DEPOSITOR), DEFERRED_SHARE);
        _assertLock(ID, RECIPIENT, NET - DEFERRED_SHARE, MATURES_AT);
    }

    /// @dev The paid part is reversed later (a card-funded payment charged back, a pending row that failed): a full
    /// dispute takes the whole remaining lock, also after maturity, until release.
    function test_ShareDisputeThenReversalFullDisputeTakesRemainingLock() public {
        _settleDeferred(ID, RECIPIENT);
        _settleStaked(ID2);
        _submit(_dispute(ID, 24e6, SHARE));
        _submit(_dispute(ID2, 24e6, SHARE));
        IDisputeVerifier.DisputeAttestation memory deferredReversal = _dispute(ID, 1, USD, REVERSAL_ID);
        IDisputeVerifier.DisputeAttestation memory stakedReversal = _dispute(ID2, 1, USD, keccak256("reversal-2"));

        vm.expectEmit(true, true, true, true, address(policy));
        emit DisputeResolved(ID, RECIPIENT, DEPOSITOR, NET - DEFERRED_SHARE, REVERSAL_ID);
        _submit(deferredReversal);
        vm.warp(MATURES_AT + 1 days);
        _submit(stakedReversal);

        assertEq(vault.claimable(DEPOSITOR), NET + GROSS);
        assertEq(vault.stakeBalance(RECIPIENT), 0);
        assertEq(vault.stakeBalance(TAKER), 0);
        assertEq(token.balanceOf(RECIPIENT), 0);
        _assertOpen(ID, false);
        _assertOpen(ID2, false);
        _assertLock(ID, address(0), 0, 0);
        _assertLock(ID2, address(0), 0, 0);
        _assertNothingStranded();
    }

    function test_ZeroShareReverts() public {
        _settleDeferred(ID, RECIPIENT);
        IDisputeVerifier.DisputeAttestation memory attestation = _dispute(ID, 0, SHARE);

        vm.expectRevert(abi.encodeWithSelector(IStakeVaultV2.InvalidClaim.selector, DEPOSITOR, 0));
        _submit(attestation);

        _assertOpen(ID, true);
        _assertLock(ID, RECIPIENT, NET, MATURES_AT);
        bytes32 plainNullifier = keccak256(abi.encodePacked(METHOD, _disputeId(ID)));
        assertFalse(disputes.isNullified(plainNullifier));
        assertFalse(disputes.isNullified(keccak256(abi.encode(SHARE, plainNullifier))));
    }

    function test_ZeroShareAtMaturityIsSkipped() public {
        _settleDeferred(ID, RECIPIENT);
        IDisputeVerifier.DisputeAttestation memory attestation = _dispute(ID, 0, SHARE);
        vm.warp(MATURES_AT);

        _expectSkip(ID, P.SkipReason.MATURED);
        _submit(attestation);

        _assertOpen(ID, true);
        _assertLock(ID, RECIPIENT, NET, MATURES_AT);
        assertEq(vault.claimable(DEPOSITOR), 0);
    }

    function test_StakeShareThenFullDisputeWithSameId() public {
        S.SettlementContext memory context = _context(ID, RECIPIENT);
        context.releaseAmount = 96e6;
        context.netAmount = 96e6;
        _stake(TAKER, context.releaseAmount);
        assertEq(policy.settleIntent(context), address(0));
        _assertShareThenFullDispute(TAKER);
    }

    function test_DeferredShareThenFullDisputeWithSameId() public {
        S.SettlementContext memory context = _context(ID, RECIPIENT);
        context.releaseAmount = 96e6;
        context.netAmount = 96e6;
        assertEq(policy.settleIntent(context), address(vault));
        token.transfer(address(vault), context.netAmount);
        policy.onDeferredPayoutFunded(context);
        _assertShareThenFullDispute(RECIPIENT);
    }

    function _assertShareThenFullDispute(address lockOwner) internal {
        IDisputeVerifier.DisputeAttestation memory share = _dispute(ID, 24e6, SHARE);
        IDisputeVerifier.DisputeAttestation memory full = _dispute(ID, 1, USD);
        bytes32 plainNullifier = keccak256(abi.encodePacked(METHOD, _disputeId(ID)));
        bytes32 shareNullifier = keccak256(abi.encode(SHARE, plainNullifier));

        _submit(share);
        assertEq(vault.claimable(DEPOSITOR), 24e6);
        _assertLock(ID, lockOwner, 72e6, MATURES_AT);
        assertTrue(disputes.isNullified(shareNullifier));
        assertFalse(disputes.isNullified(plainNullifier));

        _expectSkip(ID, P.SkipReason.PARTIALLY_DISPUTED);
        _submit(share);

        _submit(full);
        assertEq(vault.claimable(DEPOSITOR), 96e6);
        assertTrue(disputes.isNullified(plainNullifier));
        _assertOpen(ID, false);
        _assertLock(ID, address(0), 0, 0);

        _expectSkip(ID, P.SkipReason.STALE);
        _submit(share);
        _expectSkip(ID, P.SkipReason.STALE);
        _submit(full);
        _assertNothingStranded();
    }

    function test_FullDisputeNullifierIsWrittenOnceAndCannotBeReused() public {
        _settleStaked(ID);
        _submit(_dispute(ID, 1, USD));
        assertTrue(disputes.isNullified(keccak256(abi.encodePacked(METHOD, _disputeId(ID)))));

        _settleDeferred(ID2, RECIPIENT);
        IDisputeVerifier.DisputeAttestation memory reused = _dispute(ID2, 1, USD, _disputeId(ID));
        vm.expectRevert(bytes("Nullifier already exists"));
        _submit(reused);
        _assertOpen(ID2, true);
        _assertLock(ID2, RECIPIENT, NET, MATURES_AT);
    }

    function test_PartialShareNullifierCannotBeReusedOnAnotherProtection() public {
        _settleStaked(ID);
        _submit(_dispute(ID, 24e6, SHARE));
        _settleDeferred(ID2, RECIPIENT);
        IDisputeVerifier.DisputeAttestation memory reused = _dispute(ID2, 24e6, SHARE, _disputeId(ID));
        vm.expectRevert(bytes("Nullifier already exists"));
        _submit(reused);
        _assertOpen(ID2, true);
    }

    function test_DisputeUnknownIntentIsSkipped() public {
        IDisputeVerifier.DisputeAttestation memory attestation = _dispute(ID, 24e6, SHARE);
        _expectSkip(ID, P.SkipReason.STALE);
        _submit(attestation);
    }

    function test_DisputeAfterReleaseIsSkipped() public {
        _settleDeferred(ID, RECIPIENT);
        vm.warp(MATURES_AT);
        policy.release(_ids(ID));
        IDisputeVerifier.DisputeAttestation memory attestation = _dispute(ID, 1, USD);
        _expectSkip(ID, P.SkipReason.STALE);
        _submit(attestation);
    }

    /* ============ Dispute batches ============ */

    function _batch(IDisputeVerifier.DisputeAttestation memory first, IDisputeVerifier.DisputeAttestation memory second)
        internal
        pure
        returns (IDisputeVerifier.DisputeAttestation[] memory batch)
    {
        batch = new IDisputeVerifier.DisputeAttestation[](2);
        batch[0] = first;
        batch[1] = second;
    }

    function _only(IDisputeVerifier.DisputeAttestation memory attestation)
        internal
        pure
        returns (IDisputeVerifier.DisputeAttestation[] memory batch)
    {
        batch = new IDisputeVerifier.DisputeAttestation[](1);
        batch[0] = attestation;
    }

    function _expectSkip(bytes32 id, P.SkipReason reason) internal {
        vm.expectEmit(true, true, true, true, address(policy));
        emit DisputeSkipped(id, reason);
    }

    function test_BatchResolvesFullAndShareDisputesAcrossDepositors() public {
        _settleDeferred(ID, RECIPIENT);
        _stake(TAKER, GROSS);
        S.SettlementContext memory second = _context(ID2, RECIPIENT);
        second.depositor = STRANGER;
        policy.settleIntent(second);

        IDisputeVerifier.DisputeAttestation[] memory batch =
            _batch(_dispute(ID, 24e6, SHARE), _dispute(ID2, 1, USD));
        vm.expectEmit(true, true, true, true, address(policy));
        emit DisputeResolved(ID, RECIPIENT, DEPOSITOR, DEFERRED_SHARE, _disputeId(ID));
        vm.expectEmit(true, true, true, true, address(policy));
        emit RemainderRelocked(ID, RECIPIENT, NET - DEFERRED_SHARE, MATURES_AT);
        vm.expectEmit(true, true, true, true, address(policy));
        emit DisputeResolved(ID2, TAKER, STRANGER, GROSS, _disputeId(ID2));
        vm.prank(address(0xBEEF));
        policy.submitDisputes(batch);

        assertEq(vault.claimable(DEPOSITOR), DEFERRED_SHARE);
        assertEq(vault.claimable(STRANGER), GROSS);
        _assertPartiallyDisputed(ID, true);
        _assertOpen(ID2, false);
        _assertNothingStranded();
    }

    function test_BatchOfOneMatchesASingleDispute() public {
        _settleDeferred(ID, RECIPIENT);
        IDisputeVerifier.DisputeAttestation memory attestation = _dispute(ID, 1, USD);
        uint256 snapshot = vm.snapshotState();
        _submit(attestation);
        uint256 single = vault.claimable(DEPOSITOR);
        vm.revertToState(snapshot);

        policy.submitDisputes(_only(attestation));
        assertEq(vault.claimable(DEPOSITOR), single);
        assertEq(single, NET);
        _assertOpen(ID, false);
        assertTrue(disputes.isNullified(keccak256(abi.encodePacked(METHOD, _disputeId(ID)))));
    }

    function test_EmptyBatchDoesNothing() public {
        _settleDeferred(ID, RECIPIENT);
        vm.recordLogs();
        policy.submitDisputes(new IDisputeVerifier.DisputeAttestation[](0));
        assertEq(vm.getRecordedLogs().length, 0);
        _assertOpen(ID, true);
    }

    /// @dev Every way another transaction can close a hold first: the rest of the batch still lands.
    function test_BatchSkipsHoldsClosedBeforeIt() public {
        bytes32[4] memory closed = [keccak256("unknown"), keccak256("released"), keccak256("waived"), keccak256("disputed")];
        for (uint256 index = 1; index < closed.length; ++index) {
            _settleDeferred(closed[index], RECIPIENT);
        }
        _submit(_dispute(closed[3], 1, USD));
        vm.prank(DEPOSITOR);
        policy.waive(_ids(closed[2]));
        vm.warp(MATURES_AT);
        policy.release(_ids(closed[1]));

        _settleDeferred(ID, RECIPIENT);
        for (uint256 index; index < closed.length; ++index) {
            uint256 snapshot = vm.snapshotState();
            IDisputeVerifier.DisputeAttestation[] memory batch =
                _batch(_dispute(closed[index], 1, USD, keccak256(abi.encode("late", index))), _dispute(ID, 1, USD));
            _expectSkip(closed[index], P.SkipReason.STALE);
            policy.submitDisputes(batch);
            assertEq(vault.claimable(DEPOSITOR), 2 * NET);
            _assertOpen(ID, false);
            _assertNothingStranded();
            vm.revertToState(snapshot);
        }
    }

    function test_BatchNamesEachSkippedHold() public {
        _settleDeferred(ID, RECIPIENT);
        bytes32 unknown = keccak256("unknown");
        IDisputeVerifier.DisputeAttestation[] memory batch = new IDisputeVerifier.DisputeAttestation[](3);
        batch[0] = _dispute(ID, 1, USD);
        batch[1] = _dispute(unknown, 1, USD);
        batch[2] = _dispute(ID2, 1, USD);
        _expectSkip(unknown, P.SkipReason.STALE);
        _expectSkip(ID2, P.SkipReason.STALE);
        policy.submitDisputes(batch);
        assertEq(vault.claimable(DEPOSITOR), NET);
    }

    /// @dev What a maker's batch costs per hold, so clients can size one.
    function test_BatchGasPerDispute() public {
        uint256 count = 20;
        IDisputeVerifier.DisputeAttestation[] memory batch = new IDisputeVerifier.DisputeAttestation[](count);
        for (uint256 index; index < count; ++index) {
            bytes32 id = keccak256(abi.encode("gas", index));
            _settleDeferred(id, RECIPIENT);
            batch[index] = _dispute(id, 1, USD);
        }
        uint256 before = gasleft();
        policy.submitDisputes(batch);
        assertLt((before - gasleft()) / count, 150_000);
        assertEq(vault.claimable(DEPOSITOR), count * NET);
    }

    function test_BatchTakesOneDisputePerHold() public {
        _settleDeferred(ID, RECIPIENT);
        IDisputeVerifier.DisputeAttestation[] memory twice =
            _batch(_dispute(ID, 1, USD), _dispute(ID, 1, USD, REVERSAL_ID));
        _expectSkip(ID, P.SkipReason.STALE);
        policy.submitDisputes(twice);
        assertEq(vault.claimable(DEPOSITOR), NET);
        assertFalse(disputes.isNullified(keccak256(abi.encodePacked(METHOD, REVERSAL_ID))));
    }

    function test_BatchSkipsASecondShareButTakesAFullDisputeAfterIt() public {
        _settleDeferred(ID, RECIPIENT);
        IDisputeVerifier.DisputeAttestation[] memory batch = new IDisputeVerifier.DisputeAttestation[](4);
        batch[0] = _dispute(ID, 24e6, SHARE);
        batch[1] = _dispute(ID, 10e6, SHARE, keccak256("another-scan"));
        batch[2] = _dispute(ID, GROSS, SHARE, keccak256("whole"));
        batch[3] = _dispute(ID, 1, USD, REVERSAL_ID);
        _expectSkip(ID, P.SkipReason.PARTIALLY_DISPUTED);
        _expectSkip(ID, P.SkipReason.PARTIALLY_DISPUTED);
        policy.submitDisputes(batch);
        assertEq(vault.claimable(DEPOSITOR), NET);
        _assertOpen(ID, false);
        _assertNothingStranded();
    }

    function test_BatchSkipsAMaturedPartialShareOnly() public {
        _settleDeferred(ID, RECIPIENT);
        _settleDeferred(ID2, RECIPIENT);
        IDisputeVerifier.DisputeAttestation[] memory batch =
            _batch(_dispute(ID, 24e6, SHARE), _dispute(ID2, GROSS, SHARE));

        vm.warp(MATURES_AT - 1);
        uint256 snapshot = vm.snapshotState();
        policy.submitDisputes(batch);
        assertEq(vault.claimable(DEPOSITOR), DEFERRED_SHARE + NET);
        vm.revertToState(snapshot);

        vm.warp(MATURES_AT);
        _expectSkip(ID, P.SkipReason.MATURED);
        policy.submitDisputes(batch);
        assertEq(vault.claimable(DEPOSITOR), NET);
        _assertOpen(ID, true);
        _assertLock(ID, RECIPIENT, NET, MATURES_AT);
        _assertOpen(ID2, false);
        _assertNothingStranded();
    }

    /// @dev Invalid evidence on an open hold reverts the batch and leaves every hold as it was.
    function test_InvalidEntryRevertsTheWholeBatch() public {
        _settleDeferred(ID, RECIPIENT);
        _settleDeferred(ID2, RECIPIENT);
        IDisputeVerifier.DisputeAttestation memory good = _dispute(ID, 1, USD);

        IDisputeVerifier.DisputeAttestation memory altered = _dispute(ID2, 1, USD);
        altered.dataHash = keccak256("altered");
        vm.expectRevert(IDisputeVerifier.InvalidAttestation.selector);
        policy.submitDisputes(_batch(good, altered));

        IDisputeVerifier.DisputeAttestation memory spent = _dispute(ID2, 1, USD, _disputeId(ID));
        vm.expectRevert(bytes("Nullifier already exists"));
        policy.submitDisputes(_batch(good, spent));

        IDisputeVerifier.DisputeAttestation memory zero = _dispute(ID2, 0, SHARE);
        vm.expectRevert(abi.encodeWithSelector(IStakeVaultV2.InvalidClaim.selector, DEPOSITOR, 0));
        policy.submitDisputes(_batch(good, zero));
        bytes32 plainNullifier = keccak256(abi.encodePacked(METHOD, _disputeId(ID2)));
        assertFalse(disputes.isNullified(keccak256(abi.encode(SHARE, plainNullifier))));

        IDisputeVerifier.DisputeAttestation memory unreadable = _dispute(ID2, 1, USD);
        unreadable.data = hex"1234";
        unreadable.dataHash = keccak256(unreadable.data);
        vm.expectRevert();
        policy.submitDisputes(_batch(good, unreadable));

        _assertOpen(ID, true);
        _assertOpen(ID2, true);
        assertEq(vault.claimable(DEPOSITOR), 0);
        assertFalse(disputes.isNullified(keccak256(abi.encodePacked(METHOD, _disputeId(ID)))));
        policy.submitDisputes(_only(good));
        assertEq(vault.claimable(DEPOSITOR), NET);
    }

    /// @dev A skip reads unverified data, so it must never pay, close or spend anything.
    function test_SkippedEntryChangesNothing() public {
        _settleDeferred(ID, RECIPIENT);
        _submit(_dispute(ID, 24e6, SHARE));
        IDisputeVerifier.DisputeAttestation memory unsigned = _dispute(ID, GROSS, SHARE, keccak256("unsigned"));
        unsigned.dataHash = bytes32(0);
        vm.record();
        _expectSkip(ID, P.SkipReason.PARTIALLY_DISPUTED);
        policy.submitDisputes(_only(unsigned));
        (, bytes32[] memory registryWrites) = vm.accesses(address(disputes));
        (, bytes32[] memory vaultWrites) = vm.accesses(address(vault));
        assertEq(registryWrites.length, 0);
        assertEq(vaultWrites.length, 0);
        _assertPartiallyDisputed(ID, true);
        _assertLock(ID, RECIPIENT, NET - DEFERRED_SHARE, MATURES_AT);
        assertEq(vault.claimable(DEPOSITOR), DEFERRED_SHARE);
    }

    function test_BatchCannotReenter() public {
        PayoutHookTokenMock hookToken = new PayoutHookTokenMock();
        _deploy(hookToken);
        ReentrantPayoutRecipientMock recipient = new ReentrantPayoutRecipientMock();
        _settleDeferred(ID, address(recipient));
        _settleDeferred(ID2, RECIPIENT);
        bytes[] memory payloads = new bytes[](1);
        payloads[0] = abi.encodeCall(DisputeProtectionPolicyV3.submitDisputes, (_only(_dispute(ID2, 1, USD))));
        recipient.arm(address(policy), payloads);
        hookToken.setHookTarget(address(recipient));

        vm.warp(MATURES_AT);
        policy.release(_ids(ID));
        assertEq(recipient.hookCalls(), 1);
        assertEq(recipient.reentrySuccesses(), 0);
        assertEq(recipient.failure(0), abi.encodeWithSignature("Error(string)", REENTRANT_CALL));
        _assertOpen(ID2, true);
    }

    /* ============ Recipients that cannot receive ============ */

    /// @dev A dispute never transfers to the recipient, so a blacklisted recipient cannot block the maker's share or
    /// a later full dispute, even after a failed release.
    function test_ShareDisputeSucceedsForBlacklistedRecipient() public {
        BlacklistTokenMock blacklistToken = new BlacklistTokenMock();
        _deploy(blacklistToken);
        _settleDeferred(ID, RECIPIENT);
        blacklistToken.setBlacklisted(RECIPIENT, true);

        _submit(_dispute(ID, 24e6, SHARE));
        assertEq(vault.claimable(DEPOSITOR), DEFERRED_SHARE);
        vm.prank(DEPOSITOR);
        vault.claim();
        assertEq(blacklistToken.balanceOf(DEPOSITOR), DEFERRED_SHARE);

        vm.warp(MATURES_AT);
        vm.expectRevert(bytes(BLACKLISTED));
        policy.release(_ids(ID));

        _submit(_dispute(ID, 1, USD, REVERSAL_ID));
        assertEq(vault.claimable(DEPOSITOR), NET - DEFERRED_SHARE);
        _assertOpen(ID, false);
        _assertNothingStranded();
    }

    /// @dev The recipient re-enters through a token hook while `release` pays the relocked remainder; every attempt
    /// fails on the guard and each party is paid exactly once.
    function test_ReentrantRemainderPayoutCannotDoublePay() public {
        PayoutHookTokenMock hookToken = new PayoutHookTokenMock();
        _deploy(hookToken);
        ReentrantPayoutRecipientMock recipient = new ReentrantPayoutRecipientMock();
        _settleDeferred(ID, address(recipient));
        _settleDeferred(ID2, address(recipient));
        _submit(_dispute(ID, 24e6, SHARE));
        IDisputeVerifier.DisputeAttestation memory reversal = _dispute(ID, 1, USD, REVERSAL_ID);
        IDisputeVerifier.DisputeAttestation memory second = _dispute(ID2, 1, USD);
        vm.warp(MATURES_AT);

        bytes[] memory payloads = new bytes[](3);
        payloads[0] = abi.encodeCall(DisputeProtectionPolicyV3.submitDisputes, (_one(reversal)));
        payloads[1] = abi.encodeCall(DisputeProtectionPolicyV3.submitDisputes, (_one(second)));
        payloads[2] = abi.encodeCall(DisputeProtectionPolicyV3.release, (_ids(ID2)));
        recipient.arm(address(policy), payloads);
        hookToken.setHookTarget(address(recipient));

        policy.release(_ids(ID));

        assertEq(recipient.hookCalls(), 1);
        assertEq(recipient.reentrySuccesses(), 0);
        assertEq(recipient.failureCount(), 3);
        for (uint256 index; index < 3; ++index) {
            assertEq(recipient.failure(index), abi.encodeWithSignature("Error(string)", REENTRANT_CALL));
        }
        assertEq(vault.claimable(DEPOSITOR), DEFERRED_SHARE);
        assertEq(hookToken.balanceOf(address(recipient)), NET - DEFERRED_SHARE);
        _assertOpen(ID, false);
        _assertOpen(ID2, true);
        _assertLock(ID2, address(recipient), NET, MATURES_AT);
        _assertNothingStranded();
    }

    /* ============ Waiver ============ */

    function test_WaiveBeforeMaturityUnlocksStakeAndPaysDeferredRecipient() public {
        _settleStaked(ID);
        _settleDeferred(ID2, RECIPIENT);
        bytes32[] memory ids = new bytes32[](2);
        ids[0] = ID;
        ids[1] = ID2;

        for (uint256 i; i < ids.length; ++i) {
            vm.expectEmit(true, true, false, true, address(policy));
            emit ProtectionWaived(ids[i], DEPOSITOR);
            vm.expectEmit(true, false, false, true, address(policy));
            emit ProtectionReleased(ids[i]);
        }
        vm.prank(DEPOSITOR);
        policy.waive(ids);

        for (uint256 i; i < ids.length; ++i) {
            _assertOpen(ids[i], false);
            _assertLock(ids[i], address(0), 0, 0);
        }
        assertEq(vault.freeStake(TAKER), GROSS);
        assertEq(vault.lockedStake(TAKER), 0);
        assertEq(token.balanceOf(RECIPIENT), NET);
        assertEq(vault.stakeBalance(RECIPIENT), 0);
        assertEq(vault.totalStaked(), GROSS);
        assertEq(vault.totalClaimable(), 0);
        _assertNothingStranded();
    }

    function test_OnlyDepositorCanWaiveDelegatedStakeAndOwnerGetsRemainder() public {
        address stakeOwner = makeAddr("stake owner");
        _stake(stakeOwner, GROSS);
        vm.prank(stakeOwner);
        vault.setTakerAuthorization(TAKER, true);
        vm.prank(TAKER);
        vault.selectStakeOwner(stakeOwner);
        assertEq(policy.settleIntent(_context(ID, RECIPIENT)), address(0));
        _submit(_dispute(ID, 24e6, SHARE));
        _assertLock(ID, stakeOwner, GROSS - 24e6, MATURES_AT);

        address[5] memory callers = [TAKER, RECIPIENT, stakeOwner, policy.owner(), STRANGER];
        for (uint256 i; i < callers.length; ++i) {
            vm.expectRevert(abi.encodeWithSelector(P.UnauthorizedDepositor.selector, ID, callers[i]));
            vm.prank(callers[i]);
            policy.waive(_ids(ID));
        }

        vm.prank(DEPOSITOR);
        policy.waive(_ids(ID));
        _assertOpen(ID, false);
        _assertLock(ID, address(0), 0, 0);
        assertEq(vault.freeStake(stakeOwner), GROSS - 24e6);
        assertEq(vault.stakeBalance(TAKER), 0);
        assertEq(vault.claimable(DEPOSITOR), 24e6);
        vm.prank(DEPOSITOR);
        vault.claim();
        assertEq(token.balanceOf(DEPOSITOR), 24e6);
        _assertNothingStranded();
    }

    function test_ContractDepositorCanWaiveButItsDepositDelegateCannot() public {
        address delegate = makeAddr("deposit delegate");
        EscrowV2 escrow = EscrowV2(deployCode("EscrowV2.sol:EscrowV2", abi.encode(
            address(this), block.chainid, address(orchestrators), address(0), address(this), 0, 3, 1 hours
        )));
        IEscrowV2.CreateDepositParams memory params;
        params.token = token;
        params.amount = GROSS;
        params.intentAmountRange = IEscrowV2.Range(1, GROSS);
        params.delegate = delegate;
        token.approve(address(escrow), GROSS);
        uint256 depositId = escrow.depositCounter();
        escrow.createDeposit(params);

        IEscrowV2.Deposit memory deposit = escrow.getDeposit(depositId);
        S.SettlementContext memory context = _context(ID, RECIPIENT);
        context.depositor = deposit.depositor;
        _stake(TAKER, GROSS);
        policy.settleIntent(context);

        vm.expectRevert(abi.encodeWithSelector(P.UnauthorizedDepositor.selector, ID, delegate));
        vm.prank(deposit.delegate);
        policy.waive(_ids(ID));
        policy.waive(_ids(ID));
        _assertOpen(ID, false);
        assertEq(vault.freeStake(TAKER), GROSS);
    }

    function test_WaiveMixedDepositorsRevertsEarlierPayout() public {
        _settleDeferred(ID, RECIPIENT);
        S.SettlementContext memory other = _context(ID2, RECIPIENT);
        other.depositor = STRANGER;
        _stake(TAKER, GROSS);
        policy.settleIntent(other);
        bytes32[] memory ids = new bytes32[](2);
        ids[0] = ID;
        ids[1] = ID2;

        vm.expectRevert(abi.encodeWithSelector(P.UnauthorizedDepositor.selector, ID2, DEPOSITOR));
        vm.prank(DEPOSITOR);
        policy.waive(ids);
        assertEq(policy.getProtection(ID).depositor, DEPOSITOR);
        assertEq(policy.getProtection(ID2).depositor, STRANGER);
        _assertLock(ID, RECIPIENT, NET, MATURES_AT);
        _assertLock(ID2, TAKER, GROSS, MATURES_AT);
        assertEq(token.balanceOf(RECIPIENT), 0);
        _assertNothingStranded();
    }

    function test_WaiveSkipsUnknownDisputedJustReleasedAndDuplicateEntries() public {
        bytes32 disputed = keccak256("disputed");
        _settleStaked(disputed);
        _submit(_dispute(disputed, 1, USD));
        _settleDeferred(ID, RECIPIENT);
        _settleDeferred(ID2, RECIPIENT);
        vm.warp(MATURES_AT);
        vm.prank(STRANGER);
        policy.release(_ids(ID));

        bytes32[] memory ids = new bytes32[](5);
        ids[0] = keccak256("never opened");
        ids[1] = disputed;
        ids[2] = ID;
        ids[3] = ID2;
        ids[4] = ID2;
        for (uint256 i; i < 3; ++i) {
            vm.expectEmit(true, false, false, true, address(policy));
            emit WaiveSkipped(ids[i]);
        }
        vm.expectEmit(true, true, false, true, address(policy));
        emit ProtectionWaived(ID2, DEPOSITOR);
        vm.expectEmit(true, false, false, true, address(policy));
        emit ProtectionReleased(ID2);
        vm.expectEmit(true, false, false, true, address(policy));
        emit WaiveSkipped(ID2);
        vm.prank(DEPOSITOR);
        policy.waive(ids);

        assertEq(token.balanceOf(RECIPIENT), 2 * NET);
        assertEq(vault.claimable(DEPOSITOR), GROSS);
        _assertOpen(ID2, false);
        _assertNothingStranded();
    }

    function test_WaiveAfterMaturity() public {
        _settleStaked(ID);
        vm.warp(MATURES_AT + 1);
        vm.prank(DEPOSITOR);
        policy.waive(_ids(ID));
        _assertOpen(ID, false);
        assertEq(vault.freeStake(TAKER), GROSS);
    }

    function test_FailedWaiveRollsBackBatchAndPreservesFullDispute() public {
        BlacklistTokenMock blacklistToken = new BlacklistTokenMock();
        _deploy(blacklistToken);
        _settleStaked(ID);
        _settleDeferred(ID2, RECIPIENT);
        blacklistToken.setBlacklisted(RECIPIENT, true);
        bytes32[] memory ids = new bytes32[](2);
        ids[0] = ID;
        ids[1] = ID2;
        bytes memory beforeProtection = abi.encode(policy.getProtection(ID2));

        vm.expectRevert(bytes(BLACKLISTED));
        vm.prank(DEPOSITOR);
        policy.waive(ids);
        _assertOpen(ID, true);
        _assertLock(ID, TAKER, GROSS, MATURES_AT);
        assertEq(vault.freeStake(TAKER), 0);
        assertEq(abi.encode(policy.getProtection(ID2)), beforeProtection);
        _assertLock(ID2, RECIPIENT, NET, MATURES_AT);
        assertEq(token.balanceOf(RECIPIENT), 0);

        vm.prank(DEPOSITOR);
        policy.waive(_ids(ID));
        _assertOpen(ID, false);
        assertEq(vault.freeStake(TAKER), GROSS);

        _submit(_dispute(ID2, 1, USD));
        assertEq(vault.claimable(DEPOSITOR), NET);
        _assertOpen(ID2, false);
        _assertLock(ID2, address(0), 0, 0);
        _assertNothingStranded();
    }

    function test_WaivePayoutHookCannotPayTwice() public {
        PayoutHookTokenMock hookToken = new PayoutHookTokenMock();
        _deploy(hookToken);
        ReentrantPayoutRecipientMock recipient = new ReentrantPayoutRecipientMock();
        _settleDeferred(ID, address(recipient));
        bytes[] memory payloads = new bytes[](1);
        payloads[0] = abi.encodeCall(policy.waive, (_ids(ID)));
        recipient.arm(address(policy), payloads);
        hookToken.setHookTarget(address(recipient));

        vm.prank(DEPOSITOR);
        policy.waive(_ids(ID));
        assertEq(recipient.hookCalls(), 1);
        assertEq(recipient.reentrySuccesses(), 0);
        assertEq(recipient.failure(0), abi.encodeWithSignature("Error(string)", REENTRANT_CALL));
        assertEq(hookToken.balanceOf(address(recipient)), NET);
        assertEq(vault.totalAccounted(), 0);
        _assertOpen(ID, false);
        _assertLock(ID, address(0), 0, 0);
        _assertNothingStranded();
    }

    /* ============ Backing a deferred payout with stake ============ */

    function _back(address backer, bytes32 id) internal {
        vm.prank(backer);
        policy.backWithStake(_ids(id));
    }

    function _expectBackingSkip(bytes32 id, P.SkipReason reason) internal {
        vm.expectEmit(true, true, true, true, address(policy));
        emit BackingSkipped(id, reason);
    }

    function test_AnyoneCanBackADeferredPayoutWithTheirOwnStake() public {
        address[4] memory backers = [BACKER, TAKER, RECIPIENT, DEPOSITOR];
        for (uint256 index; index < backers.length; ++index) {
            uint256 snapshot = vm.snapshotState();
            address backer = backers[index];
            _settleDeferred(ID, RECIPIENT);
            _stake(backer, GROSS + 5e6);
            vm.warp(START + 5 days);

            vm.expectEmit(true, true, true, true, address(policy));
            emit ProtectionBacked(ID, backer, GROSS);
            _back(backer, ID);

            assertEq(token.balanceOf(RECIPIENT), NET);
            _assertLock(ID, backer, GROSS, MATURES_AT);
            assertEq(vault.freeStake(backer), 5e6);
            P.Protection memory protection = policy.getProtection(ID);
            assertEq(protection.depositor, DEPOSITOR);
            assertFalse(protection.deferredPayout);
            assertEq(protection.releaseAmount, GROSS);
            assertEq(protection.releaseAt, 0);
            _assertNothingStranded();
            vm.revertToState(snapshot);
        }
    }

    function test_BackingKeepsTheHoldsOtherTerms() public {
        _settleDeferred(ID, RECIPIENT);
        P.Protection memory beforeBacking = policy.getProtection(ID);
        _stake(BACKER, GROSS);
        _back(BACKER, ID);
        P.Protection memory backed = policy.getProtection(ID);
        assertEq(backed.paymentMethod, beforeBacking.paymentMethod);
        assertEq(backed.releaseAmount, beforeBacking.releaseAmount);
        assertEq(backed.partiallyDisputed, beforeBacking.partiallyDisputed);
    }

    function test_BackedHoldReleasesTheStakeAtTheOriginalMaturity() public {
        _settleDeferred(ID, RECIPIENT);
        _stake(BACKER, GROSS);
        vm.warp(MATURES_AT - 1);
        _back(BACKER, ID);
        _expectReleaseSkip(ID, P.SkipReason.NOT_DUE);
        policy.release(_ids(ID));

        vm.warp(MATURES_AT);
        policy.release(_ids(ID));
        assertEq(vault.freeStake(BACKER), GROSS);
        assertEq(token.balanceOf(RECIPIENT), NET);
        _assertOpen(ID, false);
        vm.prank(BACKER);
        vault.withdrawStake(GROSS);
        assertEq(token.balanceOf(BACKER), GROSS);
        _assertNothingStranded();
    }

    function test_DisputeAfterBackingPaysTheMakerFromTheBackersStake() public {
        _settleDeferred(ID, RECIPIENT);
        _stake(BACKER, GROSS + 1e6);
        _back(BACKER, ID);
        IDisputeVerifier.DisputeAttestation memory attestation = _dispute(ID, 1, USD);
        vm.expectEmit(true, true, true, true, address(policy));
        emit DisputeResolved(ID, BACKER, DEPOSITOR, GROSS, _disputeId(ID));
        _submit(attestation);
        assertEq(vault.claimable(DEPOSITOR), GROSS);
        assertEq(vault.stakeBalance(BACKER), 1e6);
        assertEq(token.balanceOf(RECIPIENT), NET);
        _assertOpen(ID, false);
        _assertNothingStranded();
    }

    function test_ShareDisputeAfterBackingRelocksTheBackersRemainder() public {
        _settleDeferred(ID, RECIPIENT);
        _stake(BACKER, GROSS);
        _back(BACKER, ID);
        _submit(_dispute(ID, 24e6, SHARE));
        assertEq(vault.claimable(DEPOSITOR), 24e6);
        _assertLock(ID, BACKER, GROSS - 24e6, MATURES_AT);
        _assertPartiallyDisputed(ID, false);
        vm.warp(MATURES_AT);
        policy.release(_ids(ID));
        assertEq(vault.freeStake(BACKER), GROSS - 24e6);
        _assertNothingStranded();
    }

    /// @dev What is left of the payout is paid, and only that remainder needs backing: the maker already has the rest.
    function test_BackingAfterAShareDisputeBacksTheRemainder() public {
        _settleDeferred(ID, RECIPIENT);
        _submit(_dispute(ID, 24e6, SHARE));
        uint256 remainder = NET - DEFERRED_SHARE;
        _stake(BACKER, remainder);
        _back(BACKER, ID);
        assertEq(token.balanceOf(RECIPIENT), remainder);
        _assertLock(ID, BACKER, remainder, MATURES_AT);
        _assertPartiallyDisputed(ID, false);

        IDisputeVerifier.DisputeAttestation memory second = _dispute(ID, 10e6, SHARE, keccak256("another-scan"));
        _expectSkip(ID, P.SkipReason.PARTIALLY_DISPUTED);
        _submit(second);
        _submit(_dispute(ID, 1, USD, REVERSAL_ID));
        assertEq(vault.claimable(DEPOSITOR), NET);
        assertEq(vault.stakeBalance(BACKER), 0);
        _assertNothingStranded();
    }

    function test_WaiveAfterBackingUnlocksTheBackersStake() public {
        _settleDeferred(ID, RECIPIENT);
        _stake(BACKER, GROSS);
        _back(BACKER, ID);
        vm.expectRevert(abi.encodeWithSelector(P.UnauthorizedDepositor.selector, ID, BACKER));
        vm.prank(BACKER);
        policy.waive(_ids(ID));
        vm.prank(DEPOSITOR);
        policy.waive(_ids(ID));
        assertEq(vault.freeStake(BACKER), GROSS);
        assertEq(token.balanceOf(RECIPIENT), NET);
        _assertOpen(ID, false);
        _assertNothingStranded();
    }

    function test_BackingSkipsHoldsItCannotReplace() public {
        bytes32 staked = keccak256("staked");
        bytes32 released = keccak256("released");
        bytes32 unknown = keccak256("unknown");
        _settleStaked(staked);
        _settleDeferred(released, RECIPIENT);
        _settleDeferred(ID, RECIPIENT);
        vm.prank(DEPOSITOR);
        policy.waive(_ids(released));
        _stake(BACKER, GROSS);

        bytes32[] memory ids = new bytes32[](5);
        (ids[0], ids[1], ids[2], ids[3], ids[4]) = (unknown, released, staked, ID, ID);
        _expectBackingSkip(unknown, P.SkipReason.STALE);
        _expectBackingSkip(released, P.SkipReason.STALE);
        _expectBackingSkip(staked, P.SkipReason.NOT_DEFERRED);
        vm.expectEmit(true, true, true, true, address(policy));
        emit ProtectionBacked(ID, BACKER, GROSS);
        _expectBackingSkip(ID, P.SkipReason.NOT_DEFERRED);
        vm.prank(BACKER);
        policy.backWithStake(ids);
        _assertLock(staked, TAKER, GROSS, MATURES_AT);
        _assertLock(ID, BACKER, GROSS, MATURES_AT);
        assertEq(token.balanceOf(RECIPIENT), 2 * NET);
        _assertNothingStranded();
    }

    /// @dev At maturity the payout is simply due: `release` pays it, and no stake is locked for nothing.
    function test_BackingSkipsAMaturedHold() public {
        _settleDeferred(ID, RECIPIENT);
        _stake(BACKER, GROSS);
        vm.warp(MATURES_AT);
        _expectBackingSkip(ID, P.SkipReason.MATURED);
        _back(BACKER, ID);
        _assertLock(ID, RECIPIENT, NET, MATURES_AT);
        assertEq(vault.freeStake(BACKER), GROSS);
        policy.release(_ids(ID));
        assertEq(token.balanceOf(RECIPIENT), NET);
    }

    function test_BackingWithoutEnoughStakeRevertsEveryPayoutOfTheBatch() public {
        _settleDeferred(ID, RECIPIENT);
        _settleDeferred(ID2, RECIPIENT);
        bytes32[] memory ids = new bytes32[](2);
        (ids[0], ids[1]) = (ID, ID2);
        _stake(BACKER, 2 * GROSS - 1);
        vm.expectRevert(
            abi.encodeWithSelector(IStakeVaultV2.InsufficientFreeStake.selector, BACKER, GROSS - 1, GROSS)
        );
        vm.prank(BACKER);
        policy.backWithStake(ids);
        assertEq(token.balanceOf(RECIPIENT), 0);
        _assertLock(ID, RECIPIENT, NET, MATURES_AT);
        _assertLock(ID2, RECIPIENT, NET, MATURES_AT);
        assertTrue(policy.getProtection(ID).deferredPayout);
        assertEq(vault.freeStake(BACKER), 2 * GROSS - 1);

        _stake(BACKER, 1);
        vm.prank(BACKER);
        policy.backWithStake(ids);
        assertEq(vault.freeStake(BACKER), 0);
        assertEq(token.balanceOf(RECIPIENT), 2 * NET);
        _assertNothingStranded();
    }

    /// @dev The maker is never covered by less than before, so the net payout alone cannot back a hold.
    function test_BackingNeedsTheReleaseAmountNotTheNetPayout() public {
        _settleDeferred(ID, RECIPIENT);
        _stake(BACKER, NET);
        vm.expectRevert(abi.encodeWithSelector(IStakeVaultV2.InsufficientFreeStake.selector, BACKER, NET, GROSS));
        _back(BACKER, ID);
    }

    /// @dev Stake already locked elsewhere, or only selected by a taker, backs nothing.
    function test_BackingUsesOnlyTheCallersOwnFreeStake() public {
        _settleDeferred(ID, RECIPIENT);
        _stake(BACKER, GROSS);
        vm.prank(BACKER);
        vault.setTakerAuthorization(TAKER, true);
        vm.prank(TAKER);
        vault.selectStakeOwner(BACKER);
        vm.expectRevert(abi.encodeWithSelector(IStakeVaultV2.InsufficientFreeStake.selector, TAKER, 0, GROSS));
        _back(TAKER, ID);

        assertEq(policy.settleIntent(_context(ID2, RECIPIENT)), address(0));
        _assertLock(ID2, BACKER, GROSS, MATURES_AT);
        vm.expectRevert(abi.encodeWithSelector(IStakeVaultV2.InsufficientFreeStake.selector, BACKER, 0, GROSS));
        _back(BACKER, ID);
        _assertLock(ID, RECIPIENT, NET, MATURES_AT);
    }

    function test_BackingRevertsForARecipientThatCannotBePaid() public {
        BlacklistTokenMock blacklistToken = new BlacklistTokenMock();
        _deploy(blacklistToken);
        _settleDeferred(ID, RECIPIENT);
        _stake(BACKER, GROSS);
        blacklistToken.setBlacklisted(RECIPIENT, true);
        vm.expectRevert(bytes(BLACKLISTED));
        _back(BACKER, ID);
        _assertLock(ID, RECIPIENT, NET, MATURES_AT);
        assertTrue(policy.getProtection(ID).deferredPayout);
        assertEq(vault.freeStake(BACKER), GROSS);
    }

    /// @dev The payout leaves before the stake is locked, so its recipient must find nothing to take twice, even when
    /// it is the backer.
    function test_BackingPayoutHookCannotPayTwiceOrMoveTheStake() public {
        PayoutHookTokenMock hookToken = new PayoutHookTokenMock();
        _deploy(hookToken);
        ReentrantPayoutRecipientMock recipient = new ReentrantPayoutRecipientMock();
        _settleDeferred(ID, address(recipient));
        _settleDeferred(ID2, RECIPIENT);
        _stake(address(recipient), GROSS);
        bytes[] memory payloads = new bytes[](5);
        payloads[0] = abi.encodeCall(DisputeProtectionPolicyV3.backWithStake, (_ids(ID)));
        payloads[1] = abi.encodeCall(DisputeProtectionPolicyV3.release, (_ids(ID)));
        payloads[2] = abi.encodeCall(DisputeProtectionPolicyV3.backWithStake, (_ids(ID2)));
        payloads[3] = abi.encodeCall(DisputeProtectionPolicyV3.submitDisputes, (_one(_dispute(ID, 1, USD))));
        payloads[4] = abi.encodeCall(DisputeProtectionPolicyV3.waive, (_ids(ID)));
        recipient.arm(address(policy), payloads);
        hookToken.setHookTarget(address(recipient));

        _back(address(recipient), ID);
        assertEq(recipient.hookCalls(), 1);
        assertEq(recipient.reentrySuccesses(), 0);
        for (uint256 index; index < payloads.length; ++index) {
            assertEq(recipient.failure(index), abi.encodeWithSignature("Error(string)", REENTRANT_CALL));
        }
        assertEq(hookToken.balanceOf(address(recipient)), NET);
        _assertLock(ID, address(recipient), GROSS, MATURES_AT);
        _assertNothingStranded();
    }

    function test_BackingPayoutHookCannotWithdrawTheStakeItPromised() public {
        PayoutHookTokenMock hookToken = new PayoutHookTokenMock();
        _deploy(hookToken);
        ReentrantPayoutRecipientMock recipient = new ReentrantPayoutRecipientMock();
        _settleDeferred(ID, address(recipient));
        _stake(address(recipient), GROSS);
        bytes[] memory payloads = new bytes[](1);
        payloads[0] = abi.encodeCall(StakeVaultV2.withdrawStake, (GROSS));
        recipient.arm(address(vault), payloads);
        hookToken.setHookTarget(address(recipient));

        _back(address(recipient), ID);
        assertEq(recipient.reentrySuccesses(), 0);
        assertEq(recipient.failure(0), abi.encodeWithSignature("Error(string)", REENTRANT_CALL));
        _assertLock(ID, address(recipient), GROSS, MATURES_AT);
    }

    /* ============ Release ============ */

    function test_ReleaseBeforeMaturityIsSkipped() public {
        assertEq(uint8(P.SkipReason.NOT_DUE), 4);
        _settleDeferred(ID, RECIPIENT);
        vm.warp(MATURES_AT - 1);
        _expectReleaseSkip(ID, P.SkipReason.NOT_DUE);
        policy.release(_ids(ID));
    }

    function test_ReleaseUnknownIntentIsSkipped() public {
        _expectReleaseSkip(ID, P.SkipReason.STALE);
        policy.release(_ids(ID));
    }

    function test_ReleaseAtMaturityPaysDeferredPayoutToRecipient() public {
        _settleDeferred(ID, RECIPIENT);
        vm.warp(MATURES_AT);
        vm.expectEmit(true, false, false, true, address(policy));
        emit ProtectionReleased(ID);
        vm.prank(STRANGER);
        policy.release(_ids(ID));

        assertEq(token.balanceOf(RECIPIENT), NET);
        assertEq(vault.stakeBalance(RECIPIENT), 0);
        _assertOpen(ID, false);
        _assertLock(ID, address(0), 0, 0);
        _assertNothingStranded();
    }

    function test_ReleaseAtMaturityUnlocksStake() public {
        _settleStaked(ID);
        vm.warp(MATURES_AT);
        policy.release(_ids(ID));

        assertEq(vault.lockedStake(TAKER), 0);
        assertEq(vault.freeStake(TAKER), GROSS);
        _assertOpen(ID, false);
    }

    function test_BatchReleaseSkipsStaleAndNotDueHoldsAndPaysTheDueHold() public {
        bytes32 stale = keccak256("stale");
        _settleStaked(ID);
        vm.warp(START + 1);
        _settleDeferred(ID2, RECIPIENT);
        vm.warp(MATURES_AT);
        bytes32[] memory ids = new bytes32[](3);
        ids[0] = stale;
        ids[1] = ID2;
        ids[2] = ID;

        _expectReleaseSkip(stale, P.SkipReason.STALE);
        _expectReleaseSkip(ID2, P.SkipReason.NOT_DUE);
        vm.expectEmit(true, false, false, true, address(policy));
        emit ProtectionReleased(ID);
        policy.release(ids);

        _assertOpen(ID, false);
        assertEq(vault.freeStake(TAKER), GROSS);
        _assertOpen(ID2, true);
        _assertLock(ID2, RECIPIENT, NET, MATURES_AT + 1);
        assertEq(token.balanceOf(RECIPIENT), 0);

        vm.warp(MATURES_AT + 1);
        policy.release(_ids(ID2));
        _assertOpen(ID2, false);
        assertEq(token.balanceOf(RECIPIENT), NET);
    }

    function test_ReleaseBatchPaysRemainingHoldAfterFirstWasReleased() public {
        _settleDeferred(ID, RECIPIENT);
        _settleDeferred(ID2, BACKER);
        vm.warp(MATURES_AT);
        vm.prank(STRANGER);
        policy.release(_ids(ID));
        assertEq(token.balanceOf(RECIPIENT), NET);

        bytes32[] memory ids = new bytes32[](2);
        ids[0] = ID;
        ids[1] = ID2;
        _expectReleaseSkip(ID, P.SkipReason.STALE);
        vm.expectEmit(true, false, false, true, address(policy));
        emit ProtectionReleased(ID2);
        policy.release(ids);

        assertEq(token.balanceOf(RECIPIENT), NET);
        assertEq(token.balanceOf(BACKER), NET);
        _assertOpen(ID, false);
        _assertOpen(ID2, false);
        _assertNothingStranded();
    }

    /* ============ Governance and views ============ */

    function test_SetDisputeVerifierIsOwnerOnlyAndEmits() public {
        DisputeVerifierV2 next = new DisputeVerifierV2(address(this), payments, new AttestationVerifierMock());
        vm.prank(STRANGER);
        vm.expectRevert(bytes("Ownable: caller is not the owner"));
        policy.setDisputeVerifier(address(next));

        vm.expectRevert(P.ZeroAddress.selector);
        policy.setDisputeVerifier(address(0));
        vm.expectRevert(abi.encodeWithSelector(P.InvalidContract.selector, STRANGER));
        policy.setDisputeVerifier(STRANGER);
        assertEq(address(policy.disputeVerifier()), address(verifier));

        vm.expectEmit(true, true, false, true, address(policy));
        emit DisputeVerifierUpdated(address(verifier), address(next));
        policy.setDisputeVerifier(address(next));
        assertEq(address(policy.disputeVerifier()), address(next));
    }

    function test_RenounceDisabled() public {
        vm.expectRevert(P.OwnershipRenunciationDisabled.selector);
        policy.renounceOwnership();
    }

    function test_ConstructorRejectsZeroOwnerAndMissingVerifiers() public {
        vm.expectRevert(P.ZeroAddress.selector);
        new DisputeProtectionPolicyV3(address(0), vault, verifier, paymentVerifier, disputes, orchestrators);

        vm.expectRevert(P.ZeroAddress.selector);
        new DisputeProtectionPolicyV3(address(this), vault, DisputeVerifierV2(address(0)), paymentVerifier, disputes, orchestrators);
        vm.expectRevert(abi.encodeWithSelector(P.InvalidContract.selector, STRANGER));
        new DisputeProtectionPolicyV3(address(this), vault, DisputeVerifierV2(STRANGER), paymentVerifier, disputes, orchestrators);

        vm.expectRevert(P.ZeroAddress.selector);
        new DisputeProtectionPolicyV3(address(this), vault, verifier, PaymentVerifier(address(0)), disputes, orchestrators);
        vm.expectRevert(abi.encodeWithSelector(P.InvalidContract.selector, STRANGER));
        new DisputeProtectionPolicyV3(address(this), vault, verifier, PaymentVerifier(STRANGER), disputes, orchestrators);
    }

    function test_ConstructorRejectsMissingVaultAndRegistries() public {
        vm.expectRevert(P.ZeroAddress.selector);
        new DisputeProtectionPolicyV3(address(this), StakeVaultV2(address(0)), verifier, paymentVerifier, disputes, orchestrators);
        vm.expectRevert(abi.encodeWithSelector(P.InvalidContract.selector, STRANGER));
        new DisputeProtectionPolicyV3(address(this), StakeVaultV2(STRANGER), verifier, paymentVerifier, disputes, orchestrators);

        vm.expectRevert(P.ZeroAddress.selector);
        new DisputeProtectionPolicyV3(address(this), vault, verifier, paymentVerifier, NullifierRegistry(address(0)), orchestrators);
        vm.expectRevert(abi.encodeWithSelector(P.InvalidContract.selector, STRANGER));
        new DisputeProtectionPolicyV3(address(this), vault, verifier, paymentVerifier, NullifierRegistry(STRANGER), orchestrators);

        vm.expectRevert(P.ZeroAddress.selector);
        new DisputeProtectionPolicyV3(address(this), vault, verifier, paymentVerifier, disputes, OrchestratorRegistry(address(0)));
        vm.expectRevert(abi.encodeWithSelector(P.InvalidContract.selector, STRANGER));
        new DisputeProtectionPolicyV3(address(this), vault, verifier, paymentVerifier, disputes, OrchestratorRegistry(STRANGER));
    }

    function test_Views() public view {
        assertEq(policy.RELEASE_SHARE_CURRENCY(), SHARE);
        assertEq(policy.MAX_DISPUTE_WINDOW(), 180 days);
        assertEq(address(policy.stakeVault()), address(vault));
        assertEq(address(policy.disputeVerifier()), address(verifier));
        assertEq(address(policy.paymentVerifier()), address(paymentVerifier));
        assertEq(address(policy.disputeNullifierRegistry()), address(disputes));
        assertEq(address(policy.orchestratorRegistry()), address(orchestrators));
        assertEq(policy.owner(), address(this));
    }
}
