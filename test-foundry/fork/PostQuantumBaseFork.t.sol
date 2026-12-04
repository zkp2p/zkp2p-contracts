// SPDX-License-Identifier: MIT
pragma solidity ^0.8.18;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {EscrowV2} from "contracts/EscrowV2.sol";
import {OrchestratorV4} from "contracts/OrchestratorV4.sol";
import {IntentSignalPolicy} from "contracts/hooks/IntentSignalPolicy.sol";
import {IEscrowV2} from "contracts/interfaces/IEscrowV2.sol";
import {INullifierRegistryV2} from "contracts/interfaces/INullifierRegistryV2.sol";
import {IOrchestratorV4} from "contracts/interfaces/IOrchestratorV4.sol";
import {IPaymentVerifierV2} from "contracts/interfaces/IPaymentVerifierV2.sol";
import {IReferralFee} from "contracts/interfaces/IReferralFee.sol";
import {IWhitelistPolicyV2} from "contracts/interfaces/IWhitelistPolicyV2.sol";
import {NullifierRegistryV3} from "contracts/registries/NullifierRegistryV3.sol";
import {OrchestratorRegistry} from "contracts/registries/OrchestratorRegistry.sol";
import {PaymentVerifierRegistry} from "contracts/registries/PaymentVerifierRegistry.sol";
import {MultiAttestationVerifier} from "contracts/unifiedVerifier/MultiAttestationVerifier.sol";
import {PaymentVerifier} from "contracts/unifiedVerifier/PaymentVerifier.sol";
import {PQSigner} from "contracts/unifiedVerifier/PQSigner.sol";
import {PQSignatures} from "../deterministic/helpers/PQSignatures.sol";

/**
 * @notice Opt-in rehearsal on live Base state, outside coverage's deterministic tree. Skips unless
 * `BASE_FORK_RPC_URL` is set. Through the live OrchestratorV4, EscrowV2, registries and settlement policy it
 * settles one order with today's secp256k1 signatures and one with hybrid signatures (a PQSigner gating service,
 * a PQSigner-only witness set), and logs the gas of each so the cost of the post-quantum half is measured on Base
 * state instead of estimated. A classical-only and a forged proof are rejected on the post-quantum route.
 * @dev Forks the latest block, so a non-archive RPC works. Uses its own payment method; live routes are untouched.
 */
