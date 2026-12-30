import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { updateActorPresence } from '@/lib/actors';
import type { ActorStatus } from '@/lib/chat/types';

const ALLOWED_STATUSES = new Set<ActorStatus>([
  'known',
  'nearby',
  'present',
  'phone',
  'offscreen',
  'left',
  'dormant',
  'inactive',
]);

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string; actorId: string }> }
) {
  const { id, actorId } = await params;
  const body = (await req.json().catch(() => null)) as { status?: string; zone?: string | null } | null;
  if (!body?.status || !ALLOWED_STATUSES.has(body.status as ActorStatus)) {
    return NextResponse.json({ error: 'valid status required' }, { status: 400 });
  }

  const session = await prisma.chatSession.findUnique({
    where: { id },
    select: { id: true, scene_last_seq: true },
  });
  if (!session) return NextResponse.json({ error: 'session not found' }, { status: 404 });

  try {
    const { actor, scene } = await updateActorPresence({
      sessionId: id,
      actorId,
      status: body.status as ActorStatus,
      zone: body.zone,
      effectiveSeq: session.scene_last_seq,
      source: 'manual',
    });
    return NextResponse.json({ actor, scene });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'failed to update presence' },
      { status: 400 }
    );
  }
}
