import { createHash } from 'node:crypto';

import type { ChatMessage, MessageBlock, Prisma } from '@prisma/client';

import { ensureSessionActors } from '@/lib/actors';
import { lockSession, nextMessageSeq, persistMessageBlocks } from '@/lib/chat/persistence';
import { prisma } from '@/lib/db';
import { extractBlockFacts } from '@/lib/memory';
import { applyDirectorCue, registerNpcsFromUserCue, registerUnknownSpeakers } from '@/lib/npc';
import { parseSpeakerBlocks } from '@/lib/chat/speakerParser';
import { toRosterActor } from '@/lib/actors';
import { maybeUpdateStructuredSummary } from '@/lib/summary';
import {
  buildProviderRequestBody,
  getChatProvider,
  getMultiActorMode,
  providerCostSource,
} from '@/lib/provider';
import { assemble, compressSummary, RECENT_TURNS } from '@/lib/rag';
import { normalizeSceneState } from '@/lib/sceneState';
import { generateTitle, updateSceneState } from '@/lib/state';

// Streaming chat completion (SSE). P0 keeps the legacy prompt/UI behavior while
// adding sequence, actor/block persistence, provider separation, and safe retry.

type MessageWithBlocks = ChatMessage & { blocks: MessageBlock[] };

interface DeletedSnapshot {
  messages: MessageWithBlocks[];
  session: {
    global_summary: string | null;
    summary_json: Prisma.JsonValue | null;
    summary_version: number;
    current_state: string | null;
    scene_state: Prisma.JsonValue | null;
    scene_version: number;
    scene_last_seq: number;
    msg_since_summary: number;
    summary_upto_msg_id: string | null;
    summary_upto_seq: number | null;
  };
}

const messageOrder = [
  { seq: 'asc' as const },
  { created_at: 'asc' as const },
  { id: 'asc' as const },
];

async function restoreSnapshot(sessionId: string, snapshot: DeletedSnapshot | null) {
  if (!snapshot) return;
  await prisma.$transaction(async (tx) => {
    await lockSession(tx, sessionId);
    const cutoffSeq = snapshot.messages[0]?.seq;
    if (cutoffSeq !== null && cutoffSeq !== undefined) {
      // Remove the edited/replacement suffix before restoring original IDs/seq.
      await tx.chatMessage.deleteMany({
        where: { chat_session_id: sessionId, seq: { gte: cutoffSeq } },
      });
    }
    for (const message of snapshot.messages) {
      const existing = await tx.chatMessage.findUnique({ where: { id: message.id } });
      if (!existing) {
        await tx.chatMessage.create({
          data: {
            id: message.id,
            chat_session_id: message.chat_session_id,
            seq: message.seq,
            sender: message.sender,
            content: message.content,
            parser_version: message.parser_version,
            generation_run_id: message.generation_run_id,
            created_at: message.created_at,
          },
        });
      }
      for (const block of message.blocks) {
        await tx.messageBlock.upsert({
          where: { id: block.id },
          create: {
            id: block.id,
            message_id: block.message_id,
            actor_id: block.actor_id,
            ordinal: block.ordinal,
            kind: block.kind,
            raw_label: block.raw_label,
            content: block.content,
            diagnostics: (block.diagnostics ?? {}) as Prisma.InputJsonValue,
          },
          update: {},
        });
      }
    }
    await tx.chatSession.update({
      where: { id: sessionId },
      data: {
        global_summary: snapshot.session.global_summary,
        summary_json: (snapshot.session.summary_json ?? undefined) as Prisma.InputJsonValue | undefined,
        summary_version: snapshot.session.summary_version,
        current_state: snapshot.session.current_state,
        scene_state: (snapshot.session.scene_state ?? undefined) as Prisma.InputJsonValue | undefined,
        scene_version: snapshot.session.scene_version,
        scene_last_seq: snapshot.session.scene_last_seq,
        msg_since_summary: snapshot.session.msg_since_summary,
        summary_upto_msg_id: snapshot.session.summary_upto_msg_id,
        summary_upto_seq: snapshot.session.summary_upto_seq,
      },
    });
  });
}

