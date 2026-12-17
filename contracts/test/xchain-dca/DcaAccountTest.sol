// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {Test} from "forge-std/Test.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";

import {IntentCodec} from "../../src/intents-v2/IntentCodec.sol";
import {IntentDispatcher} from "../../src/intents-v2/IntentDispatcher.sol";
import {IIntentDispatcher} from "../../src/intents-v2/interfaces/IIntentDispatcher.sol";
import {HydrationConsts} from "../../src/utils/hydration/HydrationConsts.sol";
import {HydrationIntent} from "../../src/utils/hydration/HydrationIntent.sol";
import {HydrationMultiPayment} from "../../src/utils/hydration/HydrationMultiPayment.sol";
import {HydrationRouter} from "../../src/utils/hydration/HydrationRouter.sol";
import {DcaAccount} from "../../src/xchain-dca/DcaAccount.sol";
import {DcaAccountFactory} from "../../src/xchain-dca/DcaAccountFactory.sol";
import {IDcaAccount} from "../../src/xchain-dca/interfaces/IDcaAccount.sol";

import {MockERC20} from "../mocks/MockERC20.sol";
import {MockNttManager} from "../mocks/MockNttManager.sol";
import {MockNttManagerWithPayload} from "../mocks/MockNttManagerWithPayload.sol";
import {MockCoreBridge} from "../intents/IntentEmitterTest.sol";
import {MockFeed} from "../intents-v2/IntentDispatcherTest.sol";

contract MockAsset is MockERC20 {
    function burn(address from, uint256 amount) external {
        balanceOf[from] -= amount;
    }
}

/// @dev Stands in for the dispatch precompile: decodes the four calls the account makes and moves
///      the mock assets the way the runtime would, as the caller.
contract MockDispatch {
    mapping(uint32 => address) public tokenOf;
    mapping(uint32 => mapping(uint32 => uint256)) public rateOf; // out per 1e18 in

    uint128 public nextIntentId = 1;
    mapping(uint128 => address) public intentOwner;
    mapping(uint128 => uint256) public reserved;

    bytes[] internal _calls;
    address public lastForwardTo;
    bytes public lastForwardData;
    HydrationIntent.Dca internal _lastDca;

    /// @dev Per asset sold: 1 reverts the sale, 2 consumes all its gas as a failed dispatch does.
    mapping(uint32 => uint8) public failSale;

    function setToken(uint32 id, address token) external {
        tokenOf[id] = token;
    }

    function setFailSale(uint32 assetIn, uint8 mode) external {
        failSale[assetIn] = mode;
    }

    /// @dev The runtime deletes a DCA once its budget is spent.
    function complete(uint128 id) external {
        delete intentOwner[id];
        delete reserved[id];
    }

    function setRate(uint32 assetIn, uint32 assetOut, uint256 rate) external {
        rateOf[assetIn][assetOut] = rate;
    }

    function spend(uint128 id, uint256 amount) external {
        reserved[id] -= amount;
    }

    function callCount() external view returns (uint256) {
        return _calls.length;
    }

    function callAt(uint256 i) external view returns (bytes memory) {
        return _calls[i];
    }

    function lastDca() external view returns (HydrationIntent.Dca memory) {
        return _lastDca;
    }

    fallback(bytes calldata input) external returns (bytes memory) {
        _calls.push(input);
        uint8 pallet = uint8(input[0]);
        uint8 call = uint8(input[1]);
        if (pallet == HydrationRouter.PALLET && call == HydrationRouter.SELL) {
            _sell(input);
        } else if (pallet == HydrationIntent.PALLET && call == HydrationIntent.SUBMIT_INTENT) {
            _submit(input);
        } else if (pallet == HydrationIntent.PALLET && call == HydrationIntent.REMOVE_INTENT) {
            _remove(input);
        } else if (pallet != HydrationMultiPayment.PALLET || call != HydrationMultiPayment.SET_CURRENCY) {
            revert("unsupported call");
        }
        return "";
    }

    function _sell(bytes calldata input) internal {
        uint32 assetIn = uint32(_le(input, 2, 4));
        uint32 assetOut = uint32(_le(input, 6, 4));
        uint256 amountIn = _le(input, 10, 16);
        uint256 minOut = _le(input, 26, 16);
        _checkRoute(input, assetIn, assetOut);
        if (failSale[assetIn] == 1) revert("TradingLimitReached");
        if (failSale[assetIn] == 2) {
            assembly {
                invalid()
            }
        }
        uint256 out = amountIn * rateOf[assetIn][assetOut] / 1e18;
        require(out >= minOut, "LimitViolation");
        MockAsset(tokenOf[assetIn]).burn(msg.sender, amountIn);
        MockAsset(tokenOf[assetOut]).mint(msg.sender, out);
    }

    /// @dev The stored route (empty), or one Stableswap(143) hop of the same pair; nothing after it.
    function _checkRoute(bytes calldata input, uint32 assetIn, uint32 assetOut) internal pure {
        uint8 hops = uint8(input[42]);
        if (hops == 0) {
            require(input.length == 43, "trailing bytes");
            return;
        }
        require(hops == 1 << 2 && uint8(input[43]) == HydrationRouter.POOL_STABLESWAP, "unexpected route");
        require(_le(input, 44, 4) == 143, "wrong pool");
        require(_le(input, 48, 4) == assetIn && _le(input, 52, 4) == assetOut, "route pair");
        require(input.length == 56, "trailing bytes");
    }

    function _submit(bytes calldata input) internal {
        require(uint8(input[2]) == HydrationIntent.DATA_DCA, "not a DCA");
        _lastDca = HydrationIntent.Dca({
            assetIn: uint32(_le(input, 3, 4)),
            assetOut: uint32(_le(input, 7, 4)),
            amountIn: uint128(_le(input, 11, 16)),
            amountOut: uint128(_le(input, 27, 16)),
            slippage: uint32(_le(input, 43, 4)),
            budget: uint128(_le(input, 48, 16)),
            period: uint32(_le(input, 64, 4))
        });
        require(uint8(input[47]) == 1 && uint8(input[68]) == 0 && uint8(input[69]) == 1 && uint8(input[70]) == 0);
        lastForwardTo = address(bytes20(input[71:91]));
        (uint256 length, uint256 prefix) = _compact(input, 91);
        lastForwardData = input[91 + prefix:91 + prefix + length];
        require(input.length == 91 + prefix + length, "trailing bytes");

        MockAsset(tokenOf[_lastDca.assetIn]).burn(msg.sender, _lastDca.budget);
        uint128 id = nextIntentId++;
        intentOwner[id] = msg.sender;
        reserved[id] = _lastDca.budget;
    }

    function _remove(bytes calldata input) internal {
        uint128 id = uint128(_le(input, 2, 16));
        require(intentOwner[id] != address(0), "IntentNotFound");
        require(intentOwner[id] == msg.sender, "InvalidOwner");
        MockAsset(tokenOf[_lastDca.assetIn]).mint(msg.sender, reserved[id]);
        delete intentOwner[id];
        delete reserved[id];
    }

    function _le(bytes calldata b, uint256 offset, uint256 length) internal pure returns (uint256 v) {
        for (uint256 i = length; i > 0; i--) {
            v = (v << 8) | uint8(b[offset + i - 1]);
        }
    }

    function _compact(bytes calldata b, uint256 offset) internal pure returns (uint256 value, uint256 size) {
        uint8 mode = uint8(b[offset]) & 3;
        size = mode == 0 ? 1 : mode == 1 ? 2 : 4;
        value = _le(b, offset, size) >> 2;
    }
}

