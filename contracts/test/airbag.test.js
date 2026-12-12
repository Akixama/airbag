const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time, loadFixture } = require("@nomicfoundation/hardhat-network-helpers");

const U = (n) => ethers.parseUnits(String(n), 6);
const HOUR = 3600;
const HYPE = 159; // any Hyperliquid asset id

// Same model as the website, in floating point, to check the on-chain math.
function jsPremium(covered, distBps, volBps) {
  const z = distBps / volBps;
  const p = Math.min(0.95, 2 / (1 + Math.pow(z / 1.2, 4)));
  return covered * (p * 1.3 + 0.00002);
}

async function deploy() {
  const [owner, keeper, buyback, ops, lp, alice, bob] = await ethers.getSigners();
  const usdc = await (await ethers.getContractFactory("MockUSDC")).deploy();
  const pool = await (await ethers.getContractFactory("AirbagPool")).deploy(usdc, owner);
  const cover = await (await ethers.getContractFactory("AirbagCover")).deploy(
    usdc, pool, owner, keeper, buyback, ops
  );
  await pool.setCover(cover);

  for (const s of [lp, alice, bob]) {
    await usdc.mint(s, U(1_000_000));
    await usdc.connect(s).approve(pool, ethers.MaxUint256);
    await usdc.connect(s).approve(cover, ethers.MaxUint256);
  }
  await pool.connect(lp).deposit(U(100_000), lp);
  return { owner, keeper, buyback, ops, lp, alice, bob, usdc, pool, cover };
}

// alice buys 50% cover on $2,000 margin with $50 of premium balance, cap $5/h
async function bought() {
  const f = await deploy();
  await f.cover.connect(f.alice).buyCover(HYPE, true, 5000, U(2000), U(5), U(50));
  return { ...f, id: 1n };
}

async function chargedOnce() {
  const f = await bought();
  await time.increase(15 * 60);
  await f.cover.connect(f.keeper).charge(f.id, 1500, 96, U(2000)); // 15% away, 0.96%/h
  return f;
}

describe("PremiumMath", () => {
  it("matches the website's model", async () => {
    const { cover } = await deploy();
    for (const [dist, vol] of [[1500, 96], [500, 96], [875, 53], [250, 59], [3000, 18], [100, 100]]) {
      const onchain = Number(await cover.quote(U(1000), dist, vol)) / 1e6;
      const js = jsPremium(1000, dist, vol);
      expect(onchain).to.be.closeTo(js, js * 1e-6 + 1e-6);
    }
  });

  it("caps the hourly chance at 95%", async () => {
    const { cover } = await deploy();
    expect(await cover.quote(U(1000), 0, 100)).to.equal(U(1000) * 95n * 13n / 1000n + U(1000) * 2n / 100000n);
  });
});

