// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {HSPAllowance} from "../src/HSPAllowance.sol";

/// @notice Deploy HSPAllowance. No constructor args (the contract holds no tokens).
/// @dev forge script script/DeployHSPAllowance.s.sol --rpc-url <url> --broadcast
contract DeployHSPAllowance is Script {
    function run() external returns (HSPAllowance allowance) {
        vm.startBroadcast();
        allowance = new HSPAllowance();
        vm.stopBroadcast();
        console.log("HSPAllowance deployed at:", address(allowance));
    }
}
