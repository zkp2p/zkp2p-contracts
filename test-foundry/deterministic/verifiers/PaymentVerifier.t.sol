// SPDX-License-Identifier: MIT
pragma solidity ^0.8.18;

import {Test, Vm} from "forge-std/Test.sol";

import {PaymentVerifier} from "contracts/unifiedVerifier/PaymentVerifier.sol";
import {MultiAttestationVerifier} from "contracts/unifiedVerifier/MultiAttestationVerifier.sol";
import {NullifierRegistry} from "contracts/registries/NullifierRegistry.sol";
import {NullifierRegistryV2} from "contracts/registries/NullifierRegistryV2.sol";
import {NullifierRegistryV3} from "contracts/registries/NullifierRegistryV3.sol";
import {OrchestratorRegistry} from "contracts/registries/OrchestratorRegistry.sol";
import {IAttestationVerifier} from "contracts/interfaces/IAttestationVerifier.sol";
import {INullifierRegistry} from "contracts/interfaces/INullifierRegistry.sol";
import {INullifierRegistryV2} from "contracts/interfaces/INullifierRegistryV2.sol";
import {INullifierRegistryV3} from "contracts/interfaces/INullifierRegistryV3.sol";
import {IOrchestratorV2} from "contracts/interfaces/IOrchestratorV2.sol";
import {IOrchestratorV4} from "contracts/interfaces/IOrchestratorV4.sol";
import {IPaymentVerifierV2} from "contracts/interfaces/IPaymentVerifierV2.sol";
import {IPostIntentHookV2} from "contracts/interfaces/IPostIntentHookV2.sol";
import {IReferralFee} from "contracts/interfaces/IReferralFee.sol";
import {FailingAttestationVerifier} from "../../mocks/FailingAttestationVerifier.sol";
import {
    UnifiedPaymentVerifierV4CallerHarness,
    UnifiedPaymentVerifierV4V4CallerHarness
} from "../../mocks/UnifiedPaymentVerifierV4CallerHarness.sol";

/**
 * @notice PaymentVerifier with distinct verifiers: fulfilment trusts the enclave and support's signer (threshold one),
 * held proofs only the enclave, so each check provably uses its own. The rollout gives both the live verifier.
 */