describe("Buying cover", () => {
  it("locks the cover amount in the pool and starts after 15 minutes", async () => {
    const { cover, pool, alice, id } = await bought();
    const c = await cover.covers(id);
    expect(c.amount).to.equal(U(1000));
    expect(c.balance).to.equal(U(50));
    expect(await pool.locked()).to.equal(U(1000));
    expect(c.start - BigInt(await time.latest())).to.equal(15n * 60n);
    expect(c.owner).to.equal(alice.address);
  });

  it("allows only 25, 50 or 75%", async () => {
    const { cover, alice } = await deploy();
    await expect(cover.connect(alice).buyCover(HYPE, true, 6000, U(2000), U(5), 0)).to.be.revertedWithCustomError(cover, "BadCoverBps");
  });

  it("caps cover at $25,000 per position", async () => {
    const { cover, alice } = await deploy();
    await cover.connect(alice).buyCover(HYPE, true, 7500, U(1_000_000), U(500), 0);
    expect((await cover.covers(1)).amount).to.equal(U(25_000));
  });

  it("allows one open cover per position and side", async () => {
    const { cover, alice } = await bought();
    await expect(cover.connect(alice).buyCover(HYPE, true, 2500, U(100), U(5), 0)).to.be.revertedWithCustomError(cover, "AlreadyCovered");
    await cover.connect(alice).buyCover(HYPE, false, 2500, U(100), U(5), 0); // the short side is a different position
  });

  it("refuses cover beyond 40% of the pool", async () => {
    const { cover, alice, bob } = await deploy();
    await cover.connect(alice).buyCover(HYPE, true, 7500, U(33_000), U(500), 0); // 24,750
    await expect(cover.connect(bob).buyCover(HYPE, true, 7500, U(33_000), U(500), 0)).to.be.revertedWithCustomError(await ethers.getContractAt("AirbagPool", await cover.pool()), "OverCapacity");
    await cover.connect(bob).buyCover(HYPE, true, 7500, U(20_000), U(500), 0); // 15,000 fits, 39,750 total
  });

  it("stops new cover while paused, but cancels still work", async () => {
    const { cover, owner, alice, id } = await bought();
    await cover.connect(owner).pause();
    await expect(cover.connect(alice).buyCover(HYPE, false, 5000, U(100), U(5), 0)).to.be.revertedWithCustomError(cover, "EnforcedPause");
    await cover.connect(alice).cancel(id);
  });
});

describe("Hourly charges", () => {
  it("can't charge before the 15 minute wait", async () => {
    const { cover, keeper, id } = await bought();
    await expect(cover.connect(keeper).charge(id, 1500, 96, U(2000))).to.be.revertedWithCustomError(cover, "NotStarted");
  });

  it("charges the model price and splits it 80/10/10", async () => {
    const { cover, pool, usdc, buyback, ops, id } = await chargedOnce();
    const premium = await cover.quote(U(1000), 1500, 96);
    const c = await cover.covers(id);
    expect(c.balance).to.equal(U(50) - premium);
    expect(c.coveredUntil - c.coveredFrom).to.equal(BigInt(HOUR));
    expect(await usdc.balanceOf(pool)).to.equal(U(100_000) + premium * 8000n / 10000n);
    expect(await usdc.balanceOf(buyback)).to.equal(premium * 1000n / 10000n);
    expect(await usdc.balanceOf(ops)).to.equal(premium - premium * 8000n / 10000n - premium * 1000n / 10000n);
  });

  it("charges at most once an hour", async () => {
    const { cover, keeper, id } = await chargedOnce();
    await expect(cover.connect(keeper).charge(id, 1500, 96, U(2000))).to.be.revertedWithCustomError(cover, "TooSoon");
    await time.increase(HOUR);
    await cover.connect(keeper).charge(id, 1500, 96, U(2000));
  });

  it("skips the hour without charging when the price is above the trader's cap", async () => {
    const { cover, keeper, id } = await bought();
    await time.increase(15 * 60);
    await expect(cover.connect(keeper).charge(id, 200, 96, U(2000))).to.emit(cover, "OverCap"); // 2% away: expensive
    const c = await cover.covers(id);
    expect(c.balance).to.equal(U(50));
    expect(c.overCap).to.equal(true);
    expect(await cover.isCovered(id, await time.latest())).to.equal(false);
  });

  it("closes and refunds when the balance can't pay the hour", async () => {
    const { cover, keeper, alice, usdc, pool } = await deploy();
    await cover.connect(alice).buyCover(HYPE, true, 5000, U(2000), U(100), U(1)); // $1 balance
    await time.increase(15 * 60);
    const before = await usdc.balanceOf(alice);
    await expect(cover.connect(keeper).charge(1, 300, 96, U(2000))).to.emit(cover, "Closed");
    expect(await usdc.balanceOf(alice)).to.equal(before + U(1));
    expect(await pool.locked()).to.equal(0);
  });

  it("follows the real margin from Hyperliquid", async () => {
    const { cover, keeper, pool, id } = await bought();
    await time.increase(15 * 60);
    await cover.connect(keeper).charge(id, 1500, 96, U(1200));
    expect((await cover.covers(id)).amount).to.equal(U(600));
    expect(await pool.locked()).to.equal(U(600));
  });

  it("rejects a near-zero volatility input", async () => {
    const { cover, keeper, id } = await bought();
    await time.increase(15 * 60);
    await expect(cover.connect(keeper).charge(id, 1500, 2, U(2000))).to.be.revertedWithCustomError(cover, "VolTooLow");
  });

  it("only the keeper can charge", async () => {
    const { cover, alice, id } = await bought();
    await time.increase(15 * 60);
    await expect(cover.connect(alice).charge(id, 1500, 96, U(2000))).to.be.revertedWithCustomError(cover, "NotKeeper");
  });
});

