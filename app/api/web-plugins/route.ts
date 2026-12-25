import { NextResponse } from "next/server";
import { getRpcSession } from "@/lib/rpc-manager";
import {
  isWebCardToolName,
  readWebCardModule,
  recalledWebCards,
  type WebCard,
  type WebCardModuleRef,
} from "@/lib/web-plugins";

export const dynamic = "force-dynamic";

function sessionCards(sessionId: string | null, cwd: string | null): Map<string, WebCard> {
  const live = sessionId ? getRpcSession(sessionId) : undefined;
  if (live?.isAlive()) return live.getWebCards();
  return cwd ? recalledWebCards(cwd) : new Map();
}

function moduleResponse(card: WebCardModuleRef): Response {
  const loaded = readWebCardModule(card);
  if (!loaded.ok) return NextResponse.json({ error: loaded.error }, { status: loaded.status });
  return new Response(loaded.code, {
    headers: {
      "Content-Type": "text/javascript; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox; default-src 'none'",
      "X-Card-Version": loaded.version,
    },
  });
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const requestId = url.searchParams.get("request");
  if (requestId !== null) {
    const sessionId = url.searchParams.get("session");
    const live = sessionId ? getRpcSession(sessionId) : undefined;
    const card = live?.isAlive() ? live.getCustomUiCardModule(requestId) : null;
    if (!card) return NextResponse.json({ error: "No card for this request" }, { status: 404 });
    return moduleResponse(card);
  }

  const cards = sessionCards(url.searchParams.get("session"), url.searchParams.get("cwd"));
  const tool = url.searchParams.get("tool");
  if (tool === null) {
    return NextResponse.json(
      { cards: Array.from(cards.keys()).sort() },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  const card = isWebCardToolName(tool) ? cards.get(tool) : undefined;
  if (!card) return NextResponse.json({ error: "No card for this tool" }, { status: 404 });
  return moduleResponse(card);
}
