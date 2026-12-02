// SPDX-License-Identifier: MIT
pragma solidity ^0.8.18;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {DisputeProtectionPolicyV3} from "contracts/hooks/DisputeProtectionPolicyV3.sol";
import {IDisputeProtectionPolicyV3 as P} from "contracts/interfaces/IDisputeProtectionPolicyV3.sol";
import {IDisputeVerifier} from "contracts/interfaces/IDisputeVerifier.sol";
import {IIntentSettlementPolicy as S} from "contracts/interfaces/IIntentSettlementPolicy.sol";
import {INullifierRegistryV2} from "contracts/interfaces/INullifierRegistryV2.sol";
import {IPaymentVerifierV2 as V} from "contracts/interfaces/IPaymentVerifierV2.sol";
import {IPaymentVerifierV3} from "contracts/interfaces/IPaymentVerifierV3.sol";
import {StakeVaultV2} from "contracts/StakeVaultV2.sol";
import {USDCMock} from "contracts/mocks/USDCMock.sol";
import {NullifierRegistry} from "contracts/registries/NullifierRegistry.sol";
import {NullifierRegistryV2} from "contracts/registries/NullifierRegistryV2.sol";
import {NullifierRegistryV3} from "contracts/registries/NullifierRegistryV3.sol";
import {OrchestratorRegistry} from "contracts/registries/OrchestratorRegistry.sol";
import {DisputeVerifierV2} from "contracts/unifiedVerifier/DisputeVerifierV2.sol";
import {MultiAttestationVerifier} from "contracts/unifiedVerifier/MultiAttestationVerifier.sol";
import {PaymentVerifier} from "contracts/unifiedVerifier/PaymentVerifier.sol";
import {BlacklistTokenMock} from "../../mocks/BlacklistTokenMock.sol";
import {PayoutHookTokenMock} from "../../mocks/PayoutHookTokenMock.sol";
import {ReentrantPayoutRecipientMock} from "../../mocks/ReentrantPayoutRecipientMock.sol";

contract HeldPaymentResultMock {
    V.PaymentVerificationResultV2 internal result;

    function setResult(V.PaymentVerificationResultV2 calldata _result) external {
        result = _result;
    }

    function verifyHeldPayment(V.VerifyPaymentData calldata)
        external view returns (V.PaymentVerificationResultV2 memory, bytes memory)
    {
        return (result, abi.encode(uint256(0)));
    }
}

/**
 * @notice Early release on enclave-signed fresh payment proofs, through a real PaymentVerifier with real witness
 * signatures and nullifier binding. Fulfilment is simulated by binding each order's day-0 key, as PaymentVerifier's
 * fulfilment does.
 */