function cleanAssistantText(full: string, finishReason?: string | null): string {
  const text = full.trimEnd();
  if (finishReason !== 'length') return text;
  if (/[.!?*'"]$/.test(text)) return text;
  const last = Math.max(text.lastIndexOf('.'), text.lastIndexOf('!'), text.lastIndexOf('?'));
  if (last <= 0) return text;
  let cut = text.slice(0, last + 1);
  const opens = (cut.match(/\*/g) ?? []).length;
  if (opens % 2 !== 0) {
    const star = cut.lastIndexOf('*');
    const before = cut.slice(0, star).trimEnd();
    if (before.length > 0 && /[.!?]$/.test(before)) cut = before;
  }
  return cut;
}


async function rollbackDerivedFrom(tx: Prisma.TransactionClient, sessionId: string, messages: MessageWithBlocks[]) {
  const ids = messages.map((message) => message.id);
  const cutoffSeq = messages[0]?.seq ?? 0;
  if (ids.length) {
    await tx.userFact.deleteMany({ where: { session_id: sessionId, source_message_id: { in: ids } } });
  }
  if (cutoffSeq) {
    await tx.sessionActorEvent.deleteMany({
      where: { session_id: sessionId, effective_seq: { gte: cutoffSeq }, source: { not: 'manual' } },
    });
  }
  const deletedSpeakers = new Set(
    messages.flatMap((message) => message.blocks.map((block) => block.actor_id).filter(Boolean) as string[])
  );
  for (const actorId of deletedSpeakers) {
    const actor = await tx.sessionActor.findUnique({ where: { id: actorId } });
    if (actor?.kind === 'npc' && actor.presence_source !== 'manual' && !actor.pinned) {
      await tx.sessionActor.update({ where: { id: actorId }, data: { status: 'nearby' } });
    }
  }
}

export async function POST(req: Request) {
  const {
    sessionId,
    message,
    temperature,
    editMessageId,
    regenerateMessageId,
    clientMsgId,
    addressedActorIds,
    directorCue,
    streamVersion,
  } = (await req.json()) as {
    sessionId?: string;
    message?: string;
    temperature?: number;
    editMessageId?: string;
    regenerateMessageId?: string;
    clientMsgId?: string;
    addressedActorIds?: string[];
    directorCue?: { actorId: string; kind: 'enter' | 'exit' | 'nearby' | 'phone' | 'offscreen' | 'dormant' };
    streamVersion?: number;
  };

  if (!sessionId) {
    return Response.json({ error: 'sessionId required' }, { status: 400 });
  }

  const provider = getChatProvider();
  if (!provider.apiKey) {
    return Response.json({ error: 'AI_API_KEY not configured' }, { status: 500 });
  }

  const session = await prisma.chatSession.findUnique({
    where: { id: sessionId },
    include: { character: true },
  });
  if (!session) return Response.json({ error: 'session not found' }, { status: 404 });

  const profileRow = await prisma.userProfile.findFirst({
    orderBy: { created_at: 'asc' },
  });
  let actors = await prisma.$transaction((tx) =>
    ensureSessionActors(tx, {
      sessionId,
      character: session.character,
      profile: profileRow,
      source: 'backfill',
    })
  );

  let userInput = message?.trim() || '';
  const newMsgId = clientMsgId || crypto.randomUUID();
  let userMessageSeq: number | null = null;
  let assistantSeq: number | null = null;
  let deletedSnapshot: DeletedSnapshot | null = null;
  let reusedUserMessage = false;

  const snapshotFrom = async (targetId: string) => {
    const allMessages = await prisma.chatMessage.findMany({
      where: { chat_session_id: sessionId },
      include: { blocks: { orderBy: { ordinal: 'asc' } } },
      orderBy: messageOrder,
    });
    const targetIndex = allMessages.findIndex((item) => item.id === targetId);
    if (targetIndex === -1) return null;
    return {
      allMessages,
      targetIndex,
      target: allMessages[targetIndex],
      snapshot: {
        messages: allMessages.slice(targetIndex),
        session: {
          global_summary: session.global_summary,
          summary_json: session.summary_json,
          summary_version: session.summary_version,
          current_state: session.current_state,
          scene_state: session.scene_state,
          scene_version: session.scene_version,
          scene_last_seq: session.scene_last_seq,
          msg_since_summary: session.msg_since_summary,
          summary_upto_msg_id: session.summary_upto_msg_id,
          summary_upto_seq: session.summary_upto_seq,
        },
      } satisfies DeletedSnapshot,
    };
  };

  try {
    if (regenerateMessageId) {
      const located = await snapshotFrom(regenerateMessageId);
      const target = located?.target;
      const precedingUser = located
        ? [...located.allMessages.slice(0, located.targetIndex)]
            .reverse()
            .find((item) => item.sender === 'user')
        : null;

      if (!located || !target || target.sender !== 'assistant' || !precedingUser) {
        return Response.json(
          { error: 'No preceding user message to regenerate' },
          { status: 400 }
        );
      }

      deletedSnapshot = located.snapshot;
      userInput = precedingUser.content;
      userMessageSeq = precedingUser.seq;
      assistantSeq = target.seq ?? located.targetIndex + 1;

      await prisma.$transaction(async (tx) => {
        await lockSession(tx, sessionId);
        await rollbackDerivedFrom(tx, sessionId, deletedSnapshot!.messages);
        await tx.chatMessage.deleteMany({
          where: { id: { in: deletedSnapshot!.messages.map((item) => item.id) } },
        });
      });
    } else if (editMessageId) {
      if (!userInput) {
        return Response.json({ error: 'message required' }, { status: 400 });
      }

      const located = await snapshotFrom(editMessageId);
      if (!located || located.target.sender !== 'user') {
        return Response.json({ error: 'user message not found' }, { status: 400 });
      }

      deletedSnapshot = located.snapshot;
      const targetSeq = located.target.seq ?? located.targetIndex + 1;
      userMessageSeq = targetSeq;
      assistantSeq = targetSeq + 1;
      const remaining = located.allMessages.slice(0, located.targetIndex);

      const checkpointSeq =
        session.summary_upto_seq ??
        located.allMessages.find((item) => item.id === session.summary_upto_msg_id)?.seq ??
        null;
      const checkpointSurvived = checkpointSeq !== null && checkpointSeq < targetSeq;

      let nextSummary = session.global_summary;
      let nextCheckpointId = session.summary_upto_msg_id;
      let nextCheckpointSeq = checkpointSeq;

      if (!checkpointSurvived) {
        if (session.global_summary && remaining.length > RECENT_TURNS * 2) {
          const old = remaining.slice(0, remaining.length - RECENT_TURNS * 2);
          nextSummary = await compressSummary(sessionId, old, null);
          nextCheckpointId = old[old.length - 1]?.id ?? null;
          nextCheckpointSeq = old[old.length - 1]?.seq ?? null;
        } else {
          nextSummary = null;
          nextCheckpointId = null;
          nextCheckpointSeq = null;
        }
      }

      const scene = normalizeSceneState(session.scene_state, targetSeq - 1);
      scene.lastSeq = Math.min(scene.lastSeq, targetSeq - 1);

      await prisma.$transaction(async (tx) => {
        await lockSession(tx, sessionId);
        await rollbackDerivedFrom(tx, sessionId, deletedSnapshot!.messages);
        await tx.chatMessage.deleteMany({
          where: { id: { in: deletedSnapshot!.messages.map((item) => item.id) } },
        });
        await tx.chatSession.update({
          where: { id: sessionId },
          data: {
            global_summary: nextSummary,
            summary_upto_msg_id: nextCheckpointId,
            summary_upto_seq: nextCheckpointSeq,
            scene_state: scene as unknown as Prisma.InputJsonValue,
            scene_last_seq: Math.min(session.scene_last_seq, targetSeq - 1),
            msg_since_summary: 0,
          },
        });
        await tx.chatMessage.create({
          data: {
            id: newMsgId,
            chat_session_id: sessionId,
            seq: targetSeq,
            sender: 'user',
            content: userInput,
          },
        });
      });
    } else {
      if (!userInput) {
        return Response.json({ error: 'message required' }, { status: 400 });
      }

      const existing = clientMsgId
        ? await prisma.chatMessage.findUnique({ where: { id: clientMsgId } })
        : null;
      if (existing) {
        if (
          existing.chat_session_id !== sessionId ||
          existing.sender !== 'user' ||
          existing.content !== userInput
        ) {
          return Response.json({ error: 'clientMsgId already used' }, { status: 409 });
        }

        reusedUserMessage = true;
        userMessageSeq = existing.seq;

        const existingAssistant = await prisma.chatMessage.findFirst({
          where: {
            chat_session_id: sessionId,
            sender: 'assistant',
            ...(existing.seq !== null
              ? { seq: { gt: existing.seq } }
              : { created_at: { gt: existing.created_at } }),
          },
          include: { blocks: { orderBy: { ordinal: 'asc' } } },
          orderBy: messageOrder,
        });
        if (existingAssistant) {
          const encoder = new TextEncoder();
          const replay = [
            { type: 'meta', clientMsgId: existing.id, replayed: true },
            { messageId: existingAssistant.id },
            {
              usage: {
                prompt_tokens: 0,
                completion_tokens: 0,
                cost_usd: null,
                cost_source: 'unknown',
              },
            },
            { type: 'final', final: existingAssistant.content, content: existingAssistant.content, messageId: existingAssistant.id, blocks: existingAssistant.blocks },
          ]
            .map((event) => `data: ${JSON.stringify(event)}\n\n`)
            .join('') + 'data: [DONE]\n\n';
          return new Response(encoder.encode(replay), {
            headers: {
              'Content-Type': 'text/event-stream',
              'Cache-Control': 'no-cache',
              Connection: 'keep-alive',
            },
          });
        }
      } else {
        const created = await prisma.$transaction(async (tx) => {
          await lockSession(tx, sessionId);
          const seq = await nextMessageSeq(tx, sessionId);
          return tx.chatMessage.create({
            data: {
              id: newMsgId,
              chat_session_id: sessionId,
              seq,
              sender: 'user',
              content: userInput,
            },
          });
        });
        userMessageSeq = created.seq;
      }
    }
  } catch (error) {
    await restoreSnapshot(sessionId, deletedSnapshot).catch(console.error);
    console.error('[chat] failed to prepare turn:', error);
    return Response.json({ error: 'Failed to prepare chat turn' }, { status: 500 });
  }

  if (!regenerateMessageId) {
    actors = await prisma.$transaction(async (tx) => {
      let nextActors = await registerNpcsFromUserCue(tx, {
        sessionId,
        userInput,
        seq: userMessageSeq,
        messageId: newMsgId,
      });
      if (directorCue?.actorId && directorCue.kind) {
        await applyDirectorCue(tx, {
          sessionId,
          actorId: directorCue.actorId,
          kind: directorCue.kind,
          seq: userMessageSeq,
        });
        nextActors = await tx.sessionActor.findMany({
          where: { session_id: sessionId },
          orderBy: [{ sort_order: 'asc' }, { created_at: 'asc' }],
        });
      }
      return nextActors;
    });
  }

  const profile = {
    name: profileRow?.display_name ?? 'User',
    persona: profileRow?.persona ?? 'Unknown user.',
  };

  let ctx;
  try {
    ctx = await assemble({
      sessionId,
      character: session.character,
      user: profile,
      userInput,
      addressedActorIds,
      directorCue,
    });
  } catch (error) {
    await restoreSnapshot(sessionId, deletedSnapshot).catch(console.error);
    console.error('[chat] context assembly failed:', error);
    return Response.json({ error: 'Failed to assemble chat context' }, { status: 500 });
  }

  const multiActorMode = getMultiActorMode();
  const sampler = {
    temperature: temperature ?? (multiActorMode === 'on' ? 0.9 : 0.8),
    maxTokens: multiActorMode === 'on' ? 220 : 400,
    ...(multiActorMode === 'on'
      ? {
          minP: 0.08,
          repetitionPenalty: 1.1,
          stop: actors
            .filter((actor) => actor.kind === 'user')
            .map((actor) => `[${actor.display_name}]`),
        }
      : {}),
    stream: true,
    includeUsage: true,
  };
  const messages = [{ role: 'system' as const, content: ctx.system }, ...ctx.messages];
  const promptHash = createHash('sha256')
    .update(JSON.stringify(messages))
    .digest('hex');

  const generationRun = await prisma.generationRun.create({
    data: {
      session_id: sessionId,
      provider_kind: provider.isCustomEndpoint ? 'openai-compatible' : 'novita',
      provider_host: provider.host,
      requested_model: provider.modelId,
      prompt_version: ctx.promptVersion,
      prompt_hash: promptHash,
      sampler: sampler as Prisma.InputJsonValue,
      cost_source: providerCostSource(provider),
    },
  });

  const startedAt = Date.now();
  let providerResponse: Response;
  try {
    providerResponse = await fetch(provider.chatUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${provider.apiKey}`,
      },
      body: JSON.stringify(buildProviderRequestBody(provider, messages, sampler)),
      signal: req.signal,
    });
  } catch (error) {
    await prisma.generationRun
      .update({
        where: { id: generationRun.id },
        data: {
          error_class: error instanceof Error ? error.name : 'provider_fetch_failed',
          total_ms: Date.now() - startedAt,
        },
      })
      .catch(console.error);
    await restoreSnapshot(sessionId, deletedSnapshot).catch(console.error);
    return Response.json({ error: 'AI API request failed' }, { status: 502 });
  }

  if (!providerResponse.ok || !providerResponse.body) {
    const errText = await providerResponse.text().catch(() => '');
    await prisma.generationRun
      .update({
        where: { id: generationRun.id },
        data: {
          error_class: `provider_http_${providerResponse.status}`,
          total_ms: Date.now() - startedAt,
        },
      })
      .catch(console.error);
    await restoreSnapshot(sessionId, deletedSnapshot).catch(console.error);
    return Response.json(
      { error: `AI API error: ${errText.slice(0, 500)}` },
      { status: 502 }
    );
  }

  const encoder = new TextEncoder();
  const reader = providerResponse.body.getReader();
  const decoder = new TextDecoder();

  const stream = new ReadableStream({
    async start(controller) {
      let full = '';
      let buffer = '';
      let promptTokens = 0;
      let completionTokens = 0;
      let returnedModel: string | null = null;
      let finishReason: string | null = null;
      let firstTokenAt: number | null = null;

      const send = (event: Record<string, unknown>) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      };

      send({
        type: 'meta',
        clientMsgId: newMsgId,
        userMessageSeq,
        reusedUserMessage,
        multiActorMode,
        model: provider.modelId,
        promptVersion: ctx.promptVersion,
        actors: actors.map((actor) => ({
          id: actor.id,
          displayName: actor.display_name,
          kind: actor.kind,
          status: actor.status,
          roleLabel: actor.role_label,
        })),
      });

      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith(':') || trimmed === 'data: [DONE]') continue;
            if (!trimmed.startsWith('data: ')) continue;

            try {
              const parsed = JSON.parse(trimmed.slice(6));
              if (typeof parsed.model === 'string') returnedModel = parsed.model;
              if (parsed.usage) {
                promptTokens = parsed.usage.prompt_tokens || 0;
                completionTokens = parsed.usage.completion_tokens || 0;
              }
              const choice = parsed.choices?.[0];
              if (choice?.finish_reason) finishReason = choice.finish_reason;
              const token = choice?.delta?.content;
              if (token) {
                firstTokenAt ??= Date.now();
                full += token;
                send({ type: 'token', token });
                if (streamVersion === 2 || multiActorMode === 'on') {
                  const provisional = parseSpeakerBlocks(full, { actors: actors.map(toRosterActor), streaming: true });
                  send({
                    type: 'blocks',
                    blocks: provisional.blocks.map((block) => ({
                      actorId: block.actorId,
                      displayName: block.displayName,
                      rawLabel: block.rawLabel,
                      kind: block.kind,
                      content: block.content,
                      ordinal: block.ordinal,
                    })),
                  });
                }
              }
            } catch {
              // Skip unparseable provider SSE lines.
            }
          }
        }

        if (!full.trim()) {
          throw new Error('provider returned an empty completion');
        }

        const cleaned = cleanAssistantText(full, finishReason);
        if (promptTokens === 0) {
          promptTokens = Math.ceil((ctx.system.length + JSON.stringify(ctx.messages).length) / 4);
          completionTokens = Math.ceil(cleaned.length / 4);
        }
        const costSource = providerCostSource(provider);
        const costUSD =
          costSource === 'estimate'
            ? promptTokens * 0.00000015 + completionTokens * 0.0000005
            : null;

        const saved = await prisma.$transaction(async (tx) => {
          await lockSession(tx, sessionId);
          const seq = assistantSeq ?? (await nextMessageSeq(tx, sessionId));
          const messageRow = await tx.chatMessage.create({
            data: {
              chat_session_id: sessionId,
              seq,
              sender: 'assistant',
              content: cleaned,
              generation_run_id: generationRun.id,
            },
          });
          let parsed = await persistMessageBlocks(tx, {
            messageId: messageRow.id,
            content: cleaned,
            actors,
          });
          if (parsed.unknownLabels.length) {
            actors = await registerUnknownSpeakers(tx, {
              sessionId,
              labels: parsed.unknownLabels,
              seq,
              messageId: messageRow.id,
            });
            parsed = await persistMessageBlocks(tx, {
              messageId: messageRow.id,
              content: cleaned,
              actors,
            });
          }

          const currentSession = await tx.chatSession.findUniqueOrThrow({
            where: { id: sessionId },
            select: { scene_state: true },
          });
          const scene = normalizeSceneState(currentSession.scene_state, seq);
          scene.lastSeq = seq;
          scene.lastSpeakerActorIds = parsed.speakerActorIds;
          scene.presentActorIds = [
            ...new Set([
              ...actors.filter((actor) => actor.status === 'present').map((actor) => actor.id),
              ...parsed.speakerActorIds,
            ]),
          ];
          scene.nearbyActorIds = actors
            .filter((actor) => actor.status === 'nearby')
            .map((actor) => actor.id);
          scene.offscreenActorIds = actors
            .filter((actor) => ['known', 'offscreen', 'dormant'].includes(actor.status))
            .map((actor) => actor.id);

          await tx.chatSession.update({
            where: { id: sessionId },
            data: {
              scene_state: scene as unknown as Prisma.InputJsonValue,
              scene_version: { increment: 1 },
              scene_last_seq: seq,
              msg_since_summary: { increment: 1 },
              total_prompt_tokens: { increment: promptTokens },
              total_completion_tokens: { increment: completionTokens },
              total_cost_usd: { increment: costUSD ?? 0 },
              updated_at: new Date(),
            },
          });

          for (const actorId of parsed.speakerActorIds) {
            await tx.sessionActor.update({
              where: { id: actorId },
              data: {
                last_seen_seq: seq,
                speech_count: { increment: 1 },
              },
            });
          }

          await tx.generationRun.update({
            where: { id: generationRun.id },
            data: {
              returned_model: returnedModel,
              prompt_tokens: promptTokens,
              completion_tokens: completionTokens,
              ttft_ms: firstTokenAt ? firstTokenAt - startedAt : null,
              total_ms: Date.now() - startedAt,
              label_coverage: parsed.labelCoverage,
              speaker_actor_ids: parsed.speakerActorIds,
              unknown_labels: parsed.unknownLabels,
              invalid_user_block: parsed.invalidUserBlock,
              finish_reason: finishReason,
              cost_usd: costUSD,
              cost_source: costSource,
            },
          });

          const blocks = await tx.messageBlock.findMany({
            where: { message_id: messageRow.id },
            orderBy: { ordinal: 'asc' },
          });
          return { message: messageRow, blocks, parsed };
        });

        send({ type: 'message', messageId: saved.message.id, seq: saved.message.seq });
        send({
          type: 'usage',
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
            cost_usd: costUSD,
            cost_source: costSource,
          },
        });
        send({ type: 'final', final: cleaned, content: cleaned, messageId: saved.message.id, blocks: saved.blocks });

        extractBlockFacts({
          userId: profileRow?.id ?? 'me',
          characterId: session.character_id,
          sessionId,
          userMessageId: newMsgId,
          assistantMessageId: saved.message.id,
        }).catch(console.error);
        maybeUpdateStructuredSummary(sessionId).catch(console.error);

        updateSceneState(sessionId, session.current_state, userInput, cleaned).catch(console.error);
        if (!session.title || session.title === 'Chat Baru' || session.title === 'Perkenalan') {
          generateTitle(session.character.name, userInput, cleaned)
            .then((newTitle) => {
              if (newTitle) {
                return prisma.chatSession.update({
                  where: { id: sessionId },
                  data: { title: newTitle },
                });
              }
            })
            .catch(console.error);
        }
      } catch (error) {
        console.error('[chat] streaming failed:', error);
        await prisma.generationRun
          .update({
            where: { id: generationRun.id },
            data: {
              error_class: error instanceof Error ? error.name : 'stream_failed',
              total_ms: Date.now() - startedAt,
            },
          })
          .catch(console.error);
        await restoreSnapshot(sessionId, deletedSnapshot).catch(console.error);
        send({
          type: 'error',
          error: 'AI response failed. Your previous history was restored where possible.',
          retryable: true,
        });
      } finally {
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      }
    },
    async cancel() {
      await reader.cancel().catch(() => undefined);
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
