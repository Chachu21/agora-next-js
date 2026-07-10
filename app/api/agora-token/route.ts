/**
 * app/api/agora-token/route.ts
 *
 * Server-side token generation endpoint.
 *
 * GET /api/agora-token?channel=<channelName>
 *
 * When AGORA_APP_CERTIFICATE is not set (local dev), Agora allows a null
 * token — we return null explicitly so the client calls join(appId, ch, null, uid).
 * NEVER return a fake placeholder string — it will be rejected by Agora servers.
 */

import { NextRequest, NextResponse } from "next/server";
import { RtcTokenBuilder, RtcRole } from "agora-token";

const APP_ID   = process.env.NEXT_PUBLIC_AGORA_APP_ID ?? "";
const APP_CERT = process.env.AGORA_APP_CERTIFICATE ?? "";

export async function GET(req: NextRequest): Promise<NextResponse> {
  const channel = req.nextUrl.searchParams.get("channel");

  if (!channel) {
    return NextResponse.json(
      { error: "Missing required query param: channel" },
      { status: 400 }
    );
  }

  // Assign a deterministic-ish UID per session.
  const uid = Math.floor(Math.random() * 100_000);

  if (!APP_CERT) {
    // No certificate configured → development mode.
    // Agora accepts token=null when the project has no certificate enabled.
    console.info(
      `[agora-token] No AGORA_APP_CERTIFICATE set — returning null token (dev mode). channel=${channel}`
    );
    return NextResponse.json({ token: null, uid, channel });
  }

  // Production: build a signed 1-hour token.
  const privilegeExpiredTs =
    Math.floor(Date.now() / 1000) + 3600;

  const token = RtcTokenBuilder.buildTokenWithUid(
    APP_ID,
    APP_CERT,
    channel,
    uid,
    RtcRole.PUBLISHER,
    privilegeExpiredTs,
    privilegeExpiredTs
  );

  return NextResponse.json({ token, uid, channel });
}
