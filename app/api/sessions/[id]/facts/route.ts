import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getSessionRoster } from '@/lib/actors';

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const url = new URL(req.url);
    const includeSuperseded = url.searchParams.get('includeSuperseded') === '1';

    const session = await prisma.chatSession.findUnique({ where: { id } });
    if (!session) {
      return NextResponse.json({ error: 'Session not found' }, { status: 404 });
    }

    const [actors, facts, latestRun] = await Promise.all([
      getSessionRoster(id),
      prisma.userFact.findMany({
        where: {
          session_id: id,
          ...(includeSuperseded ? {} : { status: 'active' }),
        },
        orderBy: { created_at: 'desc' },
        take: 40,
      }),
      prisma.generationRun.findFirst({
        where: { session_id: id },
        orderBy: { created_at: 'desc' },
      }),
    ]);

    return NextResponse.json({
      global_summary: session.global_summary,
      summary_json: session.summary_json,
      summary_upto_seq: session.summary_upto_seq,
      current_state: session.current_state,
      scene_state: session.scene_state,
      scene_version: session.scene_version,
      actors,
      facts,
      latest_run: latestRun,
    });
  } catch (error) {
    console.error('Error fetching session facts:', error);
    return NextResponse.json({ error: 'Failed to fetch session facts' }, { status: 500 });
  }
}
