// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC4626} from "@openzeppelin/contracts/token/ERC20/extensions/ERC4626.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @title AirbagPool
/// @notice USDC vault that backs Airbag cover. LPs deposit USDC and receive abUSDC shares.
///         Premiums paid into the pool raise the value of every share; payouts lower it.
///         Withdrawals: request, wait 24 hours, then redeem within the next 48 hours.
///         The cover contract may promise at most `capBps` of the pool to open covers.
contract AirbagPool is ERC4626, Ownable2Step {
    using SafeERC20 for IERC20;

    uint256 public constant MAX_BPS = 10_000;
    uint256 public constant MAX_CAP_BPS = 8_000;
    uint256 public constant COOLDOWN = 24 hours;
    uint256 public constant WINDOW = 48 hours;

    /// Share of the pool that may be promised to open covers (default 40%).
    uint256 public capBps = 4_000;
    /// The AirbagCover contract, set once.
    address public cover;
    /// Sum of all open cover amounts.
    uint256 public locked;

    struct RedeemRequest {
        uint128 shares;
        uint64 readyAt;
    }

    mapping(address => RedeemRequest) public requests;

    event CoverSet(address cover);
    event CapSet(uint256 capBps);
    event Locked(uint256 amount, uint256 totalLocked);
    event Unlocked(uint256 amount, uint256 totalLocked);
    event RedeemRequested(address indexed owner, uint256 shares, uint256 readyAt);
    event ClaimPaid(address indexed to, uint256 owed, uint256 paid);

    error NotCover();
    error CoverAlreadySet();
    error CapTooHigh();
    error OverCapacity();
    error NoRequest();
    error CoolingDown();
    error WindowPassed();
    error OverRequest();
    error PoolBusy();
    error LengthMismatch();
    error ZeroShares();

    constructor(IERC20 usdc, address owner_) ERC20("Airbag LP", "abUSDC") ERC4626(usdc) Ownable(owner_) {}

    modifier onlyCover() {
        if (msg.sender != cover) revert NotCover();
        _;
    }

    /// @dev Virtual shares make share-price inflation attacks on an empty pool uneconomic.
    function _decimalsOffset() internal pure override returns (uint8) {
        return 6;
    }

    // ---------------------------------------------------------------- admin

    function setCover(address cover_) external onlyOwner {
        if (cover != address(0)) revert CoverAlreadySet();
        cover = cover_;
        emit CoverSet(cover_);
    }

    function setCapBps(uint256 capBps_) external onlyOwner {
        if (capBps_ > MAX_CAP_BPS) revert CapTooHigh();
        capBps = capBps_;
        emit CapSet(capBps_);
    }

    // ---------------------------------------------------------------- cover accounting

    /// @notice How much more cover the pool can take on right now.
    function capacity() public view returns (uint256) {
        uint256 max = (totalAssets() * capBps) / MAX_BPS;
        return max > locked ? max - locked : 0;
    }

    function lock(uint256 amount) external onlyCover {
        if (amount > capacity()) revert OverCapacity();
        locked += amount;
        emit Locked(amount, locked);
    }

    function unlock(uint256 amount) external onlyCover {
        uint256 a = amount > locked ? locked : amount;
        locked -= a;
        emit Unlocked(a, locked);
    }

    /// @notice Pays a batch of claims. If the pool holds less than the batch owes,
    ///         every claim is paid the same share of what it is owed.
    function payClaims(address[] calldata to, uint256[] calldata owed)
        external
        onlyCover
        returns (uint256 paidTotal)
    {
        if (to.length != owed.length) revert LengthMismatch();
        uint256 total;
        for (uint256 i; i < owed.length; ++i) total += owed[i];
        uint256 available = totalAssets();
        IERC20 usdc = IERC20(asset());
        for (uint256 i; i < to.length; ++i) {
            uint256 amt = total > available ? (owed[i] * available) / total : owed[i];
            if (amt > 0) {
                usdc.safeTransfer(to[i], amt);
                paidTotal += amt;
            }
            emit ClaimPaid(to[i], owed[i], amt);
        }
    }

    // ---------------------------------------------------------------- withdrawals

    /// @notice Assets that may leave the pool while open covers stay within the cap.
    function freeAssets() public view returns (uint256) {
        uint256 total = totalAssets();
        if (locked == 0) return total;
        uint256 needed = Math.ceilDiv(locked * MAX_BPS, capBps);
        return total > needed ? total - needed : 0;
    }

    /// @notice Start the 24 hour cooldown for `shares`. A new request replaces the old one.
    function requestRedeem(uint256 shares) external {
        if (shares == 0) revert ZeroShares();
        if (shares > balanceOf(msg.sender)) revert OverRequest();
        uint64 readyAt = uint64(block.timestamp + COOLDOWN);
        requests[msg.sender] = RedeemRequest(uint128(shares), readyAt);
        emit RedeemRequested(msg.sender, shares, readyAt);
    }

    function maxRedeem(address owner_) public view override returns (uint256) {
        RedeemRequest memory r = requests[owner_];
        if (r.shares == 0 || block.timestamp < r.readyAt || block.timestamp > r.readyAt + WINDOW) return 0;
        uint256 s = Math.min(r.shares, balanceOf(owner_));
        return Math.min(s, _convertToShares(freeAssets(), Math.Rounding.Floor));
    }

    function maxWithdraw(address owner_) public view override returns (uint256) {
        return _convertToAssets(maxRedeem(owner_), Math.Rounding.Floor);
    }

    function _withdraw(address caller, address receiver, address owner_, uint256 assets, uint256 shares)
        internal
        override
    {
        RedeemRequest storage r = requests[owner_];
        if (r.shares == 0) revert NoRequest();
        if (block.timestamp < r.readyAt) revert CoolingDown();
        if (block.timestamp > r.readyAt + WINDOW) revert WindowPassed();
        if (shares > r.shares) revert OverRequest();
        r.shares -= uint128(shares);
        super._withdraw(caller, receiver, owner_, assets, shares);
        if (locked * MAX_BPS > totalAssets() * capBps) revert PoolBusy();
    }
}
