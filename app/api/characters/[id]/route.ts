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

    const updated = await prisma.character.update({
      where: { id },
      data: {
        ...(typeof name === 'string' && name.trim() ? { name: name.trim() } : {}),
        avatar_url: typeof avatar_url === 'string' && avatar_url.trim() ? avatar_url.trim() : null,
        gender: typeof gender === 'string' && gender.trim() ? gender.trim() : 'Not specified',
        ...(typeof persona === 'string' ? { persona } : {}),
        ...(typeof greeting === 'string' ? { greeting } : {}),
        backstory: typeof backstory === 'string' ? backstory : '',
        key_memories: typeof key_memories === 'string' ? key_memories : '',
        scenario: typeof scenario === 'string' ? scenario : '',
        response_directives: typeof response_directives === 'string' ? response_directives : '',
        example_dialogue: typeof example_dialogue === 'string' ? example_dialogue : '',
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