contract DisputeProtectionPolicyV3EarlyReleaseTest is Test {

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

    event ReleaseSkipped(bytes32 indexed intentHash, P.SkipReason reason);
    event ProtectionReleased(bytes32 indexed intentHash);
    event DisputeResolved(
        bytes32 indexed intentHash,
        address indexed stakeOwner,
        address indexed depositor,
        uint256 compensatedAmount,
        bytes32 disputeId
    );
    event HeldPaymentProven(bytes32 indexed intentHash, uint64 dueAt);
    event ProofSkipped(bytes32 indexed intentHash, P.SkipReason reason);
    event DisputeSkipped(bytes32 indexed intentHash, P.SkipReason reason);
    event PayoutFailed(bytes32 indexed intentHash);
    event BackingSkipped(bytes32 indexed intentHash, P.SkipReason reason);
    event PaymentVerifierUpdated(address indexed previousVerifier, address indexed newVerifier);
    event RemainderRelocked(bytes32 indexed intentHash, address indexed owner, uint256 amount, uint64 maturesAt);
    event NullifierAdded(bytes32 indexed nullifier, bytes32 indexed intentHash, address indexed writer);

    uint64 internal constant START = 1_000_000;
    uint64 internal constant WINDOW = 14 days;
    uint64 internal constant MATURES_AT = START + WINDOW;
    uint256 internal constant GROSS = 100e6;
    uint256 internal constant NET = 99.05e6;
    uint256 internal constant ENCLAVE_KEY = 0xA11CE;
    uint256 internal constant SUPPORT_KEY = 0x5A9;
    uint256 internal constant IMPOSTOR_KEY = 0xBAD;
    bytes32 internal constant METHOD = keccak256("venmo");
    bytes32 internal constant USD = keccak256("USD");
    bytes32 internal constant PAYEE = keccak256("payee");
    bytes32 internal constant REASON = keccak256("hold");
    bytes32 internal constant SHARE = keccak256("PEER_RELEASE_SHARE");
    bytes32 internal constant ID = keccak256("intent");
    bytes32 internal constant ID2 = keccak256("second");
    bytes32 internal constant ID3 = keccak256("third");
    address internal constant TAKER = address(0x11);
    address internal constant BACKER = address(0x55);
    address internal constant RECIPIENT = address(0x22);
    address internal constant DEPOSITOR = address(0x33);
    address internal constant STRANGER = address(0x44);
    string internal constant NOT_ENOUGH_SIGNATURES = "ThresholdSigVerifierUtils: Not enough valid witness signatures";
    string internal constant REENTRANT_CALL = "ReentrancyGuard: reentrant call";

    IERC20 internal token;
    StakeVaultV2 internal vault;
    DisputeProtectionPolicyV3 internal policy;
    DisputeVerifierV2 internal disputeVerifier;
    PaymentVerifier internal paymentVerifier;
    MultiAttestationVerifier internal enclave;
    MultiAttestationVerifier internal fulfilWitnesses;
    NullifierRegistry internal disputes;
    NullifierRegistryV2 internal predecessor;
    NullifierRegistryV3 internal payments;
    OrchestratorRegistry internal orchestrators;

    function setUp() public {
        vm.warp(START);
        _deploy(new USDCMock(10_000_000e6, "USDC", "USDC"));
    }

    /* ============ Harness ============ */

    function _deploy(IERC20 _token) internal {
        token = _token;
        address[] memory enclaveOnly = new address[](1);
        enclaveOnly[0] = vm.addr(ENCLAVE_KEY);
        enclave = new MultiAttestationVerifier(enclaveOnly, 1);
        address[] memory fulfilSigners = new address[](2);
        fulfilSigners[0] = vm.addr(ENCLAVE_KEY);
        fulfilSigners[1] = vm.addr(SUPPORT_KEY);
        fulfilWitnesses = new MultiAttestationVerifier(fulfilSigners, 1);
        vault = new StakeVaultV2(address(this), token);
        predecessor = new NullifierRegistryV2(new NullifierRegistry());
        payments = new NullifierRegistryV3(predecessor);
        payments.addWritePermission(address(this));
        disputes = new NullifierRegistry();
        orchestrators = new OrchestratorRegistry();
        orchestrators.addOrchestrator(address(this));
        disputeVerifier = new DisputeVerifierV2(address(this), payments, enclave);
        paymentVerifier =
            new PaymentVerifier(orchestrators, INullifierRegistryV2(address(payments)), fulfilWitnesses, enclave);
        paymentVerifier.addPaymentMethod(METHOD);
        payments.addWritePermission(address(paymentVerifier));
        policy = new DisputeProtectionPolicyV3(
            address(this), vault, disputeVerifier, paymentVerifier, disputes, orchestrators
        );
        disputes.addWritePermission(address(policy));
        vault.setController(address(policy), true);
    }

    function _context(bytes32 id, address recipient) internal view returns (S.SettlementContext memory) {
        return S.SettlementContext(
            id, address(token), TAKER, recipient, DEPOSITOR, METHOD, GROSS, NET, abi.encode(uint256(WINDOW), REASON)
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
        payments.addNullifier(_nullifier(id), id);
    }

    function _settleDeferred(bytes32 id, address recipient) internal {
        _settleDeferred(_context(id, recipient));
    }

    function _settleDeferred(S.SettlementContext memory context) internal {
        _settleDeferredUnbound(context);
        payments.addNullifier(_nullifier(context.intentHash), context.intentHash);
    }

    /// @dev A settled hold whose fulfilment bound no key, which no real fulfilment produces.
    function _settleDeferredUnbound(S.SettlementContext memory context) internal {
        assertEq(policy.settleIntent(context), address(vault));
        token.transfer(address(vault), NET);
        policy.onDeferredPayoutFunded(context);
    }

    /// @dev The day-0 key fulfilment bound to the order.
    function _nullifier(bytes32 id) internal pure returns (bytes32) {
        return keccak256(abi.encode("payment", id));
    }

    /// @dev The fresh payment's own key.
    function _fresh(bytes32 id) internal pure returns (bytes32) {
        return keccak256(abi.encode("fresh", id));
    }

    function _keys(bytes32 first, bytes32 second) internal pure returns (bytes32[] memory keys) {
        keys = new bytes32[](2);
        keys[0] = first;
        keys[1] = second;
    }

    function _sign(uint256 key, bytes32 digest) internal pure returns (bytes[] memory signatures) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        signatures = new bytes[](1);
        signatures[0] = abi.encodePacked(r, s, v);
    }

    function _proof(bytes32 id, uint256 window) internal view returns (V.VerifyPaymentData memory) {
        return _proof(id, window, METHOD, GROSS, _keys(_fresh(id), _nullifier(id)), ENCLAVE_KEY);
    }

    function _proof(
        bytes32 id,
        uint256 window,
        bytes32 method,
        uint256 releaseAmount,
        bytes32[] memory keys,
        uint256 signerKey
    ) internal view returns (V.VerifyPaymentData memory) {
        V.PaymentDetails memory payment = V.PaymentDetails({
            method: method,
            payeeId: PAYEE,
            amount: 100_00,
            currency: USD,
            timestamp: uint256(START) * 1000,
            paymentId: keccak256(abi.encode("fresh-payment-id", id))
        });
        V.IntentSnapshot memory snapshot = V.IntentSnapshot({
            intentHash: id,
            amount: GROSS,
            paymentMethod: method,
            fiatCurrency: USD,
            payeeDetails: PAYEE,
            conversionRate: 1e18,
            signalTimestamp: START,
            timestampBuffer: 0,
            payerCommitmentHash: bytes32(0),
            owner: TAKER
        });
        bytes memory data = abi.encode(payment, snapshot, abi.encode(window), keys);
        bytes32 dataHash = keccak256(data);
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256("HeldPaymentAttestation(bytes32 intentHash,uint256 releaseAmount,bytes32 dataHash)"),
                id,
                releaseAmount,
                dataHash
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", paymentVerifier.DOMAIN_SEPARATOR(), structHash));
        IPaymentVerifierV3.PaymentAttestation memory attestation = IPaymentVerifierV3.PaymentAttestation({
            intentHash: id,
            releaseAmount: releaseAmount,
            dataHash: dataHash,
            signatures: _sign(signerKey, digest),
            data: data,
            metadata: ""
        });
        return V.VerifyPaymentData(id, abi.encode(attestation), "");
    }

    function _batch(V.VerifyPaymentData memory first) internal pure returns (V.VerifyPaymentData[] memory proofs) {
        proofs = new V.VerifyPaymentData[](1);
        proofs[0] = first;
    }

    function _batch(V.VerifyPaymentData memory first, V.VerifyPaymentData memory second, V.VerifyPaymentData memory third)
        internal
        pure
        returns (V.VerifyPaymentData[] memory proofs)
    {
        proofs = new V.VerifyPaymentData[](3);
        proofs[0] = first;
        proofs[1] = second;
        proofs[2] = third;
    }

    function _dispute(bytes32 id, uint256 claim) internal view returns (IDisputeVerifier.DisputeAttestation memory dispute) {
        bytes32[] memory candidates = new bytes32[](1);
        candidates[0] = _nullifier(id);
        bytes memory data = abi.encode(
            IDisputeVerifier.DisputeDetails(METHOD, keccak256("payment-id"), keccak256(abi.encode("dispute", id)), claim, SHARE),
            candidates
        );
        dispute = IDisputeVerifier.DisputeAttestation(id, keccak256(data), new bytes[](0), data);
        dispute.signatures = _sign(ENCLAVE_KEY, disputeVerifier.hashDisputeAttestation(dispute));
    }

    /// @dev A full dispute (fiat currency) with its own dispute id, as filed after a reversal of the paid part.
    function _reversal(bytes32 id) internal view returns (IDisputeVerifier.DisputeAttestation memory dispute) {
        bytes32[] memory candidates = new bytes32[](1);
        candidates[0] = _nullifier(id);
        bytes memory data = abi.encode(
            IDisputeVerifier.DisputeDetails(METHOD, keccak256("payment-id"), keccak256(abi.encode("reversal", id)), 1, USD),
            candidates
        );
        dispute = IDisputeVerifier.DisputeAttestation(id, keccak256(data), new bytes[](0), data);
        dispute.signatures = _sign(ENCLAVE_KEY, disputeVerifier.hashDisputeAttestation(dispute));
    }

    function _expectReleaseSkip(bytes32 id, P.SkipReason reason) internal {
        vm.expectEmit(true, false, false, true, address(policy));
        emit ReleaseSkipped(id, reason);
    }

    function _ids(bytes32 id) internal pure returns (bytes32[] memory ids) {
        ids = new bytes32[](1);
        ids[0] = id;
    }

    function _back(bytes32 id) internal {
        vm.prank(BACKER);
        policy.backWithStake(_ids(id));
    }

    function _releaseAt(bytes32 id) internal view returns (uint64) {
        return policy.getProtection(id).releaseAt;
    }

    function _isOpen(bytes32 id) internal view returns (bool) {
        return policy.getProtection(id).depositor != address(0);
    }

    function _assertNothingStranded() internal view {
        assertEq(token.balanceOf(address(vault)), vault.totalAccounted());
        assertEq(token.balanceOf(address(policy)), 0);
    }

    /* ============ Ending a hold ============ */

    /// @dev Day 2: the buyer's fresh proof of the same payment settles at once on its rail, so anyone can end the hold.
    function test_ZeroWindowProofPaysTheDeferredPayoutNowAndTiesThePayment() public {
        _settleDeferred(ID, RECIPIENT);
        vm.warp(START + 2 days);
        V.VerifyPaymentData[] memory proofs = _batch(_proof(ID, 0));

        vm.expectEmit(true, true, true, true, address(payments));
        emit NullifierAdded(_fresh(ID), ID, address(paymentVerifier));
        vm.expectEmit(true, false, false, true, address(policy));
        emit HeldPaymentProven(ID, START + 2 days);
        vm.expectEmit(true, false, false, true, address(policy));
        emit ProtectionReleased(ID);
        vm.prank(STRANGER);
        policy.proveHeldPayments(proofs);

        assertEq(token.balanceOf(RECIPIENT), NET);
        assertFalse(_isOpen(ID));
        assertEq(payments.intentHashByNullifier(_fresh(ID)), ID);
        _assertNothingStranded();
    }

    function test_ZeroWindowProofUnlocksTheTakersStake() public {
        _settleStaked(ID);
        policy.proveHeldPayments(_batch(_proof(ID, 0)));
        assertEq(vault.freeStake(TAKER), GROSS);
        assertEq(vault.lockedStake(TAKER), 0);
        assertFalse(_isOpen(ID));
    }

    function test_ShorterWindowBringsTheDueTimeForward() public {
        _settleDeferred(ID, RECIPIENT);
        vm.expectEmit(true, false, false, true, address(policy));
        emit HeldPaymentProven(ID, START + 2 days);
        policy.proveHeldPayments(_batch(_proof(ID, 2 days)));
        assertEq(_releaseAt(ID), START + 2 days);
        assertEq(token.balanceOf(RECIPIENT), 0);

        vm.warp(START + 2 days - 1);
        _expectReleaseSkip(ID, P.SkipReason.NOT_DUE);
        policy.release(_ids(ID));
        vm.warp(START + 2 days);
        policy.release(_ids(ID));
        assertEq(token.balanceOf(RECIPIENT), NET);
    }

    /// @dev Only a zero window pays in the same call; one second waits its second.
    function test_OneSecondWindowWaitsItsSecond() public {
        _settleDeferred(ID, RECIPIENT);
        policy.proveHeldPayments(_batch(_proof(ID, 1)));
        assertEq(_releaseAt(ID), START + 1);
        assertTrue(_isOpen(ID));
        assertEq(token.balanceOf(RECIPIENT), 0);

        vm.warp(START + 1);
        policy.release(_ids(ID));
        assertEq(token.balanceOf(RECIPIENT), NET);
    }

    /// @dev A fresh Venmo proof still signs Venmo's 14 days: the hold keeps its maturity, but the payment is tied.
    function test_WindowEndingNoSoonerOnlyTiesThePayment() public {
        _settleDeferred(ID, RECIPIENT);
        vm.warp(START + 2 days);

        vm.expectEmit(true, false, false, true, address(policy));
        emit HeldPaymentProven(ID, MATURES_AT);
        policy.proveHeldPayments(_batch(_proof(ID, 12 days)));
        assertEq(_releaseAt(ID), 0);
        assertTrue(_isOpen(ID));
        assertEq(payments.intentHashByNullifier(_fresh(ID)), ID);

        policy.proveHeldPayments(_batch(_proof(ID, type(uint256).max)));
        assertEq(_releaseAt(ID), 0);
    }

    function test_LaterProofBringsAProvenDueTimeFurtherForward() public {
        _settleDeferred(ID, RECIPIENT);
        policy.proveHeldPayments(_batch(_proof(ID, 3 days)));
        vm.warp(START + 1 days);
        policy.proveHeldPayments(_batch(_proof(ID, 5 days)));
        assertEq(_releaseAt(ID), START + 3 days);

        policy.proveHeldPayments(_batch(_proof(ID, 0)));
        assertEq(token.balanceOf(RECIPIENT), NET);
        assertFalse(_isOpen(ID));
    }

    function test_TrailingSettlementFieldsKeepTheReasonAndTheGetterPrefix() public {
        S.SettlementContext memory context = _context(ID, RECIPIENT);
        context.settlementData = abi.encode(uint256(WINDOW), REASON, keccak256("extra"), bytes("more"));
        _settleDeferred(context);
        policy.proveHeldPayments(_batch(_proof(ID, 1 days)));

        (bool success, bytes memory result) = address(policy).staticcall(abi.encodeCall(policy.getProtection, (ID)));
        assertTrue(success);
        assertEq(result, abi.encode(DEPOSITOR, true, METHOD, START + 1 days, GROSS, false, REASON));
    }

    /* ============ Skipped entries ============ */

    /// @dev A default chargeback hold has no reason: even a valid proof is skipped unverified and ties nothing.
    function test_HoldWithoutReasonIsSkippedUnverified() public {
        S.SettlementContext memory context = _context(ID, RECIPIENT);
        context.settlementData = abi.encode(uint256(WINDOW));
        _settleDeferred(context);
        assertEq(policy.getProtection(ID).holdReason, bytes32(0));

        vm.expectEmit(true, false, false, true, address(policy));
        emit ProofSkipped(ID, P.SkipReason.NOT_RELEASABLE);
        policy.proveHeldPayments(_batch(_proof(ID, 0)));
        assertTrue(_isOpen(ID));
        assertEq(token.balanceOf(RECIPIENT), 0);
        assertFalse(payments.isNullified(_fresh(ID)));

        V.VerifyPaymentData memory impostor =
            _proof(ID, 0, METHOD, GROSS, _keys(_fresh(ID), _nullifier(ID)), IMPOSTOR_KEY);
        policy.proveHeldPayments(_batch(impostor));
        assertTrue(_isOpen(ID));
    }

    function test_ProofForReleasedOrUnknownProtectionIsStale() public {
        _settleDeferred(ID, RECIPIENT);
        policy.proveHeldPayments(_batch(_proof(ID, 0)));

        vm.expectEmit(true, false, false, true, address(policy));
        emit ProofSkipped(ID, P.SkipReason.STALE);
        policy.proveHeldPayments(_batch(_proof(ID, 0)));

        vm.expectEmit(true, false, false, true, address(policy));
        emit ProofSkipped(ID2, P.SkipReason.STALE);
        policy.proveHeldPayments(_batch(_proof(ID2, 0)));
        assertEq(token.balanceOf(RECIPIENT), NET);
    }

    function test_ProofForADueHoldIsSkipped() public {
        _settleDeferred(ID, RECIPIENT);
        vm.warp(MATURES_AT);
        vm.expectEmit(true, false, false, true, address(policy));
        emit ProofSkipped(ID, P.SkipReason.MATURED);
        policy.proveHeldPayments(_batch(_proof(ID, 0)));
        assertTrue(_isOpen(ID));
        assertFalse(payments.isNullified(_fresh(ID)));

        _settleDeferred(ID2, RECIPIENT);
        policy.proveHeldPayments(_batch(_proof(ID2, 1 days)));
        vm.warp(block.timestamp + 1 days);
        vm.expectEmit(true, false, false, true, address(policy));
        emit ProofSkipped(ID2, P.SkipReason.MATURED);
        policy.proveHeldPayments(_batch(_proof(ID2, 0)));
    }

    /// @dev After a share dispute the remainder releases only at maturity, so a later reversal of the paid part stays
    /// disputable: a fresh proof is skipped unverified.
    function test_ProofAfterShareDisputeIsSkipped() public {
        _settleStaked(ID);
        _submit(_dispute(ID, 24e6));

        vm.recordLogs();
        policy.proveHeldPayments(_batch(_proof(ID, 0)));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 1);
        assertEq(logs[0].topics[0], ProofSkipped.selector);
        assertEq(logs[0].topics[1], ID);
        assertEq(abi.decode(logs[0].data, (uint8)), uint8(P.SkipReason.PARTIALLY_DISPUTED));

        vm.warp(START + 2 days);
        _expectReleaseSkip(ID, P.SkipReason.NOT_DUE);
        policy.release(_ids(ID));
        vm.warp(MATURES_AT);
        policy.release(_ids(ID));
        assertEq(vault.freeStake(TAKER), GROSS - 24e6);
    }

    /// @dev A proof submitted before a share dispute is public calldata; resubmitting it afterwards must not free the
    /// relocked remainder early.
    function test_ReplayedProofAfterShareDisputeKeepsRemainderLocked() public {
        _settleDeferred(ID, RECIPIENT);
        bytes memory proveCall = abi.encodeCall(DisputeProtectionPolicyV3.proveHeldPayments, (_batch(_proof(ID, 3 days))));
        (bool proven,) = address(policy).call(proveCall);
        assertTrue(proven);
        assertEq(_releaseAt(ID), START + 3 days);

        vm.warp(START + 2 days);
        _submit(_dispute(ID, 50e6));
        uint256 remainder = NET - vault.claimable(DEPOSITOR);
        assertEq(_releaseAt(ID), 0);

        vm.expectEmit(true, false, false, true, address(policy));
        emit ProofSkipped(ID, P.SkipReason.PARTIALLY_DISPUTED);
        (bool replayed,) = address(policy).call(proveCall);
        assertTrue(replayed);
        (address lockOwner, uint256 lockAmount, uint64 maturesAt) = vault.locks(ID);
        assertEq(lockOwner, RECIPIENT);
        assertEq(lockAmount, remainder);
        assertEq(maturesAt, MATURES_AT);

        vm.warp(START + 5 days);
        _submit(_reversal(ID));
        assertEq(vault.claimable(DEPOSITOR), NET);
        assertFalse(_isOpen(ID));
        _assertNothingStranded();
    }

    function test_MixedBatchProvesFreshEntriesAndSkipsTheRest() public {
        _settleStaked(ID);
        S.SettlementContext memory reasonless = _context(ID3, RECIPIENT);
        reasonless.settlementData = abi.encode(uint256(WINDOW));
        _settleDeferred(reasonless);
        V.VerifyPaymentData[] memory proofs = _batch(_proof(ID, 0), _proof(ID2, 0), _proof(ID3, 0));

        vm.expectEmit(true, false, false, true, address(policy));
        emit HeldPaymentProven(ID, START);
        vm.expectEmit(true, false, false, true, address(policy));
        emit ProtectionReleased(ID);
        vm.expectEmit(true, false, false, true, address(policy));
        emit ProofSkipped(ID2, P.SkipReason.STALE);
        vm.expectEmit(true, false, false, true, address(policy));
        emit ProofSkipped(ID3, P.SkipReason.NOT_RELEASABLE);
        policy.proveHeldPayments(proofs);
        assertEq(vault.freeStake(TAKER), GROSS);
        assertTrue(_isOpen(ID3));
    }

    /// @dev A repeated entry is skipped once the first one paid out.
    function test_DuplicateEntriesInOneBatch() public {
        _settleDeferred(ID, RECIPIENT);
        V.VerifyPaymentData memory proof = _proof(ID, 0);
        vm.expectEmit(true, false, false, true, address(policy));
        emit ProtectionReleased(ID);
        vm.expectEmit(true, false, false, true, address(policy));
        emit ProofSkipped(ID, P.SkipReason.STALE);
        policy.proveHeldPayments(_batch(proof, proof, _proof(ID, 1 days)));
        assertEq(token.balanceOf(RECIPIENT), NET);
    }

    function test_EmptyBatchDoesNothing() public {
        vm.recordLogs();
        policy.proveHeldPayments(new V.VerifyPaymentData[](0));
        assertEq(vm.getRecordedLogs().length, 0);
    }

    /* ============ Invalid proofs revert the batch ============ */

    /// @dev Support's signer fulfils screenshot releases; it cannot end the holds they create.
    function test_ProofNotSignedByTheEnclaveRevertsTheWholeBatch() public {
        _settleDeferred(ID, RECIPIENT);
        _settleDeferred(ID2, RECIPIENT);
        bytes32[] memory keys = _keys(_fresh(ID2), _nullifier(ID2));
        for (uint256 i = 0; i < 2; i++) {
            uint256 key = i == 0 ? SUPPORT_KEY : IMPOSTOR_KEY;
            V.VerifyPaymentData[] memory proofs = new V.VerifyPaymentData[](2);
            proofs[0] = _proof(ID, 0);
            proofs[1] = _proof(ID2, 0, METHOD, GROSS, keys, key);
            vm.expectRevert(bytes(NOT_ENOUGH_SIGNATURES));
            policy.proveHeldPayments(proofs);
        }
        assertTrue(_isOpen(ID));
        assertEq(token.balanceOf(RECIPIENT), 0);
    }

    function test_HeldVerifierMustConfirmSuccessAndTheRequestedIntent() public {
        _settleDeferred(ID, RECIPIENT);
        HeldPaymentResultMock verifierMock = new HeldPaymentResultMock();
        policy.setPaymentVerifier(address(verifierMock));
        V.VerifyPaymentData[] memory proofs = _batch(_proof(ID, 0));
        V.PaymentVerificationResultV2 memory result;
        result.intentHash = ID;
        result.payment.method = METHOD;
        result.releaseAmount = GROSS;
        verifierMock.setResult(result);

        vm.expectRevert(abi.encodeWithSelector(P.HeldPaymentNotVerified.selector, ID));
        policy.proveHeldPayments(proofs);

        result.success = true;
        result.intentHash = ID2;
        verifierMock.setResult(result);
        vm.expectRevert(abi.encodeWithSelector(P.HeldPaymentNotVerified.selector, ID));
        policy.proveHeldPayments(proofs);

        result.intentHash = ID;
        verifierMock.setResult(result);
        vm.expectEmit(true, false, false, true, address(policy));
        emit ProtectionReleased(ID);
        policy.proveHeldPayments(proofs);
        assertFalse(_isOpen(ID));
        assertEq(token.balanceOf(RECIPIENT), NET);
    }

    function test_ProofForAnotherMethodReverts() public {
        _settleDeferred(ID, RECIPIENT);
        bytes32 other = keccak256("wise");
        paymentVerifier.addPaymentMethod(other);
        V.VerifyPaymentData[] memory proofs =
            _batch(_proof(ID, 0, other, GROSS, _keys(_fresh(ID), _nullifier(ID)), ENCLAVE_KEY));
        vm.expectRevert(abi.encodeWithSelector(P.PaymentMethodMismatch.selector, ID, METHOD, other));
        policy.proveHeldPayments(proofs);
        assertFalse(payments.isNullified(_fresh(ID)));
    }

    function test_ProofBelowTheReleaseAmountReverts() public {
        _settleDeferred(ID, RECIPIENT);
        V.VerifyPaymentData[] memory proofs =
            _batch(_proof(ID, 0, METHOD, GROSS - 1, _keys(_fresh(ID), _nullifier(ID)), ENCLAVE_KEY));
        vm.expectRevert(abi.encodeWithSelector(P.ReleaseNotCovered.selector, ID, GROSS, GROSS - 1));
        policy.proveHeldPayments(proofs);
        assertTrue(_isOpen(ID));
    }

    function test_ProofOfAnOrderWithoutABoundKeyReverts() public {
        _settleDeferredUnbound(_context(ID, RECIPIENT));
        V.VerifyPaymentData[] memory proofs = _batch(_proof(ID, 0));
        vm.expectRevert(bytes("UPV: Intent not fulfilled"));
        policy.proveHeldPayments(proofs);
        assertFalse(payments.isNullified(_fresh(ID)));
    }

    function test_ProofSpendingAnotherOrdersPaymentReverts() public {
        _settleDeferred(ID, RECIPIENT);
        payments.addNullifier(_fresh(ID), ID2);
        V.VerifyPaymentData[] memory proofs = _batch(_proof(ID, 0));
        vm.expectRevert(bytes("Nullifier has already been used"));
        policy.proveHeldPayments(proofs);
        assertTrue(_isOpen(ID));
    }

    /// @dev The signature binds the intent, so a proof cannot be moved onto another protection.
    function test_ProofCannotBeMovedOntoAnotherIntent() public {
        _settleDeferred(ID, RECIPIENT);
        _settleDeferred(ID2, RECIPIENT);
        V.VerifyPaymentData memory moved = _proof(ID, 0);
        moved.intentHash = ID2;
        vm.expectRevert(bytes("UPV: Attestation hash mismatch"));
        policy.proveHeldPayments(_batch(moved));
        assertTrue(_isOpen(ID2));
    }

    /* ============ Interactions ============ */

    /// @dev Someone verifies the proof on PaymentVerifier first; the policy's own call still ends the hold.
    function test_FrontRunVerificationStillEndsTheHold() public {
        _settleDeferred(ID, RECIPIENT);
        V.VerifyPaymentData memory proof = _proof(ID, 0);
        vm.prank(STRANGER);
        paymentVerifier.verifyHeldPayment(proof);
        assertTrue(_isOpen(ID));

        policy.proveHeldPayments(_batch(proof));
        assertEq(token.balanceOf(RECIPIENT), NET);
    }

    /// @dev One recipient the vault cannot pay never sinks a keeper's batch. Its proof makes the hold due and
    /// the maker can still dispute it after a failed release.
    function test_DueProofWithFailingPayoutDoesNotSinkTheBatch() public {
        BlacklistTokenMock blacklistToken = new BlacklistTokenMock();
        _deploy(blacklistToken);
        address blocked = address(0xB10C);
        _settleDeferred(ID, blocked);
        _settleDeferred(ID2, RECIPIENT);
        _settleDeferred(ID3, RECIPIENT);
        blacklistToken.setBlacklisted(blocked, true);
        P.Protection memory expected = policy.getProtection(ID);
        expected.releaseAt = START;

        vm.expectEmit(true, false, false, true, address(policy));
        emit HeldPaymentProven(ID, START);
        vm.expectEmit(true, false, false, true, address(policy));
        emit PayoutFailed(ID);
        vm.expectEmit(true, false, false, true, address(policy));
        emit HeldPaymentProven(ID2, START);
        vm.expectEmit(true, false, false, true, address(policy));
        emit ProtectionReleased(ID2);
        vm.expectEmit(true, false, false, true, address(policy));
        emit HeldPaymentProven(ID3, START + 1 days);
        policy.proveHeldPayments(_batch(_proof(ID, 0), _proof(ID2, 0), _proof(ID3, 1 days)));

        assertEq(abi.encode(policy.getProtection(ID)), abi.encode(expected));
        (address lockOwner, uint256 lockAmount,) = vault.locks(ID);
        assertEq(lockOwner, blocked);
        assertEq(lockAmount, NET);
        assertEq(blacklistToken.balanceOf(RECIPIENT), NET);
        assertEq(_releaseAt(ID3), START + 1 days);

        vm.expectEmit(true, false, false, true, address(policy));
        emit PayoutFailed(ID);
        policy.release(_ids(ID));
        vm.expectEmit(true, false, false, true, address(policy));
        emit ProofSkipped(ID, P.SkipReason.MATURED);
        policy.proveHeldPayments(_batch(_proof(ID, 0)));

        _submit(_dispute(ID, GROSS));
        assertEq(vault.claimable(DEPOSITOR), NET);
        assertFalse(_isOpen(ID));
        _assertNothingStranded();
    }

    function test_ReleaseRetriesBlockedPayoutAndPaysOtherDueHolds() public {
        BlacklistTokenMock blacklistToken = new BlacklistTokenMock();
        _deploy(blacklistToken);
        address blocked = address(0xB10C);
        _settleDeferred(ID, blocked);
        _settleDeferred(ID2, RECIPIENT);
        policy.proveHeldPayments(_batch(_proof(ID, 1 days)));
        P.Protection memory beforeRelease = policy.getProtection(ID);
        assertEq(beforeRelease.releaseAt, START + 1 days);
        blacklistToken.setBlacklisted(blocked, true);
        vm.warp(MATURES_AT);

        bytes32[] memory ids = new bytes32[](2);
        ids[0] = ID;
        ids[1] = ID2;
        vm.expectEmit(true, false, false, true, address(policy));
        emit PayoutFailed(ID);
        vm.expectEmit(true, false, false, true, address(policy));
        emit ProtectionReleased(ID2);
        policy.release(ids);

        assertEq(abi.encode(policy.getProtection(ID)), abi.encode(beforeRelease));
        (address owner, uint256 amount, uint64 maturesAt) = vault.locks(ID);
        assertEq(owner, blocked);
        assertEq(amount, NET);
        assertEq(maturesAt, MATURES_AT);
        assertEq(token.balanceOf(blocked), 0);
        assertEq(token.balanceOf(RECIPIENT), NET);
        assertFalse(_isOpen(ID2));

        blacklistToken.setBlacklisted(blocked, false);
        vm.expectEmit(true, false, false, true, address(policy));
        emit ProtectionReleased(ID);
        policy.release(_ids(ID));

        assertFalse(_isOpen(ID));
        assertEq(token.balanceOf(blocked), NET);
        _assertNothingStranded();
    }

    /// @dev A failed stake unlock (the policy lost its vault controller role) is likewise kept, not fatal.
    function test_DueProofWithFailingStakeUnlockKeepsTheProtection() public {
        _settleStaked(ID);
        vault.setController(address(policy), false);

        vm.expectEmit(true, false, false, true, address(policy));
        emit PayoutFailed(ID);
        policy.proveHeldPayments(_batch(_proof(ID, 0)));
        assertEq(_releaseAt(ID), START);
        assertEq(vault.lockedStake(TAKER), GROSS);

        vault.setController(address(policy), true);
        policy.release(_ids(ID));
        assertEq(vault.freeStake(TAKER), GROSS);
    }

    function test_ProofOnABackedHoldUnlocksTheBackersStake() public {
        _settleDeferred(ID, RECIPIENT);
        _stake(BACKER, GROSS);
        _back(ID);
        policy.proveHeldPayments(_batch(_proof(ID, 0)));
        assertEq(vault.freeStake(BACKER), GROSS);
        assertEq(token.balanceOf(RECIPIENT), NET);
        assertFalse(_isOpen(ID));
    }

    function test_BackingKeepsAProvenReleaseTime() public {
        _settleDeferred(ID, RECIPIENT);
        uint64 releaseAt = START + 2 days;
        policy.proveHeldPayments(_batch(_proof(ID, 2 days)));
        _stake(BACKER, GROSS);
        _back(ID);
        assertEq(token.balanceOf(RECIPIENT), NET);
        assertEq(_releaseAt(ID), releaseAt);

        vm.warp(releaseAt - 1);
        _expectReleaseSkip(ID, P.SkipReason.NOT_DUE);
        policy.release(_ids(ID));
        vm.warp(releaseAt);
        policy.release(_ids(ID));
        assertEq(vault.freeStake(BACKER), GROSS);
    }

    function test_BackingSkipsAHoldWhoseProvenReleaseIsDue() public {
        _settleDeferred(ID, RECIPIENT);
        policy.proveHeldPayments(_batch(_proof(ID, 2 days)));
        _stake(BACKER, GROSS);

        vm.warp(START + 2 days);
        vm.expectEmit(true, true, true, true, address(policy));
        emit BackingSkipped(ID, P.SkipReason.MATURED);
        _back(ID);
        assertEq(vault.freeStake(BACKER), GROSS);
        assertTrue(policy.getProtection(ID).deferredPayout);
    }

    function test_WaiveBeforeProvenReleaseAtClosesProtectionToLaterEvidence() public {
        _settleDeferred(ID, RECIPIENT);
        V.VerifyPaymentData[] memory proofs = _batch(_proof(ID, 1 days));
        policy.proveHeldPayments(proofs);
        IDisputeVerifier.DisputeAttestation memory dispute = _reversal(ID);

        vm.prank(DEPOSITOR);
        policy.waive(_ids(ID));
        assertEq(token.balanceOf(RECIPIENT), NET);
        assertFalse(_isOpen(ID));

        vm.expectEmit(true, false, false, true, address(policy));
        emit DisputeSkipped(ID, P.SkipReason.STALE);
        _submit(dispute);
        vm.expectEmit(true, false, false, true, address(policy));
        emit ProofSkipped(ID, P.SkipReason.STALE);
        policy.proveHeldPayments(proofs);
        _assertNothingStranded();
    }

    /// @dev A share dispute after a proven future release time pays the maker's share, clears the release time and
    /// relocks the remainder until maturity.
    function test_ShareDisputeAfterProvenReleaseAtClearsIt() public {
        _settleDeferred(ID, RECIPIENT);
        policy.proveHeldPayments(_batch(_proof(ID, 3 days)));
        vm.warp(START + 3 days - 1);

        vm.expectEmit(true, true, true, true, address(policy));
        emit DisputeResolved(ID, RECIPIENT, DEPOSITOR, 23_772_000, keccak256(abi.encode("dispute", ID)));
        vm.expectEmit(true, true, false, true, address(policy));
        emit RemainderRelocked(ID, RECIPIENT, NET - 23_772_000, MATURES_AT);
        _submit(_dispute(ID, 24e6));
        assertEq(_releaseAt(ID), 0);
        assertTrue(policy.getProtection(ID).partiallyDisputed);

        vm.warp(START + 3 days);
        _expectReleaseSkip(ID, P.SkipReason.NOT_DUE);
        policy.release(_ids(ID));
        vm.warp(MATURES_AT);
        policy.release(_ids(ID));
        assertEq(token.balanceOf(RECIPIENT), NET - 23_772_000);
        _assertNothingStranded();
    }

    /// @dev A dispute stays possible after the release time until the protection is paid out.
    function test_DisputeAfterReleaseAtBeforePayoutSucceeds() public {
        _settleStaked(ID);
        policy.proveHeldPayments(_batch(_proof(ID, 1 days)));
        vm.warp(START + 2 days);

        _submit(_dispute(ID, GROSS));
        assertEq(vault.claimable(DEPOSITOR), GROSS);
        assertFalse(_isOpen(ID));
    }

    /// @dev The recipient re-enters through a token hook while proveHeldPayments pays it out; every attempt fails.
    function test_ReentrantPayoutDuringProofFails() public {
        PayoutHookTokenMock hookToken = new PayoutHookTokenMock();
        _deploy(hookToken);
        ReentrantPayoutRecipientMock recipient = new ReentrantPayoutRecipientMock();
        _settleDeferred(ID, address(recipient));
        _settleDeferred(ID2, address(recipient));
        V.VerifyPaymentData[] memory proofs = _batch(_proof(ID, 0));
        bytes[] memory payloads = new bytes[](3);
        payloads[0] = abi.encodeCall(DisputeProtectionPolicyV3.proveHeldPayments, (_batch(_proof(ID2, 0))));
        payloads[1] = abi.encodeCall(DisputeProtectionPolicyV3.submitDisputes, (_one(_dispute(ID2, GROSS))));
        payloads[2] = abi.encodeCall(DisputeProtectionPolicyV3.proveHeldPayments, (proofs));
        recipient.arm(address(policy), payloads);
        hookToken.setHookTarget(address(recipient));

        policy.proveHeldPayments(proofs);

        assertEq(recipient.hookCalls(), 1);
        assertEq(recipient.reentrySuccesses(), 0);
        assertEq(recipient.failureCount(), 3);
        for (uint256 index; index < 3; ++index) {
            assertEq(recipient.failure(index), abi.encodeWithSignature("Error(string)", REENTRANT_CALL));
        }
        assertEq(hookToken.balanceOf(address(recipient)), NET);
        assertTrue(_isOpen(ID2));
        _assertNothingStranded();
    }

    /* ============ Governance ============ */

    function test_SetPaymentVerifierIsOwnerOnlyAndEmits() public {
        PaymentVerifier next =
            new PaymentVerifier(orchestrators, INullifierRegistryV2(address(payments)), fulfilWitnesses, enclave);
        next.addPaymentMethod(METHOD);
        payments.addWritePermission(address(next));
        vm.prank(STRANGER);
        vm.expectRevert(bytes("Ownable: caller is not the owner"));
        policy.setPaymentVerifier(address(next));

        vm.expectRevert(P.ZeroAddress.selector);
        policy.setPaymentVerifier(address(0));
        vm.expectRevert(abi.encodeWithSelector(P.InvalidContract.selector, STRANGER));
        policy.setPaymentVerifier(STRANGER);
        assertEq(address(policy.paymentVerifier()), address(paymentVerifier));

        _settleDeferred(ID, RECIPIENT);
        V.VerifyPaymentData[] memory signedForOld = _batch(_proof(ID, 0));
        vm.expectEmit(true, true, false, true, address(policy));
        emit PaymentVerifierUpdated(address(paymentVerifier), address(next));
        policy.setPaymentVerifier(address(next));
        assertEq(address(policy.paymentVerifier()), address(next));

        vm.expectRevert(bytes(NOT_ENOUGH_SIGNATURES));
        policy.proveHeldPayments(signedForOld);
    }

    /* ============ Gas ============ */

    /// @dev 50 deferred holds proven in one call with real witness signatures and nullifier writes, from cold
    /// storage. Logs the execution gas of the call and the calldata gas a transaction would add.
    function test_GasFiftyProofBatch() public {
        uint256 count = 50;
        V.VerifyPaymentData[] memory held = new V.VerifyPaymentData[](count);
        V.VerifyPaymentData[] memory due = new V.VerifyPaymentData[](count);
        for (uint256 index; index < count; ++index) {
            bytes32 heldId = keccak256(abi.encode("held", index));
            bytes32 dueId = keccak256(abi.encode("due", index));
            _settleDeferred(heldId, address(uint160(0x1000 + index)));
            _settleDeferred(dueId, address(uint160(0x2000 + index)));
            held[index] = _proof(heldId, 7 days);
            due[index] = _proof(dueId, 0);
        }

        uint256 heldGas = _measure(held);
        uint256 dueGas = _measure(due);
        emit log_named_uint("proveHeldPayments x50, window 7 days (store), execution gas", heldGas);
        emit log_named_uint("proveHeldPayments x50, window 0 (pay out), execution gas", dueGas);
        emit log_named_uint(
            "proveHeldPayments x50, calldata gas", _calldataGas(abi.encodeCall(policy.proveHeldPayments, (held)))
        );

        for (uint256 index; index < count; ++index) {
            assertEq(_releaseAt(held[index].intentHash), START + 7 days);
            assertFalse(_isOpen(due[index].intentHash));
            assertEq(token.balanceOf(address(uint160(0x2000 + index))), NET);
        }
    }

    function _measure(V.VerifyPaymentData[] memory proofs) internal returns (uint256 gasUsed) {
        address[7] memory touched = [
            address(policy), address(vault), address(paymentVerifier), address(enclave), address(payments),
            address(predecessor), address(token)
        ];
        for (uint256 index; index < touched.length; ++index) vm.cool(touched[index]);
        uint256 gasBefore = gasleft();
        policy.proveHeldPayments(proofs);
        gasUsed = gasBefore - gasleft();
    }

    function _calldataGas(bytes memory callData) internal pure returns (uint256 gas) {
        for (uint256 index; index < callData.length; ++index) gas += callData[index] == 0 ? 4 : 16;
    }
}
