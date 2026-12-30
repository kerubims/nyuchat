import { prisma } from '@/lib/db';

const STATUSES = ['known', 'nearby', 'present', 'phone', 'offscreen', 'left', 'dormant', 'inactive'];
const TIERS = ['primary', 'major', 'recurring', 'background', 'crowd'];

export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string; actorId: string }> }
) {
  const { id, actorId } = await params;
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return Response.json({ error: 'invalid body' }, { status: 400 });
  const existing = await prisma.sessionActor.findFirst({
    where: { id: actorId, session_id: id },
  });
  if (!existing) return Response.json({ error: 'actor not found' }, { status: 404 });

  const data: Record<string, unknown> = {};
  if (typeof body.displayName === 'string' && body.displayName.trim()) data.display_name = body.displayName.trim();
  if (typeof body.roleLabel === 'string' || body.roleLabel === null) data.role_label = body.roleLabel;
  if (Array.isArray(body.aliases)) data.aliases = body.aliases.filter((x) => typeof x === 'string');
  if (typeof body.persona === 'string') data.persona_snapshot = body.persona;
  if (typeof body.voiceNotes === 'string') data.voice_notes = body.voiceNotes;
  if (typeof body.relationship === 'string') data.relationship = body.relationship;
  if (typeof body.goal === 'string') data.goal = body.goal;
  if (typeof body.knowledgeNotes === 'string') data.knowledge_notes = body.knowledgeNotes;
  if (typeof body.zone === 'string' || body.zone === null) data.zone = body.zone;
  if (typeof body.colorSeed === 'string' && body.colorSeed.trim()) data.color_seed = body.colorSeed.trim();
  if (typeof body.pinned === 'boolean') data.pinned = body.pinned;
  if (typeof body.status === 'string' && STATUSES.includes(body.status)) data.status = body.status;
  if (typeof body.tier === 'string' && TIERS.includes(body.tier) && existing.kind === 'npc') data.tier = body.tier;

  const actor = await prisma.sessionActor.update({ where: { id: actorId }, data });
  return Response.json({ actor });
}
