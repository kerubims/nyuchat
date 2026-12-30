import { NextResponse } from 'next/server';
import { callUtilityModel, getUtilityProviderConfig } from '@/lib/provider';

export async function POST(req: Request) {
  try {
    const { field, context } = await req.json();
    if (!field) {
      return NextResponse.json({ error: 'Field is required' }, { status: 400 });
    }

    const utilCfg = getUtilityProviderConfig();
    if (!utilCfg.apiKey || !utilCfg.chatUrl || !utilCfg.modelId) {
      return NextResponse.json({ error: 'AI provider is not configured (AI_BASE_URL / AI_API_KEY / AI_MODEL_ID)' }, { status: 500 });
    }

    let instruction = '';
    switch (field) {
      case 'backstory':
        instruction = 'Write a rich, detailed, multi-paragraph backstory (2-3 paragraphs) for the character. Include their history, core personality, secret desires, past turning points, and motivations. Be evocative and thorough.';
        break;
      case 'persona':
        instruction = 'Write an extensive psychological and physical persona profile (2-3 paragraphs). Include their core personality traits, speech quirks, physical appearance, emotional triggers, and subtle habits.';
        break;
      case 'greeting':
        instruction = 'Write an immersive opening greeting message for the character starting a chat with {{user}}. Format: *short physical action in asterisks* on line 1, followed by plain spoken dialogue WITHOUT quotation marks on line 2. Keep it 25-50 words.';
        break;
      case 'key_memories':
        instruction = 'Write a clean bulleted list (- Fact/Memory...) of 4-5 core anchor facts and relationship dynamics the character ALWAYS remembers.\nMUST COVER SPECIFICALLY:\n1. Character\'s age, role, and current secret or goal.\n2. Exact relationship dynamic with {{user}} (e.g. childhood friend, mentor, servant, superior).\n3. How {{char}} secretly feels about {{user}} under their surface demeanor.\n4. A defining past event or secret that influences how {{char}} acts toward {{user}}.\n5. What triggers {{char}} to open up, blush, or show vulnerability.';
        break;
      case 'scenario':
        instruction = 'Write a vivid paragraph describing the current setting, atmosphere, location, time of day, and initial situation where the roleplay with {{user}} begins.';
        break;
      case 'response_directives':
        instruction = 'Return EXACTLY this 4-point response directives string:\n1. Keep responses dialogue-dominant (65-80% plain spoken dialogue, brief *asterisk* actions).\n2. Total length 25-50 words, advancing one small beat per turn.\n3. Never use quotation marks around dialogue; never narrate {{user}}.\n4. Keep voice distinct through rhythm, hesitation (... or —), and subtle initiative.';
        break;
      case 'example_dialogue':
        instruction = 'Write 2 short sample character blocks using [{{char}}] on its own line, *one small action in asterisks*, and plain spoken dialogue WITHOUT quotation marks (25-45 words per block).';
        break;
      default:
        instruction = `Write detailed, high-quality content for the character field: "${field}".`;
    }

    const systemPrompt = `You are a master character designer and narrative author for uncensored, immersive stateful roleplay.
Your task is to generate ONLY the content for the requested character field: "${field}".
Use the placeholder "{{user}}" whenever referring to the human user.

CURRENT CHARACTER CONTEXT:
${JSON.stringify(context, null, 2)}

INSTRUCTIONS FOR FIELD "${field}":
${instruction}

CRITICAL RULES:
1. ONLY return the clean text content for the field.
2. Do NOT wrap in JSON, quotes, or markdown code blocks (no \`\`\`text).
3. Ensure high narrative quality, rich detail, and complete consistency with the character's existing context.`;

    let content = await callUtilityModel(
      `Generate the ${field} content now.`,
      0.85,
      900,
      systemPrompt,
      { config: utilCfg }
    );

    // Clean up potential markdown formatting block
    content = content.replace(/^```[\s\S]*?\n/, '').replace(/```$/, '').trim();

    return NextResponse.json({ content });
  } catch (error) {
    console.error(`Generate Field API error (${req.url}):`, error);
    return NextResponse.json({ error: 'Failed to generate field content: ' + String(error) }, { status: 500 });
  }
}
