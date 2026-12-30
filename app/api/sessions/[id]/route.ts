import { prisma } from '@/lib/db';
import { ensureSessionActors, toRosterActor } from '@/lib/actors';
import { parseSceneStateJson } from '@/lib/sceneState';
import { getInitials } from '@/lib/chat/types';

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await prisma.chatSession.findUnique({
    where: { id },
    include: { character: true },
  });
  if (!session) return Response.json({ error: 'not found' }, { status: 404 });

  const actorRows = await prisma.sessionActor.findMany({
    where: { session_id: id },
    orderBy: [{ sort_order: 'asc' }, { created_at: 'asc' }],
  });
  const actors =
    actorRows.length > 0 ? actorRows.map(toRosterActor) : await ensureSessionActors(id);
  const actorMap = new Map(actors.map((a) => [a.id, a]));

  const messages = await prisma.chatMessage.findMany({
    where: { chat_session_id: id },
    orderBy: [{ seq: 'asc' }, { created_at: 'asc' }, { id: 'asc' }],
    include: {
      blocks: {
        orderBy: { ordinal: 'asc' },
      },
    },
  });

  const enrichedMessages = messages.map((m) => ({
    ...m,
    blocks: m.blocks.map((b) => {
      const actor = b.actor_id ? actorMap.get(b.actor_id) : undefined;
      const diag = (b.diagnostics && typeof b.diagnostics === 'object' ? b.diagnostics : {}) as {
        displayName?: string;
        initials?: string;
        colorSeed?: string;
      };
      const displayName = actor?.display_name ?? diag.displayName ?? b.raw_label ?? (b.kind === 'narration' ? 'Narration' : 'Character');
      return {
        ...b,
        display_name: displayName,
        avatar_url: actor?.avatar_url ?? null,
        color_seed: actor?.color_seed ?? diag.colorSeed ?? 'zinc',
        initials: diag.initials ?? getInitials(displayName),
      };
    }),
  }));

  const scene = parseSceneStateJson(session.scene_state, session.current_state, actors);

  return Response.json({
    session,
    primaryCharacter: session.character,
    actors,
    scene,
    messages: enrichedMessages,
  });
}

export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  await prisma.chatSession.delete({ where: { id } });
  return new Response(null, { status: 204 });
}
