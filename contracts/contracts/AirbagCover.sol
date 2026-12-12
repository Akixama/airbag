// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {AirbagPool} from "./AirbagPool.sol";
import {PremiumMath} from "./PremiumMath.sol";

/// @title AirbagCover
/// @notice Liquidation cover for Hyperliquid perp positions, paid in USDC on Elysium.
///
/// How it works:
/// - A trader buys cover for their own Hyperliquid position (same address on both chains),
///   picks 25, 50 or 75% of their margin back, a max premium per hour, and funds a premium balance.
/// - Cover starts 15 minutes after purchase.
/// - Every hour the keeper reports the position's distance to liquidation, the market's typical
///   hourly move and the current margin. The contract prices the hour with PremiumMath and charges it.
///   If the price is above the trader's cap, that hour is not covered and nothing is charged.
/// - If Hyperliquid liquidates the position during a paid hour, the keeper reports it and the pool
///   pays the cover amount (or the same share of it for a partial liquidation).
///
/// Trust: until Elysium contracts can read HyperCore directly, the keeper is trusted to report
/// prices, margins and liquidations honestly. Every report carries a reference to the Hyperliquid
/// event so anyone can check it, and each reference can be used once.
contract AirbagCover is Ownable2Step, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant MAX_BPS = 10_000;
    uint256 public constant WAIT = 15 minutes;
    uint256 public constant HOUR = 1 hours;
    uint256 public constant MAX_COVER = 25_000e6; // USDC, 6 decimals
    uint256 public constant MIN_VOL_BPS = 5; // 0.05% typical hourly move, floor for keeper input
    uint256 public constant POOL_SHARE_BPS = 8_000; // 80% of premiums to LPs
    uint256 public constant BUYBACK_SHARE_BPS = 1_000; // 10% buys back $AIRBAG
    // the remaining 10% goes to ops (the team: keeper gas, infrastructure, revenue)

    enum Status {
        None,
        Open,
        Closed,
        PaidOut
    }

    enum CloseReason {
        Cancelled,
        PositionClosed,
        OutOfBalance
    }

    struct Cover {
        address owner;
        uint32 asset; // Hyperliquid asset id
        bool isLong;
        bool overCap; // last hour was above the trader's cap, so not covered
        Status status;
        uint16 coverBps; // 2500, 5000 or 7500
        uint64 start; // cover can begin at this time
        uint64 coveredFrom; // start of the last paid hour
        uint64 coveredUntil; // end of the last paid hour
        uint64 nextChargeAt; // keeper may charge again from this time
        uint128 amount; // USDC paid out on a full liquidation
        uint128 maxPremium; // trader's cap per hour, USDC
        uint128 balance; // unspent premium balance, USDC
    }

    struct Liquidation {
        uint256 id;
        uint16 fractionBps; // share of the position liquidated, 1..10000
        uint64 time; // when Hyperliquid liquidated it
        bytes32 ref; // hash of the Hyperliquid liquidation event
    }

    IERC20 public immutable usdc;
    AirbagPool public immutable pool;
    address public keeper;
    address public buyback;
    address public ops;

    uint256 public nextId = 1;
    mapping(uint256 => Cover) public covers;
    /// owner, asset, side => open cover id
    mapping(bytes32 => uint256) public openCoverOf;
    mapping(bytes32 => bool) public refUsed;

    event KeeperSet(address keeper);
    event PayeesSet(address buyback, address ops);
    event CoverBought(
        uint256 indexed id,
        address indexed owner,
        uint32 asset,
        bool isLong,
        uint16 coverBps,
        uint256 amount,
        uint256 maxPremium,
        uint256 balance,
        uint256 start
    );
    event Charged(uint256 indexed id, uint256 premium, uint256 amount, uint256 coveredUntil);
    event OverCap(uint256 indexed id, uint256 premium, uint256 maxPremium);
    event AmountUpdated(uint256 indexed id, uint256 amount);
    event ToppedUp(uint256 indexed id, uint256 amount);
    event BalanceWithdrawn(uint256 indexed id, uint256 amount);
    event MaxPremiumSet(uint256 indexed id, uint256 maxPremium);
    event Closed(uint256 indexed id, CloseReason reason, uint256 refund);
    event LiquidationPaid(uint256 indexed id, bytes32 indexed ref, uint16 fractionBps, uint256 owed);

    error NotKeeper();
    error NotOwner();
    error BadCoverBps();
    error ZeroAmount();
    error AlreadyCovered();
    error NotOpen();
    error NotStarted();
    error TooSoon();
    error VolTooLow();
    error BadFraction();
    error RefUsed();
    error NotCovered();
    error FutureTime();
    error ZeroAddress();

    constructor(IERC20 usdc_, AirbagPool pool_, address owner_, address keeper_, address buyback_, address ops_)
        Ownable(owner_)
    {
        if (address(usdc_) == address(0) || address(pool_) == address(0)) revert ZeroAddress();
        usdc = usdc_;
        pool = pool_;
        _setKeeper(keeper_);
        _setPayees(buyback_, ops_);
    }

    modifier onlyKeeper() {
        if (msg.sender != keeper) revert NotKeeper();
        _;
    }

    // ---------------------------------------------------------------- traders

    /// @notice Buy cover for your own Hyperliquid position.
    /// @param asset Hyperliquid asset id of the position
    /// @param isLong side of the position
    /// @param coverBps 2500, 5000 or 7500: share of margin paid back if liquidated
    /// @param margin position margin in USDC (the keeper corrects it from Hyperliquid each hour)
    /// @param maxPremium highest premium per hour you accept; above it the hour is skipped
    /// @param fund USDC to put in the premium balance now
    function buyCover(uint32 asset, bool isLong, uint16 coverBps, uint256 margin, uint256 maxPremium, uint256 fund)
        external
        whenNotPaused
        nonReentrant
        returns (uint256 id)
    {
        if (coverBps != 2_500 && coverBps != 5_000 && coverBps != 7_500) revert BadCoverBps();
        bytes32 key = _key(msg.sender, asset, isLong);
        if (openCoverOf[key] != 0) revert AlreadyCovered();
        uint256 amount = _coverAmount(margin, coverBps);
        if (amount == 0) revert ZeroAmount();

        pool.lock(amount);
        if (fund > 0) usdc.safeTransferFrom(msg.sender, address(this), fund);

        id = nextId++;
        uint64 start = uint64(block.timestamp + WAIT);
        covers[id] = Cover({
            owner: msg.sender,
            asset: asset,
            isLong: isLong,
            overCap: false,
            status: Status.Open,
            coverBps: coverBps,
            start: start,
            coveredFrom: 0,
            coveredUntil: 0,
            nextChargeAt: start,
            amount: uint128(amount),
            maxPremium: uint128(maxPremium),
            balance: uint128(fund)
        });
        openCoverOf[key] = id;
        emit CoverBought(id, msg.sender, asset, isLong, coverBps, amount, maxPremium, fund, start);
    }

    function topUp(uint256 id, uint256 amount) external nonReentrant {
        Cover storage c = _openOwned(id);
        usdc.safeTransferFrom(msg.sender, address(this), amount);
        c.balance += uint128(amount);
        emit ToppedUp(id, amount);
    }

    /// @notice Take unspent premium balance back. Hours already paid stay covered.
    function withdrawBalance(uint256 id, uint256 amount) external nonReentrant {
        Cover storage c = _openOwned(id);
        c.balance -= uint128(amount); // reverts if more than the balance
        usdc.safeTransfer(c.owner, amount);
        emit BalanceWithdrawn(id, amount);
    }

    function setMaxPremium(uint256 id, uint256 maxPremium) external {
        Cover storage c = _openOwned(id);
        c.maxPremium = uint128(maxPremium);
        emit MaxPremiumSet(id, maxPremium);
    }

    /// @notice End cover. The hour already paid is not refunded; the rest of the balance is.
    function cancel(uint256 id) external nonReentrant {
        _openOwned(id);
        _close(id, CloseReason.Cancelled);
    }

    // ---------------------------------------------------------------- keeper

    /// @notice Price and charge the next hour of cover.
    /// @param distBps distance from mark price to liquidation price, in basis points
    /// @param volBps the market's typical hourly move, in basis points
    /// @param margin the position's current margin on Hyperliquid, in USDC
    function charge(uint256 id, uint256 distBps, uint256 volBps, uint256 margin) external onlyKeeper nonReentrant {
        Cover storage c = covers[id];
        if (c.status != Status.Open) revert NotOpen();
        if (block.timestamp < c.start) revert NotStarted();
        if (block.timestamp < c.nextChargeAt) revert TooSoon();
        if (volBps < MIN_VOL_BPS) revert VolTooLow();

        _resize(id, c, _coverAmount(margin, c.coverBps));
        if (c.amount == 0) {
            _close(id, CloseReason.PositionClosed);
            return;
        }

        uint256 premium = PremiumMath.hourlyPremium(c.amount, distBps, volBps);
        c.nextChargeAt = uint64(block.timestamp + HOUR);

        if (premium > c.maxPremium) {
            c.overCap = true;
            emit OverCap(id, premium, c.maxPremium);
            return;
        }
        if (premium > c.balance) {
            _close(id, CloseReason.OutOfBalance);
            return;
        }

        c.balance -= uint128(premium);
        c.overCap = false;
        c.coveredFrom = uint64(block.timestamp);
        c.coveredUntil = uint64(block.timestamp + HOUR);
        _splitPremium(premium);
        emit Charged(id, premium, c.amount, c.coveredUntil);
    }

    /// @notice The covered position was closed on Hyperliquid without a liquidation.
    function closePosition(uint256 id) external onlyKeeper nonReentrant {
        if (covers[id].status != Status.Open) revert NotOpen();
        _close(id, CloseReason.PositionClosed);
    }

    /// @notice Pay covers whose positions Hyperliquid liquidated during a paid hour.
    function reportLiquidations(Liquidation[] calldata ls) external onlyKeeper nonReentrant {
        address[] memory to = new address[](ls.length);
        uint256[] memory owed = new uint256[](ls.length);

        for (uint256 i; i < ls.length; ++i) {
            Liquidation calldata l = ls[i];
            Cover storage c = covers[l.id];
            if (c.status != Status.Open) revert NotOpen();
            if (refUsed[l.ref]) revert RefUsed();
            if (l.fractionBps == 0 || l.fractionBps > MAX_BPS) revert BadFraction();
            if (l.time > block.timestamp) revert FutureTime();
            if (c.coveredUntil == 0 || l.time < c.coveredFrom || l.time > c.coveredUntil) revert NotCovered();
            refUsed[l.ref] = true;

            uint256 amt = (uint256(c.amount) * l.fractionBps) / MAX_BPS;
            to[i] = c.owner;
            owed[i] = amt;
            emit LiquidationPaid(l.id, l.ref, l.fractionBps, amt);

            if (amt >= c.amount) {
                pool.unlock(c.amount);
                c.amount = 0;
                c.status = Status.PaidOut;
                delete openCoverOf[_key(c.owner, c.asset, c.isLong)];
                uint256 refund = c.balance;
                c.balance = 0;
                if (refund > 0) usdc.safeTransfer(c.owner, refund);
            } else {
                pool.unlock(amt);
                c.amount -= uint128(amt);
            }
        }
        pool.payClaims(to, owed);
    }

    // ---------------------------------------------------------------- admin

    function setKeeper(address keeper_) external onlyOwner {
        _setKeeper(keeper_);
    }

    function setPayees(address buyback_, address ops_) external onlyOwner {
        _setPayees(buyback_, ops_);
    }

    /// @notice Pausing stops new cover only. Charging, payouts, cancels and withdrawals keep working.
    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    // ---------------------------------------------------------------- views

    function isCovered(uint256 id, uint256 time) external view returns (bool) {
        Cover storage c = covers[id];
        return c.status == Status.Open && c.coveredUntil != 0 && time >= c.coveredFrom && time <= c.coveredUntil;
    }

    function quote(uint256 amount, uint256 distBps, uint256 volBps) external pure returns (uint256) {
        return PremiumMath.hourlyPremium(amount, distBps, volBps);
    }

    // ---------------------------------------------------------------- internal

    function _key(address owner_, uint32 asset, bool isLong) internal pure returns (bytes32) {
        return keccak256(abi.encode(owner_, asset, isLong));
    }

    function _coverAmount(uint256 margin, uint16 coverBps) internal pure returns (uint256) {
        uint256 a = (margin * coverBps) / MAX_BPS;
        return a > MAX_COVER ? MAX_COVER : a;
    }

    function _openOwned(uint256 id) internal view returns (Cover storage c) {
        c = covers[id];
        if (c.owner != msg.sender) revert NotOwner();
        if (c.status != Status.Open) revert NotOpen();
    }

    /// @dev Follow the real margin. Growth is limited by the pool's free capacity.
    function _resize(uint256 id, Cover storage c, uint256 target) internal {
        uint256 cur = c.amount;
        if (target > cur) {
            uint256 extra = target - cur;
            uint256 room = pool.capacity();
            if (extra > room) extra = room;
            if (extra == 0) return;
            pool.lock(extra);
            c.amount = uint128(cur + extra);
        } else if (target < cur) {
            pool.unlock(cur - target);
            c.amount = uint128(target);
        } else {
            return;
        }
        emit AmountUpdated(id, c.amount);
    }

    function _close(uint256 id, CloseReason reason) internal {
        Cover storage c = covers[id];
        c.status = Status.Closed;
        if (c.amount > 0) {
            pool.unlock(c.amount);
            c.amount = 0;
        }
        delete openCoverOf[_key(c.owner, c.asset, c.isLong)];
        uint256 refund = c.balance;
        c.balance = 0;
        if (refund > 0) usdc.safeTransfer(c.owner, refund);
        emit Closed(id, reason, refund);
    }

    function _splitPremium(uint256 premium) internal {
        uint256 toPool = (premium * POOL_SHARE_BPS) / MAX_BPS;
        uint256 toBuyback = (premium * BUYBACK_SHARE_BPS) / MAX_BPS;
        uint256 toOps = premium - toPool - toBuyback;
        usdc.safeTransfer(address(pool), toPool);
        if (toBuyback > 0) usdc.safeTransfer(buyback, toBuyback);
        if (toOps > 0) usdc.safeTransfer(ops, toOps);
    }

    function _setKeeper(address keeper_) internal {
        if (keeper_ == address(0)) revert ZeroAddress();
        keeper = keeper_;
        emit KeeperSet(keeper_);
    }

    function _setPayees(address buyback_, address ops_) internal {
        if (buyback_ == address(0) || ops_ == address(0)) revert ZeroAddress();
        buyback = buyback_;
        ops = ops_;
        emit PayeesSet(buyback_, ops_);
    }
}
