import * as Ably from '@ably/pubsub-core';
import { Message as PubSubMessage } from '@ably/pubsub-device';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ChatMessageAction } from '../../src/core/events.ts';
import { Logger } from '../../src/core/logger.ts';
import { DefaultMessage, emptyMessageReactions, Message } from '../../src/core/message.ts';
import { MessagePatchApplier, MessagePatchApplierParams } from '../../src/core/message-patches.ts';
import { ApplyMessagePatch } from '../../src/core/realtime-extensions.ts';
import { makeTestLogger } from '../helper/logger.ts';

const serialA = '01672531200000-001@abcdefghij';
const serialB = '01672531200000-002@abcdefghij';
const serialC = '01672531200000-003@abcdefghij';

// The version serial of the n-th change to a message
const version = (serial: string, n: number): string => `${serial}:${String(n).padStart(3, '0')}`;

const rawMessage = (
  serial: string,
  text: string,
  action: string = ChatMessageAction.MessageCreate,
  versionNumber?: number,
): Ably.InboundMessage =>
  ({
    name: 'chat.message',
    clientId: 'agent',
    serial,
    action,
    timestamp: 1672531200000,
    data: { text, metadata: {} },
    extras: { headers: {} },
    version: {
      serial: versionNumber === undefined ? serial : version(serial, versionNumber),
      timestamp: 1672531200000 + (versionNumber ?? 0),
    },
    annotations: { summary: {} },
  }) as Ably.InboundMessage;

const appendPatch = (serial: string, versionNumber: number, text: string): Ably.InboundMessage =>
  ({
    serial,
    action: 'message.patch',
    timestamp: 1672531200000 + versionNumber,
    version: { serial: version(serial, versionNumber), timestamp: 1672531200000 + versionNumber, clientId: 'agent' },
    patches: { data: [{ op: 'append', path: '/text', data: text }] },
    annotations: { summary: {} },
  }) as Ably.InboundMessage;

const storedMessage = (
  serial: string,
  text: string,
  versionNumber: number,
  action: ChatMessageAction = ChatMessageAction.MessageUpdate,
): Message =>
  new DefaultMessage({
    serial,
    clientId: 'agent',
    text,
    metadata: {},
    headers: { model: 'test' },
    userClaim: 'claim',
    action,
    version: { serial: version(serial, versionNumber), timestamp: new Date(1672531200000 + versionNumber) },
    timestamp: new Date(1672531200000),
    reactions: emptyMessageReactions(),
  });

interface TestContext {
  logger: Logger;
  fetchLatest: ReturnType<typeof vi.fn<(serial: string) => Promise<Message>>>;
  onPatched: ReturnType<typeof vi.fn<(message: Message) => void>>;
  patched: Message[];
  makeApplier: (params?: Partial<MessagePatchApplierParams>) => MessagePatchApplier;
}

