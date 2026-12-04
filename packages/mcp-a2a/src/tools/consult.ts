import { z } from 'zod';
import { type GatewayClient, GatewayHttpError } from '../gateway-client.js';
import type { ReplyResponse } from '../types.js';

interface InitiateResponse {
  conversation_id: string;
  message_id: string;
  status: 'sent' | 'failed';
  error?: string;
}

export interface AskInput {
  peerId: string;
  question: string;
  codeContext?: string;
  language?: string;
  waitSeconds: number;
}

export interface AskResult {
  status: 'answered' | 'pending' | 'failed';
  conversationId: string;
  messageId: string;
  answer?: string;
  error?: string;
}

const deliveryFailure = z.object({
  status: z.literal('failed'),
  conversation_id: z.string().min(1),
  message_id: z.string().min(1),
  error: z.string(),
});

function decodeDeliveryFailure(error: unknown): InitiateResponse {
  if (error instanceof GatewayHttpError && error.status === 502) {
    let body: unknown;
    try {
      body = JSON.parse(error.responseText);
    } catch {
      throw error;
    }
    const parsed = deliveryFailure.safeParse(body);
    if (parsed.success) return parsed.data;
  }
  throw error;
}

export async function askAgent(client: GatewayClient, input: AskInput): Promise<AskResult> {
  const peer = encodeURIComponent(input.peerId);
  const initiated = await client
    .post<InitiateResponse>(`/api/v1/consult/${peer}`, {
      question: input.question,
      code_context: input.codeContext,
      language: input.language,
    })
    .catch(decodeDeliveryFailure);

  const handle = { conversationId: initiated.conversation_id, messageId: initiated.message_id };

  if (initiated.status === 'failed') {
    return { status: 'failed', ...handle, error: initiated.error };
  }

  if (input.waitSeconds <= 0) {
    return { status: 'pending', ...handle };
  }

  const reply = await client.get<ReplyResponse>(
    `/api/v1/consult/${encodeURIComponent(handle.conversationId)}/reply?after=${encodeURIComponent(handle.messageId)}&wait=${input.waitSeconds}`,
  );
  if (reply.status === 'answered') {
    return { status: 'answered', ...handle, answer: reply.message?.content ?? '' };
  }
  return { status: 'pending', ...handle };
}

// A follow-up reuses the per-peer consult thread (the gateway keeps one
// conversation per peer), so it is the same operation keyed by peerId.
export const followUp = askAgent;

export async function getConversation(
  client: GatewayClient,
  conversationId: string,
): Promise<unknown> {
  return client.get(`/api/v1/consult/${encodeURIComponent(conversationId)}`);
}
