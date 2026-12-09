import * as Ably from '@ably/pubsub-core';

import { Headers } from './headers.js';

/**
 * Exposes the agents option in the Ably Realtime client for typescript.
 * @internal
 */
export interface RealtimeWithOptions extends Ably.PubSubRealtimeClient {
  options: {
    agents?: Record<string, string | undefined>;
  };
}

/**
 * Exposes the channelOptions property in the Ably Realtime channel for typescript.
 * @internal
 */
export interface RealtimeChannelWithOptions extends Ably.RealtimeChannel {
  channelOptions: Ably.ChannelOptions;
}

/**
 * Represents the typed shape of the `extras` object on Ably realtime messages,
 * presence messages, and annotations. Ably's types declare `extras` as `any`,
 * so this interface provides a concrete type for the fields we use.
 * @internal
 */
export interface RealtimeExtras {
  headers?: Headers;
  userClaim?: string;
}

/**
 * Safely extracts the `extras` object from an Ably message, presence message,
 * or annotation. Returns an empty object if `extras` is not a valid object.
 * @param extras The raw extras value from an Ably message.
 * @returns The typed extras object.
 * @internal
 */
export const realtimeExtras = (extras: unknown): RealtimeExtras => {
  if (!extras || typeof extras !== 'object') {
    return {};
  }
  const raw = extras as Record<string, unknown>;
  const result: RealtimeExtras = {};
  if (raw.headers && typeof raw.headers === 'object') {
    result.headers = raw.headers as RealtimeExtras['headers'];
  }
  if (typeof raw.userClaim === 'string') {
    result.userClaim = raw.userClaim;
  }
  return result;
};

/**
 * Applies a `message.patch` to the message it patches, returning a new message that looks like the latest
 * `message.update`. This is the signature of the Pub/Sub SDK's static `Message.applyPatch`.
 * @internal
 */
export type ApplyMessagePatch = (message: Ably.Message, patch: Ably.InboundMessage) => Ably.Message;

/**
 * Finds the Pub/Sub SDK's `Message.applyPatch` for a realtime client.
 *
 * `@ably/pubsub-core`, the only Pub/Sub package this SDK imports, carries no implementation of it. The clients
 * created by `@ably/pubsub-device` and `@ably/pubsub-server` expose the `Message` statics on their class, so it is
 * read from there. A modular client does not expose them, in which case this returns `undefined`.
 * @param realtime The realtime client.
 * @returns The function that applies a patch, or `undefined` if the client does not provide one.
 * @internal
 */
export const resolveApplyMessagePatch = (realtime: Ably.PubSubRealtimeClient): ApplyMessagePatch | undefined => {
  const clientClass = (realtime as unknown as { constructor?: { Message?: { applyPatch?: unknown } } }).constructor;
  const applyPatch = clientClass?.Message?.applyPatch;
  return typeof applyPatch === 'function' ? (applyPatch as ApplyMessagePatch) : undefined;
};
