import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const session = await prisma.chatSession.findUnique({
      where: { id },
      include: { character: true, actors: true },
    });

    if (!session) {
      return NextResponse.json({ error: 'Session not found' }, { status: 404 });
    }

    const messages = await prisma.chatMessage.findMany({
      where: { chat_session_id: id },
      include: { blocks: { orderBy: { ordinal: 'asc' } } },
      orderBy: [{ seq: 'asc' }, { created_at: 'asc' }, { id: 'asc' }],
    });
    const actorNames = new Map(session.actors.map((actor) => [actor.id, actor.display_name]));

    const chapters = [
      {
        id: 'c-0',
        title: 'Prologue & Initial Encounter',
        content: session.character.greeting || 'Story started.',
      },
    ];

    if (messages.length > 5) {
      chapters.push({
        id: 'c-1',
        title: 'Chapter 1: Developing Connection',
        content: messages
          .slice(0, 5)
          .map((m) => {
            if (m.sender === 'user') return `User: ${m.content}`;
            if (!m.blocks.length) return `${session.character.name}: ${m.content}`;
            return m.blocks
              .map((block) => `${block.actor_id ? (actorNames.get(block.actor_id) ?? 'NPC') : (block.raw_label ?? 'Narration')}: ${block.content}`)
              .join('\n\n');
          })
          .join('\n\n'),
      });
    }

    return NextResponse.json({ chapters });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
