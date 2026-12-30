import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const character = await prisma.character.findUnique({
      where: { id },
    });

    if (!character) {
      return NextResponse.json({ error: 'Character not found' }, { status: 404 });
    }

    return NextResponse.json(character);
  } catch (error) {
    console.error('Error fetching character:', error);
    return NextResponse.json({ error: 'Failed to fetch character' }, { status: 500 });
  }
}

export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const body = await req.json();
    const {
      name,
      avatar_url,
      gender,
      persona,
      greeting,
      backstory,
      key_memories,
      scenario,
      response_directives,
      example_dialogue,
    } = body;
    const required = { name, persona, greeting } as Record<string, unknown>;
    for (const [field, value] of Object.entries(required)) {
      if (typeof value !== 'string' || !value.trim()) {
        return NextResponse.json({ error: `${field} is required` }, { status: 400 });
      }
    }
    const text = (value: unknown) => (typeof value === 'string' ? value : '');

    const updated = await prisma.character.update({
      where: { id },
      data: {
        name: name.trim(),
        avatar_url: avatar_url || null,
        gender: text(gender).trim() || 'Not specified',
        persona,
        greeting,
        backstory: text(backstory),
        key_memories: text(key_memories),
        scenario: text(scenario),
        response_directives: text(response_directives),
        example_dialogue: text(example_dialogue),
      },
    });

    return NextResponse.json(updated);
  } catch (error) {
    console.error('Error updating character:', error);
    return NextResponse.json({ error: 'Failed to update character' }, { status: 500 });
  }
}

export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    await prisma.character.delete({
      where: { id },
    });
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Error deleting character:', error);
    return NextResponse.json({ error: 'Failed to delete character' }, { status: 500 });
  }
}
