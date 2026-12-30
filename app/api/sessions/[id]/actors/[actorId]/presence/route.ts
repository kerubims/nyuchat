import { prisma } from '@/lib/db';

const STATUSES = ['known', 'nearby', 'present', 'phone', 'offscreen', 'left', 'dormant', 'inactive'];

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string; actorId: string }> }
) {
  const { id, actorId } = await params;
  const body = (await req.json().catch(() => null)) as { status?: string; zone?: string } | null;
  if (!body?.status || !STATUSES.includes(body.status)) {
    return Response.json({ error: 'valid status required' }, { status: 400 });
  }
  const actor = await prisma.$transaction(async (tx) => {
    const existing = await tx.sessionActor.findFirst({ where: { id: actorId, session_id: id } });
    if (!existing) return null;
    const last = await tx.chatMessage.findFirst({
      where: { chat_session_id: id },
      orderBy: [{ seq: 'desc' }, { created_at: 'desc' }],
      select: { seq: true },
    });
    const updated = await tx.sessionActor.update({
      where: { id: actorId },
      data: {
        status: body.status,
        zone: body.zone ?? existing.zone,
        presence_source: 'manual',
        last_seen_seq: last?.seq ?? existing.last_seen_seq,
      },
    });
    await tx.sessionActorEvent.create({
      data: {
        session_id: id,
        actor_id: actorId,
        event_type: `presence:${body.status}`,
        effective_seq: last?.seq ?? 0,
        payload: { from: existing.status, to: body.status },
        source: 'manual',
      },
    });
    return updated;
  });
  if (!actor) return Response.json({ error: 'actor not found' }, { status: 404 });
  return Response.json({ actor });
}
