// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {IntentCodec} from "../../src/intents-v2/IntentCodec.sol";
import {IIntentDispatcher} from "../../src/intents-v2/interfaces/IIntentDispatcher.sol";
import {DcaAccount} from "../../src/xchain-dca/DcaAccount.sol";
import {DcaAccountFactory} from "../../src/xchain-dca/DcaAccountFactory.sol";
import {DcaOnramp} from "../../src/xchain-dca/DcaOnramp.sol";
import {DcaStart} from "../../src/xchain-dca/DcaStart.sol";
import {IDcaAccount} from "../../src/xchain-dca/interfaces/IDcaAccount.sol";
import {IDcaOnramp} from "../../src/xchain-dca/interfaces/IDcaOnramp.sol";

import {MockERC20} from "../mocks/MockERC20.sol";
import {MockNttManager} from "../mocks/MockNttManager.sol";

/// @dev ERC-4626 `previewMint`/`mint` at a fixed rate, assets per 1e18 shares.
contract MockVault is MockERC20 {
    address public immutable asset;
    uint256 public immutable rate;
    bool public shortPull;

    constructor(address _asset, uint256 _rate) {
        asset = _asset;
        rate = _rate;
    }

    function setShortPull(bool value) external {
        shortPull = value;
    }

    function previewMint(uint256 shares) public view returns (uint256) {
        return Math.mulDiv(shares, rate, 1e18, Math.Rounding.Ceil);
    }

    function mint(uint256 shares, address receiver) external returns (uint256 assets) {
        assets = previewMint(shares) - (shortPull ? 1 : 0);
        MockERC20(asset).transferFrom(msg.sender, address(this), assets);
        balanceOf[receiver] += shares;
    }
}

contract MockWETH is MockERC20 {
    function deposit() external payable {
        balanceOf[msg.sender] += msg.value;
    }
}

abstract contract DcaOnrampBase is Test {
    uint16 constant HYDRATION = 73;

    MockNttManager ntt;
    address wethHub;
    DcaAccountFactory factory;
    DcaOnramp onramp;
    address user;
    uint256 userKey;
    address depositAddress = makeAddr("depositAddress");

    function _deployOnramp(address prime, address _wethHub) internal {
        (user, userKey) = makeAddrAndKey("user");
        ntt = new MockNttManager(prime);
        wethHub = _wethHub;
        factory = new DcaAccountFactory(makeAddr("dispatcher"), makeAddr("wethNtt"), 222);
        onramp = new DcaOnramp(prime, address(ntt), wethHub, address(factory), factory.implementation());
    }

    function _params(uint128 amount) internal view returns (IDcaAccount.DcaParams memory p) {
        p.amount = amount;
        p.minHollarPerPrime = 0.99e18;
        p.minWethPerHollar = 5e14;
        p.feeReserve = 2e18;
        p.maxRelayFee = 1e14;
        p.periodBlocks = 7200;
        p.slippagePpm = 30_000;
        p.tranches = 10;
        p.terms = IIntentDispatcher.Quote({
            owner: address(0),
            quoteId: keccak256("dca-1"),
            maxSlippageBps: 100,
            maxFillMultiplier: 2,
            minOutPerIn: 0,
            minDelivery: 1_000_000,
            deadline: uint64(block.timestamp + 30 days),
            recipientKind: IntentCodec.KIND_WITHDRAW,
            refundTo: user,
            destinationAsset: "nep141:zec.omft.near",
            recipient: "t1KPVSRgnFHPBWMJLC7taJioN6m5Q6jVBma"
        });
    }

    function _sign(uint256 key, address account, address deposit) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, DcaStart.digest(account, deposit));
        return abi.encodePacked(r, s, v);
    }

    function _signedBy(uint256 key, address signer, IDcaAccount.DcaParams memory p)
        internal
        view
        returns (bytes memory)
    {
        return _sign(key, factory.accountOf(signer, p), depositAddress);
    }

    function _enter(IDcaAccount.DcaParams memory p, uint256 maxUsdc) internal returns (address account) {
        bytes memory signature = _signedBy(userKey, user, p);
        vm.startPrank(user);
        onramp.usdc().approve(address(onramp), maxUsdc);
        (account,) = onramp.enter(p, depositAddress, signature, maxUsdc, 0);
        vm.stopPrank();
    }

    function _assertHoldsNothing() internal view {
        address prime = address(onramp.prime());
        address wylds = address(onramp.wylds());
        assertEq(onramp.usdc().balanceOf(address(onramp)), 0);
        assertEq(IERC20(wylds).balanceOf(address(onramp)), 0);
        assertEq(IERC20(prime).balanceOf(address(onramp)), 0);
        assertEq(onramp.usdc().allowance(address(onramp), wylds), 0);
        assertEq(IERC20(wylds).allowance(address(onramp), prime), 0);
        assertEq(IERC20(prime).allowance(address(onramp), address(ntt)), 0);
        assertEq(IERC20(address(onramp.weth())).balanceOf(address(onramp)), 0);
        assertEq(IERC20(address(onramp.weth())).allowance(address(onramp), wethHub), 0);
        assertEq(address(onramp).balance, 0);
    }
}

