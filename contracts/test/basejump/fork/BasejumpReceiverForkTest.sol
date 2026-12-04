// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {Test} from "forge-std/Test.sol";
import {IWormhole} from "wormhole-solidity-sdk/interfaces/IWormhole.sol";

import {BasejumpReceiver} from "../../../src/basejump/BasejumpReceiver.sol";
import {IBasejumpPayload} from "../../../src/basejump/interfaces/IBasejumpPayload.sol";
import {IBasejumpReceiver} from "../../../src/basejump/interfaces/IBasejumpReceiver.sol";

/// @notice The governance upgrade of the live Ethereum-corridor receiver, on a fork of Hydration:
///         the TC's `upgradeToAndCall(impl, setSourceEmitter(2, emitter))`, then two real, guardian-signed
///         fast-path VAAs through the real Wormhole core. Skips when RPC_HYDRATION is unset.
/// @dev The landing pays through the dispatch precompile and reads its balance through the
///      multi-currency ERC20 precompile; neither exists in a forge fork, so both are mocked. Balances
///      do not move here; what this pins is the receiver: state kept, source bound, a delivered VAA
///      still refused, an undelivered one accepted.
contract BasejumpReceiverForkTest is Test {
    address internal constant RECEIVER = 0x35BF3A1B9ac564C8f66c97ceA1eE410cD3F97c8a;
    address internal constant LANDING = 0x70e9B12C3B19Cb5f0E59984A5866278Ab69DF976;
    address internal constant TC = 0xAA7e0000000000000000000000000000000AA7E1;
    address internal constant CORE = 0x3792a6d63c31941B2805181771795D9176fA82A1;
    address internal constant DISPATCH_PRECOMPILE = 0x0000000000000000000000000000000000000401;
    /// @dev Hydration USDC (asset 21) through the ERC20 precompile; the landing's destAssetFor(USDC).
    address internal constant USDC_HYDRATION = 0x0000000000000000000000000000000100000015;
    uint16 internal constant ETHEREUM = 2;
    /// @dev The Ethereum BasejumpEmitter proxy (deployments/prod/basejump-ethereum.json, 001).
    bytes32 internal constant EMITTER = bytes32(uint256(uint160(0xa72e2Bf29C840Eb93adBB9eE1aA41580F01c9944)));

    /// @dev Emitter sequence 0 (2026-09-16), never delivered as of Hydration block 17,743,942.
    bytes internal constant VAA_SEQ0 =
        hex"01000000070d00664a0334d68df4a2ed7405d3420516b72096b0b31e6327a6cace1dd0b6e60cc50648a56d6471fbcbc3a6c4e14ce4f2421c29fcd079fa8de2550a98c137d17acb01012596899b3bd67939d57516aa02667adabcfff2a9a031226759fc762fc49dd5d6498018abd71fa6a0caf72be7a63c10a48ab80ea1ef29f05aee8172b78578d0170002f290202fef7f8c82652d31e889d747c5b557cdd41fdbc16c7040c402f0f850a7196315c7b457d1adbc47c5d049ca1889f07bb46b424a3d674ed6c053813324a900038d3026039308d6d79c7f03946fb99c1aae8c33010bc64821ac30d9bf143abeb11189f380c21e1088eb6077b47461c7743a588c5555f4be877f0b084882aa8399000404e5dfd21cf58c9727fc3d71a95b2018b853105a6a4b66cf36560ea585f362ac7b9f0ecdc5985b88d950e45c43df3ec9550248c46315b35eadfd2a597dcb269e010794271e11b67f716bf6c78ad56e26f0481f3931b815f66d9610f287cc868c30ae39e7b89316d51869da842debef1a5f8a20370d2380933ecf5083ff9508037edd000859a38e5dd8f0d55ccdb4008afce9b914d40e3b5efceeb9c54315f7a6ed373db25b9217ab64944de7f3c2a1007e14c165472088f3d1f5556c50bd4343dc9177ef000a6c3e2dace71d1b8b07f442658cbdf1314e5c4ba37b89e84e7663f319aa4e154338c8a3beacfb57671031c1f575d195b01c626630c8bc6181264bb9618bf549a3010c01b0a96a9b4258e213ff3d28fdfb7081d47034a3533884001bb0e350aec439906d0c50676022df64b43b905f2b8bdbf6789129f0ef9ea172113df05984c041e8010d797a01b1111267f4e6f91a517bcb49796a7fa792aa985c368addf5f716d5a0b04ece02be0d999457140bbefc45a4bac5897a21fa2f9654eaa5d441dc75092b2e010fccbc125e9225114cf06c3abf0d5eb03934fdb20299777428bb23cfa581d035f33b47df0a5d94218c5a8fb7ac5df7b32765d2c84b28c76404479dba2168f4d5da00109068a76a1ccd1534152153ff268a8f85ac9f1f70f91e883001403f4911bdac434599857a89fa48ebdce279af345f3138498ea5233afb221d087dd696735b858101120ab70993016e1bfd2e335b6a465f6dd2b331040c70ab739fe999b079f14ce4d148fad6dbfb2b7269ba17173294e0c51b975f7debe688c2a37107f59a1110b101016aaa5ef7000000000002000000000000000000000000a72e2bf29c840eb93adbb9ee1aa41580f01c99440000000000000000c80000000000000000000000000000000000000000000000000000000000000020000000000000000000000000a0b86991c6218b36c1d19d4a2e9eb0ce3606eb4800000000000000000000000000000000000000000000000000000000000dbba082fb02afe02fe5d6c793145a75e6860c4e206682c3ab395a9d2a941eb7c0d30d000000000000000000000000000000000000000000000000000000000000007800000000000000000000000000000000000000000000000000000000000000a00000000000000000000000000000000000000000000000000000000000000000";
    /// @dev Emitter sequence 1, delivered before the upgrade.
    bytes internal constant VAA_SEQ1 =
        hex"01000000070d009d0ed69e6f4e20617e1890d58551d176b0d5e6795414e1ab0723fc3afe5f0e2d3fb2f80ca01694936798f8a8bf7e6384ebf2996074662601236221c895cbc474010193d19b8f3ffd9f07de1ae03839362b71a41e7edf414a13095a00ca6c45db5d2753d59d069daa719e9c966bd563c065517d932222ccd63bd2e2b28de58d73e5fe01025b138e8c34f3ec6726380a911bf5e7c293f78e2df62626266cebfe766fff43441d0f505ea1730bcefc1ff0426238d81a5eec51eea98ab02e5d7c353e9c3c892001064ecd6ecb735902e3b747d59396ef2949a38ef3488271f0d49afc1cbe1b921fbc2386806d4e5af356a0a98e7bc97da0a83aec63e4c7d2dbab7b8d1f27573900f80007f005180240abc5318a4ee30bb8544474987cdfd7a3f830b989a8d143132854d13d534858ea4ea219553aa3fef7158e0dee554348149a3e4b5e7b625a529c6c1e0109b75403421517dd401c9ee289c07355e89e734c385cb921f4af8807f21721f2bc43d38911130200af44466086ffa4cc47160ddb5a204eeacf98c0ed92053ccdeb010af75401070f803455a99ea36f87a17c31a6f1cbf0c2c80c2705ce30318d58c4596a1a1ee852722779881202f1d786249feffa7a8e72f5b28d6b59d197f8ba82b1000cb02a0fd8a8c5e14bb96b07a4b89ccafc0ac7a607449b5b49ae5ac316ade4e17d060d46c92fd40f54c552dd62646793c10eb44bf811ba2a35c127dd7abac3c310000d8f0f16c5d1a156f57351a07b0d00c4b52a83041ca1488fb8685ac59ace98b8fa28f204bcc92ff6aeb5366031752ef1d5b4214e76d0c681e4e99a282acceec936010e4b0a7de655734fde9e0e2930344c4b3e8b01fd17db4bfa946f4a2a0582e72d384ba5732fc18c61a41dc30ca4ae46176c17106786c70b19f5421aba21d8f1abaa010f1e1ed317cbf0c9b6bf25d272957b7a8d3ad623e873dbee51a07dc431ac298a40675074234a62586d7e50d88890d262d727aad0311bc37eb92e21e3c37817f58f01103d879e6c6f1b6b452a86ae92767c1b61a72e191b42af46ce72cfbf7845d87aaf48d80eeccaf864c4ebaa504942151eddd47e23224a1a8276ce6343a416ed6421011291936406d9329482ec1baf99a05961e5990e1ad225a9e529075f5ecc0d7bb9af77af654c7a2d953c68444a666394fd1bae9cfec39795fd8ae8e650148aaaeecc006aaa845f000000010002000000000000000000000000a72e2bf29c840eb93adbb9ee1aa41580f01c99440000000000000001c80000000000000000000000000000000000000000000000000000000000000020000000000000000000000000a0b86991c6218b36c1d19d4a2e9eb0ce3606eb480000000000000000000000000000000000000000000000000000000000030d4082fb02afe02fe5d6c793145a75e6860c4e206682c3ab395a9d2a941eb7c0d30d000000000000000000000000000000000000000000000000000000000000007900000000000000000000000000000000000000000000000000000000000000a00000000000000000000000000000000000000000000000000000000000000000";

    bool internal forked;

    function setUp() public {
        // `rpcUrl` is resolved before the call it feeds, so its revert has to be caught separately
        // or an unset RPC_HYDRATION fails setUp instead of skipping the suite.
        try vm.rpcUrl("hydration") returns (string memory url) {
            try vm.createSelectFork(url) {
                forked = true;
            } catch {
                return;
            }
        } catch {
            return;
        }
        // Hydration headers carry no prevrandao; the prague EVM refuses a block without one.
        vm.prevrandao(bytes32(uint256(1)));
        vm.mockCall(DISPATCH_PRECOMPILE, bytes(""), bytes(""));
        vm.mockCall(
            USDC_HYDRATION, abi.encodeWithSignature("balanceOf(address)", LANDING), abi.encode(uint256(1_000_000e6))
        );
    }

    modifier onFork() {
        if (!forked) vm.skip(true);
        _;
    }

    function _upgrade() internal returns (BasejumpReceiver r) {
        BasejumpReceiver impl = new BasejumpReceiver();
        vm.prank(TC);
        BasejumpReceiver(RECEIVER)
            .upgradeToAndCall(address(impl), abi.encodeCall(BasejumpReceiver.setSourceEmitter, (ETHEREUM, EMITTER)));
        r = BasejumpReceiver(RECEIVER);
    }

    function testLiveStateBeforeUpgrade() public onFork {
        BasejumpReceiver r = BasejumpReceiver(RECEIVER);
        assertEq(r.owner(), TC);
        assertEq(address(r.wormhole()), CORE);
        assertEq(r.authorizedEmitters(ETHEREUM), EMITTER);
        assertEq(r.landing(), bytes32(uint256(uint160(LANDING))));
        for (uint256 i = 5; i < 8; i++) {
            assertEq(vm.load(RECEIVER, bytes32(i)), bytes32(0), "slots the upgrade appends must be empty");
        }
    }

    function testUpgradeBindsKeepsStateAndDelivers() public onFork {
        bytes32[5] memory before;
        for (uint256 i = 0; i < 5; i++) {
            before[i] = vm.load(RECEIVER, bytes32(i));
        }
        (IWormhole.VM memory vm0,,) = IWormhole(CORE).parseAndVerifyVM(VAA_SEQ0);
        (IWormhole.VM memory vm1,,) = IWormhole(CORE).parseAndVerifyVM(VAA_SEQ1);
        assertEq(vm0.sequence, 0);
        assertEq(vm1.sequence, 1);
        assertTrue(BasejumpReceiver(RECEIVER).processedVaas(vm1.hash), "seq 1 was delivered live");
        bool seq0Open = !BasejumpReceiver(RECEIVER).processedVaas(vm0.hash);

        BasejumpReceiver r = _upgrade();

        for (uint256 i = 0; i < 5; i++) {
            assertEq(vm.load(RECEIVER, bytes32(i)), before[i], "slots 0-4 must not move");
        }
        assertEq(r.sourceChain(), ETHEREUM);
        assertEq(r.sourceEmitter(), EMITTER);
        assertEq(r.owner(), TC);

        // Delivered before the upgrade: still refused by its hash.
        vm.expectRevert("VAA already processed");
        r.completeTransfer(VAA_SEQ1);

        if (!seq0Open) return; // delivered live since this test was written; nothing left to try
        IBasejumpPayload.TransferPayload memory t = abi.decode(vm0.payload, (IBasejumpPayload.TransferPayload));
        assertEq(t.amount, 900_000, "seq 0 is the 0.9 USDC transfer");
        vm.expectEmit(true, true, false, true, RECEIVER);
        emit IBasejumpReceiver.TransferProcessed(t.sourceAsset, t.amount, t.recipient);
        r.completeTransfer(VAA_SEQ0);
        assertTrue(r.processedMessages(keccak256(abi.encode(vm0.sequence, keccak256(vm0.payload)))));
        assertTrue(r.processedVaas(vm0.hash));
    }

    function testUpgradedReceiverRefusesOtherBindings() public onFork {
        BasejumpReceiver r = _upgrade();
        vm.prank(TC);
        vm.expectRevert(IBasejumpReceiver.SourceEmitterAlreadySet.selector);
        r.setSourceEmitter(30, bytes32(uint256(0xBAD)));
    }
}
