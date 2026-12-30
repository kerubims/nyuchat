import type { Prisma, SessionActor } from '@prisma/client';

import { toRosterActor } from '../actors';
import { parseSpeakerBlocks, SPEAKER_PARSER_VERSION } from './speakerParser';

type Tx = Prisma.TransactionClient;

export async function lockSession(tx: Tx, sessionId: string): Promise<void> {
  await tx.$queryRaw`select id from chatsession where id = ${sessionId} for update`;
}

export async function nextMessageSeq(tx: Tx, sessionId: string): Promise<number> {
  const aggregate = await tx.chatMessage.aggregate({
    where: { chat_session_id: sessionId },
    _max: { seq: true },
  });
  return (aggregate._max.seq ?? 0) + 1;
}

export async function persistMessageBlocks(
  tx: Tx,
  args: {
    messageId: string;
    content: string;
    actors: SessionActor[];
  }
) {
  const parsed = parseSpeakerBlocks(args.content, {
    actors: args.actors.map(toRosterActor),
  });

  await tx.messageBlock.deleteMany({ where: { message_id: args.messageId } });
  if (parsed.blocks.length) {
    await tx.messageBlock.createMany({
      data: parsed.blocks.map((block) => ({
        message_id: args.messageId,
        actor_id: block.actorId,
        ordinal: block.ordinal,
        kind: block.kind,
        raw_label: block.rawLabel,
        content: block.content,
        diagnostics: block.diagnostics as Prisma.InputJsonValue,
      })),
    });
  }
  await tx.chatMessage.update({
    where: { id: args.messageId },
    data: { parser_version: SPEAKER_PARSER_VERSION },
  });

  return parsed;
}