contract DcaAccountTest is Test {
    string constant ZEC = "nep141:zec.omft.near";
    bytes32 constant FORWARDER = bytes32(uint256(uint160(0xF0F0)));
    address constant HOLLAR = 0x531a654d1696ED52e7275A8cede955E82620f99a;
    uint32 constant PRIME_ID = 43;
    uint32 constant HOLLAR_ID = 222;
    uint32 constant WETH_ID = 20;

    // 1 PRIME = 1.002 HOLLAR; 1 HOLLAR = 0.000579 WETH.
    uint256 constant PRIME_HOLLAR_RATE = 1.002e30;
    uint256 constant HOLLAR_WETH_RATE = 5.79e14;

    MockAsset prime;
    MockAsset hollar;
    MockAsset weth;
    MockDispatch runtime;
    MockCoreBridge coreBridge;
    MockNttManagerWithPayload settlementNtt;
    MockNttManager wethNtt;
    IntentDispatcher dispatcher;
    DcaAccountFactory factory;

    address user;
    uint256 userKey;
    address depositAddress = makeAddr("depositAddress");

    function setUp() public {
        vm.warp(1_800_000_000);
        (user, userKey) = makeAddrAndKey("user");

        deployCodeTo("DcaAccountTest.sol:MockAsset", HydrationConsts.toErc20(PRIME_ID));
        deployCodeTo("DcaAccountTest.sol:MockAsset", HydrationConsts.toErc20(WETH_ID));
        deployCodeTo("DcaAccountTest.sol:MockAsset", HOLLAR);
        deployCodeTo("DcaAccountTest.sol:MockDispatch", HydrationConsts.DISPATCH_PRECOMPILE);
        prime = MockAsset(HydrationConsts.toErc20(PRIME_ID));
        weth = MockAsset(HydrationConsts.toErc20(WETH_ID));
        hollar = MockAsset(HOLLAR);
        runtime = MockDispatch(payable(HydrationConsts.DISPATCH_PRECOMPILE));
        runtime.setToken(PRIME_ID, address(prime));
        runtime.setToken(HOLLAR_ID, address(hollar));
        runtime.setToken(WETH_ID, address(weth));
        runtime.setRate(PRIME_ID, HOLLAR_ID, PRIME_HOLLAR_RATE);
        runtime.setRate(HOLLAR_ID, WETH_ID, HOLLAR_WETH_RATE);

        coreBridge = new MockCoreBridge();
        settlementNtt = new MockNttManagerWithPayload(address(weth));
        dispatcher = IntentDispatcher(
            address(
                new ERC1967Proxy(
                    address(new IntentDispatcher()), abi.encodeCall(IntentDispatcher.initialize, (address(coreBridge)))
                )
            )
        );
        dispatcher.setNttManager(address(settlementNtt));
        dispatcher.setForwarder(FORWARDER);
        dispatcher.setPriceRoute(
            ZEC, IIntentDispatcher.PriceRoute(address(new MockFeed(8, 3_000e8)), address(new MockFeed(8, 50e8)), 8)
        );
        dispatcher.setMaxFeedAge(21_600);
        dispatcher.setMinOrderAmount(1e11);

        wethNtt = new MockNttManager(address(weth));
        factory = new DcaAccountFactory(address(dispatcher), address(wethNtt), HOLLAR_ID);
    }

    // ─── Helpers ─────────────────────────────────────────────────

    function _params() internal view returns (IDcaAccount.DcaParams memory p) {
        p.amount = 10_000e6;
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
            destinationAsset: ZEC,
            recipient: "t1KPVSRgnFHPBWMJLC7taJioN6m5Q6jVBma"
        });
    }

    function _deploy(IDcaAccount.DcaParams memory p) internal returns (DcaAccount account) {
        account = DcaAccount(factory.deploy(user, p));
    }

    /// @dev EIP-712 as the user's Ethereum wallet computes it: chain id 1, the account as verifying contract.
    function _digest(address account, address deposit) internal pure returns (bytes32) {
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Hydration DCA"),
                keccak256("1"),
                uint256(1),
                account
            )
        );
        bytes32 structHash = keccak256(abi.encode(keccak256("Start(address depositAddress)"), deposit));
        return keccak256(abi.encodePacked(hex"1901", domain, structHash));
    }

    function _sign(uint256 key, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function _start(DcaAccount account, IDcaAccount.DcaParams memory p) internal {
        account.start(p, depositAddress, _sign(userKey, _digest(address(account), depositAddress)));
    }

    function _funded() internal returns (DcaAccount account, IDcaAccount.DcaParams memory p) {
        p = _params();
        account = _deploy(p);
        prime.mint(address(account), p.amount);
    }

    function _started() internal returns (DcaAccount account, IDcaAccount.DcaParams memory p) {
        (account, p) = _funded();
        _start(account, p);
    }

    function _ownedTerms(IDcaAccount.DcaParams memory p, address account)
        internal
        pure
        returns (IIntentDispatcher.Quote memory t)
    {
        t = abi.decode(abi.encode(p.terms), (IIntentDispatcher.Quote));
        t.owner = account;
    }

    // ─── Address ─────────────────────────────────────────────────

    // viem: hashTypedData, keccak256(encodeAbiParameters([DcaParams], [params])) and getContractAddress
    // (CREATE2 over the EIP-1167 init code) for these inputs.
    function test_sdkVectors() public {
        address account = 0x1111111111111111111111111111111111111111;
        address deposit = 0x2222222222222222222222222222222222222222;
        vm.etch(
            account,
            abi.encodePacked(hex"363d3d373d3d3d363d73", factory.implementation(), hex"5af43d82803e903d91602b57fd5bf3")
        );
        assertEq(
            DcaAccount(account).startDigest(deposit), 0xad6f7f99e0577d8eb9ccde4889bd8869ce7649b27cb636cb2304abc400214765
        );

        IDcaAccount.DcaParams memory p = _params();
        p.terms.quoteId = keccak256(hex"01");
        p.terms.deadline = 1_802_592_000;
        p.terms.refundTo = deposit;
        bytes32 paramsHash = keccak256(abi.encode(p));
        assertEq(paramsHash, 0x16aa13ac28d01a173cd6f81945c8ba58cf233244ec540f03e5f5775ca9fb08b9);

        bytes32 salt = factory.salt(0x3333333333333333333333333333333333333333, paramsHash);
        assertEq(
            Clones.predictDeterministicAddress(
                0x5555555555555555555555555555555555555555, salt, 0x4444444444444444444444444444444444444444
            ),
            0x4891DaEdb21E9f5EA33F75F9DA7F5872c5E54a4a
        );
    }

    function test_accountOf_matchesDeployAndCreate2() public {
        IDcaAccount.DcaParams memory p = _params();
        address predicted = factory.accountOf(user, p);

        bytes memory initCode = abi.encodePacked(
            hex"3d602d80600a3d3981f3363d3d373d3d3d363d73", factory.implementation(), hex"5af43d82803e903d91602b57fd5bf3"
        );
        bytes32 salt = keccak256(abi.encode(user, keccak256(abi.encode(p))));
        address create2 = address(
            uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(factory), salt, keccak256(initCode)))))
        );

        assertEq(predicted, create2);
        assertEq(factory.deploy(user, p), predicted);
    }

    function test_accountOf_changesWithEveryChoice() public {
        IDcaAccount.DcaParams memory p = _params();
        address base = factory.accountOf(user, p);

        assertTrue(factory.accountOf(makeAddr("other"), p) != base);
        p.terms.recipient = "t1Other";
        assertTrue(factory.accountOf(user, p) != base);
        p = _params();
        p.amount += 1;
        assertTrue(factory.accountOf(user, p) != base);
    }

    function test_deploy_isIdempotent() public {
        IDcaAccount.DcaParams memory p = _params();
        address account = factory.deploy(user, p);

        vm.recordLogs();
        assertEq(factory.deploy(user, p), account);
        assertEq(vm.getRecordedLogs().length, 0);
        assertEq(DcaAccount(account).user(), user);
    }

    function test_deployAndStart_oneCall() public {
        IDcaAccount.DcaParams memory p = _params();
        address account = factory.accountOf(user, p);
        prime.mint(account, p.amount);
        bytes memory signature = _sign(userKey, _digest(account, depositAddress));

        vm.prank(makeAddr("relayer"));
        assertEq(factory.deployAndStart(user, p, depositAddress, signature), account);

        assertTrue(DcaAccount(account).started());
        assertEq(DcaAccount(account).depositAddress(), depositAddress);
        assertEq(prime.balanceOf(account), 0);

        vm.expectRevert(IDcaAccount.AlreadyStarted.selector);
        factory.deployAndStart(user, p, depositAddress, signature);
    }

    function test_initialize_onlyFactoryOnce() public {
        DcaAccount account = _deploy(_params());
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        account.initialize(user, bytes32(0));

        DcaAccount implementation = DcaAccount(factory.implementation());
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        implementation.initialize(user, bytes32(0));
    }

    function test_implementation_rejectsUnsupportedFeeAsset() public {
        vm.expectRevert(abi.encodeWithSelector(IDcaAccount.UnsupportedFeeAsset.selector, PRIME_ID));
        new DcaAccount(address(dispatcher), address(wethNtt), PRIME_ID);
    }

    // ─── Start ───────────────────────────────────────────────────

    function test_start_sellsPrimeAndSubmitsDca() public {
        (DcaAccount account, IDcaAccount.DcaParams memory p) = _funded();
        uint256 hollarOut = uint256(p.amount) * PRIME_HOLLAR_RATE / 1e18;
        uint256 perTranche = (hollarOut - p.feeReserve) / p.tranches;

        vm.expectEmit(address(account));
        emit IDcaAccount.Started(depositAddress, p.amount, hollarOut, perTranche * p.tranches, perTranche);
        _start(account, p);

        assertEq(runtime.callCount(), 3);
        assertEq(
            runtime.callAt(0),
            HydrationRouter.encodeSellStableswap(
                143, PRIME_ID, HOLLAR_ID, p.amount, uint128(uint256(p.amount) * 0.99e12)
            )
        );
        assertEq(runtime.callAt(1), HydrationMultiPayment.encodeSetCurrency(HOLLAR_ID));
        assertEq(uint8(runtime.callAt(2)[0]), HydrationIntent.PALLET);
        assertEq(uint8(runtime.callAt(2)[1]), HydrationIntent.SUBMIT_INTENT);

        HydrationIntent.Dca memory dca = runtime.lastDca();
        assertEq(dca.assetIn, HOLLAR_ID);
        assertEq(dca.assetOut, WETH_ID);
        assertEq(dca.amountIn, perTranche);
        assertEq(dca.amountOut, perTranche * p.minWethPerHollar / 1e18);
        assertEq(dca.slippage, p.slippagePpm);
        assertEq(dca.budget, perTranche * p.tranches);
        assertEq(dca.period, p.periodBlocks);

        assertEq(runtime.lastForwardTo(), address(dispatcher));
        assertEq(
            runtime.lastForwardData(),
            abi.encode(
                depositAddress, uint256(p.maxRelayFee), dispatcher.computeTerms(_ownedTerms(p, address(account)))
            )
        );

        assertEq(prime.balanceOf(address(account)), 0);
        assertEq(hollar.balanceOf(address(account)), hollarOut - perTranche * p.tranches);
        assertTrue(account.started());
        assertEq(account.depositAddress(), depositAddress);
    }

    function test_start_digestIsEip712OnEthereum() public {
        DcaAccount account = _deploy(_params());
        assertEq(account.startDigest(depositAddress), _digest(address(account), depositAddress));

        vm.chainId(222_222);
        assertEq(account.startDigest(depositAddress), _digest(address(account), depositAddress));
    }

    function test_start_onHydrationChainId() public {
        (DcaAccount account, IDcaAccount.DcaParams memory p) = _funded();
        vm.chainId(222_222);
        _start(account, p);
        assertTrue(account.started());
    }

    function test_start_rejectsOtherSigner() public {
        (DcaAccount account, IDcaAccount.DcaParams memory p) = _funded();
        (, uint256 otherKey) = makeAddrAndKey("other");
        bytes memory signature = _sign(otherKey, _digest(address(account), depositAddress));

        vm.expectRevert(IDcaAccount.InvalidSignature.selector);
        account.start(p, depositAddress, signature);
    }

    function test_start_rejectsSubstitutedDepositAddress() public {
        (DcaAccount account, IDcaAccount.DcaParams memory p) = _funded();
        bytes memory signature = _sign(userKey, _digest(address(account), depositAddress));

        vm.expectRevert(IDcaAccount.InvalidSignature.selector);
        account.start(p, makeAddr("attacker"), signature);
    }

    function test_start_rejectsSignatureForAnotherAccount() public {
        (DcaAccount account, IDcaAccount.DcaParams memory p) = _funded();
        IDcaAccount.DcaParams memory q = _params();
        q.terms.quoteId = keccak256("dca-2");
        DcaAccount other = _deploy(q);
        bytes memory signature = _sign(userKey, _digest(address(other), depositAddress));

        vm.expectRevert(IDcaAccount.InvalidSignature.selector);
        account.start(p, depositAddress, signature);
    }

    function test_start_rejectsLocalChainDomain() public {
        (DcaAccount account, IDcaAccount.DcaParams memory p) = _funded();
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Hydration DCA"),
                keccak256("1"),
                uint256(222_222),
                address(account)
            )
        );
        bytes32 digest = keccak256(
            abi.encodePacked(
                hex"1901", domain, keccak256(abi.encode(keccak256("Start(address depositAddress)"), depositAddress))
            )
        );

        vm.expectRevert(IDcaAccount.InvalidSignature.selector);
        account.start(p, depositAddress, _sign(userKey, digest));
    }

    function test_start_rejectsZeroDepositAddress() public {
        (DcaAccount account, IDcaAccount.DcaParams memory p) = _funded();
        bytes memory signature = _sign(userKey, _digest(address(account), address(0)));

        vm.expectRevert(IDcaAccount.InvalidDepositAddress.selector);
        account.start(p, address(0), signature);
    }

    function test_start_waitsForPrime() public {
        IDcaAccount.DcaParams memory p = _params();
        DcaAccount account = _deploy(p);
        prime.mint(address(account), p.amount - 1);

        vm.expectRevert(abi.encodeWithSelector(IDcaAccount.PrimeNotArrived.selector, p.amount - 1, p.amount));
        _start(account, p);

        prime.mint(address(account), 1);
        _start(account, p);
        assertTrue(account.started());
    }

    function test_start_rejectsOtherParams() public {
        (DcaAccount account, IDcaAccount.DcaParams memory p) = _funded();
        p.minHollarPerPrime = 0;

        vm.expectRevert(IDcaAccount.ParamsMismatch.selector);
        _start(account, p);
    }

    function test_start_once() public {
        (DcaAccount account, IDcaAccount.DcaParams memory p) = _started();
        prime.mint(address(account), p.amount);

        vm.expectRevert(IDcaAccount.AlreadyStarted.selector);
        _start(account, p);
    }

    function test_start_rejectsScheduleBeyondDeadline() public {
        IDcaAccount.DcaParams memory p = _params();
        p.terms.deadline = uint64(block.timestamp + 2 days);
        DcaAccount account = _deploy(p);
        prime.mint(address(account), p.amount);

        uint256 end = block.timestamp + uint256(p.tranches) * p.periodBlocks * 3;
        vm.expectRevert(abi.encodeWithSelector(IDcaAccount.ScheduleExceedsDeadline.selector, end, p.terms.deadline));
        _start(account, p);
    }

    function test_start_saleBelowFloorReverts() public {
        IDcaAccount.DcaParams memory p = _params();
        p.minHollarPerPrime = 1.01e18;
        DcaAccount account = _deploy(p);
        prime.mint(address(account), p.amount);

        vm.expectRevert(
            abi.encodeWithSelector(IDcaAccount.DispatchFailed.selector, HydrationRouter.PALLET, HydrationRouter.SELL)
        );
        _start(account, p);
        assertFalse(account.started());
        assertEq(prime.balanceOf(address(account)), p.amount);
    }

    function test_start_rejectsForwardOverIceLimit() public {
        IDcaAccount.DcaParams memory p = _params();
        bytes memory recipient = new bytes(255);
        for (uint256 i; i < recipient.length; i++) {
            recipient[i] = "a";
        }
        p.terms.recipient = string(recipient);
        DcaAccount account = _deploy(p);
        prime.mint(address(account), p.amount);

        uint256 length =
            abi.encode(
            depositAddress, uint256(p.maxRelayFee), dispatcher.computeTerms(_ownedTerms(p, address(account)))
        )
        .length;
        assertGt(length, 512);
        vm.expectRevert(abi.encodeWithSelector(IDcaAccount.ForwardTooLong.selector, length));
        _start(account, p);
    }

    function test_start_rejectsReserveAboveProceeds() public {
        IDcaAccount.DcaParams memory p = _params();
        p.feeReserve = 20_000e18;
        DcaAccount account = _deploy(p);
        prime.mint(address(account), p.amount);

        uint256 hollarOut = uint256(p.amount) * PRIME_HOLLAR_RATE / 1e18;
        vm.expectRevert(abi.encodeWithSelector(IDcaAccount.InsufficientHollar.selector, hollarOut, p.feeReserve));
        _start(account, p);
    }

    // ─── Forward and resend ──────────────────────────────────────

    /// @dev One ICE trade and its forward: the trade's WETH lands on the account, the lazy executor
    ///      pushes it to the dispatcher and calls `execute` as the account.
    function _tradeAndForward(DcaAccount account, uint256 hollarIn) internal returns (uint256 wethOut) {
        wethOut = hollarIn * HOLLAR_WETH_RATE / 1e18;
        runtime.spend(1, hollarIn);
        weth.mint(address(account), wethOut);

        weth.burn(address(account), wethOut);
        weth.mint(address(dispatcher), wethOut);
        bytes memory data = runtime.lastForwardData();
        vm.prank(address(account), address(account));
        dispatcher.execute(address(account), 1, address(hollar), hollarIn, address(weth), wethOut, data);
    }

    function test_forward_ordersToBoundDepositAddress() public {
        (DcaAccount account, IDcaAccount.DcaParams memory p) = _started();
        _tradeAndForward(account, runtime.lastDca().amountIn);

        MockNttManagerWithPayload.TransferRecord memory t = settlementNtt.transfers(0);
        assertEq(t.recipient, FORWARDER);
        assertEq(t.payload, IntentCodec.encodeForward(depositAddress, p.maxRelayFee));
    }

    function test_resend_sendsStrandedWeth() public {
        (DcaAccount account, IDcaAccount.DcaParams memory p) = _started();
        weth.mint(address(account), 0.5 ether);

        vm.expectEmit(address(account));
        emit IDcaAccount.Resent(0.5 ether, 0);
        vm.prank(makeAddr("anyone"));
        account.resend(p);

        MockNttManagerWithPayload.TransferRecord memory t = settlementNtt.transfers(0);
        assertEq(t.payload, IntentCodec.encodeForward(depositAddress, p.maxRelayFee));
        assertEq(weth.balanceOf(address(account)), 0);
    }

    function test_resend_needsStartAndWeth() public {
        (DcaAccount account, IDcaAccount.DcaParams memory p) = _funded();
        vm.expectRevert(IDcaAccount.NotStarted.selector);
        account.resend(p);

        _start(account, p);
        vm.expectRevert(IDcaAccount.NothingToResend.selector);
        account.resend(p);
    }

    // ─── Cancel and withdraw ─────────────────────────────────────

    function test_cancel_removesIntentAndClosesTerms() public {
        (DcaAccount account, IDcaAccount.DcaParams memory p) = _started();
        uint256 budget = runtime.lastDca().budget;
        uint256 freeHollar = hollar.balanceOf(address(account));

        vm.prank(user);
        account.cancel(p, 1, 1 hours);

        assertEq(runtime.callAt(runtime.callCount() - 1), HydrationIntent.encodeRemoveIntent(1));
        assertEq(hollar.balanceOf(address(account)), freeHollar + budget);
        assertTrue(dispatcher.closed(dispatcher.computeAuthPath(_ownedTerms(p, address(account)))));
        assertTrue(account.cancelled());

        weth.mint(address(account), 0.5 ether);
        vm.expectRevert(IDcaAccount.AlreadyCancelled.selector);
        account.resend(p);
    }

    function test_cancel_afterCompletion() public {
        (DcaAccount account, IDcaAccount.DcaParams memory p) = _started();
        runtime.complete(1);

        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(IDcaAccount.DispatchFailed.selector, 98, 1));
        account.cancel(p, 1, 0);

        vm.prank(user);
        account.cancel(p, 0, 0);
        assertTrue(dispatcher.closed(dispatcher.computeAuthPath(_ownedTerms(p, address(account)))));
        assertTrue(account.cancelled());
    }

    function test_cancel_beforeStartBlocksStart() public {
        (DcaAccount account, IDcaAccount.DcaParams memory p) = _funded();
        vm.prank(user);
        account.cancel(p, 0, 0);

        vm.expectRevert(IDcaAccount.AlreadyCancelled.selector);
        _start(account, p);
    }

    function test_cancel_onlyUser() public {
        (DcaAccount account, IDcaAccount.DcaParams memory p) = _started();
        vm.expectRevert(IDcaAccount.NotUser.selector);
        account.cancel(p, 1, 0);
    }

    function test_withdraw_onlyUser() public {
        (DcaAccount account,) = _funded();
        vm.expectRevert(IDcaAccount.NotUser.selector);
        account.withdraw(address(prime), address(this));

        address to = makeAddr("to");
        vm.prank(user);
        account.withdraw(address(prime), to);
        assertEq(prime.balanceOf(to), 10_000e6);
        assertEq(prime.balanceOf(address(account)), 0);
    }

    // ─── Close ───────────────────────────────────────────────────

    function test_close_beforeDeadlineReverts() public {
        (DcaAccount account, IDcaAccount.DcaParams memory p) = _started();
        vm.expectRevert(abi.encodeWithSelector(IDcaAccount.NotExpired.selector, p.terms.deadline));
        account.close(p, 1);
    }

    function test_close_sellsEverythingAndBridgesToUser() public {
        (DcaAccount account, IDcaAccount.DcaParams memory p) = _started();
        prime.mint(address(account), 5e6);
        weth.mint(address(account), 0.1 ether + 12_345);
        wethNtt.setDeliveryPrice(1e12);
        vm.deal(address(account), 1e12);
        vm.warp(p.terms.deadline + 1);

        uint256 hollarTotal = hollar.balanceOf(address(account)) + runtime.reserved(1) + 5e6 * PRIME_HOLLAR_RATE / 1e18;
        uint256 wethTotal = 0.1 ether + 12_345 + hollarTotal * HOLLAR_WETH_RATE / 1e18;
        uint256 expected = wethTotal - 1e12;
        expected -= expected % 1e10;

        uint256 calls = runtime.callCount();
        vm.prank(makeAddr("anyone"));
        account.close(p, 1);

        assertEq(runtime.callCount(), calls + 3);
        assertEq(runtime.callAt(calls), HydrationIntent.encodeRemoveIntent(1));
        assertEq(
            runtime.callAt(calls + 1),
            HydrationRouter.encodeSellStableswap(143, PRIME_ID, HOLLAR_ID, 5e6, uint128(uint256(5e6) * 0.99e12))
        );
        assertEq(
            runtime.callAt(calls + 2),
            HydrationRouter.encodeSell(HOLLAR_ID, WETH_ID, hollarTotal, hollarTotal * p.minWethPerHollar / 1e18)
        );

        MockNttManager.TransferRecord memory t = wethNtt.getTransfer(0);
        assertEq(t.amount, expected);
        assertEq(t.recipientChain, 2);
        assertEq(t.recipient, bytes32(uint256(uint160(user))));
        assertEq(prime.balanceOf(address(account)), 0);
        assertEq(hollar.balanceOf(address(account)), 0);
        assertEq(runtime.intentOwner(1), address(0));
    }

    function test_close_neverStarted() public {
        (DcaAccount account, IDcaAccount.DcaParams memory p) = _funded();
        vm.warp(p.terms.deadline + 1);
        account.close(p, 0);
        assertGt(wethNtt.getTransfer(0).amount, 0);
        assertEq(prime.balanceOf(address(account)), 0);
    }

    function test_close_staleIntentIdReverts() public {
        (DcaAccount account, IDcaAccount.DcaParams memory p) = _started();
        runtime.complete(1);
        vm.warp(p.terms.deadline + 1);

        vm.expectRevert(abi.encodeWithSelector(IDcaAccount.DispatchFailed.selector, 98, 1));
        account.close(p, 1);

        account.close(p, 0);
        assertGt(wethNtt.getTransfer(0).amount, 0);
    }

    function test_close_withoutIntentIdLeavesTheDcaRunning() public {
        (DcaAccount account, IDcaAccount.DcaParams memory p) = _started();
        uint256 budget = runtime.reserved(1);
        vm.warp(p.terms.deadline + 1);

        account.close(p, 0);
        assertEq(runtime.intentOwner(1), address(account));
        assertEq(runtime.reserved(1), budget);

        uint256 dust = weth.balanceOf(address(account));
        account.close(p, 1);
        assertEq(runtime.intentOwner(1), address(0));
        assertEq(wethNtt.getTransfer(1).amount, (dust + budget * HOLLAR_WETH_RATE / 1e18) / 1e10 * 1e10);
    }

    function test_close_skipsAFailedSaleAndBridgesTheWeth() public {
        (DcaAccount account, IDcaAccount.DcaParams memory p) = _started();
        uint256 hollarLeft = hollar.balanceOf(address(account));
        weth.mint(address(account), 0.1 ether);
        runtime.setFailSale(HOLLAR_ID, 2);
        vm.warp(p.terms.deadline + 1);

        vm.expectEmit(address(account));
        emit IDcaAccount.SaleSkipped(HOLLAR_ID, hollarLeft);
        account.close{gas: 1_500_000}(p, 0);

        assertEq(wethNtt.getTransfer(0).amount, 0.1 ether);
        assertEq(hollar.balanceOf(address(account)), hollarLeft);
    }

    function test_close_aFailedPrimeSaleStillSellsTheHollar() public {
        (DcaAccount account, IDcaAccount.DcaParams memory p) = _started();
        prime.mint(address(account), 5e6);
        uint256 hollarLeft = hollar.balanceOf(address(account));
        runtime.setFailSale(PRIME_ID, 1);
        vm.warp(p.terms.deadline + 1);

        vm.expectEmit(address(account));
        emit IDcaAccount.SaleSkipped(PRIME_ID, 5e6);
        account.close(p, 0);

        assertEq(prime.balanceOf(address(account)), 5e6);
        assertEq(hollar.balanceOf(address(account)), 0);
        assertEq(wethNtt.getTransfer(0).amount, (hollarLeft * HOLLAR_WETH_RATE / 1e18) / 1e10 * 1e10);
    }

    function test_close_leavesDustUnsold() public {
        IDcaAccount.DcaParams memory p = _params();
        DcaAccount account = _deploy(p);
        prime.mint(address(account), 1e4 - 1);
        hollar.mint(address(account), 1e16 - 1);
        weth.mint(address(account), 0.1 ether);
        vm.warp(p.terms.deadline + 1);

        account.close(p, 0);
        assertEq(runtime.callCount(), 0);
        assertEq(wethNtt.getTransfer(0).amount, 0.1 ether);
    }

    function test_close_nothingLeft() public {
        IDcaAccount.DcaParams memory p = _params();
        DcaAccount account = _deploy(p);
        vm.warp(p.terms.deadline + 1);
        vm.expectRevert(abi.encodeWithSelector(IDcaAccount.NothingToClose.selector, 0, 0));
        account.close(p, 0);
    }

    // ─── Fees in WETH ────────────────────────────────────────────

    function test_wethFeeAsset_buysReserveAndKeepsItFromResend() public {
        factory = new DcaAccountFactory(address(dispatcher), address(wethNtt), WETH_ID);
        (DcaAccount account, IDcaAccount.DcaParams memory p) = _started();

        uint256 reserve = uint256(p.feeReserve) * HOLLAR_WETH_RATE / 1e18;
        assertEq(runtime.callCount(), 4);
        assertEq(
            runtime.callAt(1),
            HydrationRouter.encodeSell(
                HOLLAR_ID, WETH_ID, p.feeReserve, uint256(p.feeReserve) * p.minWethPerHollar / 1e18
            )
        );
        assertEq(runtime.callAt(2), HydrationMultiPayment.encodeSetCurrency(WETH_ID));
        assertEq(account.wethReserve(), reserve);
        assertEq(weth.balanceOf(address(account)), reserve);

        vm.expectRevert(IDcaAccount.NothingToResend.selector);
        account.resend(p);

        weth.mint(address(account), 0.5 ether);
        account.resend(p);
        assertEq(weth.balanceOf(address(account)), reserve);
    }
}
