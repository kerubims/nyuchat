import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { toRosterActor } from '@/lib/actors';
import type { ActorStatus, ActorTier } from '@/lib/chat/types';

const ALLOWED_TIERS = new Set<ActorTier>(['major', 'recurring', 'background', 'crowd']);
const ALLOWED_STATUSES = new Set<ActorStatus>([
  'known',
  'nearby',
  'present',
  'phone',
  'offscreen',
  'left',
  'dormant',
  'inactive',
]);

export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string; actorId: string }> }
) {
  const { id, actorId } = await params;
  const existing = await prisma.sessionActor.findUnique({ where: { id: actorId } });
  if (!existing || existing.session_id !== id) {
    return NextResponse.json({ error: 'actor not found' }, { status: 404 });
  }

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ error: 'invalid JSON body' }, { status: 400 });

  const data: Record<string, unknown> = {};
  if (typeof body.displayName === 'string' && body.displayName.trim()) {
    data.display_name = body.displayName.trim();
  }
  if (Array.isArray(body.aliases)) {
    data.aliases = body.aliases.filter((a): a is string => typeof a === 'string' && a.trim().length > 0).map((a) => a.trim());
  }
  if (typeof body.roleLabel === 'string' || body.roleLabel === null) {
    data.role_label = typeof body.roleLabel === 'string' ? body.roleLabel.trim() || null : null;
  }
  if (typeof body.gender === 'string' || body.gender === null) {
    data.gender = typeof body.gender === 'string' ? body.gender.trim() || null : null;
  }
  if (typeof body.pronouns === 'string' || body.pronouns === null) {
    data.pronouns = typeof body.pronouns === 'string' ? body.pronouns.trim() || null : null;
  }
  if (typeof body.avatarUrl === 'string' || body.avatarUrl === null) {
    data.avatar_url = typeof body.avatarUrl === 'string' ? body.avatarUrl.trim() || null : null;
  }
  if (typeof body.colorSeed === 'string' && body.colorSeed.trim()) {
    data.color_seed = body.colorSeed.trim();
  }
  if (typeof body.persona === 'string') data.persona_snapshot = body.persona;
  if (typeof body.voiceNotes === 'string') data.voice_notes = body.voiceNotes;
  if (typeof body.relationship === 'string') data.relationship = body.relationship;
  if (typeof body.directives === 'string') data.directives = body.directives;
  if (typeof body.zone === 'string' || body.zone === null) {
    data.zone = typeof body.zone === 'string' ? body.zone.trim() || null : null;
  }
  if (typeof body.goal === 'string') data.goal = body.goal;
  if (typeof body.knowledgeNotes === 'string') data.knowledge_notes = body.knowledgeNotes;
  if (typeof body.pinned === 'boolean') data.pinned = body.pinned;
  if (existing.kind === 'npc' && typeof body.tier === 'string' && ALLOWED_TIERS.has(body.tier as ActorTier)) {
    data.tier = body.tier;
  }
  if (typeof body.status === 'string' && ALLOWED_STATUSES.has(body.status as ActorStatus)) {
    data.status = body.status;
    data.presence_source = 'manual';
  }

  const updated = await prisma.sessionActor.update({
    where: { id: actorId },
    data,
  });

  if (data.display_name && data.display_name !== existing.display_name) {
    await prisma.sessionActorEvent.create({
      data: {
        session_id: id,
        actor_id: actorId,
        event_type: 'renamed',
        effective_seq: updated.last_seen_seq ?? 0,
        payload: { from: existing.display_name, to: data.display_name },
        source: 'manual',
      },
    });
  }

  return NextResponse.json({ actor: toRosterActor(updated) });
}

export async function DELETE(
  _req: Request,
  { params }: { params: Promise<{ id: string; actorId: string }> }
) {
  const { id, actorId } = await params;
  const existing = await prisma.sessionActor.findUnique({ where: { id: actorId } });
  if (!existing || existing.session_id !== id) {
    return NextResponse.json({ error: 'actor not found' }, { status: 404 });
  }
  if (existing.kind !== 'npc') {
    return NextResponse.json({ error: 'cannot delete user or primary actor' }, { status: 400 });
  }
  await prisma.sessionActor.delete({ where: { id: actorId } });
  return NextResponse.json({ success: true });
}
