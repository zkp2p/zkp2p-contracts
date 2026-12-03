// SPDX-License-Identifier: MIT

pragma solidity ^0.8.18;

import {Test} from "forge-std/Test.sol";

import {DisputeProtectionPolicyV3} from "contracts/hooks/DisputeProtectionPolicyV3.sol";
import {IDisputeProtectionPolicyV3 as P} from "contracts/interfaces/IDisputeProtectionPolicyV3.sol";
import {IDisputeVerifier} from "contracts/interfaces/IDisputeVerifier.sol";
import {IIntentSettlementPolicy as S} from "contracts/interfaces/IIntentSettlementPolicy.sol";
import {StakeVaultV2} from "contracts/StakeVaultV2.sol";
import {USDCMock} from "contracts/mocks/USDCMock.sol";
import {NullifierRegistry} from "contracts/registries/NullifierRegistry.sol";
import {NullifierRegistryV2} from "contracts/registries/NullifierRegistryV2.sol";
import {NullifierRegistryV3} from "contracts/registries/NullifierRegistryV3.sol";
import {OrchestratorRegistry} from "contracts/registries/OrchestratorRegistry.sol";
import {DisputeVerifierV2} from "contracts/unifiedVerifier/DisputeVerifierV2.sol";
import {PaymentVerifier} from "contracts/unifiedVerifier/PaymentVerifier.sol";
import {INullifierRegistryV2} from "contracts/interfaces/INullifierRegistryV2.sol";
import {AttestationVerifierMock} from "../mocks/AttestationVerifierMock.sol";