contract DcaOnrampTest is DcaOnrampBase {
    // 1 wYLDS = 1 USDC; 1 PRIME = 1.076728 wYLDS.
    uint256 constant PRIME_RATE = 1.076728e18;

    MockERC20 usdc;
    MockVault wylds;
    MockVault prime;
    MockWETH weth;
    MockNttManager wethNtt;

    function setUp() public {
        usdc = new MockERC20();
        wylds = new MockVault(address(usdc), 1e18);
        prime = new MockVault(address(wylds), PRIME_RATE);
        weth = new MockWETH();
        wethNtt = new MockNttManager(address(weth));
        _deployOnramp(address(prime), address(wethNtt));
        usdc.mint(user, 1_000_000e6);
    }

    function _approve(uint256 amount) internal {
        vm.prank(user);
        usdc.approve(address(onramp), amount);
    }

    // ─── Setup ───────────────────────────────────────────────────

    function test_constructor_readsVaultChain() public view {
        assertEq(address(onramp.prime()), address(prime));
        assertEq(address(onramp.wylds()), address(wylds));
        assertEq(address(onramp.usdc()), address(usdc));
        assertEq(onramp.factory(), address(factory));
        assertEq(onramp.implementation(), factory.implementation());
        assertEq(address(onramp.wethNtt()), address(wethNtt));
        assertEq(address(onramp.weth()), address(weth));
    }

    function test_constructor_rejectsManagerOfAnotherToken() public {
        MockNttManager other = new MockNttManager(address(usdc));
        address implementation = factory.implementation();
        vm.expectRevert(abi.encodeWithSelector(IDcaOnramp.ManagerTokenMismatch.selector, address(prime), address(usdc)));
        new DcaOnramp(address(prime), address(other), address(wethNtt), address(factory), implementation);
    }

    // ─── Address and signature ───────────────────────────────────

    function test_accountOf_matchesFactory() public view {
        IDcaAccount.DcaParams memory p = _params(10_000e6);
        assertEq(onramp.accountOf(user, p), factory.accountOf(user, p));

        p.tranches = 11;
        assertEq(onramp.accountOf(user, p), factory.accountOf(user, p));
        assertNotEq(onramp.accountOf(user, p), onramp.accountOf(user, _params(10_000e6)));
    }

    function test_digest_matchesAccount() public {
        IDcaAccount.DcaParams memory p = _params(10_000e6);
        DcaAccount account = DcaAccount(factory.deploy(user, p));
        assertEq(DcaStart.digest(address(account), depositAddress), account.startDigest(depositAddress));
    }

    // ─── Enter ───────────────────────────────────────────────────

    function test_enter_mintsExactPrimeToAccount() public {
        IDcaAccount.DcaParams memory p = _params(10_000e6);
        uint256 quote = onramp.quoteUsdc(p.amount);
        assertEq(quote, 10_767_280_000);
        address expected = factory.accountOf(user, p);
        bytes memory signature = _signedBy(userKey, user, p);
        _approve(quote);

        vm.expectEmit(address(onramp));
        emit IDcaOnramp.Entered(expected, user, depositAddress, quote, 0, p, signature);
        vm.prank(user);
        (address account,) = onramp.enter(p, depositAddress, signature, quote, 0);

        assertEq(account, expected);
        MockNttManager.TransferRecord memory t = ntt.getTransfer(0);
        assertEq(t.amount, p.amount);
        assertEq(t.recipientChain, HYDRATION);
        assertEq(t.recipient, bytes32(uint256(uint160(expected))));
        assertEq(prime.balanceOf(address(ntt)), p.amount);
        assertEq(usdc.balanceOf(user), 1_000_000e6 - quote);
        _assertHoldsNothing();
    }

    function test_enter_roundsUsdcUp() public {
        assertEq(onramp.quoteUsdc(1), 2);
        _enter(_params(1), 2);
        assertEq(ntt.getTransfer(0).amount, 1);
        assertEq(usdc.balanceOf(user), 1_000_000e6 - 2);
    }

    function test_enter_accountFollowsCaller() public {
        IDcaAccount.DcaParams memory p = _params(10_000e6);
        (address other, uint256 otherKey) = makeAddrAndKey("other");
        usdc.mint(other, 20_000e6);

        vm.startPrank(other);
        usdc.approve(address(onramp), 20_000e6);
        (address account,) = onramp.enter(p, depositAddress, _signedBy(otherKey, other, p), 20_000e6, 0);
        vm.stopPrank();

        assertEq(account, factory.accountOf(other, p));
        assertNotEq(account, factory.accountOf(user, p));
    }

    function test_enter_rejectsOtherSigner() public {
        IDcaAccount.DcaParams memory p = _params(10_000e6);
        (, uint256 otherKey) = makeAddrAndKey("other");
        bytes memory signature = _signedBy(otherKey, user, p);
        _approve(type(uint256).max);

        vm.expectRevert(IDcaOnramp.InvalidSignature.selector);
        vm.prank(user);
        onramp.enter(p, depositAddress, signature, type(uint256).max, 0);
    }

    function test_enter_rejectsSignatureForAnotherDeposit() public {
        IDcaAccount.DcaParams memory p = _params(10_000e6);
        bytes memory signature = _signedBy(userKey, user, p);
        _approve(type(uint256).max);

        vm.expectRevert(IDcaOnramp.InvalidSignature.selector);
        vm.prank(user);
        onramp.enter(p, makeAddr("elsewhere"), signature, type(uint256).max, 0);
    }

    function test_enter_rejectsSignatureForOtherParams() public {
        IDcaAccount.DcaParams memory p = _params(10_000e6);
        bytes memory signature = _signedBy(userKey, user, p);
        p.tranches = 11;
        _approve(type(uint256).max);

        vm.expectRevert(IDcaOnramp.InvalidSignature.selector);
        vm.prank(user);
        onramp.enter(p, depositAddress, signature, type(uint256).max, 0);
    }

    function test_enter_rejectsMalformedSignature() public {
        _approve(type(uint256).max);
        vm.expectRevert(abi.encodeWithSelector(ECDSA.ECDSAInvalidSignatureLength.selector, 3));
        vm.prank(user);
        onramp.enter(_params(10_000e6), depositAddress, hex"010203", type(uint256).max, 0);
    }

    function test_enter_rejectsZeroDepositAddress() public {
        vm.expectRevert(IDcaOnramp.InvalidDepositAddress.selector);
        vm.prank(user);
        onramp.enter(_params(10_000e6), address(0), "", 1, 0);
    }

    function test_enter_rejectsZeroAmount() public {
        vm.expectRevert(IDcaOnramp.ZeroAmount.selector);
        vm.prank(user);
        onramp.enter(_params(0), depositAddress, "", 1, 0);
    }

    function test_enter_rejectsAboveMaxUsdc() public {
        IDcaAccount.DcaParams memory p = _params(10_000e6);
        uint256 quote = onramp.quoteUsdc(p.amount);
        bytes memory signature = _signedBy(userKey, user, p);
        _approve(quote);

        vm.expectRevert(abi.encodeWithSelector(IDcaOnramp.UsdcAboveMax.selector, quote, quote - 1));
        vm.prank(user);
        onramp.enter(p, depositAddress, signature, quote - 1, 0);
    }

    function test_enter_paysDeliveryPrice() public {
        ntt.setDeliveryPrice(1e12);
        IDcaAccount.DcaParams memory p = _params(10_000e6);
        uint256 quote = onramp.quoteUsdc(p.amount);
        bytes memory signature = _signedBy(userKey, user, p);
        _approve(quote);
        vm.deal(user, 1 ether);

        vm.startPrank(user);
        vm.expectRevert(abi.encodeWithSelector(IDcaOnramp.WrongDeliveryValue.selector, 0, 1e12));
        onramp.enter(p, depositAddress, signature, quote, 0);
        vm.expectRevert(abi.encodeWithSelector(IDcaOnramp.WrongDeliveryValue.selector, 2e12, 1e12));
        onramp.enter{value: 2e12}(p, depositAddress, signature, quote, 0);

        onramp.enter{value: 1e12}(p, depositAddress, signature, quote, 0);
        vm.stopPrank();

        assertEq(address(ntt).balance, 1e12);
        _assertHoldsNothing();
    }

    // ─── Gas drop ────────────────────────────────────────────────

    function test_enter_sendsGasDropToCallerOnHydration() public {
        ntt.setDeliveryPrice(1e12);
        wethNtt.setDeliveryPrice(3e12);
        IDcaAccount.DcaParams memory p = _params(10_000e6);
        uint256 quote = onramp.quoteUsdc(p.amount);
        bytes memory signature = _signedBy(userKey, user, p);
        _approve(quote);
        vm.deal(user, 1 ether);

        vm.prank(user);
        onramp.enter{value: 1e12 + 3e12 + 0.002 ether}(p, depositAddress, signature, quote, 0.002 ether);

        MockNttManager.TransferRecord memory t = wethNtt.getTransfer(0);
        assertEq(t.amount, 0.002 ether);
        assertEq(t.recipientChain, HYDRATION);
        assertEq(t.recipient, bytes32(uint256(uint160(user))));
        assertEq(weth.balanceOf(address(wethNtt)), 0.002 ether);
        assertEq(address(wethNtt).balance, 3e12);
        assertEq(address(ntt).balance, 1e12);
        assertEq(ntt.getTransfer(0).amount, p.amount);
        _assertHoldsNothing();
    }

    function test_enter_withoutGasDropSkipsTheWethBridge() public {
        wethNtt.setDeliveryPrice(3e12);
        IDcaAccount.DcaParams memory p = _params(10_000e6);
        _enter(p, onramp.quoteUsdc(p.amount));
        assertEq(wethNtt.nextSequence(), 0);
        _assertHoldsNothing();
    }

    function test_enter_gasDropValueMustMatch() public {
        wethNtt.setDeliveryPrice(3e12);
        IDcaAccount.DcaParams memory p = _params(10_000e6);
        uint256 quote = onramp.quoteUsdc(p.amount);
        bytes memory signature = _signedBy(userKey, user, p);
        _approve(quote);
        vm.deal(user, 1 ether);

        vm.startPrank(user);
        vm.expectRevert(abi.encodeWithSelector(IDcaOnramp.WrongDeliveryValue.selector, 0.002 ether, 0.002 ether + 3e12));
        onramp.enter{value: 0.002 ether}(p, depositAddress, signature, quote, 0.002 ether);
        vm.stopPrank();
    }

    function test_enter_rejectsGasDropDust() public {
        vm.expectRevert(abi.encodeWithSelector(IDcaOnramp.GasDropHasDust.selector, 1e10 + 1));
        vm.prank(user);
        onramp.enter(_params(10_000e6), depositAddress, "", 1, 1e10 + 1);
    }

    function test_enter_rateLimitRevertsWholeEntry() public {
        IDcaAccount.DcaParams memory p = _params(10_000e6);
        ntt.setOutboundCapacity(p.amount - 1);
        uint256 quote = onramp.quoteUsdc(p.amount);
        bytes memory signature = _signedBy(userKey, user, p);
        _approve(quote);

        vm.expectRevert(abi.encodeWithSelector(MockNttManager.NotEnoughCapacity.selector, p.amount - 1, p.amount));
        vm.prank(user);
        onramp.enter(p, depositAddress, signature, quote, 0);

        assertEq(usdc.balanceOf(user), 1_000_000e6);
    }

    function test_enter_rejectsVaultTakingOtherThanPreview() public {
        IDcaAccount.DcaParams memory p = _params(10_000e6);
        uint256 quote = onramp.quoteUsdc(p.amount);
        bytes memory signature = _signedBy(userKey, user, p);
        _approve(quote);

        wylds.setShortPull(true);
        vm.expectRevert(IDcaOnramp.MintMismatch.selector);
        vm.prank(user);
        onramp.enter(p, depositAddress, signature, quote, 0);

        wylds.setShortPull(false);
        prime.setShortPull(true);
        vm.expectRevert(IDcaOnramp.MintMismatch.selector);
        vm.prank(user);
        onramp.enter(p, depositAddress, signature, quote, 0);
    }
}
