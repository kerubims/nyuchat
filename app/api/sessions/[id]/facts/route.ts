import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getChatProvider, getMultiActorMode, getUtilityProvider } from '@/lib/provider';

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const session = await prisma.chatSession.findUnique({
      where: { id },
      include: { actors: { orderBy: [{ sort_order: 'asc' }, { created_at: 'asc' }] } },
    });

    if (!session) {
      return NextResponse.json({ error: 'Session not found' }, { status: 404 });
    }

    const facts = await prisma.userFact.findMany({
      where: { character_id: session.character_id, session_id: id },
      orderBy: { created_at: 'desc' },
      take: 20,
    });

    const generation = await prisma.generationRun.findFirst({
      where: { session_id: id },
      orderBy: { created_at: 'desc' },
    });
    const chatProvider = getChatProvider();
    const utilityProvider = getUtilityProvider();
    return NextResponse.json({
      global_summary: session.global_summary,
      summary_json: session.summary_json,
      summary_upto_seq: session.summary_upto_seq,
      current_state: session.current_state,
      scene_state: session.scene_state,
      scene_version: session.scene_version,
      actors: session.actors,
      facts,
      generation,
      provider: {
        mode: getMultiActorMode(),
        chat: { host: chatProvider.host, model: chatProvider.modelId },
        utility: { host: utilityProvider.host, model: utilityProvider.modelId },
      },
    });
  } catch (error) {
    console.error('Error fetching session facts:', error);
    return NextResponse.json({ error: 'Failed to fetch session facts' }, { status: 500 });
  }
}
