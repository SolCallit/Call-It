// Devnet dry run of a one-sided Meteora DAMM v2 launch for $CALL.
// Test token only, throwaway devnet keypair, no real funds. Prints every step and its SOL cost.
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, sendAndConfirmTransaction } from '@solana/web3.js';
import { createMint, getOrCreateAssociatedTokenAccount, mintTo, NATIVE_MINT, TOKEN_PROGRAM_ID, getAccount } from '@solana/spl-token';
import BN from 'bn.js';
import {
  CpAmm, getSqrtPriceFromPrice, getBaseFeeParams, getDynamicFeeParams,
  MAX_SQRT_PRICE, BaseFeeMode, CollectFeeMode, ActivationType, derivePoolAuthority,
} from '@meteora-ag/cp-amm-sdk';

const RPC = process.env.RPC || 'https://api.devnet.solana.com';
const SUPPLY = 1_000_000_000;      // 1B $CALL
const DECIMALS = 6;
const POOL_SHARE = 0.5;            // 50% into the pool, 50% kept for the airdrop
const START_PRICE_SOL = '0.00000015'; // ~ $10K starting market cap at ~$68 SOL
const conn = new Connection(RPC, 'confirmed');
const sol = (l) => (l / LAMPORTS_PER_SOL).toFixed(6);
const ex = (s) => `https://solscan.io/tx/${s}?cluster=devnet`;
const exa = (a) => `https://solscan.io/account/${a}?cluster=devnet`;

async function funded(kp) {
  for (let i = 0; i < 6; i++) {
    try {
      const sig = await conn.requestAirdrop(kp.publicKey, 2 * LAMPORTS_PER_SOL);
      await conn.confirmTransaction(sig, 'confirmed');
      return true;
    } catch (e) {
      console.log(`  airdrop attempt ${i + 1} failed: ${String(e.message || e).slice(0, 120)}`);
      await new Promise((r) => setTimeout(r, 5000 * (i + 1)));
    }
  }
  return false;
}

// The test wallet lives in GitHub's build cache (wallet/devnet.json), never in the repo or logs.
import fs from 'node:fs';
const KEYF = 'wallet/devnet.json';
let payer;
if (fs.existsSync(KEYF)) payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(KEYF, 'utf8'))));
else { payer = Keypair.generate(); fs.mkdirSync('wallet', { recursive: true }); fs.writeFileSync(KEYF, JSON.stringify([...payer.secretKey])); console.log('New test wallet created and cached.'); }
console.log('Test wallet (devnet):', payer.publicKey.toBase58());
if ((await conn.getBalance(payer.publicKey)) < 0.5 * LAMPORTS_PER_SOL) {
  console.log(`\nNEEDS_SOL: fund ${payer.publicKey.toBase58()} with ~1 devnet SOL at https://faucet.solana.com (choose Devnet), then re-run.`);
  process.exit(0);
}
const b0 = await conn.getBalance(payer.publicKey);
console.log('Start balance:', sol(b0), 'SOL\n');

// 1. Create the test token and mint the full supply to the team wallet.
const mint = await createMint(conn, payer, payer.publicKey, null, DECIMALS);
const ata = await getOrCreateAssociatedTokenAccount(conn, payer, mint, payer.publicKey);
await mintTo(conn, payer, mint, ata.address, payer, BigInt(SUPPLY) * 10n ** BigInt(DECIMALS));
const b1 = await conn.getBalance(payer.publicKey);
console.log('1. Test $CALL minted:', mint.toBase58(), exa(mint.toBase58()));
console.log('   cost:', sol(b0 - b1), 'SOL\n');

