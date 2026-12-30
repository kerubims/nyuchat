import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getSessionRoster } from '@/lib/actors';
import { buildChaptersFromMessages } from '@/lib/chat/historyHelpers';

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const session = await prisma.chatSession.findUnique({
      where: { id },
      include: { character: true },
    });

    if (!session) {
      return NextResponse.json({ error: 'Session not found' }, { status: 404 });
    }

    const [roster, messages] = await Promise.all([
      getSessionRoster(id),
      prisma.chatMessage.findMany({
        where: { chat_session_id: id },
        orderBy: [{ seq: 'asc' }, { created_at: 'asc' }, { id: 'asc' }],
        include: { blocks: { orderBy: { ordinal: 'asc' } } },
      }),
    ]);

    const chapters = buildChaptersFromMessages({
      primaryName: session.character.name,
      greeting: session.character.greeting,
      roster,
      messages,
    });

    return NextResponse.json({ chapters });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
