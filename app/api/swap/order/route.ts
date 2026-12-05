// app/api/swap/order/route.ts
// GET /api/swap/order?inputMint=...&outputMint=...&amount=...&taker=...&slippageBps=...
import { NextRequest, NextResponse } from "next/server";
import { verifyPrivyToken } from "@/lib/auth/privy-server";
import { getOrder } from "@/lib/jupiter";
import { errText } from "@/lib/errors";
import { orderTag } from "@/lib/fees/proof";
import { premiumOfReq } from "@/lib/premium/server";
import { feeBpsFor } from "@/lib/premium/perks";
import { liveFeeBps } from "@/lib/fees/model";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PUBKEY = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const UINT = /^\d+$/;

export async function GET(req: NextRequest) {
  if (!(await verifyPrivyToken(req))) return NextResponse.json({ error: "Sign in to trade" }, { status: 401 });

  const sp = req.nextUrl.searchParams;
  const inputMint = sp.get("inputMint") ?? "";
  const outputMint = sp.get("outputMint") ?? "";
  const amount = sp.get("amount") ?? "";
  const taker = sp.get("taker") ?? "";
  const slippageRaw = sp.get("slippageBps");
  // Optional swap settings, capped so a bad value can never drain SOL into fees.
  const lam = (k: string) => { const n = Number(sp.get(k)); return Number.isInteger(n) && n > 0 && n <= 100_000_000 ? n : undefined; };
  const priorityFeeLamports = lam("priorityFeeLamports");
  const jitoTipLamports = lam("jitoTipLamports");

  if (!PUBKEY.test(inputMint) || !PUBKEY.test(outputMint)) {
    return NextResponse.json({ error: "Invalid mint address" }, { status: 400 });
  }
  if (inputMint === outputMint) {
    return NextResponse.json({ error: "Input and output tokens must differ" }, { status: 400 });
  }
  if (!PUBKEY.test(taker)) {
    return NextResponse.json({ error: "Invalid wallet address" }, { status: 400 });
  }
  if (!UINT.test(amount) || BigInt(amount) <= 0n) {
    return NextResponse.json({ error: "Amount must be a positive integer in base units" }, { status: 400 });
  }

  let slippageBps: number | undefined;
  if (slippageRaw !== null) {
    const n = Number(slippageRaw);
    if (!Number.isInteger(n) || n < 0 || n > 10_000) {
      return NextResponse.json({ error: "slippageBps must be 0–10000" }, { status: 400 });
    }
    slippageBps = n;
  }

  try {
    // Premium pays a lower Callit fee (0.8%, UltraMax 0.6%).
    const live = liveFeeBps(), feeBps = live ? feeBpsFor(await premiumOfReq(req), live) : undefined;
    const order = await getOrder({ inputMint, outputMint, amount, taker, slippageBps, priorityFeeLamports, jitoTipLamports, feeBps });

    // Quote came back but Jupiter couldn't build a tx (insufficient funds/SOL, etc.)
    if (!order.transaction) {
      return NextResponse.json(
        {
          error: errText(order.errorMessage ?? order.error) || "Could not build this swap. Check your balance and try a smaller amount.",
          errorCode: order.errorCode,
          router: order.router,
        },
        { status: 422 }
      );
    }

    // Only send the client what it needs.
    return NextResponse.json({
      requestId: order.requestId,
      transaction: order.transaction,
      inputMint: order.inputMint,
      outputMint: order.outputMint,
      inAmount: order.inAmount,
      outAmount: order.outAmount,
      minOutAmount: order.otherAmountThreshold,
      inUsdValue: order.inUsdValue,
      outUsdValue: order.outUsdValue,
      priceImpact: order.priceImpact,
      slippageBps: order.slippageBps,
      feeBps: order.feeBps,
      router: order.router,
      gasless: order.gasless,
      // Present only when the order carries Callit's fee; execute trades it for a proof.
      feeTag: order.withReferral ? orderTag(order.requestId) : undefined,
    });
  } catch (e) {
    console.error("[swap/order]", e);
    const msg = e instanceof Error && e.message && !/^Jupiter \/order failed/.test(e.message) ? e.message : "Couldn't get a price right now. Try again in a moment.";
    return NextResponse.json({ error: msg }, { status: 502 });
  }
}
