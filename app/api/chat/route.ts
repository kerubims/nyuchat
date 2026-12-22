import { prisma } from '@/lib/db';
import { assemble, compressSummary, RECENT_TURNS } from '@/lib/rag';
import { extractAndStoreFacts, CHAT_URL, getAiKey, MODEL_ID } from '@/lib/memory';
import { updateSceneState, generateTitle } from '@/lib/state';

// Streaming chat completion (SSE). PRD §6.6: Stheno TTFT < 1.0s.

export async function POST(req: Request) {
  const {
    sessionId,
    message,
    temperature = 0.8,
    editMessageId,
    regenerateMessageId,
    clientMsgId,
  } = (await req.json()) as {
    sessionId?: string;
    message?: string;
    temperature?: number;
    editMessageId?: string;
    regenerateMessageId?: string;
    clientMsgId?: string;
  };

  if (!sessionId) {
    return Response.json({ error: 'sessionId required' }, { status: 400 });
  }

  const session = await prisma.chatSession.findUnique({
    where: { id: sessionId },
    include: { character: true },
  });
  if (!session) return Response.json({ error: 'session not found' }, { status: 404 });

  let userInput = message?.trim() || '';
  const newMsgId = clientMsgId || crypto.randomUUID();

  // Helper to delete target message and all subsequent messages in session
  const deleteFromMessageOnward = async (targetId: string) => {
    const allMsgs = await prisma.chatMessage.findMany({
      where: { chat_session_id: sessionId },
      orderBy: { created_at: 'asc' },
    });

    const targetIdx = allMsgs.findIndex((m) => m.id === targetId);
    if (targetIdx !== -1) {
      const idsToDelete = allMsgs.slice(targetIdx).map((m) => m.id);
      await prisma.chatMessage.deleteMany({
        where: { id: { in: idsToDelete } },
      });
      return true;
    }

    // Fallback: try by timestamp if ID match failed
    const targetMsg = allMsgs.find((m) => m.id === targetId);
    if (targetMsg) {
      await prisma.chatMessage.deleteMany({
        where: {
          chat_session_id: sessionId,
          created_at: { gte: targetMsg.created_at },
        },
      });
      return true;
    }
    return false;
  };

  // Case A: Regenerating an assistant response
  if (regenerateMessageId) {
    // Validate BEFORE deleting: if there is no preceding user message the
    // request is rejected, and deleting first would permanently lose history.
    const lastUserMsg = await prisma.chatMessage.findFirst({
      where: { chat_session_id: sessionId, sender: 'user' },
      orderBy: { created_at: 'desc' },
    });
    if (!lastUserMsg) {
      return Response.json({ error: 'No preceding user message to regenerate' }, { status: 400 });
    }

    const deleted = await deleteFromMessageOnward(regenerateMessageId);
    if (!deleted) {
      // Fallback if ID was lost: delete ONLY the last assistant message.
      // deleteFromMessageOnward() would also drop any user message after it.
      const lastAssistant = await prisma.chatMessage.findFirst({
        where: { chat_session_id: sessionId, sender: 'assistant' },
        orderBy: { created_at: 'desc' },
      });
      if (lastAssistant) {
        await prisma.chatMessage.delete({ where: { id: lastAssistant.id } });
      }
    }

    userInput = lastUserMsg.content;
  }
  // Case B: Editing an existing user message
  else if (editMessageId) {
    if (!userInput) {
      return Response.json({ error: 'message required' }, { status: 400 });
    }

    const deleted = await deleteFromMessageOnward(editMessageId);
    if (!deleted) {
      // Fallback: delete the last user message and anything after
      const lastUser = await prisma.chatMessage.findFirst({
        where: { chat_session_id: sessionId, sender: 'user' },
        orderBy: { created_at: 'desc' },
      });
      if (lastUser) {
        await deleteFromMessageOnward(lastUser.id);
      }
    }

    // Rollback the episodic summary to the edit point instead of dropping it.
    // If the summary checkpoint survived the delete, the summary still
    // describes intact history and is kept. If the checkpoint was inside the
    // deleted region, the summary is rebuilt from the surviving messages.
    const remaining = await prisma.chatMessage.findMany({
      where: { chat_session_id: sessionId },
      orderBy: { created_at: 'asc' },
    });
    const cpSurvived = session.summary_upto_msg_id
      ? remaining.some((m) => m.id === session.summary_upto_msg_id)
      : false;

    let nextSummary: string | null = session.global_summary;
    let nextCheckpoint: string | null = session.summary_upto_msg_id;

    if (cpSurvived) {
      // Summary describes history that is still intact.
      nextSummary = session.global_summary;
      nextCheckpoint = session.summary_upto_msg_id;
    } else if (session.global_summary && remaining.length > RECENT_TURNS * 2) {
      // Checkpoint was inside the deleted region -> rebuild from scratch.
      const old = remaining.slice(0, remaining.length - RECENT_TURNS * 2);
      nextSummary = await compressSummary(sessionId, old, null);
      nextCheckpoint = old[old.length - 1]?.id ?? null;
    } else {
      // Too little history left to summarise.
      nextSummary = null;
      nextCheckpoint = null;
    }

    await prisma.chatSession.update({
      where: { id: sessionId },
      data: {
        global_summary: nextSummary,
        summary_upto_msg_id: nextCheckpoint,
        current_state: `Location: unspecified | Time: evening | Actors: ${session.character.name}, User`,
        msg_since_summary: 0,
      },
    });

    await prisma.chatMessage.create({
      data: { id: newMsgId, chat_session_id: sessionId, sender: 'user', content: userInput },
    });
  }
  // Case C: Normal new user message
  else {
    if (!userInput) {
      return Response.json({ error: 'message required' }, { status: 400 });
    }
    await prisma.chatMessage.create({
      data: { id: newMsgId, chat_session_id: sessionId, sender: 'user', content: userInput },
    });
  }

  const user = await prisma.userProfile.findFirst();
  const profile = {
    name: user?.display_name ?? 'User',
    persona: user?.persona ?? 'Unknown user.',
  };

  const recentUser = await prisma.chatMessage.findMany({
    where: { chat_session_id: sessionId, sender: 'user' },
    orderBy: { created_at: 'asc' },
    take: 8,
  });
  extractAndStoreFacts(
    user?.id ?? 'me',
    session.character_id,
    recentUser.map((m) => m.content),
    sessionId
  ).catch(console.error);

  const ctx = await assemble({
    sessionId,
    character: session.character,
    user: profile,
    userInput,
  });

  const body = {
    model: MODEL_ID,
    messages: [{ role: 'system', content: ctx.system }, ...ctx.messages],
    stream: true,
    stream_options: { include_usage: true },
    temperature: Math.max(0.1, Math.min(1.5, temperature)),
    max_tokens: 400,
    reasoning_effort: 'none',
  };

  const apiKey = getAiKey();
  if (!apiKey) return Response.json({ error: 'AI_API_KEY not configured' }, { status: 500 });

  const nRes = await fetch(CHAT_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
  });

  if (!nRes.ok) {
    const errText = await nRes.text();
    return Response.json({ error: `AI API error: ${errText}` }, { status: 500 });
  }

  const encoder = new TextEncoder();
  const reader = nRes.body!.getReader();
  const dec = new TextDecoder();

  const stream = new ReadableStream({
    async start(controller) {
      let full = '';
      let buf = '';
      let promptTokens = 0;
      let completionTokens = 0;
      let costUSD = 0;

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith(':')) continue;
          if (trimmed === 'data: [DONE]') {
            // Deferred: emitted after the final trimmed text below so the
            // client applies the sentence-truncation replacement first.
            continue;
          }
          if (!trimmed.startsWith('data: ')) continue;

          try {
            const parsed = JSON.parse(trimmed.slice(6));
            if (parsed.usage) {
              promptTokens = parsed.usage.prompt_tokens || 0;
              completionTokens = parsed.usage.completion_tokens || 0;
              costUSD = (promptTokens * 0.00000015) + (completionTokens * 0.00000050);
            }
            const token = parsed.choices?.[0]?.delta?.content;
            if (token) {
              full += token;
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({ token })}\n\n`));
            }
          } catch {
            /* skip unparseable SSE lines */
          }
        }
      }

      if (full.trim()) {
        // Truncate at the last complete sentence so a reply hitting the token
        // ceiling never leaves a fragment hanging ("*Her touch grows"). A
        // trailing partial action block gets dropped to keep the 80:20 dialogue
        // ratio intact instead of leaving narration dominant.
        const cleaned = (() => {
          const t = full.trimEnd();
          if (/[.!?*'"]$/.test(t)) return t;
          const last = Math.max(t.lastIndexOf('.'), t.lastIndexOf('!'), t.lastIndexOf('?'));
          if (last <= 0) return t;
          let cut = t.slice(0, last + 1);
          const opens = (cut.match(/\*/g) ?? []).length;
          if (opens % 2 !== 0) {
            const star = cut.lastIndexOf('*');
            const before = cut.slice(0, star).trimEnd();
            if (before.length > 0 && /[.!?]$/.test(before)) cut = before;
          }
          return cut;
        })();
        const savedMsg = await prisma.chatMessage.create({
          data: {
            chat_session_id: sessionId,
            sender: 'assistant',
            content: cleaned,
          },
        });

        if (promptTokens === 0) {
          promptTokens = Math.ceil((ctx.system.length + JSON.stringify(ctx.messages).length) / 4);
          completionTokens = Math.ceil(cleaned.length / 4);
          costUSD = (promptTokens * 0.00000015) + (completionTokens * 0.00000050);
        }

        await prisma.chatSession.update({
          where: { id: sessionId },
          data: {
            msg_since_summary: { increment: 1 },
            total_prompt_tokens: { increment: promptTokens },
            total_completion_tokens: { increment: completionTokens },
            total_cost_usd: { increment: costUSD },
            updated_at: new Date(),
          },
        });

        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              messageId: savedMsg.id,
              usage: {
                prompt_tokens: promptTokens,
                completion_tokens: completionTokens,
                cost_usd: costUSD,
              },
            })}\n\n`
          )
        );

        updateSceneState(sessionId, session.current_state, userInput, cleaned).catch(console.error);
        if (!session.title || session.title === 'Chat Baru' || session.title === 'Perkenalan') {
          generateTitle(session.character.name, userInput, cleaned).then((newTitle) => {
            if (newTitle) {
              prisma.chatSession.update({ where: { id: sessionId }, data: { title: newTitle } }).catch(console.error);
            }
          }).catch(console.error);
        }

        // Replace the raw streamed text with the sentence-trimmed version so what
        // the user sees matches what is stored.
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ final: cleaned })}\n\n`));
      }

      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    },
  });
}