contract PaymentVerifierTest is Test {
    event PaymentVerified(
        bytes32 indexed intentHash,
        bytes32 indexed method,
        bytes32 indexed currency,
        uint256 amount,
        uint256 timestamp,
        bytes32 paymentId,
        bytes32 payeeId
    );
    event HeldPaymentVerified(
        bytes32 indexed intentHash,
        bytes32 indexed method,
        bytes32 indexed currency,
        uint256 amount,
        uint256 timestamp,
        bytes32 paymentId,
        bytes32 payeeId
    );
    event NullifierAdded(bytes32 indexed nullifier, bytes32 indexed intentHash, address indexed writer);
    event HeldAttestationVerifierUpdated(address indexed oldVerifier, address indexed newVerifier);

    string internal constant THRESHOLD_ERROR = "ThresholdSigVerifierUtils: Not enough valid witness signatures";
    bytes32 internal constant PAYMENT_TYPEHASH =
        keccak256("PaymentAttestation(bytes32 intentHash,uint256 releaseAmount,bytes32 dataHash)");
    bytes32 internal constant HELD_TYPEHASH =
        keccak256("HeldPaymentAttestation(bytes32 intentHash,uint256 releaseAmount,bytes32 dataHash)");

    uint256 internal constant ENCLAVE_KEY = 0xA11CE;
    uint256 internal constant SUPPORT_KEY = 0x5A9;
    uint256 internal constant AMOUNT = 50e6;
    uint256 internal constant TIMESTAMP = 1_000_000;
    uint256 internal constant CONVERSION_RATE = 1e18;
    bytes32 internal constant METHOD = keccak256("method");
    bytes32 internal constant USD = keccak256("USD");
    bytes32 internal constant PAYEE = keccak256("payee");
    bytes32 internal constant INTENT_A = keccak256("intent-a");
    bytes32 internal constant INTENT_B = keccak256("intent-b");

    bytes32 internal constant PAYMENT_ID = keccak256("payment-id");
    bytes32 internal constant FRESH_PAYMENT_ID = keccak256("fresh-payment-id");
    bytes32 internal constant DAY0_KEY = keccak256("day-0-key");
    bytes32 internal constant FRESH_KEY = keccak256("fresh-key");
    bytes32 internal constant OTHER_KEY = keccak256("other-key");
    bytes32 internal constant SHARED_KEY = keccak256("shared-key");

    NullifierRegistry internal legacyRegistry;
    NullifierRegistryV2 internal predecessor;
    NullifierRegistryV3 internal nullifierRegistry;
    OrchestratorRegistry internal orchestratorRegistry;
    MultiAttestationVerifier internal fulfilVerifier;
    MultiAttestationVerifier internal enclaveVerifier;
    PaymentVerifier internal verifier;
    UnifiedPaymentVerifierV4V4CallerHarness internal caller;

    function setUp() public {
        vm.warp(TIMESTAMP);
        legacyRegistry = new NullifierRegistry();
        predecessor = new NullifierRegistryV2(INullifierRegistry(address(legacyRegistry)));
        nullifierRegistry = new NullifierRegistryV3(predecessor);
        orchestratorRegistry = new OrchestratorRegistry();
        fulfilVerifier = new MultiAttestationVerifier(_witnesses(vm.addr(ENCLAVE_KEY), vm.addr(SUPPORT_KEY)), 1);
        address[] memory enclaveOnly = new address[](1);
        enclaveOnly[0] = vm.addr(ENCLAVE_KEY);
        enclaveVerifier = new MultiAttestationVerifier(enclaveOnly, 1);
        verifier = new PaymentVerifier(
            orchestratorRegistry, INullifierRegistryV2(address(nullifierRegistry)), fulfilVerifier, enclaveVerifier
        );
        caller = new UnifiedPaymentVerifierV4V4CallerHarness();

        orchestratorRegistry.addOrchestrator(address(caller));
        nullifierRegistry.addWritePermission(address(verifier));
        legacyRegistry.addWritePermission(address(this));
        predecessor.addWritePermission(address(this));
        verifier.addPaymentMethod(METHOD);
        caller.setIntent(INTENT_A, _intent());
        caller.setIntent(INTENT_B, _intent());
    }

    /* ============ Fulfilment ============ */

    function test_FulfilmentSpendsEverySignedNullifierAsGiven() public {
        vm.expectEmit(true, true, true, true, address(nullifierRegistry));
        emit NullifierAdded(DAY0_KEY, INTENT_A, address(verifier));
        vm.expectEmit(true, true, true, true, address(nullifierRegistry));
        emit NullifierAdded(SHARED_KEY, INTENT_A, address(verifier));
        vm.expectEmit(true, true, true, true, address(verifier));
        emit PaymentVerified(INTENT_A, METHOD, USD, AMOUNT, TIMESTAMP * 1000, PAYMENT_ID, PAYEE);
        (IPaymentVerifierV2.PaymentVerificationResultV2 memory result, bytes memory settlementData) =
            _fulfil(INTENT_A, _proof(INTENT_A, _keys(DAY0_KEY, SHARED_KEY), hex"deadbeef", ENCLAVE_KEY));

        assertTrue(result.success);
        assertEq(result.intentHash, INTENT_A);
        assertEq(result.releaseAmount, AMOUNT);
        assertEq(result.attestedReleaseAmount, AMOUNT);
        assertEq(result.payment.paymentId, PAYMENT_ID);
        assertEq(result.intent.intentHash, INTENT_A);
        assertEq(settlementData, hex"deadbeef");
        assertEq(nullifierRegistry.intentHashByNullifier(DAY0_KEY), INTENT_A);
        assertEq(nullifierRegistry.intentHashByNullifier(SHARED_KEY), INTENT_A);
    }

    function test_FulfilmentAcceptsSupportsSigner() public {
        _fulfil(INTENT_A, _proof(INTENT_A, _keys(DAY0_KEY), "", SUPPORT_KEY));
        assertEq(nullifierRegistry.intentHashByNullifier(DAY0_KEY), INTENT_A);
    }

    function test_SharedNullifierStopsASecondProofOfTheSameTransfer() public {
        _fulfil(INTENT_A, _proof(INTENT_A, _keys(DAY0_KEY, SHARED_KEY), "", ENCLAVE_KEY));

        bytes memory second = _proof(INTENT_B, _keys(OTHER_KEY, SHARED_KEY), "", ENCLAVE_KEY);
        vm.expectRevert("Nullifier has already been used");
        _fulfil(INTENT_B, second);
        assertFalse(nullifierRegistry.isNullified(OTHER_KEY));
    }

    function test_PaymentSettledBeforeTheRegistryCutoverCannotSettleAgain() public {
        predecessor.addNullifier(DAY0_KEY, keccak256("pre-cutover-intent"));
        bytes memory proof = _proof(INTENT_A, _keys(DAY0_KEY, SHARED_KEY), "", ENCLAVE_KEY);
        vm.expectRevert("Nullifier has already been used");
        _fulfil(INTENT_A, proof);

        legacyRegistry.addNullifier(OTHER_KEY);
        proof = _proof(INTENT_A, _keys(OTHER_KEY), "", ENCLAVE_KEY);
        vm.expectRevert("Nullifier has already been used");
        _fulfil(INTENT_A, proof);
        assertFalse(nullifierRegistry.isNullified(SHARED_KEY));
    }

    function test_FulfilmentRejectsEmptyZeroAndRepeatedNullifiers() public {
        bytes memory proof = _proof(INTENT_A, new bytes32[](0), "", ENCLAVE_KEY);
        vm.expectRevert("UPV: No nullifiers");
        _fulfil(INTENT_A, proof);

        proof = _proof(INTENT_A, _keys(DAY0_KEY, bytes32(0)), "", ENCLAVE_KEY);
        vm.expectRevert(INullifierRegistryV3.ZeroNullifier.selector);
        _fulfil(INTENT_A, proof);

        proof = _proof(INTENT_A, _keys(SHARED_KEY, SHARED_KEY), "", ENCLAVE_KEY);
        vm.expectRevert("Nullifier has already been used");
        _fulfil(INTENT_A, proof);

        assertFalse(nullifierRegistry.isNullified(DAY0_KEY));
        assertFalse(nullifierRegistry.isNullified(SHARED_KEY));
    }

    function test_SignedNullifierListCannotBeExtendedOrTrimmed() public {
        PaymentVerifier.PaymentAttestation memory attestation = abi.decode(
            _proof(INTENT_A, _keys(DAY0_KEY, SHARED_KEY), "", ENCLAVE_KEY), (PaymentVerifier.PaymentAttestation)
        );
        attestation.data = abi.encode(_payment(PAYMENT_ID), _snapshot(INTENT_A), bytes(""), _keys(DAY0_KEY));
        vm.expectRevert("UPV: Data hash mismatch");
        _fulfil(INTENT_A, abi.encode(attestation));

        attestation.dataHash = keccak256(attestation.data);
        vm.expectRevert(bytes(THRESHOLD_ERROR));
        _fulfil(INTENT_A, abi.encode(attestation));
        assertFalse(nullifierRegistry.isNullified(DAY0_KEY));
    }

    function test_FulfilmentRejectsMalformedProofsWithoutSpendingANullifier() public {
        IPaymentVerifierV2.PaymentDetails memory payment = _payment(PAYMENT_ID);
        IPaymentVerifierV2.IntentSnapshot memory snapshot = _snapshot(INTENT_A);

        _expectFulfilFailure(_proof(INTENT_B, AMOUNT, payment, snapshot), "UPV: Attestation hash mismatch");
        _expectFulfilFailure(_proof(INTENT_A, 0, payment, snapshot), "UPV: Invalid release amount");

        payment.method = keccak256("unknown");
        _expectFulfilFailure(_proof(INTENT_A, AMOUNT, payment, snapshot), "UPV: Invalid payment method");
        verifier.addPaymentMethod(payment.method);
        _expectFulfilFailure(_proof(INTENT_A, AMOUNT, payment, snapshot), "UPV: Payment method mismatch");
        payment = _payment(PAYMENT_ID);

        payment.paymentId = bytes32(0);
        _expectFulfilFailure(_proof(INTENT_A, AMOUNT, payment, snapshot), "UPV: Invalid payment ID");
        payment = _payment(PAYMENT_ID);

        payment.amount = 0;
        _expectFulfilFailure(_proof(INTENT_A, AMOUNT, payment, snapshot), "UPV: Invalid payment amount");
        payment = _payment(PAYMENT_ID);

        payment.currency = bytes32(0);
        _expectFulfilFailure(_proof(INTENT_A, AMOUNT, payment, snapshot), "UPV: Invalid payment currency");
        payment = _payment(PAYMENT_ID);

        snapshot.intentHash = INTENT_B;
        _expectFulfilFailure(_proof(INTENT_A, AMOUNT, payment, snapshot), "UPV: Snapshot hash mismatch");
        snapshot = _snapshot(INTENT_A);

        snapshot.timestampBuffer = 48 hours * 1000 + 1;
        _expectFulfilFailure(
            _proof(INTENT_A, AMOUNT, payment, snapshot), "UPV: Snapshot timestamp buffer exceeds maximum"
        );
        snapshot = _snapshot(INTENT_A);

        bytes memory outsider = _sign(
            INTENT_A, AMOUNT, abi.encode(payment, snapshot, bytes(""), _keys(DAY0_KEY, SHARED_KEY)), 0xBAD
        );
        _expectFulfilFailure(outsider, THRESHOLD_ERROR);

        assertFalse(nullifierRegistry.isNullified(DAY0_KEY));
        assertFalse(nullifierRegistry.isNullified(SHARED_KEY));
    }

    function test_FulfilmentChecksTheSnapshotAgainstTheLiveIntent() public {
        IPaymentVerifierV2.PaymentDetails memory payment = _payment(PAYMENT_ID);
        string[8] memory reasons = [
            "UPV: Snapshot payee mismatch",
            "UPV: Snapshot amount mismatch",
            "UPV: Snapshot method mismatch",
            "UPV: Snapshot currency mismatch",
            "UPV: Snapshot rate mismatch",
            "UPV: Snapshot timestamp mismatch",
            "UPV: Snapshot payer commitment mismatch",
            "UPV: Snapshot owner mismatch"
        ];
        for (uint256 i = 0; i < reasons.length; i++) {
            IOrchestratorV4.Intent memory intent = _intent();
            if (i == 0) intent.payeeId = keccak256("other-payee");
            if (i == 1) intent.amount = AMOUNT + 1;
            if (i == 2) intent.paymentMethod = keccak256("other-method");
            if (i == 3) intent.fiatCurrency = keccak256("EUR");
            if (i == 4) intent.conversionRate = CONVERSION_RATE + 1;
            if (i == 5) intent.timestamp = TIMESTAMP + 1;
            if (i == 6) intent.payerCommitment = hex"01";
            if (i == 7) intent.owner = address(5);
            caller.setIntent(INTENT_A, intent);
            _expectFulfilFailure(_proof(INTENT_A, AMOUNT, payment, _snapshot(INTENT_A)), reasons[i]);
        }
        assertFalse(nullifierRegistry.isNullified(DAY0_KEY));
    }

    function test_BothPathsRejectFalseAttestationVerifierResult() public {
        _fulfil(INTENT_A, _proof(INTENT_A, _keys(DAY0_KEY), "", ENCLAVE_KEY));
        FailingAttestationVerifier rejecting = new FailingAttestationVerifier();
        verifier.setAttestationVerifier(address(rejecting));
        verifier.setHeldAttestationVerifier(address(rejecting));

        bytes memory fulfilProof = _proof(INTENT_B, _keys(OTHER_KEY), "", ENCLAVE_KEY);
        vm.expectRevert("UPV: Invalid attestation");
        _fulfil(INTENT_B, fulfilProof);

        bytes memory heldProof = _heldProof(INTENT_A, _keys(FRESH_KEY, DAY0_KEY), abi.encode(uint256(0)));
        vm.expectRevert("UPV: Invalid attestation");
        _verifyHeld(INTENT_A, heldProof);

        assertFalse(nullifierRegistry.isNullified(OTHER_KEY));
        assertFalse(nullifierRegistry.isNullified(FRESH_KEY));
    }

    function test_FulfilmentChecksLiveIntentBeforeSignature() public {
        IOrchestratorV4.Intent memory intent = _intent();
        intent.amount += 1;
        caller.setIntent(INTENT_A, intent);
        _expectFulfilFailure(_proof(INTENT_A, _keys(DAY0_KEY), "", 0xBAD), "UPV: Snapshot amount mismatch");
        assertFalse(nullifierRegistry.isNullified(DAY0_KEY));
    }

    function test_FulfilmentCapsTheReleaseAtTheIntentAmountAndKeepsTheAttestedAmount() public {
        bytes memory data = abi.encode(_payment(PAYMENT_ID), _snapshot(INTENT_A), bytes(""), _keys(DAY0_KEY));
        (IPaymentVerifierV2.PaymentVerificationResultV2 memory result,) =
            _fulfil(INTENT_A, _sign(INTENT_A, AMOUNT + 1, data, ENCLAVE_KEY));
        assertEq(result.releaseAmount, AMOUNT);
        assertEq(result.attestedReleaseAmount, AMOUNT + 1);
    }

    /// @dev O2-shaped orchestrators settle without reading the signed window, so a hold would not hold.
    function test_OnlyRegisteredOrchestratorV4sCanFulfil() public {
        bytes memory proof = _proof(INTENT_A, _keys(DAY0_KEY), "", ENCLAVE_KEY);
        IPaymentVerifierV2.VerifyPaymentData memory request = IPaymentVerifierV2.VerifyPaymentData(INTENT_A, proof, "");

        vm.expectRevert("Only orchestrator can call");
        verifier.verifyPayment(request);

        UnifiedPaymentVerifierV4CallerHarness v2Caller = new UnifiedPaymentVerifierV4CallerHarness();
        v2Caller.setIntent(INTENT_A, _v2Intent());
        orchestratorRegistry.addOrchestrator(address(v2Caller));
        vm.expectRevert("UPV: Unsupported orchestrator");
        v2Caller.verifyPayment(IPaymentVerifierV2(address(verifier)), request);

        assertFalse(nullifierRegistry.isNullified(DAY0_KEY));
    }

    /* ============ Held payment proofs ============ */

    /// @dev After the routing cutover fulfilment proofs are signed for this domain too. A buyer's zero-window
    /// fulfilment proof over terms they chose, carrying only the payment key fulfilment bound, must not end the hold;
    /// and a held proof must not fulfil.
    function test_HeldAndFulfilmentProofsNeverPassAsEachOther() public {
        _fulfil(INTENT_A, _proof(INTENT_A, _keys(DAY0_KEY), "", ENCLAVE_KEY));
        IPaymentVerifierV2.IntentSnapshot memory chosen = _snapshot(INTENT_A);
        chosen.payeeDetails = keccak256("buyer's own account");
        IPaymentVerifierV2.PaymentDetails memory payment = _payment(PAYMENT_ID);
        payment.payeeId = chosen.payeeDetails;
        bytes memory fulfilment =
            _sign(INTENT_A, AMOUNT, abi.encode(payment, chosen, abi.encode(uint256(0)), _keys(DAY0_KEY)), ENCLAVE_KEY);
        vm.expectRevert(bytes(THRESHOLD_ERROR));
        _verifyHeld(INTENT_A, fulfilment);

        bytes memory held = _signHeld(
            INTENT_B, AMOUNT, abi.encode(_payment(PAYMENT_ID), _snapshot(INTENT_B), bytes(""), _keys(OTHER_KEY)), ENCLAVE_KEY
        );
        vm.expectRevert(bytes(THRESHOLD_ERROR));
        _fulfil(INTENT_B, held);
        assertFalse(nullifierRegistry.isNullified(OTHER_KEY));
    }

    /// @dev Support's screenshot release fulfilled A with a weak key; the enclave's fresh proof carries the real
    /// payment's key and A's day-0 key. Anyone may submit it, and only the new key is written.
    function test_HeldProofTiesTheFreshPaymentToTheFulfilledOrder() public {
        _fulfil(INTENT_A, _proof(INTENT_A, _keys(DAY0_KEY), "", SUPPORT_KEY));
        bytes memory held = _heldProof(INTENT_A, _keys(FRESH_KEY, DAY0_KEY), abi.encode(uint256(0)));

        vm.recordLogs();
        vm.prank(makeAddr("anyone"));
        (IPaymentVerifierV2.PaymentVerificationResultV2 memory result, bytes memory settlementData) =
            _verifyHeld(INTENT_A, held);

        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 2);
        assertEq(logs[0].topics[0], NullifierAdded.selector);
        assertEq(logs[0].topics[1], FRESH_KEY);
        assertEq(logs[0].topics[2], INTENT_A);
        assertEq(logs[1].emitter, address(verifier));
        assertEq(logs[1].topics[0], HeldPaymentVerified.selector);
        assertEq(logs[1].topics[1], INTENT_A);
        assertEq(
            logs[1].data,
            abi.encode(AMOUNT, TIMESTAMP * 1000, FRESH_PAYMENT_ID, PAYEE)
        );

        assertTrue(result.success);
        assertEq(result.intentHash, INTENT_A);
        assertEq(result.releaseAmount, AMOUNT);
        assertEq(result.payment.paymentId, FRESH_PAYMENT_ID);
        assertEq(settlementData, abi.encode(uint256(0)));
        assertEq(nullifierRegistry.intentHashByNullifier(FRESH_KEY), INTENT_A);
    }

    function test_HeldProofOfTheSamePaymentIdWritesNothing() public {
        _fulfil(INTENT_A, _proof(INTENT_A, _keys(DAY0_KEY), "", ENCLAVE_KEY));

        vm.recordLogs();
        _verifyHeld(INTENT_A, _heldProof(INTENT_A, _keys(DAY0_KEY), abi.encode(uint256(0))));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 1);
        assertEq(logs[0].topics[0], HeldPaymentVerified.selector);
    }

    /// @dev Ravi's fulfilment of A failed, so no key is bound to A. His fresh proof of A must not spend the payment,
    /// or the re-signalled order B could never be fulfilled with it.
    function test_HeldProofOfAnUnfulfilledOrderReverts() public {
        bytes memory held = _heldProof(INTENT_A, _keys(FRESH_KEY), abi.encode(uint256(0)));
        vm.expectRevert("UPV: Intent not fulfilled");
        _verifyHeld(INTENT_A, held);

        _fulfil(INTENT_B, _proof(INTENT_B, _keys(OTHER_KEY), "", ENCLAVE_KEY));
        held = _heldProof(INTENT_A, _keys(FRESH_KEY, OTHER_KEY), abi.encode(uint256(0)));
        vm.expectRevert("UPV: Intent not fulfilled");
        _verifyHeld(INTENT_A, held);

        assertFalse(nullifierRegistry.isNullified(FRESH_KEY));
        _fulfil(INTENT_A, _proof(INTENT_A, _keys(FRESH_KEY), "", ENCLAVE_KEY));
    }

    /// @dev Someone able to sign a second order proof could restate the order's terms around its public payment ID.
    /// The anchor is the last key, where the enclave puts the evidence key that commits to the fulfilled terms, so a
    /// bound payment-ID key anywhere else anchors nothing.
    function test_OnlyTheLastNullifierAnchors() public {
        _fulfil(INTENT_A, _proof(INTENT_A, _keys(DAY0_KEY, SHARED_KEY), "", SUPPORT_KEY));

        bytes memory restated = _heldProof(INTENT_A, _keys(DAY0_KEY, FRESH_KEY), abi.encode(uint256(0)));
        vm.expectRevert("UPV: Intent not fulfilled");
        _verifyHeld(INTENT_A, restated);
        assertFalse(nullifierRegistry.isNullified(FRESH_KEY));

        _verifyHeld(INTENT_A, _heldProof(INTENT_A, _keys(DAY0_KEY, FRESH_KEY, SHARED_KEY), abi.encode(uint256(0))));
        assertEq(nullifierRegistry.intentHashByNullifier(FRESH_KEY), INTENT_A);
    }

    function test_HeldProofRefusesAPaymentAnotherOrderSpent() public {
        _fulfil(INTENT_A, _proof(INTENT_A, _keys(DAY0_KEY), "", ENCLAVE_KEY));
        _fulfil(INTENT_B, _proof(INTENT_B, _keys(OTHER_KEY), "", ENCLAVE_KEY));

        bytes memory held = _heldProof(INTENT_A, _keys(FRESH_KEY, OTHER_KEY, DAY0_KEY), abi.encode(uint256(0)));
        vm.expectRevert("Nullifier has already been used");
        _verifyHeld(INTENT_A, held);

        legacyRegistry.addNullifier(SHARED_KEY);
        held = _heldProof(INTENT_A, _keys(FRESH_KEY, SHARED_KEY, DAY0_KEY), abi.encode(uint256(0)));
        vm.expectRevert("Nullifier has already been used");
        _verifyHeld(INTENT_A, held);

        assertFalse(nullifierRegistry.isNullified(FRESH_KEY));
        assertEq(nullifierRegistry.intentHashByNullifier(OTHER_KEY), INTENT_B);
    }

    /// @dev A front-runner who submits the proof first does V3's write early; V3's own call still succeeds.
    function test_HeldProofCanBeVerifiedAgain() public {
        _fulfil(INTENT_A, _proof(INTENT_A, _keys(DAY0_KEY), "", ENCLAVE_KEY));
        bytes memory held = _heldProof(INTENT_A, _keys(FRESH_KEY, DAY0_KEY), abi.encode(uint256(0)));
        _verifyHeld(INTENT_A, held);

        vm.recordLogs();
        (IPaymentVerifierV2.PaymentVerificationResultV2 memory result,) = _verifyHeld(INTENT_A, held);
        assertTrue(result.success);
        assertEq(vm.getRecordedLogs().length, 1);
    }

    /// @dev Its type alone refuses it; were it a fulfilment proof, its bound anchor would refuse it too.
    function test_HeldProofCannotFulfilAnyOrder() public {
        _fulfil(INTENT_A, _proof(INTENT_A, _keys(DAY0_KEY), "", ENCLAVE_KEY));
        bytes memory held = _heldProof(INTENT_A, _keys(FRESH_KEY, DAY0_KEY), abi.encode(uint256(0)));
        vm.expectRevert(bytes(THRESHOLD_ERROR));
        _fulfil(INTENT_A, held);

        bytes memory sameKeys = _proof(INTENT_A, _keys(FRESH_KEY, DAY0_KEY), abi.encode(uint256(0)), ENCLAVE_KEY);
        vm.expectRevert("Nullifier has already been used");
        _fulfil(INTENT_A, sameKeys);
    }

    function test_HeldProofTrustsOnlyItsOwnVerifier() public {
        _fulfil(INTENT_A, _proof(INTENT_A, _keys(DAY0_KEY), "", ENCLAVE_KEY));
        bytes memory data =
            abi.encode(_payment(FRESH_PAYMENT_ID), _snapshot(INTENT_A), abi.encode(uint256(0)), _keys(FRESH_KEY, DAY0_KEY));

        bytes memory supportSigned = _signHeld(INTENT_A, AMOUNT, data, SUPPORT_KEY);
        vm.expectRevert(bytes(THRESHOLD_ERROR));
        _verifyHeld(INTENT_A, supportSigned);
        assertFalse(nullifierRegistry.isNullified(FRESH_KEY));

        _verifyHeld(INTENT_A, _signHeld(INTENT_A, AMOUNT, data, ENCLAVE_KEY));
        assertEq(nullifierRegistry.intentHashByNullifier(FRESH_KEY), INTENT_A);
    }

    function test_HeldProofRunsTheSameProofChecks() public {
        _fulfil(INTENT_A, _proof(INTENT_A, _keys(DAY0_KEY), "", ENCLAVE_KEY));
        IPaymentVerifierV2.PaymentDetails memory payment = _payment(FRESH_PAYMENT_ID);
        IPaymentVerifierV2.IntentSnapshot memory snapshot = _snapshot(INTENT_A);
        bytes32[] memory keys = _keys(FRESH_KEY, DAY0_KEY);

        bytes memory proof = _signHeld(INTENT_A, AMOUNT, abi.encode(payment, snapshot, bytes(""), keys), ENCLAVE_KEY);
        vm.expectRevert("UPV: Attestation hash mismatch");
        _verifyHeld(INTENT_B, proof);

        vm.expectRevert("UPV: Invalid intent hash");
        _verifyHeld(bytes32(0), proof);

        snapshot.intentHash = INTENT_B;
        proof = _signHeld(INTENT_A, AMOUNT, abi.encode(payment, snapshot, bytes(""), keys), ENCLAVE_KEY);
        vm.expectRevert("UPV: Snapshot hash mismatch");
        _verifyHeld(INTENT_A, proof);
        snapshot = _snapshot(INTENT_A);

        payment.method = keccak256("unknown");
        snapshot.paymentMethod = payment.method;
        proof = _signHeld(INTENT_A, AMOUNT, abi.encode(payment, snapshot, bytes(""), keys), ENCLAVE_KEY);
        vm.expectRevert("UPV: Invalid payment method");
        _verifyHeld(INTENT_A, proof);
        payment = _payment(FRESH_PAYMENT_ID);
        snapshot = _snapshot(INTENT_A);

        proof = _signHeld(INTENT_A, AMOUNT, abi.encode(payment, snapshot, bytes(""), new bytes32[](0)), ENCLAVE_KEY);
        vm.expectRevert("UPV: No nullifiers");
        _verifyHeld(INTENT_A, proof);

        PaymentVerifier.PaymentAttestation memory attestation = abi.decode(
            _signHeld(INTENT_A, AMOUNT, abi.encode(payment, snapshot, bytes(""), keys), ENCLAVE_KEY),
            (PaymentVerifier.PaymentAttestation)
        );
        attestation.data = abi.encode(payment, snapshot, bytes(""), _keys(DAY0_KEY));
        vm.expectRevert("UPV: Data hash mismatch");
        _verifyHeld(INTENT_A, abi.encode(attestation));

        (IPaymentVerifierV2.PaymentVerificationResultV2 memory result,) =
            _verifyHeld(INTENT_A, _signHeld(INTENT_A, AMOUNT + 1, abi.encode(payment, snapshot, bytes(""), keys), ENCLAVE_KEY));
        assertEq(result.releaseAmount, AMOUNT);
        assertEq(result.attestedReleaseAmount, AMOUNT + 1);
    }

    /// @dev Registry V3 reads bindings through its predecessor, so an order fulfilled before the registry cutover
    /// anchors a held proof as well.
    function test_HeldProofAcceptsABindingTheRegistryInherited() public {
        predecessor.addNullifier(DAY0_KEY, INTENT_A);
        _verifyHeld(INTENT_A, _heldProof(INTENT_A, _keys(FRESH_KEY, DAY0_KEY), abi.encode(uint256(0))));
        assertEq(nullifierRegistry.intentHashByNullifier(FRESH_KEY), INTENT_A);
    }

    /* ============ Governance ============ */

    function test_HeldAttestationVerifierIsOwnerGovernedAndSeparate() public {
        address attacker = makeAddr("attacker");
        vm.prank(attacker);
        vm.expectRevert("Ownable: caller is not the owner");
        verifier.setHeldAttestationVerifier(address(fulfilVerifier));
        vm.expectRevert("UPV: Invalid held attestation verifier");
        verifier.setHeldAttestationVerifier(attacker);
        vm.expectRevert("UPV: Same verifier");
        verifier.setHeldAttestationVerifier(address(enclaveVerifier));

        address[] memory supportOnly = new address[](1);
        supportOnly[0] = vm.addr(SUPPORT_KEY);
        MultiAttestationVerifier replacement = new MultiAttestationVerifier(supportOnly, 1);
        vm.expectEmit(true, true, false, true, address(verifier));
        emit HeldAttestationVerifierUpdated(address(enclaveVerifier), address(replacement));
        verifier.setHeldAttestationVerifier(address(replacement));
        assertEq(address(verifier.heldAttestationVerifier()), address(replacement));
        assertEq(address(verifier.attestationVerifier()), address(fulfilVerifier));

        verifier.setAttestationVerifier(address(enclaveVerifier));
        assertEq(address(verifier.heldAttestationVerifier()), address(replacement));
    }

    function test_ConstructorRequiresDeployedDependenciesAndKeepsV5sDomain() public {
        address empty = makeAddr("empty");
        INullifierRegistryV2 registry = INullifierRegistryV2(address(nullifierRegistry));
        vm.expectRevert("UPV: Invalid orchestrator registry");
        new PaymentVerifier(OrchestratorRegistry(empty), registry, fulfilVerifier, enclaveVerifier);
        vm.expectRevert("UPV: Invalid nullifier registry");
        new PaymentVerifier(orchestratorRegistry, INullifierRegistryV2(empty), fulfilVerifier, enclaveVerifier);
        vm.expectRevert("UPV: Invalid attestation verifier");
        new PaymentVerifier(orchestratorRegistry, registry, IAttestationVerifier(empty), enclaveVerifier);
        vm.expectRevert("UPV: Invalid held attestation verifier");
        new PaymentVerifier(orchestratorRegistry, registry, fulfilVerifier, IAttestationVerifier(empty));

        assertEq(address(verifier.nullifierRegistry()), address(nullifierRegistry));
        assertEq(address(verifier.attestationVerifier()), address(fulfilVerifier));
        assertEq(address(verifier.heldAttestationVerifier()), address(enclaveVerifier));
        assertEq(
            verifier.DOMAIN_SEPARATOR(),
            keccak256(
                abi.encode(
                    keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                    keccak256(bytes("UnifiedPaymentVerifier")),
                    keccak256(bytes("1")),
                    block.chainid,
                    address(verifier)
                )
            )
        );
    }

    /* ============ Helpers ============ */

    function _intent() internal view returns (IOrchestratorV4.Intent memory) {
        return IOrchestratorV4.Intent({
            owner: address(this),
            to: address(this),
            escrow: address(1),
            depositId: 0,
            amount: AMOUNT,
            timestamp: TIMESTAMP,
            paymentMethod: METHOD,
            fiatCurrency: USD,
            conversionRate: CONVERSION_RATE,
            payeeId: PAYEE,
            referralFees: new IReferralFee.ReferralFee[](0),
            payerCommitment: "",
            takerWhitelisted: false,
            arbitrator: address(0)
        });
    }

    function _v2Intent() internal view returns (IOrchestratorV2.Intent memory) {
        return IOrchestratorV2.Intent({
            owner: address(this),
            to: address(this),
            escrow: address(1),
            depositId: 0,
            amount: AMOUNT,
            timestamp: TIMESTAMP,
            paymentMethod: METHOD,
            fiatCurrency: USD,
            conversionRate: CONVERSION_RATE,
            payeeId: PAYEE,
            referralFees: new IReferralFee.ReferralFee[](0),
            postIntentHook: IPostIntentHookV2(address(0)),
            data: ""
        });
    }

    function _witnesses(address first, address second) internal pure returns (address[] memory witnesses) {
        witnesses = new address[](2);
        witnesses[0] = first;
        witnesses[1] = second;
    }

    function _keys(bytes32 first) internal pure returns (bytes32[] memory keys) {
        keys = new bytes32[](1);
        keys[0] = first;
    }

    function _keys(bytes32 first, bytes32 second) internal pure returns (bytes32[] memory keys) {
        keys = new bytes32[](2);
        keys[0] = first;
        keys[1] = second;
    }

    function _keys(bytes32 first, bytes32 second, bytes32 third) internal pure returns (bytes32[] memory keys) {
        keys = new bytes32[](3);
        keys[0] = first;
        keys[1] = second;
        keys[2] = third;
    }

    function _payment(bytes32 paymentId) internal pure returns (IPaymentVerifierV2.PaymentDetails memory) {
        return IPaymentVerifierV2.PaymentDetails({
            method: METHOD,
            payeeId: PAYEE,
            amount: AMOUNT,
            currency: USD,
            timestamp: TIMESTAMP * 1000,
            paymentId: paymentId
        });
    }

    function _snapshot(bytes32 intentHash) internal view returns (IPaymentVerifierV2.IntentSnapshot memory) {
        return IPaymentVerifierV2.IntentSnapshot({
            intentHash: intentHash,
            amount: AMOUNT,
            paymentMethod: METHOD,
            fiatCurrency: USD,
            payeeDetails: PAYEE,
            conversionRate: CONVERSION_RATE,
            signalTimestamp: TIMESTAMP,
            timestampBuffer: 0,
            payerCommitmentHash: bytes32(0),
            owner: address(this)
        });
    }

    function _proof(bytes32 intentHash, bytes32[] memory keys, bytes memory settlementData, uint256 signerKey)
        internal
        view
        returns (bytes memory)
    {
        return _sign(
            intentHash, AMOUNT, abi.encode(_payment(PAYMENT_ID), _snapshot(intentHash), settlementData, keys), signerKey
        );
    }

    function _proof(
        bytes32 attestedIntentHash,
        uint256 releaseAmount,
        IPaymentVerifierV2.PaymentDetails memory payment,
        IPaymentVerifierV2.IntentSnapshot memory snapshot
    ) internal view returns (bytes memory) {
        return _sign(
            attestedIntentHash,
            releaseAmount,
            abi.encode(payment, snapshot, bytes(""), _keys(DAY0_KEY, SHARED_KEY)),
            ENCLAVE_KEY
        );
    }

    function _heldProof(bytes32 intentHash, bytes32[] memory keys, bytes memory settlementData)
        internal
        view
        returns (bytes memory)
    {
        return _signHeld(
            intentHash,
            AMOUNT,
            abi.encode(_payment(FRESH_PAYMENT_ID), _snapshot(intentHash), settlementData, keys),
            ENCLAVE_KEY
        );
    }

    function _sign(bytes32 intentHash, uint256 releaseAmount, bytes memory data, uint256 signerKey)
        internal
        view
        returns (bytes memory)
    {
        return _signAs(PAYMENT_TYPEHASH, intentHash, releaseAmount, data, signerKey);
    }

    function _signHeld(bytes32 intentHash, uint256 releaseAmount, bytes memory data, uint256 signerKey)
        internal
        view
        returns (bytes memory)
    {
        return _signAs(HELD_TYPEHASH, intentHash, releaseAmount, data, signerKey);
    }

    function _signAs(bytes32 typehash, bytes32 intentHash, uint256 releaseAmount, bytes memory data, uint256 signerKey)
        internal
        view
        returns (bytes memory)
    {
        bytes32 dataHash = keccak256(data);
        bytes32 structHash = keccak256(
            abi.encode(
                typehash,
                intentHash,
                releaseAmount,
                dataHash
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", verifier.DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKey, digest);
        bytes[] memory signatures = new bytes[](1);
        signatures[0] = abi.encodePacked(r, s, v);
        return abi.encode(
            PaymentVerifier.PaymentAttestation({
                intentHash: intentHash,
                releaseAmount: releaseAmount,
                dataHash: dataHash,
                signatures: signatures,
                data: data,
                metadata: ""
            })
        );
    }

    function _expectFulfilFailure(bytes memory proof, string memory reason) internal {
        vm.expectRevert(bytes(reason));
        _fulfil(INTENT_A, proof);
    }

    function _fulfil(bytes32 intentHash, bytes memory proof)
        internal
        returns (IPaymentVerifierV2.PaymentVerificationResultV2 memory, bytes memory)
    {
        return caller.verifyPayment(
            IPaymentVerifierV2(address(verifier)), IPaymentVerifierV2.VerifyPaymentData(intentHash, proof, "")
        );
    }

    function _verifyHeld(bytes32 intentHash, bytes memory proof)
        internal
        returns (IPaymentVerifierV2.PaymentVerificationResultV2 memory, bytes memory)
    {
        return verifier.verifyHeldPayment(IPaymentVerifierV2.VerifyPaymentData(intentHash, proof, ""));
    }
}