describe("Liquidations", () => {
  const ref = (s) => ethers.id(s);

  it("pays the full cover and refunds the balance on a full liquidation", async () => {
    const { cover, keeper, alice, usdc, pool, id } = await chargedOnce();
    const c = await cover.covers(id);
    const before = await usdc.balanceOf(alice);
    await time.increase(20 * 60);
    await cover.connect(keeper).reportLiquidations([{ id, fractionBps: 10000, time: c.coveredFrom + 600n, ref: ref("hl-liq-1") }]);
    expect(await usdc.balanceOf(alice)).to.equal(before + U(1000) + c.balance);
    const after = await cover.covers(id);
    expect(after.status).to.equal(3); // PaidOut
    expect(await pool.locked()).to.equal(0);
  });

  it("pays the same share on a partial liquidation and keeps the rest covered", async () => {
    const { cover, keeper, alice, usdc, pool, id } = await chargedOnce();
    const c = await cover.covers(id);
    const before = await usdc.balanceOf(alice);
    await time.increase(5 * 60);
    await cover.connect(keeper).reportLiquidations([{ id, fractionBps: 4000, time: c.coveredFrom + 60n, ref: ref("hl-liq-2") }]);
    expect(await usdc.balanceOf(alice)).to.equal(before + U(400));
    expect((await cover.covers(id)).amount).to.equal(U(600));
    expect(await pool.locked()).to.equal(U(600));
  });

  it("uses each Hyperliquid reference once", async () => {
    const { cover, keeper, id } = await chargedOnce();
    const c = await cover.covers(id);
    await time.increase(5 * 60);
    await cover.connect(keeper).reportLiquidations([{ id, fractionBps: 1000, time: c.coveredFrom + 60n, ref: ref("same") }]);
    await expect(cover.connect(keeper).reportLiquidations([{ id, fractionBps: 1000, time: c.coveredFrom + 70n, ref: ref("same") }])).to.be.revertedWithCustomError(cover, "RefUsed");
  });

  it("doesn't pay for a liquidation during the wait or outside a paid hour", async () => {
    const { cover, keeper, id } = await bought();
    const c = await cover.covers(id);
    await time.increase(15 * 60);
    await expect(cover.connect(keeper).reportLiquidations([{ id, fractionBps: 10000, time: c.start - 60n, ref: ref("early") }])).to.be.revertedWithCustomError(cover, "NotCovered");
    await cover.connect(keeper).charge(id, 1500, 96, U(2000));
    await time.increase(2 * HOUR);
    const late = BigInt(await time.latest());
    await expect(cover.connect(keeper).reportLiquidations([{ id, fractionBps: 10000, time: late, ref: ref("late") }])).to.be.revertedWithCustomError(cover, "NotCovered");
  });

  it("doesn't accept a liquidation time in the future", async () => {
    const { cover, keeper, id } = await chargedOnce();
    const c = await cover.covers(id);
    await expect(cover.connect(keeper).reportLiquidations([{ id, fractionBps: 10000, time: c.coveredUntil, ref: ref("future") }])).to.be.revertedWithCustomError(cover, "FutureTime");
  });
});

