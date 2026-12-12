// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title PremiumMath
/// @notice The hourly price of Airbag cover. Same model as the website:
///         chance of liquidation in the next hour, times the amount covered,
///         plus a 30% margin for the pool and a small floor.
library PremiumMath {
    uint256 internal constant WAD = 1e18;
    /// Chance is capped at 95% an hour.
    uint256 internal constant MAX_CHANCE = 0.95e18;
    /// Pool margin: premium = chance * 1.3
    uint256 internal constant LOAD_NUM = 13;
    uint256 internal constant LOAD_DEN = 10;
    /// Floor: 0.002% of the covered amount per hour.
    uint256 internal constant FLOOR = 2e13;

    /// @notice Chance (in WAD) that price travels `distBps` within one hour,
    ///         given the market's typical hourly move `volBps`.
    ///         Fat-tailed: p = 2 / (1 + (z / 1.2)^4), z = dist / vol.
    function liqChance(uint256 distBps, uint256 volBps) internal pure returns (uint256) {
        if (distBps == 0) return MAX_CHANCE;
        if (volBps == 0) return 0;
        uint256 r = (distBps * WAD * 10) / (volBps * 12); // z / 1.2, in WAD
        uint256 r2 = (r * r) / WAD;
        uint256 r4 = (r2 * r2) / WAD;
        uint256 p = (2 * WAD * WAD) / (WAD + r4);
        return p > MAX_CHANCE ? MAX_CHANCE : p;
    }

    /// @notice Premium for one hour of cover, in the same units as `covered`.
    function hourlyPremium(uint256 covered, uint256 distBps, uint256 volBps) internal pure returns (uint256) {
        uint256 rate = (liqChance(distBps, volBps) * LOAD_NUM) / LOAD_DEN + FLOOR;
        return (covered * rate) / WAD;
    }
}
