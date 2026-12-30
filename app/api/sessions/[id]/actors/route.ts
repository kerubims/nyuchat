import { createNpcActor, ensureSessionActors, type SeedNpcInput } from '@/lib/actors';
import { prisma } from '@/lib/db';
import { findReusableNpc } from '@/lib/npc';

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const session = await prisma.chatSession.findUnique({
    where: { id },
    include: { character: true },
  });
  if (!session) return Response.json({ error: 'session not found' }, { status: 404 });
  const profile = await prisma.userProfile.findFirst({ orderBy: { created_at: 'asc' } });
  const actors = await prisma.$transaction((tx) =>
    ensureSessionActors(tx, { sessionId: id, character: session.character, profile, source: 'backfill' })
  );
  return Response.json({ actors });
}

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const body = (await req.json().catch(() => null)) as SeedNpcInput | null;
  if (!body?.displayName?.trim()) {
    return Response.json({ error: 'displayName required' }, { status: 400 });
  }
  const session = await prisma.chatSession.findUnique({ where: { id }, select: { id: true } });
  if (!session) return Response.json({ error: 'session not found' }, { status: 404 });

  const actor = await prisma.$transaction(async (tx) => {
    const actors = await tx.sessionActor.findMany({ where: { session_id: id } });
    const existing =
      findReusableNpc(actors, body.displayName) ??
      (body.roleLabel ? findReusableNpc(actors, body.roleLabel) : null);
    if (existing) return existing;
    return createNpcActor(tx, id, body, 'manual');
  });
  return Response.json({ actor }, { status: 201 });
}
