import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { assemble } from '@/lib/rag';
import { extractAndStoreFacts, extractAndStoreActorFacts } from '@/lib/memory';
import { maybeCompressSummaryAsync } from '@/lib/rag';
import { updateSceneState, updateStructuredSceneState, generateTitle } from '@/lib/state';
import {
  assertProviderReady,
  callChatModelStream,
  getChatProviderConfig,
  getMultiActorMode,
  hashPrompt,
  isMultiActorEnabledForSession,
  resolveUsageCost,
} from '@/lib/provider';
import {
  createNpcActor,
  detectMentionedActorIds,
  ensureSessionActors,
  getSessionRoster,
  recomputePresenceUpToSeq,
  toRosterActor,
  updateActorPresence,
} from '@/lib/actors';
import { parseSceneStateJson, sceneStateToLegacyString } from '@/lib/sceneState';
import {
  createSpeakerStreamParser,
  parseSpeakerBlocks,
  PARSER_VERSION,
  sanitizeIncompleteTrailingSentence,
} from '@/lib/chat/speakerParser';
import { getInitials, type RosterActor, type SceneStateV1, type SpeakerBlock } from '@/lib/chat/types';

// Streaming chat completion (SSE legacy + SSE v2).
// Handles multi-character roster prompt assembly, dynamic provisional NPC creation,
// deterministic presence/scene updates, safe atomic edit/regenerate rollback, and
// idempotent clientMsgId retries.

async function getNextSeq(sessionId: string): Promise<number> {
  const last = await prisma.chatMessage.findFirst({
    where: { chat_session_id: sessionId, seq: { not: null } },
    orderBy: { seq: 'desc' },
    select: { seq: true },
  });
  if (typeof last?.seq === 'number') return last.seq + 1;
  const count = await prisma.chatMessage.count({ where: { chat_session_id: sessionId } });
  return count + 1;
}