// 2. One-sided DAMM v2 pool: only $CALL goes in, no SOL. Price starts at START_PRICE_SOL.
const cp = new CpAmm(conn);
const poolTokens = new BN(Math.floor(SUPPLY * POOL_SHARE)).mul(new BN(10).pow(new BN(DECIMALS)));
const initSqrtPrice = getSqrtPriceFromPrice(START_PRICE_SOL, DECIMALS, 9);
const liquidityDelta = cp.preparePoolCreationSingleSide({
  tokenAAmount: poolTokens, minSqrtPrice: initSqrtPrice, maxSqrtPrice: MAX_SQRT_PRICE, initSqrtPrice,
  collectFeeMode: CollectFeeMode.OnlyB,
});
const baseFee = getBaseFeeParams({
  baseFeeMode: BaseFeeMode.FeeTimeSchedulerLinear,
  feeTimeSchedulerParam: { startingFeeBps: 100, endingFeeBps: 100, numberOfPeriod: 0, totalDuration: 0 },
});
const positionNft = Keypair.generate();
const { tx, pool, position } = await cp.createCustomPool({
  payer: payer.publicKey, creator: payer.publicKey, positionNft: positionNft.publicKey,
  tokenAMint: mint, tokenBMint: NATIVE_MINT, tokenAAmount: poolTokens, tokenBAmount: new BN(0),
  sqrtMinPrice: initSqrtPrice, sqrtMaxPrice: MAX_SQRT_PRICE, liquidityDelta, initSqrtPrice,
  poolFees: { baseFee, compoundingFeeBps: 0, padding: 0, dynamicFee: getDynamicFeeParams(100) },
  hasAlphaVault: false, activationType: ActivationType.Timestamp, collectFeeMode: CollectFeeMode.OnlyB,
  activationPoint: null, tokenAProgram: TOKEN_PROGRAM_ID, tokenBProgram: TOKEN_PROGRAM_ID, isLockLiquidity: false,
});
const sigPool = await sendAndConfirmTransaction(conn, tx, [payer, positionNft], { commitment: 'confirmed' });
const b2 = await conn.getBalance(payer.publicKey);
console.log('2. One-sided pool created:', pool.toBase58(), exa(pool.toBase58()));
console.log('   tx:', ex(sigPool));
console.log('   SOL put in the pool: 0');
console.log('   cost (rent + fees):', sol(b1 - b2), 'SOL\n');

// 3. Check: the team still holds the airdrop half.
const left = await getAccount(conn, ata.address);
console.log('3. Team wallet still holds:', (Number(left.amount) / 10 ** DECIMALS).toLocaleString(), '$CALL (airdrop supply)\n');

// 4. Someone buys with 0.1 SOL, then sells half of what they got. Proves trading works.
const buyer = Keypair.generate();
await (async () => {
  const t = new (await import('@solana/web3.js')).Transaction().add(
    (await import('@solana/web3.js')).SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: buyer.publicKey, lamports: 0.2 * LAMPORTS_PER_SOL }));
  await sendAndConfirmTransaction(conn, t, [payer]);
})();
const ps = await cp.fetchPoolState(pool);
const swapBase = {
  pool, tokenAMint: mint, tokenBMint: NATIVE_MINT, tokenAVault: ps.tokenAVault, tokenBVault: ps.tokenBVault,
  tokenAProgram: TOKEN_PROGRAM_ID, tokenBProgram: TOKEN_PROGRAM_ID, referralTokenAccount: null,
};
const buyTx = await cp.swap({ ...swapBase, payer: buyer.publicKey, inputTokenMint: NATIVE_MINT, outputTokenMint: mint,
  amountIn: new BN(0.1 * LAMPORTS_PER_SOL), minimumAmountOut: new BN(0) });
const sigBuy = await sendAndConfirmTransaction(conn, buyTx, [buyer], { commitment: 'confirmed' });
const buyerAta = await getOrCreateAssociatedTokenAccount(conn, payer, mint, buyer.publicKey);
const got = (await getAccount(conn, buyerAta.address)).amount;
console.log('4. Test buy 0.1 SOL →', (Number(got) / 10 ** DECIMALS).toLocaleString(), '$CALL', ex(sigBuy));
const sellTx = await cp.swap({ ...swapBase, payer: buyer.publicKey, inputTokenMint: mint, outputTokenMint: NATIVE_MINT,
  amountIn: new BN((got / 2n).toString()), minimumAmountOut: new BN(0) });
const sigSell = await sendAndConfirmTransaction(conn, sellTx, [buyer], { commitment: 'confirmed' });
console.log('   Test sell of half →', ex(sigSell));

const after = await cp.fetchPoolState(pool);
console.log('\n5. Pool after trades: SOL in pool ≈', sol(Number((await conn.getTokenAccountBalance(after.tokenBVault)).value.amount)), 'SOL');
console.log('\nSUMMARY');
console.log('  Token + mint cost:', sol(b0 - b1), 'SOL');
console.log('  Pool creation cost:', sol(b1 - b2), 'SOL (no SOL liquidity needed)');
console.log('  Airdrop supply kept:', (Number(left.amount) / 10 ** DECIMALS).toLocaleString(), '$CALL');
console.log('  Pool:', exa(pool.toBase58()));
console.log('DRYRUN_OK');
