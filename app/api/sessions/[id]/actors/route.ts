import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { createNpcActor, ensureSessionActors, getSessionRoster, type SeedNpcInput } from '@/lib/actors';

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await prisma.chatSession.findUnique({ where: { id }, select: { id: true } });
  if (!session) return NextResponse.json({ error: 'session not found' }, { status: 404 });

  const existing = await getSessionRoster(id);
  const actors = existing.length > 0 ? existing : await ensureSessionActors(id);
  return NextResponse.json({ actors });
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await prisma.chatSession.findUnique({
    where: { id },
    select: { id: true, scene_last_seq: true },
  });
  if (!session) return NextResponse.json({ error: 'session not found' }, { status: 404 });

  const body = (await req.json().catch(() => null)) as SeedNpcInput | null;
  if (!body?.displayName?.trim()) {
    return NextResponse.json({ error: 'displayName is required' }, { status: 400 });
  }

  await ensureSessionActors(id);
  const { actor, reused } = await createNpcActor(
    id,
    {
      ...body,
      presenceSource: body.presenceSource ?? 'manual',
    },
    prisma,
    session.scene_last_seq
  );

  return NextResponse.json({ actor, reused }, { status: reused ? 200 : 201 });
}