describe('MessagePatchApplier', () => {
  beforeEach<TestContext>((context) => {
    context.logger = makeTestLogger();
    context.patched = [];
    context.fetchLatest = vi.fn<(serial: string) => Promise<Message>>();
    context.onPatched = vi.fn((message: Message) => {
      context.patched.push(message);
    });
    context.makeApplier = (params) =>
      new MessagePatchApplier({
        applyPatch: PubSubMessage.applyPatch.bind(PubSubMessage) as ApplyMessagePatch,
        fetchLatest: context.fetchLatest,
        onPatched: context.onPatched,
        logger: context.logger,
        recoveryDelaysMs: [0, 1, 1],
        ...params,
      });
  });

  describe('cache', () => {
    it<TestContext>('evicts the least recently used message when full', async (context) => {
      const applier = context.makeApplier({ maxCachedMessages: 2 });
      context.fetchLatest.mockRejectedValue(new Ably.ErrorInfo('not found', 40400, 404));

      applier.handleMessage(rawMessage(serialA, 'a'));
      applier.handleMessage(rawMessage(serialB, 'b'));
      // Patching A makes B the least recently used
      applier.handlePatch(appendPatch(serialA, 1, '1'));
      applier.handleMessage(rawMessage(serialC, 'c'));

      expect(applier.size).toBe(2);
      expect(context.patched.map((m) => m.text)).toEqual(['a1']);

      // A is still cached, so it is patched without a fetch
      applier.handlePatch(appendPatch(serialA, 2, '2'));
      expect(context.patched.map((m) => m.text)).toEqual(['a1', 'a12']);
      expect(context.fetchLatest).not.toHaveBeenCalled();

      // B was evicted, so a patch for it is not applied to anything, and the latest version is fetched instead
      applier.handlePatch(appendPatch(serialB, 1, '1'));
      expect(context.fetchLatest).toHaveBeenCalledExactlyOnceWith(serialB);
      await vi.waitFor(() => {
        expect(applier.size).toBe(2);
      });
      expect(context.patched).toHaveLength(2);
    });

    it<TestContext>('does not cache a message that has no serial', (context) => {
      const applier = context.makeApplier();

      applier.handleMessage({ ...rawMessage(serialA, 'a'), serial: undefined });

      expect(applier.size).toBe(0);
    });

    it<TestContext>('treats a message with no version serial as its first version', (context) => {
      const applier = context.makeApplier();
      applier.handleMessage({ ...rawMessage(serialA, 'a'), version: {} });

      applier.handlePatch(appendPatch(serialA, 1, '1'));

      expect(context.patched.map((m) => m.text)).toEqual(['a1']);
    });

    it<TestContext>('forgets every message when cleared', (context) => {
      const applier = context.makeApplier();
      applier.handleMessage(rawMessage(serialA, 'a'));
      applier.handleMessage(rawMessage(serialB, 'b'));

      applier.clear();

      expect(applier.size).toBe(0);
    });

    it<TestContext>('skips patches after an action that does not carry the whole message', (context) => {
      const applier = context.makeApplier();
      applier.handleMessage(rawMessage(serialA, 'a'));
      applier.handleMessage(rawMessage(serialA, 'ignored', 'message.append', 1));

      applier.handlePatch(appendPatch(serialA, 2, '2'));

      expect(context.onPatched).not.toHaveBeenCalled();
      expect(context.fetchLatest).not.toHaveBeenCalled();
    });
  });

  describe('patches that cannot be ordered', () => {
    it.each([
      ['no serial', { serial: undefined }],
      ['no version serial', { version: { timestamp: 1 } }],
    ])('ignores a patch with %s', (_, overrides) => {
      const context = {
        fetchLatest: vi.fn<(serial: string) => Promise<Message>>(),
        onPatched: vi.fn<(message: Message) => void>(),
      };
      const applier = new MessagePatchApplier({
        applyPatch: PubSubMessage.applyPatch.bind(PubSubMessage) as ApplyMessagePatch,
        fetchLatest: context.fetchLatest,
        onPatched: context.onPatched,
        logger: makeTestLogger(),
      });
      applier.handleMessage(rawMessage(serialA, 'a'));

      applier.handlePatch({ ...appendPatch(serialA, 1, '1'), ...overrides } as Ably.InboundMessage);

      expect(context.onPatched).not.toHaveBeenCalled();
      expect(context.fetchLatest).not.toHaveBeenCalled();
    });
  });

  describe('client without Message.applyPatch', () => {
    it<TestContext>('ignores patches and warns once', (context) => {
      const warn = vi.spyOn(context.logger, 'warn');
      const applier = context.makeApplier({ applyPatch: undefined });
      applier.handleMessage(rawMessage(serialA, 'a'));

      applier.handlePatch(appendPatch(serialA, 1, '1'));
      applier.handlePatch(appendPatch(serialA, 2, '2'));

      expect(context.onPatched).not.toHaveBeenCalled();
      expect(context.fetchLatest).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
    });
  });

  describe('recovery', () => {
    it<TestContext>('retries the fetch until the stored message has caught up with the patch', async (context) => {
      const applier = context.makeApplier();
      // The first two fetches return a version older than the patch that started the recovery
      context.fetchLatest
        .mockResolvedValueOnce(storedMessage(serialA, 'a', 1))
        .mockResolvedValueOnce(storedMessage(serialA, 'ab', 2))
        .mockResolvedValueOnce(storedMessage(serialA, 'abcd', 4));

      applier.handlePatch(appendPatch(serialA, 3, 'c'));
      applier.handlePatch(appendPatch(serialA, 4, 'd'));
      applier.handlePatch(appendPatch(serialA, 5, 'e'));

      await vi.waitFor(() => {
        expect(context.onPatched).toHaveBeenCalledTimes(1);
      });
      expect(context.fetchLatest).toHaveBeenCalledTimes(3);
      // Only the patch newer than the stored version is applied to it
      expect(context.patched[0]?.text).toBe('abcde');
      expect(context.patched[0]?.version.serial).toBe(version(serialA, 5));
      expect(context.patched[0]?.headers).toEqual({ model: 'test' });
      expect(context.patched[0]?.userClaim).toBe('claim');

      applier.handlePatch(appendPatch(serialA, 6, 'f'));
      expect(context.patched[1]?.text).toBe('abcdef');
      expect(context.fetchLatest).toHaveBeenCalledTimes(3);
    });

    it<TestContext>('emits the stored message when no held patch is newer than it', async (context) => {
      const applier = context.makeApplier();
      const stored = storedMessage(serialA, 'abc', 3);
      context.fetchLatest.mockResolvedValueOnce(stored);

      applier.handlePatch(appendPatch(serialA, 3, 'c'));

      await vi.waitFor(() => {
        expect(context.onPatched).toHaveBeenCalledExactlyOnceWith(stored);
      });
    });

    it<TestContext>('gives up when the stored message never catches up, and skips patches until a full update', async (context) => {
      const error = vi.spyOn(context.logger, 'error');
      const applier = context.makeApplier();
      context.fetchLatest.mockResolvedValue(storedMessage(serialA, 'a', 1));

      applier.handlePatch(appendPatch(serialA, 3, 'c'));

      await vi.waitFor(() => {
        expect(error).toHaveBeenCalledTimes(1);
      });
      expect(context.fetchLatest).toHaveBeenCalledTimes(3);
      expect(applier.size).toBe(1);

      // Text that might be missing changes is never emitted, and no further fetches are made
      applier.handlePatch(appendPatch(serialA, 4, 'd'));
      expect(context.onPatched).not.toHaveBeenCalled();
      expect(context.fetchLatest).toHaveBeenCalledTimes(3);

      // A full update makes the message patchable again
      applier.handleMessage(rawMessage(serialA, 'abcde', ChatMessageAction.MessageUpdate, 5));
      applier.handlePatch(appendPatch(serialA, 6, 'f'));
      expect(context.patched.map((m) => m.text)).toEqual(['abcdef']);
    });

    it<TestContext>('gives up when a retried fetch fails', async (context) => {
      const error = vi.spyOn(context.logger, 'error');
      const applier = context.makeApplier();
      context.fetchLatest
        .mockResolvedValueOnce(storedMessage(serialA, 'a', 1))
        .mockRejectedValueOnce(new Ably.ErrorInfo('server error', 50000, 500));

      applier.handlePatch(appendPatch(serialA, 3, 'c'));

      await vi.waitFor(() => {
        expect(error).toHaveBeenCalledTimes(1);
      });
      expect(context.fetchLatest).toHaveBeenCalledTimes(2);
      expect(context.onPatched).not.toHaveBeenCalled();
    });

    it<TestContext>('skips patches for a message that was fetched as deleted', async (context) => {
      const applier = context.makeApplier();
      context.fetchLatest.mockResolvedValueOnce(storedMessage(serialA, 'a', 9, ChatMessageAction.MessageDelete));

      applier.handlePatch(appendPatch(serialA, 3, 'c'));
      await vi.waitFor(() => {
        expect(applier.size).toBe(1);
      });
      applier.handlePatch(appendPatch(serialA, 4, 'd'));

      expect(context.onPatched).not.toHaveBeenCalled();
      expect(context.fetchLatest).toHaveBeenCalledTimes(1);
    });

    it<TestContext>('emits the last good version when a held patch cannot be applied to the fetched message', async (context) => {
      const applier = context.makeApplier();
      context.fetchLatest.mockResolvedValueOnce(storedMessage(serialA, 'abc', 3));

      applier.handlePatch(appendPatch(serialA, 3, 'c'));
      applier.handlePatch(appendPatch(serialA, 4, 'd'));
      applier.handlePatch({
        ...appendPatch(serialA, 5, 'e'),
        patches: { data: [{ op: 'append', path: '/missing', data: 'e' }] },
      });
      applier.handlePatch(appendPatch(serialA, 6, 'f'));

      await vi.waitFor(() => {
        expect(context.onPatched).toHaveBeenCalledTimes(1);
      });
      expect(context.patched[0]?.text).toBe('abcd');

      // Later patches would apply to text with a change missing, so they are skipped
      applier.handlePatch(appendPatch(serialA, 7, 'g'));
      expect(context.onPatched).toHaveBeenCalledTimes(1);
      expect(context.fetchLatest).toHaveBeenCalledTimes(1);
    });

    it<TestContext>('does not fetch again when a patch cannot be applied to a fetched message', async (context) => {
      const applier = context.makeApplier();
      context.fetchLatest.mockResolvedValueOnce(storedMessage(serialA, 'abc', 3));
      applier.handlePatch(appendPatch(serialA, 3, 'c'));
      await vi.waitFor(() => {
        expect(context.onPatched).toHaveBeenCalledTimes(1);
      });

      applier.handlePatch({
        ...appendPatch(serialA, 4, 'd'),
        patches: { data: [{ op: 'append', path: '/missing', data: 'd' }] },
      });
      applier.handlePatch(appendPatch(serialA, 5, 'e'));

      expect(context.onPatched).toHaveBeenCalledTimes(1);
      expect(context.fetchLatest).toHaveBeenCalledTimes(1);
    });

    it<TestContext>('lets a full update that is newer than the held patches take over from the fetch', async (context) => {
      const applier = context.makeApplier();
      let resolveFetch: (message: Message) => void = () => {};
      context.fetchLatest.mockReturnValueOnce(
        new Promise<Message>((resolve) => {
          resolveFetch = resolve;
        }),
      );

      applier.handlePatch(appendPatch(serialA, 3, 'c'));
      applier.handleMessage(rawMessage(serialA, 'abcd', ChatMessageAction.MessageUpdate, 4));
      applier.handlePatch(appendPatch(serialA, 5, 'e'));
      expect(context.patched.map((m) => m.text)).toEqual(['abcde']);

      // The fetch result is no longer wanted
      resolveFetch(storedMessage(serialA, 'abc', 3));
      await Promise.resolve();
      await Promise.resolve();
      expect(context.onPatched).toHaveBeenCalledTimes(1);

      applier.handlePatch(appendPatch(serialA, 6, 'f'));
      expect(context.patched.map((m) => m.text)).toEqual(['abcde', 'abcdef']);
    });

    it<TestContext>('gives up when a full update that is older than the held patches arrives', async (context) => {
      const applier = context.makeApplier();
      let resolveFetch: (message: Message) => void = () => {};
      context.fetchLatest.mockReturnValueOnce(
        new Promise<Message>((resolve) => {
          resolveFetch = resolve;
        }),
      );

      applier.handlePatch(appendPatch(serialA, 3, 'c'));
      applier.handlePatch(appendPatch(serialA, 5, 'e'));
      // Versions are arriving out of order, so the held patches may not be every change after the stored version
      applier.handleMessage(rawMessage(serialA, 'abcd', ChatMessageAction.MessageUpdate, 4));
      resolveFetch(storedMessage(serialA, 'abc', 3));
      await Promise.resolve();
      await Promise.resolve();
      applier.handlePatch(appendPatch(serialA, 6, 'f'));

      expect(context.onPatched).not.toHaveBeenCalled();
      expect(context.fetchLatest).toHaveBeenCalledTimes(1);

      // A full update that is newer than them makes the message patchable again
      applier.handleMessage(rawMessage(serialA, 'abcdefg', ChatMessageAction.MessageUpdate, 7));
      applier.handlePatch(appendPatch(serialA, 8, 'h'));
      expect(context.patched.map((m) => m.text)).toEqual(['abcdefgh']);
    });

    it<TestContext>('abandons a fetch that is waiting to retry when cleared', async (context) => {
      const applier = context.makeApplier({ recoveryDelaysMs: [0, 60_000] });
      context.fetchLatest.mockResolvedValue(storedMessage(serialA, 'a', 1));

      applier.handlePatch(appendPatch(serialA, 3, 'c'));
      await vi.waitFor(() => {
        expect(context.fetchLatest).toHaveBeenCalledTimes(1);
      });
      // Let the recovery reach its wait before the second attempt
      await new Promise((resolve) => setTimeout(resolve, 5));
      applier.clear();
      await new Promise((resolve) => setTimeout(resolve, 5));

      expect(context.fetchLatest).toHaveBeenCalledTimes(1);
      expect(context.onPatched).not.toHaveBeenCalled();
      expect(applier.size).toBe(0);
    });

    it<TestContext>('abandons a failed fetch that was in flight when cleared', async (context) => {
      const applier = context.makeApplier();
      let rejectFetch: (error: Error) => void = () => {};
      context.fetchLatest.mockReturnValueOnce(
        new Promise<Message>((_, reject) => {
          rejectFetch = reject;
        }),
      );

      applier.handlePatch(appendPatch(serialA, 3, 'c'));
      applier.clear();
      rejectFetch(new Ably.ErrorInfo('timeout', 50003, 500) as unknown as Error);
      await new Promise((resolve) => setTimeout(resolve, 5));

      expect(applier.size).toBe(0);
      expect(context.onPatched).not.toHaveBeenCalled();
    });
  });
});