describe("Cancelling", () => {
  it("refunds the unspent balance and frees the pool", async () => {
    const { cover, alice, usdc, pool, id } = await chargedOnce();
    const c = await cover.covers(id);
    const before = await usdc.balanceOf(alice);
    await cover.connect(alice).cancel(id);
    expect(await usdc.balanceOf(alice)).to.equal(before + c.balance);
    expect(await pool.locked()).to.equal(0);
  });

  it("only the owner can cancel, top up or withdraw", async () => {
    const { cover, bob, id } = await bought();
    await expect(cover.connect(bob).cancel(id)).to.be.revertedWithCustomError(cover, "NotOwner");
    await expect(cover.connect(bob).topUp(id, U(1))).to.be.revertedWithCustomError(cover, "NotOwner");
    await expect(cover.connect(bob).withdrawBalance(id, U(1))).to.be.revertedWithCustomError(cover, "NotOwner");
  });
});

describe("Pool", () => {
  it("raises the share price with premiums", async () => {
    const { pool, lp } = await chargedOnce();
    const shares = await pool.balanceOf(lp);
    expect(await pool.convertToAssets(shares)).to.be.gt(U(100_000) - 1n);
  });

  it("needs a request and a 24 hour wait to withdraw", async () => {
    const { pool, lp } = await deploy();
    const shares = await pool.balanceOf(lp);
    await expect(pool.connect(lp).redeem(shares / 2n, lp, lp)).to.be.revertedWithCustomError(pool, "ERC4626ExceededMaxRedeem");
    await pool.connect(lp).requestRedeem(shares / 2n);
    await expect(pool.connect(lp).redeem(shares / 2n, lp, lp)).to.be.revertedWithCustomError(pool, "ERC4626ExceededMaxRedeem");
    await time.increase(24 * HOUR);
    await pool.connect(lp).redeem(shares / 2n, lp, lp);
    expect(await pool.balanceOf(lp)).to.equal(shares - shares / 2n);
  });

  it("closes the withdrawal window after 48 hours", async () => {
    const { pool, lp } = await deploy();
    const shares = await pool.balanceOf(lp);
    await pool.connect(lp).requestRedeem(shares);
    await time.increase(73 * HOUR);
    expect(await pool.maxRedeem(lp)).to.equal(0);
  });

  it("keeps enough in the pool to back open covers", async () => {
    const { pool, cover, lp, alice } = await deploy();
    await cover.connect(alice).buyCover(HYPE, true, 7500, U(33_000), U(500), 0); // 24,750 locked
    const shares = await pool.balanceOf(lp);
    await pool.connect(lp).requestRedeem(shares);
    await time.increase(24 * HOUR);
    const max = await pool.maxWithdraw(lp);
    expect(max).to.be.closeTo(U(100_000) - U(24_750) * 10000n / 4000n, U(1));
    await expect(pool.connect(lp).redeem(shares, lp, lp)).to.be.revertedWithCustomError(pool, "ERC4626ExceededMaxRedeem");
  });

  it("pays claims pro rata when the pool holds less than it owes", async () => {
    const [owner, fakeCover, a, b] = await ethers.getSigners();
    const usdc = await (await ethers.getContractFactory("MockUSDC")).deploy();
    const pool = await (await ethers.getContractFactory("AirbagPool")).deploy(usdc, owner);
    await pool.setCover(fakeCover);
    await usdc.mint(owner, U(100));
    await usdc.approve(pool, U(100));
    await pool.deposit(U(100), owner);
    await pool.connect(fakeCover).payClaims([a, b], [U(150), U(50)]);
    expect(await usdc.balanceOf(a)).to.equal(U(75));
    expect(await usdc.balanceOf(b)).to.equal(U(25));
  });

  it("only the cover contract can lock or pay", async () => {
    const { pool, alice } = await deploy();
    await expect(pool.connect(alice).lock(1)).to.be.revertedWithCustomError(pool, "NotCover");
    await expect(pool.connect(alice).payClaims([alice], [1])).to.be.revertedWithCustomError(pool, "NotCover");
  });
});
