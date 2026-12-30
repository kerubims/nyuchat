import { NextResponse } from 'next/server';
import { mergeSessionActors } from '@/lib/actors';

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string; actorId: string }> }
) {
  const { id, actorId } = await params;
  const body = (await req.json().catch(() => null)) as { targetActorId?: string } | null;
  if (!body?.targetActorId) {
    return NextResponse.json({ error: 'targetActorId is required' }, { status: 400 });
  }

  try {
    const result = await mergeSessionActors({
      sessionId: id,
      sourceActorId: actorId,
      targetActorId: body.targetActorId,
    });
    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'merge failed' },
      { status: 400 }
    );
  }
}