/// @notice Share-dispute maths through the real policy and vault: the maker's share is the rounded-up proportional
/// claim, never exceeds the lock, and the share plus the relocked remainder is exactly the lock.
contract DisputeProtectionPolicyV3ShareFuzzTest is Test {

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

    uint256 internal constant MAX_RELEASE = 1_000_000_000e6;
    uint64 internal constant WINDOW = 14 days;
    bytes32 internal constant METHOD = keccak256("venmo");
    bytes32 internal constant SHARE = keccak256("PEER_RELEASE_SHARE");
    bytes32 internal constant ID = keccak256("intent");
    address internal constant TAKER = address(0x11);
    address internal constant RECIPIENT = address(0x22);
    address internal constant DEPOSITOR = address(0x33);

    USDCMock internal token;
    StakeVaultV2 internal vault;
    DisputeProtectionPolicyV3 internal policy;
    NullifierRegistryV3 internal payments;

    function setUp() public {
        vm.warp(1000);
        token = new USDCMock(4 * MAX_RELEASE, "USDC", "USDC");
        vault = new StakeVaultV2(address(this), token);
        payments = new NullifierRegistryV3(new NullifierRegistryV2(new NullifierRegistry()));
        payments.addWritePermission(address(this));
        NullifierRegistry disputes = new NullifierRegistry();
        OrchestratorRegistry orchestrators = new OrchestratorRegistry();
        orchestrators.addOrchestrator(address(this));
        policy = new DisputeProtectionPolicyV3(
            address(this),
            vault,
            new DisputeVerifierV2(address(this), payments, new AttestationVerifierMock()),
            new PaymentVerifier(
                orchestrators, INullifierRegistryV2(address(payments)), new AttestationVerifierMock(), new AttestationVerifierMock()
            ),
            disputes,
            orchestrators
        );
        disputes.addWritePermission(address(policy));
        vault.setController(address(policy), true);
        token.transfer(TAKER, MAX_RELEASE);
        vm.prank(TAKER);
        token.approve(address(vault), type(uint256).max);
    }

    function testFuzz_SettlementDataLength(uint8 length, bytes32 trailingWord) public {
        bytes memory words = abi.encode(uint256(WINDOW), trailingWord);
        bytes memory data = new bytes(length);
        for (uint256 index; index < length && index < words.length; ++index) data[index] = words[index];
        S.SettlementContext memory context =
            S.SettlementContext(ID, address(token), TAKER, RECIPIENT, DEPOSITOR, METHOD, 1, 1, data);

        if (length < 32) {
            vm.expectRevert();
            policy.settleIntent(context);
            assertEq(policy.getProtection(ID).depositor, address(0));
        } else {
            assertEq(policy.settleIntent(context), address(vault));
            token.transfer(address(vault), context.netAmount);
            policy.onDeferredPayoutFunded(context);
            (,, uint64 maturesAt) = vault.locks(ID);
            assertEq(maturesAt, block.timestamp + WINDOW);
        }
    }

    function testFuzz_ShareDisputeSplitsTheLockExactly(
        uint256 rawRelease,
        uint256 rawLock,
        uint256 claim,
        bool deferredPayout
    ) public {
        uint256 releaseAmount = bound(rawRelease, 1, MAX_RELEASE);
        uint256 lockAmount = deferredPayout ? bound(rawLock, 1, releaseAmount) : releaseAmount;
        claim = bound(claim, 1, type(uint256).max);
        _settle(releaseAmount, lockAmount, deferredPayout);

        _submit(_shareDispute(claim));

        uint256 share = vault.claimable(DEPOSITOR);
        (address lockOwner, uint256 remainder, uint64 maturesAt) = vault.locks(ID);
        uint256 claimed = claim < releaseAmount ? claim : releaseAmount;
        assertLe(share, lockAmount);
        assertEq(share + remainder, lockAmount);
        assertGe(share * releaseAmount, lockAmount * claimed);
        assertLt((share - 1) * releaseAmount, lockAmount * claimed);
        if (claim >= releaseAmount) assertEq(share, lockAmount);

        P.Protection memory protection = policy.getProtection(ID);
        assertEq(protection.depositor != address(0), remainder != 0);
        assertEq(protection.partiallyDisputed, remainder != 0);
        if (remainder != 0) {
            assertEq(lockOwner, deferredPayout ? RECIPIENT : TAKER);
            assertEq(maturesAt, 1000 + WINDOW);
        }
        assertEq(token.balanceOf(address(vault)), vault.totalAccounted());
    }

    /// @dev Vary the net-to-gross ratio and claim size; waiving must preserve the maker's award and give
    /// the entire relocked remainder to the original beneficiary, even when rounding leaves only one unit.
    function testFuzz_WaivePaysOnlyRelockedRemainder(uint256 rawRelease, uint256 rawLock, uint256 rawClaim, bool deferred)
        public
    {
        uint256 releaseAmount = bound(rawRelease, 2, MAX_RELEASE);
        uint256 lockAmount = deferred ? bound(rawLock, 2, releaseAmount) : releaseAmount;
        // Keep at least one unit in the lock after rounding up the maker's share.
        uint256 claim = bound(rawClaim, 1, releaseAmount - (releaseAmount + lockAmount - 1) / lockAmount);
        _settle(releaseAmount, lockAmount, deferred);
        _submit(_shareDispute(claim));
        uint256 award = vault.claimable(DEPOSITOR);
        assertTrue(policy.getProtection(ID).partiallyDisputed);

        bytes32[] memory ids = new bytes32[](1);
        ids[0] = ID;
        vm.prank(DEPOSITOR);
        policy.waive(ids);

        assertEq(vault.claimable(DEPOSITOR), award);
        assertEq(token.balanceOf(RECIPIENT), deferred ? lockAmount - award : 0);
        assertEq(vault.freeStake(TAKER), deferred ? 0 : lockAmount - award);
        assertEq(vault.stakeBalance(RECIPIENT), 0);
        (address owner, uint256 remaining,) = vault.locks(ID);
        assertEq(owner, address(0));
        assertEq(remaining, 0);
        assertEq(policy.getProtection(ID).depositor, address(0));
        assertEq(token.balanceOf(address(vault)), vault.totalAccounted());
    }

    function _settle(uint256 _releaseAmount, uint256 _lockAmount, bool _deferredPayout) internal {
        if (!_deferredPayout) {
            vm.prank(TAKER);
            vault.depositStake(_releaseAmount);
        }
        S.SettlementContext memory context = S.SettlementContext(
            ID, address(token), TAKER, RECIPIENT, DEPOSITOR, METHOD, _releaseAmount, _lockAmount, abi.encode(uint256(WINDOW))
        );
        policy.settleIntent(context);
        if (_deferredPayout) {
            token.transfer(address(vault), _lockAmount);
            policy.onDeferredPayoutFunded(context);
        }
    }

    function _shareDispute(uint256 _claim) internal returns (IDisputeVerifier.DisputeAttestation memory) {
        bytes32 nullifier = keccak256("payment-nullifier");
        payments.addNullifier(nullifier, ID);
        bytes32[] memory candidates = new bytes32[](1);
        candidates[0] = nullifier;
        bytes memory data = abi.encode(
            IDisputeVerifier.DisputeDetails(METHOD, keccak256("payment-id"), keccak256("dispute"), _claim, SHARE),
            candidates
        );
        return IDisputeVerifier.DisputeAttestation(ID, keccak256(data), new bytes[](0), data);
    }
}