contract PostQuantumBaseForkTest is PQSignatures {
    OrchestratorV4 internal constant ORCHESTRATOR = OrchestratorV4(0x74c55679268FAfB493864915aD16A320AB8c40Ba);
    EscrowV2 internal constant ESCROW = EscrowV2(0x777777779d229cdF3110e9de47943791c26300Ef);
    PaymentVerifierRegistry internal constant PAYMENT_VERIFIER_REGISTRY =
        PaymentVerifierRegistry(0x2b82D24437ff66Fb173eabDfD67ee2ACeb8bEb1e);
    OrchestratorRegistry internal constant ORCHESTRATOR_REGISTRY =
        OrchestratorRegistry(0xBe9fED15ED7A4B915C03EFcEcb9662739C3382A9);
    NullifierRegistryV3 internal constant NULLIFIER_REGISTRY =
        NullifierRegistryV3(0x082a0BfbA45767E9ceae9477ac93220320391A4c);
    IERC20 internal constant USDC = IERC20(0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913);

    string internal constant THRESHOLD_ERROR = "ThresholdSigVerifierUtils: Not enough valid witness signatures";
    bytes32 internal constant PAYMENT_TYPEHASH =
        keccak256("PaymentAttestation(bytes32 intentHash,uint256 releaseAmount,bytes32 dataHash)");
    uint256 internal constant CIRCOM_PRIME_FIELD =
        21888242871839275222246405745257275088548364400416034343698204186575808495617;
    uint256 internal constant ENCLAVE_KEY = 0xA11CE;
    uint256 internal constant GATING_KEY = 0x6A7E;
    bytes32 internal constant USD = keccak256("USD");
    bytes32 internal constant PAYEE = keccak256("post-quantum-fork-payee");
    uint256 internal constant INTENT_AMOUNT = 20e6;
    uint256 internal constant CONVERSION_RATE = 1e18;

    address internal depositor = makeAddr("post-quantum-fork-depositor");
    address internal taker = makeAddr("post-quantum-fork-taker");
    IWhitelistPolicyV2 internal whitelistPolicy;

    modifier onBaseFork() {
        string memory url = vm.envOr("BASE_FORK_RPC_URL", string(""));
        if (bytes(url).length == 0) {
            vm.skip(true);
        } else {
            vm.createSelectFork(url);
            emit log_named_uint("Base fork block", block.number);
            assertEq(block.chainid, 8453);
            whitelistPolicy = IntentSignalPolicy(address(ORCHESTRATOR.signalPolicy())).whitelistPolicy();
            _;
        }
    }

    function test_HybridSignaturesSettleThroughLiveOrchestratorV4() public onBaseFork {
        (uint256 classicalSignal, uint256 classicalFulfil) = _settle(keccak256("post-quantum-fork-classical"), false);
        (uint256 hybridSignal, uint256 hybridFulfil) = _settle(keccak256("post-quantum-fork-hybrid"), true);

        emit log_named_uint("signalIntent gas, secp256k1 gating signature", classicalSignal);
        emit log_named_uint("signalIntent gas, hybrid gating signature", hybridSignal);
        emit log_named_uint("signalIntent gas, added by the post-quantum half", hybridSignal - classicalSignal);
        emit log_named_uint("fulfillIntent gas, secp256k1 proof", classicalFulfil);
        emit log_named_uint("fulfillIntent gas, hybrid proof", hybridFulfil);
        emit log_named_uint("fulfillIntent gas, added by the post-quantum half", hybridFulfil - classicalFulfil);
    }

    /// @dev One order on its own payment method, route and signal policy: deposit, signal, fulfil.
    function _settle(bytes32 method, bool postQuantum) internal returns (uint256 signalGas, uint256 fulfilGas) {
        address witness = vm.addr(ENCLAVE_KEY);
        address gatingService = vm.addr(GATING_KEY);
        if (postQuantum) {
            witness = address(new PQSigner(witness, ENCLAVE_PQ_PUBLIC_KEY));
            gatingService = address(new PQSigner(gatingService, GATING_PQ_PUBLIC_KEY));
        }
        address[] memory witnesses = new address[](1);
        witnesses[0] = witness;
        MultiAttestationVerifier attestationVerifier = new MultiAttestationVerifier(witnesses, 1);
        PaymentVerifier verifier = new PaymentVerifier(
            ORCHESTRATOR_REGISTRY, INullifierRegistryV2(address(NULLIFIER_REGISTRY)), attestationVerifier, attestationVerifier
        );
        verifier.addPaymentMethod(method);

        bytes32[] memory currencies = new bytes32[](1);
        currencies[0] = USD;
        vm.prank(NULLIFIER_REGISTRY.owner());
        NULLIFIER_REGISTRY.addWritePermission(address(verifier));
        vm.prank(PAYMENT_VERIFIER_REGISTRY.owner());
        PAYMENT_VERIFIER_REGISTRY.addPaymentMethod(method, address(verifier), currencies);
        IntentSignalPolicy signalPolicy = new IntentSignalPolicy(gatingService, whitelistPolicy);
        vm.prank(ORCHESTRATOR.owner());
        ORCHESTRATOR.setSignalPolicy(signalPolicy);

        uint256 depositId = _createDeposit(method);

        IOrchestratorV4.SignalIntentParams memory params = IOrchestratorV4.SignalIntentParams({
            escrow: address(ESCROW),
            depositId: depositId,
            amount: INTENT_AMOUNT,
            to: taker,
            paymentMethod: method,
            fiatCurrency: USD,
            conversionRate: CONVERSION_RATE,
            referralFees: new IReferralFee.ReferralFee[](0),
            gatingServiceSignature: "",
            signatureExpiration: block.timestamp + 1 hours,
            payerCommitment: "",
            groupId: bytes32(0)
        });
        bytes32 gatingDigest = _gatingDigest(params);
        params.gatingServiceSignature = postQuantum
            ? _hybridSign(GATING_KEY, GATING_PQ_SEED, gatingDigest)
            : _secp256k1Sign(GATING_KEY, gatingDigest);
        bytes32 intentHash = bytes32(
            uint256(keccak256(abi.encodePacked(address(ORCHESTRATOR), ORCHESTRATOR.intentCounter()))) % CIRCOM_PRIME_FIELD
        );

        _cool(address(signalPolicy), gatingService, address(verifier), address(attestationVerifier), witness);
        vm.prank(taker);
        uint256 gasBefore = gasleft();
        ORCHESTRATOR.signalIntent(params);
        signalGas = gasBefore - gasleft();

        (bytes32 digest, bytes memory data) = _attestation(verifier, intentHash, method);
        bytes memory secp256k1Half = _secp256k1Sign(ENCLAVE_KEY, digest);
        bytes memory signature = secp256k1Half;
        if (postQuantum) {
            // Today's proof and a forged one (secp256k1 key broken, hash-based half by another key) both fail.
            vm.expectRevert(bytes(THRESHOLD_ERROR));
            ORCHESTRATOR.fulfillIntent(_fulfilParams(intentHash, data, secp256k1Half));
            vm.expectRevert(bytes(THRESHOLD_ERROR));
            ORCHESTRATOR.fulfillIntent(
                _fulfilParams(intentHash, data, abi.encodePacked(secp256k1Half, _pqSign(GATING_PQ_SEED, digest)))
            );
            signature = abi.encodePacked(secp256k1Half, _pqSign(ENCLAVE_PQ_SEED, digest));
        }

        IOrchestratorV4.FulfillIntentParams memory fulfilParams = _fulfilParams(intentHash, data, signature);
        uint256 takerBalance = USDC.balanceOf(taker);
        _cool(address(signalPolicy), gatingService, address(verifier), address(attestationVerifier), witness);
        gasBefore = gasleft();
        ORCHESTRATOR.fulfillIntent(fulfilParams);
        fulfilGas = gasBefore - gasleft();

        uint256 fee = INTENT_AMOUNT * ORCHESTRATOR.protocolFee() / 1e18;
        assertEq(USDC.balanceOf(taker), takerBalance + INTENT_AMOUNT - fee, "taker was not paid");
        assertEq(NULLIFIER_REGISTRY.intentHashByNullifier(keccak256(abi.encode(method, intentHash))), intentHash);
    }

    function _createDeposit(bytes32 method) internal returns (uint256 depositId) {
        deal(address(USDC), depositor, 100e6);
        depositId = ESCROW.depositCounter();
        bytes32[] memory methods = new bytes32[](1);
        methods[0] = method;
        IEscrowV2.DepositPaymentMethodData[] memory methodData = new IEscrowV2.DepositPaymentMethodData[](1);
        methodData[0] =
            IEscrowV2.DepositPaymentMethodData({intentGatingService: address(0), payeeDetails: PAYEE, data: ""});
        IEscrowV2.Currency[][] memory currencies = new IEscrowV2.Currency[][](1);
        currencies[0] = new IEscrowV2.Currency[](1);
        currencies[0][0] = IEscrowV2.Currency({
            code: USD,
            minConversionRate: CONVERSION_RATE,
            oracleRateConfig: IEscrowV2.OracleRateConfig({
                adapter: address(0), adapterConfig: "", spreadBps: 0, maxStaleness: 0
            })
        });
        vm.startPrank(depositor);
        USDC.approve(address(ESCROW), 100e6);
        ESCROW.createDeposit(
            IEscrowV2.CreateDepositParams({
                token: USDC,
                amount: 100e6,
                intentAmountRange: IEscrowV2.Range({min: 10e6, max: 50e6}),
                paymentMethods: methods,
                paymentMethodData: methodData,
                currencies: currencies,
                delegate: address(0),
                intentGuardian: address(0),
                retainOnEmpty: false
            })
        );
        vm.stopPrank();
    }

    function _gatingDigest(IOrchestratorV4.SignalIntentParams memory params) internal view returns (bytes32) {
        bytes32 messageHash = keccak256(
            abi.encodePacked(
                address(ORCHESTRATOR),
                params.escrow,
                params.depositId,
                params.amount,
                taker,
                params.to,
                params.paymentMethod,
                params.fiatCurrency,
                params.conversionRate,
                keccak256(abi.encode(new bytes32[](0))),
                params.signatureExpiration,
                block.chainid,
                params.payerCommitment
            )
        );
        return keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", messageHash));
    }

    /// @dev Zero dispute window, so the live settlement policy pays the taker at once.
    function _attestation(PaymentVerifier verifier, bytes32 intentHash, bytes32 method)
        internal
        view
        returns (bytes32 digest, bytes memory data)
    {
        bytes32[] memory nullifiers = new bytes32[](1);
        nullifiers[0] = keccak256(abi.encode(method, intentHash));
        data = abi.encode(
            IPaymentVerifierV2.PaymentDetails({
                method: method,
                payeeId: PAYEE,
                amount: INTENT_AMOUNT,
                currency: USD,
                timestamp: block.timestamp * 1000,
                paymentId: keccak256(abi.encode("payment", intentHash))
            }),
            IPaymentVerifierV2.IntentSnapshot({
                intentHash: intentHash,
                amount: INTENT_AMOUNT,
                paymentMethod: method,
                fiatCurrency: USD,
                payeeDetails: PAYEE,
                conversionRate: CONVERSION_RATE,
                signalTimestamp: ORCHESTRATOR.getIntent(intentHash).timestamp,
                timestampBuffer: 0,
                payerCommitmentHash: bytes32(0),
                owner: taker
            }),
            abi.encode(uint256(0)),
            nullifiers
        );
        bytes32 structHash = keccak256(abi.encode(PAYMENT_TYPEHASH, intentHash, INTENT_AMOUNT, keccak256(data)));
        digest = keccak256(abi.encodePacked("\x19\x01", verifier.DOMAIN_SEPARATOR(), structHash));
    }

    function _fulfilParams(bytes32 intentHash, bytes memory data, bytes memory signature)
        internal
        pure
        returns (IOrchestratorV4.FulfillIntentParams memory)
    {
        bytes[] memory signatures = new bytes[](1);
        signatures[0] = signature;
        return IOrchestratorV4.FulfillIntentParams({
            paymentProof: abi.encode(
                PaymentVerifier.PaymentAttestation({
                    intentHash: intentHash,
                    releaseAmount: INTENT_AMOUNT,
                    dataHash: keccak256(data),
                    signatures: signatures,
                    data: data,
                    metadata: ""
                })
            ),
            intentHash: intentHash,
            verificationData: ""
        });
    }

    /// @dev Each measured call starts with cold storage, as a transaction of its own would.
    function _cool(address a, address b, address c, address d, address e) internal {
        vm.cool(address(ORCHESTRATOR));
        vm.cool(address(ESCROW));
        vm.cool(address(PAYMENT_VERIFIER_REGISTRY));
        vm.cool(address(ORCHESTRATOR_REGISTRY));
        vm.cool(address(NULLIFIER_REGISTRY));
        vm.cool(address(USDC));
        vm.cool(a);
        vm.cool(b);
        vm.cool(c);
        vm.cool(d);
        vm.cool(e);
    }
}