export async function POST(req: Request) {
  const bodyJson = (await req.json().catch(() => null)) as {
    sessionId?: string;
    message?: string;
    temperature?: number;
    editMessageId?: string;
    regenerateMessageId?: string;
    clientMsgId?: string;
    addressedActorIds?: string[];
    directorCue?: { actorId: string; kind: 'enter' | 'exit' | 'phone' | 'offscreen' };
    streamVersion?: number;
  } | null;

  if (!bodyJson?.sessionId) {
    return Response.json({ error: 'sessionId required' }, { status: 400 });
  }

  const {
    sessionId,
    message,
    temperature = 0.9,
    editMessageId,
    regenerateMessageId,
    clientMsgId,
    addressedActorIds,
    directorCue,
    streamVersion,
  } = bodyJson;

  const isV2 = streamVersion === 2 || (req.headers.get('accept') ?? '').includes('version=2');

  const session = await prisma.chatSession.findUnique({
    where: { id: sessionId },
    include: { character: true },
  });
  if (!session) return Response.json({ error: 'session not found' }, { status: 404 });

  // Validate provider BEFORE creating or mutating any DB records.
  const chatConfig = getChatProviderConfig();
  try {
    assertProviderReady(chatConfig);
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : 'AI provider not configured' },
      { status: 500 }
    );
  }

  const mode = getMultiActorMode();
  const multiActive = isMultiActorEnabledForSession(session, mode);

  let roster: RosterActor[] =
    multiActive || mode === 'shadow'
      ? await ensureSessionActors(sessionId)
      : await getSessionRoster(sessionId);

  // Apply explicit directorCue before assembly when requested
  if (directorCue?.actorId && multiActive) {
    const nextStatus =
      directorCue.kind === 'enter'
        ? 'present'
        : directorCue.kind === 'exit'
          ? 'left'
          : directorCue.kind === 'phone'
            ? 'phone'
            : 'offscreen';
    await updateActorPresence({
      sessionId,
      actorId: directorCue.actorId,
      status: nextStatus,
      effectiveSeq: session.scene_last_seq,
      source: 'user',
    }).catch((err) => console.warn('[chat] directorCue failed:', err));
    roster = await getSessionRoster(sessionId);
  }

  let userInput = message?.trim() || '';
  const newMsgId = clientMsgId || crypto.randomUUID();

  let cutoffSeq: number | null = null;
  let targetIdsToDelete: string[] = [];
  let userMessageRecordId: string | null = null;
  let reusedExistingUserMsg = false;

  if (regenerateMessageId) {
    const allMsgs = await prisma.chatMessage.findMany({
      where: { chat_session_id: sessionId },
      orderBy: [{ seq: 'asc' }, { created_at: 'asc' }, { id: 'asc' }],
    });
    const targetIdx = allMsgs.findIndex((m) => m.id === regenerateMessageId);
    const effectiveIdx =
      targetIdx !== -1
        ? targetIdx
        : (() => {
            for (let i = allMsgs.length - 1; i >= 0; i--) {
              if (allMsgs[i].sender === 'assistant') return i;
            }
            return -1;
          })();

    const priorMsgs = effectiveIdx >= 0 ? allMsgs.slice(0, effectiveIdx) : allMsgs;
    let lastUserMsg: (typeof allMsgs)[number] | null = null;
    for (let i = priorMsgs.length - 1; i >= 0; i--) {
      if (priorMsgs[i].sender === 'user') {
        lastUserMsg = priorMsgs[i];
        break;
      }
    }
    if (!lastUserMsg) {
      return Response.json({ error: 'No preceding user message to regenerate' }, { status: 400 });
    }
    userInput = lastUserMsg.content;
    userMessageRecordId = lastUserMsg.id;
    if (effectiveIdx >= 0) {
      cutoffSeq = allMsgs[effectiveIdx].seq ?? effectiveIdx + 1;
      targetIdsToDelete = allMsgs.slice(effectiveIdx).map((m) => m.id);
    }
  } else if (editMessageId) {
    if (!userInput) {
      return Response.json({ error: 'message required' }, { status: 400 });
    }
    const allMsgs = await prisma.chatMessage.findMany({
      where: { chat_session_id: sessionId },
      orderBy: [{ seq: 'asc' }, { created_at: 'asc' }, { id: 'asc' }],
    });
    let targetIdx = allMsgs.findIndex((m) => m.id === editMessageId);
    if (targetIdx === -1) {
      for (let i = allMsgs.length - 1; i >= 0; i--) {
        if (allMsgs[i].sender === 'user') {
          targetIdx = i;
          break;
        }
      }
    }
    if (targetIdx >= 0) {
      cutoffSeq = allMsgs[targetIdx].seq ?? targetIdx + 1;
      targetIdsToDelete = allMsgs.slice(targetIdx).map((m) => m.id);
    }
  } else {
    if (!userInput) {
      return Response.json({ error: 'message required' }, { status: 400 });
    }
    if (clientMsgId) {
      const existing = await prisma.chatMessage.findUnique({ where: { id: clientMsgId } });
      if (existing) {
        if (existing.chat_session_id !== sessionId) {
          return Response.json({ error: 'clientMsgId belongs to another session' }, { status: 409 });
        }
        reusedExistingUserMsg = true;
        userMessageRecordId = existing.id;
        userInput = existing.content;
      }
    }
  }

  const user = await prisma.userProfile.findFirst();
  const profile = {
    name: user?.display_name ?? 'User',
    persona: user?.persona ?? 'Unknown user.',
    gender: user?.gender ?? undefined,
    responseStyle: user?.response_style ?? undefined,
  };

  if (!regenerateMessageId && !editMessageId && !reusedExistingUserMsg) {
    const seq = await getNextSeq(sessionId);
    const createdUser = await prisma.chatMessage.create({
      data: {
        id: newMsgId,
        chat_session_id: sessionId,
        seq,
        sender: 'user',
        content: userInput,
      },
    });
    userMessageRecordId = createdUser.id;
  }

  const ctx = await assemble({
    sessionId,
    character: session.character,
    user: profile,
    userInput,
    multiActor: multiActive,
    actors: roster,
    addressedActorIds,
    excludeMessageIds: targetIdsToDelete,
  });

  const promptVersion =
    multiActive ? ctx.promptVersion : mode === 'shadow' ? 'legacy-v1-shadow' : 'legacy-v1';

  const llmMessages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
    { role: 'system', content: ctx.system },
    ...ctx.messages,
    ...(ctx.tailReminder ? [{ role: 'system' as const, content: ctx.tailReminder }] : []),
  ];

  const promptHash = hashPrompt(ctx.system, llmMessages);
  const clampedTemp = Math.max(0.1, Math.min(1.5, temperature));
  const userActor = roster.find((a) => a.kind === 'user');
  const stopSeqs =
    multiActive && chatConfig.capabilities.stop && userActor?.display_name
      ? [`\n[${userActor.display_name}]`]
      : undefined;

  const sampler = {
    temperature: clampedTemp,
    minP: 0.08,
    repetitionPenalty: 1.1,
    maxTokens: 160,
    stop: stopSeqs,
    reasoningEffort: chatConfig.capabilities.reasoningEffort ? 'none' : undefined,
  };

  const startedAt = Date.now();
  let streamHandle: Awaited<ReturnType<typeof callChatModelStream>>;
  try {
    streamHandle = await callChatModelStream({
      messages: llmMessages,
      sampler,
      signal: req.signal,
      config: chatConfig,
    });
  } catch (err) {
    const aborted = req.signal.aborted;
    await prisma.generationRun
      .create({
        data: {
          session_id: sessionId,
          provider_kind: 'openai_compatible',
          base_url_host: chatConfig.baseUrlHost,
          requested_model: chatConfig.modelId,
          prompt_version: promptVersion,
          prompt_hash: promptHash,
          sampler,
          total_latency_ms: Date.now() - startedAt,
          error_class: aborted ? 'aborted' : err instanceof Error ? err.name : 'fetch_error',
          cost_usd: null,
          cost_source: 'unknown',
          status: aborted ? 'aborted' : 'failed',
        },
      })
      .catch(() => {});
    return Response.json(
      { error: aborted ? 'Request aborted' : `AI fetch error: ${err instanceof Error ? err.message : String(err)}` },
      { status: aborted ? 499 : 502 }
    );
  }

  const { response: nRes, release } = streamHandle;
  if (!nRes.ok) {
    release();
    const errText = await nRes.text().catch(() => '');
    await prisma.generationRun
      .create({
        data: {
          session_id: sessionId,
          provider_kind: 'openai_compatible',
          base_url_host: chatConfig.baseUrlHost,
          requested_model: chatConfig.modelId,
          prompt_version: promptVersion,
          prompt_hash: promptHash,
          sampler,
          total_latency_ms: Date.now() - startedAt,
          error_class: `http_${nRes.status}`,
          cost_usd: null,
          cost_source: 'unknown',
          status: 'failed',
        },
      })
      .catch(() => {});
    return Response.json({ error: `AI API error: ${errText}` }, { status: 502 });
  }

  const encoder = new TextEncoder();
  const reader = nRes.body!.getReader();
  const dec = new TextDecoder();
  const generationRunId = crypto.randomUUID();

  const stream = new ReadableStream({
    async start(controller) {
      const sendEvent = (payload: unknown) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
      };

      if (isV2) {
        sendEvent({
          type: 'meta',
          clientMsgId: newMsgId,
          actors: roster.map((a) => ({
            id: a.id,
            display_name: a.display_name,
            kind: a.kind,
            status: a.status,
            avatar_url: a.avatar_url,
            color_seed: a.color_seed,
          })),
          promptVersion,
          model: chatConfig.modelId,
          generationRunId,
        });
      }

      const streamParser = isV2 ? createSpeakerStreamParser(roster) : null;
      const lastBlockJsonByOrdinal = new Map<number, string>();

      let full = '';
      let buf = '';
      let firstTokenAt: number | null = null;
      let returnedModel: string | null = null;
      let finishReason: string | null = null;
      let usageRaw: Record<string, unknown> | null = null;
      let streamAborted = false;

      try {
        for (;;) {
          if (req.signal.aborted) {
            streamAborted = true;
            break;
          }
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          const lines = buf.split('\n');
          buf = lines.pop() ?? '';

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith(':')) continue;
            if (trimmed === 'data: [DONE]') continue;
            if (!trimmed.startsWith('data: ')) continue;

            try {
              const parsed = JSON.parse(trimmed.slice(6)) as {
                model?: string;
                usage?: Record<string, unknown>;
                choices?: Array<{ delta?: { content?: string }; finish_reason?: string | null }>;
              };
              if (parsed.model && !returnedModel) returnedModel = parsed.model;
              if (parsed.usage) usageRaw = parsed.usage;
              const fr = parsed.choices?.[0]?.finish_reason;
              if (fr) finishReason = fr;
              const token = parsed.choices?.[0]?.delta?.content;
              if (token) {
                if (firstTokenAt === null) firstTokenAt = Date.now();
                full += token;
                if (isV2) {
                  sendEvent({ type: 'token', token });
                  const step = streamParser!.push(token);
                  for (const blk of step.blocks) {
                    const serialized = `${blk.actorId ?? ''}|${blk.kind}|${blk.displayName}|${blk.content}`;
                    if (lastBlockJsonByOrdinal.get(blk.ordinal) !== serialized) {
                      lastBlockJsonByOrdinal.set(blk.ordinal, serialized);
                      sendEvent({
                        type: 'block',
                        block: {
                          actorId: blk.actorId,
                          displayName: blk.displayName,
                          content: blk.content,
                          ordinal: blk.ordinal,
                          kind: blk.kind,
                          rawLabel: blk.rawLabel,
                          avatarUrl: blk.avatarUrl,
                          colorSeed: blk.colorSeed,
                          initials: blk.initials,
                        },
                      });
                    }
                  }
                } else {
                  sendEvent({ token });
                }
              }
            } catch {
              /* skip unparseable SSE lines */
            }
          }
        }
      } catch (err) {
        if (req.signal.aborted) {
          streamAborted = true;
        } else {
          await prisma.generationRun
            .create({
              data: {
                id: generationRunId,
                session_id: sessionId,
                provider_kind: 'openai_compatible',
                base_url_host: chatConfig.baseUrlHost,
                requested_model: chatConfig.modelId,
                returned_model: returnedModel,
                prompt_version: promptVersion,
                prompt_hash: promptHash,
                sampler,
                ttft_ms: firstTokenAt !== null ? firstTokenAt - startedAt : null,
                total_latency_ms: Date.now() - startedAt,
                error_class: err instanceof Error ? err.name : 'stream_error',
                cost_usd: null,
                cost_source: 'unknown',
                status: 'failed',
              },
            })
            .catch(() => {});
          if (isV2) {
            sendEvent({
              type: 'error',
              error: err instanceof Error ? err.message : 'Stream error',
              retryable: true,
            });
          } else {
            sendEvent({ error: err instanceof Error ? err.message : 'Stream error' });
          }
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
          return;
        }
      } finally {
        release();
      }

      if (streamAborted) {
        await prisma.generationRun
          .create({
            data: {
              id: generationRunId,
              session_id: sessionId,
              provider_kind: 'openai_compatible',
              base_url_host: chatConfig.baseUrlHost,
              requested_model: chatConfig.modelId,
              returned_model: returnedModel,
              prompt_version: promptVersion,
              prompt_hash: promptHash,
              sampler,
              ttft_ms: firstTokenAt !== null ? firstTokenAt - startedAt : null,
              total_latency_ms: Date.now() - startedAt,
              error_class: 'aborted',
              cost_usd: null,
              cost_source: 'unknown',
              status: 'aborted',
            },
          })
          .catch(() => {});
        try {
          controller.close();
        } catch {
          /* already closed */
        }
        return;
      }

      if (full.trim()) {
        const cleaned = sanitizeIncompleteTrailingSentence(full);
        const parsedReply = parseSpeakerBlocks(cleaned, roster);
        const resolvedUsage = resolveUsageCost(usageRaw);
        const promptTokens =
          resolvedUsage.promptTokens > 0
            ? resolvedUsage.promptTokens
            : Math.ceil((ctx.system.length + JSON.stringify(ctx.messages).length) / 4);
        const completionTokens =
          resolvedUsage.completionTokens > 0
            ? resolvedUsage.completionTokens
            : Math.ceil(cleaned.length / 4);
        const costUsd = resolvedUsage.costUsd;
        const costSource = resolvedUsage.costSource;

        const saved = await prisma.$transaction(async (tx) => {
          // Safe rollback on edit/regenerate ONLY after provider succeeded with non-empty text
          let rolledBackSummary = false;
          if (targetIdsToDelete.length > 0) {
            // Mark facts sourced from deleted suffix as deleted (plan §7.1 & §8)
            await tx.userFact.updateMany({
              where: {
                session_id: sessionId,
                source_message_id: { in: targetIdsToDelete },
                status: 'active',
              },
              data: { status: 'deleted' },
            });
            await tx.chatMessage.deleteMany({
              where: { id: { in: targetIdsToDelete }, chat_session_id: sessionId },
            });

            if (cutoffSeq !== null && editMessageId) {
              // Recompute actor presence from surviving events up to cutoffSeq - 1
              await recomputePresenceUpToSeq(sessionId, Math.max(0, cutoffSeq - 1), tx);
              if (session.summary_upto_seq !== null && session.summary_upto_seq >= cutoffSeq) {
                rolledBackSummary = true;
              }
            }
          }

          let nextSeq: number;
          if (editMessageId) {
            const baseSeq = cutoffSeq ?? 1;
            const createdEditedUser = await tx.chatMessage.create({
              data: {
                id: newMsgId,
                chat_session_id: sessionId,
                seq: baseSeq,
                sender: 'user',
                content: userInput,
              },
            });
            userMessageRecordId = createdEditedUser.id;
            nextSeq = baseSeq + 1;
          } else {
            const last = await tx.chatMessage.findFirst({
              where: { chat_session_id: sessionId, seq: { not: null } },
              orderBy: { seq: 'desc' },
              select: { seq: true },
            });
            if (typeof last?.seq === 'number') {
              nextSeq = last.seq + 1;
            } else {
              const count = await tx.chatMessage.count({ where: { chat_session_id: sessionId } });
              nextSeq = count + 1;
            }
          }

          // Register unknown name-shaped labels as provisional NPCs in multi-actor mode
          const newActors: RosterActor[] = [];
          const resolvedBlocks = [...parsedReply.blocks];
          if (multiActive) {
            const unknownMap = new Map<string, RosterActor>();
            for (let i = 0; i < resolvedBlocks.length; i++) {
              const blk = resolvedBlocks[i];
              if (blk.kind === 'unknown_speech' && blk.rawLabel) {
                const key = blk.rawLabel.toLowerCase();
                let npc = unknownMap.get(key);
                if (!npc) {
                  const res = await createNpcActor(
                    sessionId,
                    {
                      displayName: blk.rawLabel,
                      tier: 'background',
                      status: 'present',
                      presenceSource: 'model',
                      confidence: 0.6,
                    },
                    tx,
                    nextSeq
                  );
                  npc = res.actor;
                  unknownMap.set(key, npc);
                  if (!res.reused) newActors.push(npc);
                }
                resolvedBlocks[i] = {
                  ...blk,
                  actorId: npc.id,
                  displayName: npc.display_name,
                  colorSeed: npc.color_seed,
                  initials: getInitials(npc.display_name),
                  // Keep kind as 'unknown_speech' so UI badges it for user merge/confirm!
                  diagnostics: { ...blk.diagnostics, isProvisional: true, displayName: npc.display_name },
                };
              }
            }
          }

          const speakerActorIds = Array.from(
            new Set(resolvedBlocks.map((b) => b.actorId).filter((id): id is string => Boolean(id)))
          );

          await tx.generationRun.create({
            data: {
              id: generationRunId,
              session_id: sessionId,
              provider_kind: 'openai_compatible',
              base_url_host: chatConfig.baseUrlHost,
              requested_model: chatConfig.modelId,
              returned_model: returnedModel,
              prompt_version: promptVersion,
              prompt_hash: promptHash,
              sampler,
              prompt_tokens: promptTokens,
              completion_tokens: completionTokens,
              ttft_ms: firstTokenAt !== null ? firstTokenAt - startedAt : null,
              total_latency_ms: Date.now() - startedAt,
              label_coverage: parsedReply.diagnostics.labelCoverage,
              speaker_actor_ids: speakerActorIds,
              unknown_labels: parsedReply.diagnostics.unknownLabels,
              invalid_user_block: parsedReply.diagnostics.invalidUserBlock,
              finish_reason: finishReason,
              cost_usd: costUsd,
              cost_source: costSource,
              status: 'completed',
            },
          });

          const msg = await tx.chatMessage.create({
            data: {
              chat_session_id: sessionId,
              seq: nextSeq,
              sender: 'assistant',
              content: cleaned,
              parser_version: PARSER_VERSION,
              generation_run_id: generationRunId,
            },
          });

          await tx.generationRun.update({
            where: { id: generationRunId },
            data: { message_id: msg.id },
          });

          const createdBlocks: SpeakerBlock[] = [];
          if (resolvedBlocks.length > 0 && (roster.length > 0 || newActors.length > 0)) {
            for (const b of resolvedBlocks) {
              const row = await tx.messageBlock.create({
                data: {
                  message_id: msg.id,
                  actor_id: b.actorId,
                  ordinal: b.ordinal,
                  kind: b.kind,
                  raw_label: b.rawLabel,
                  content: b.content,
                  diagnostics: b.diagnostics as object,
                },
              });
              createdBlocks.push({
                id: row.id,
                message_id: row.message_id,
                actor_id: row.actor_id,
                ordinal: row.ordinal,
                kind: row.kind as SpeakerBlock['kind'],
                raw_label: row.raw_label,
                content: row.content,
                diagnostics: b.diagnostics,
                display_name: b.displayName,
                avatar_url: b.avatarUrl,
                color_seed: b.colorSeed,
                initials: b.initials,
              });
            }
          }

          // Deterministic actor & scene updates for speakers & user mentions
          let nextScene: SceneStateV1 | null = null;
          if (multiActive) {
            for (const sid of speakerActorIds) {
              const dbA = await tx.sessionActor.findUnique({ where: { id: sid } });
              if (!dbA || dbA.kind === 'user') continue;
              const nextStatus = dbA.status === 'phone' ? 'phone' : 'present';
              await tx.sessionActor.update({
                where: { id: sid },
                data: {
                  speech_count: { increment: 1 },
                  last_seen_seq: nextSeq,
                  ...(dbA.first_seen_seq === null ? { first_seen_seq: nextSeq } : {}),
                  ...(dbA.status !== nextStatus ? { status: nextStatus } : {}),
                },
              });
            }

            const updatedActorRows = await tx.sessionActor.findMany({
              where: { session_id: sessionId },
              orderBy: { sort_order: 'asc' },
            });
            const updatedRoster = updatedActorRows.map(toRosterActor);

            // Bump mention counts for actors mentioned in user input
            const mentionedIds = detectMentionedActorIds(userInput, updatedRoster);
            if (mentionedIds.length > 0) {
              await tx.sessionActor.updateMany({
                where: { id: { in: mentionedIds } },
                data: { mention_count: { increment: 1 } },
              });
            }

            const baseScene = parseSceneStateJson(session.scene_state, session.current_state, updatedRoster);
            const presentIds = updatedRoster
              .filter((a) => a.status === 'present' || a.status === 'phone')
              .map((a) => a.id);
            const offscreenIds = updatedRoster
              .filter((a) => a.status === 'offscreen' || a.status === 'nearby')
              .map((a) => a.id);

            nextScene = {
              ...baseScene,
              present_actor_ids: presentIds,
              offscreen_actor_ids: offscreenIds,
              last_speaker_actor_ids: speakerActorIds,
              last_seq: nextSeq,
            };

            await tx.chatSession.update({
              where: { id: sessionId },
              data: {
                scene_state: nextScene as unknown as Prisma.InputJsonValue,
                scene_version: { increment: 1 },
                scene_last_seq: nextSeq,
                current_state: sceneStateToLegacyString(nextScene, updatedRoster),
                ...(rolledBackSummary
                  ? {
                      global_summary: null,
                      summary_json: Prisma.DbNull,
                      summary_upto_seq: null,
                      summary_upto_msg_id: null,
                      msg_since_summary: 0,
                    }
                  : { msg_since_summary: { increment: 1 } }),
                total_prompt_tokens: { increment: promptTokens },
                total_completion_tokens: { increment: completionTokens },
                ...(costUsd !== null ? { total_cost_usd: { increment: costUsd } } : {}),
                updated_at: new Date(),
              },
            });
          } else {
            await tx.chatSession.update({
              where: { id: sessionId },
              data: {
                ...(rolledBackSummary
                  ? {
                      global_summary: null,
                      summary_upto_seq: null,
                      summary_upto_msg_id: null,
                      msg_since_summary: 0,
                    }
                  : { msg_since_summary: { increment: 1 } }),
                total_prompt_tokens: { increment: promptTokens },
                total_completion_tokens: { increment: completionTokens },
                ...(costUsd !== null ? { total_cost_usd: { increment: costUsd } } : {}),
                updated_at: new Date(),
              },
            });
          }

          return { msg, createdBlocks, newActors, nextScene, speakerActorIds };
        });

        const usagePayload = {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          cost_usd: costUsd,
          cost_source: costSource,
        };

        if (isV2) {
          sendEvent({
            type: 'final',
            messageId: saved.msg.id,
            seq: saved.msg.seq ?? undefined,
            content: cleaned,
            blocks: saved.createdBlocks,
            newActors: saved.newActors,
            scene: saved.nextScene,
          });
          sendEvent({
            type: 'usage',
            messageId: saved.msg.id,
            usage: usagePayload,
          });
        } else {
          sendEvent({
            messageId: saved.msg.id,
            usage: usagePayload,
          });
          sendEvent({ final: cleaned });
        }

        // Sequential post-turn background jobs (serialized by utility queue when sharing endpoint).
        void (async () => {
          try {
            if (multiActive) {
              await updateStructuredSceneState({
                sessionId,
                lastSeq: saved.msg.seq ?? 0,
                lastSpeakerActorIds: saved.speakerActorIds,
                userInput,
                assistantReply: cleaned,
              });
            } else {
              await updateSceneState(sessionId, session.current_state, userInput, cleaned);
            }
          } catch (e) {
            console.error('[chat] scene update failed:', e);
          }

          try {
            if (multiActive) {
              const latestRoster = await getSessionRoster(sessionId);
              const presentIds = latestRoster
                .filter((a) => a.status === 'present' || a.status === 'phone')
                .map((a) => a.id);
              await extractAndStoreActorFacts({
                userId: user?.id ?? 'me',
                characterId: session.character_id,
                sessionId,
                userMessageId: userMessageRecordId,
                assistantMessageId: saved.msg.id,
                userInput,
                assistantBlocks: saved.createdBlocks,
                roster: latestRoster,
                presentActorIds: presentIds,
              });
              await maybeCompressSummaryAsync({
                sessionId,
                roster: latestRoster,
                userName: profile.name,
              });
            } else {
              const latestUserDesc = await prisma.chatMessage.findMany({
                where: { chat_session_id: sessionId, sender: 'user' },
                orderBy: [{ seq: 'desc' }, { created_at: 'desc' }],
                take: 8,
              });
              const latestUserAsc = latestUserDesc.reverse();
              await extractAndStoreFacts(
                user?.id ?? 'me',
                session.character_id,
                latestUserAsc.map((m) => m.content),
                sessionId
              );
            }
          } catch (e) {
            console.error('[chat] fact/summary job failed:', e);
          }

          if (!session.title || session.title === 'Chat Baru' || session.title === 'Perkenalan') {
            try {
              const newTitle = await generateTitle(session.character.name, userInput, cleaned);
              if (newTitle) {
                await prisma.chatSession.update({ where: { id: sessionId }, data: { title: newTitle } });
              }
            } catch (e) {
              console.error('[chat] title generation failed:', e);
            }
          }
        })();

        void userMessageRecordId;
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
