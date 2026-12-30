import { prisma } from '@/lib/db';

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string; actorId: string }> }
) {
  const { id, actorId } = await params;
  const body = (await req.json().catch(() => null)) as { targetActorId?: string } | null;
  if (!body?.targetActorId || body.targetActorId === actorId) {
    return Response.json({ error: 'targetActorId required' }, { status: 400 });
  }
  const result = await prisma.$transaction(async (tx) => {
    const source = await tx.sessionActor.findFirst({ where: { id: actorId, session_id: id, kind: 'npc' } });
    const target = await tx.sessionActor.findFirst({
      where: { id: body.targetActorId, session_id: id, kind: { in: ['npc', 'primary'] } },
    });
    if (!source || !target) return null;
    await tx.messageBlock.updateMany({ where: { actor_id: source.id }, data: { actor_id: target.id } });
    await tx.sessionActorEvent.updateMany({ where: { actor_id: source.id }, data: { actor_id: target.id } });
    await tx.userFact.updateMany({ where: { subject_actor_id: source.id }, data: { subject_actor_id: target.id } });
    await tx.userFact.updateMany({ where: { object_actor_id: source.id }, data: { object_actor_id: target.id } });
    const aliases = new Set<string>([
      ...(Array.isArray(target.aliases) ? target.aliases.filter((x): x is string => typeof x === 'string') : []),
      source.display_name,
      ...(Array.isArray(source.aliases) ? source.aliases.filter((x): x is string => typeof x === 'string') : []),
    ]);
    const updatedTarget = await tx.sessionActor.update({
      where: { id: target.id },
      data: {
        aliases: [...aliases],
        speech_count: { increment: source.speech_count },
        mention_count: { increment: source.mention_count },
        status: source.status === 'present' ? 'present' : target.status,
      },
    });
    await tx.sessionActor.update({
      where: { id: source.id },
      data: { status: 'inactive', presence_source: 'merged' },
    });
    await tx.sessionActorEvent.create({
      data: {
        session_id: id,
        actor_id: target.id,
        event_type: 'npc:merged',
        effective_seq: source.last_seen_seq ?? 0,
        payload: { sourceActorId: source.id, sourceName: source.display_name },
        source: 'manual',
      },
    });
    return updatedTarget;
  });
  if (!result) return Response.json({ error: 'actor not found' }, { status: 404 });
  return Response.json({ actor: result });
}
