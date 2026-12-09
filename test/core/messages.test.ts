import * as Ably from '@ably/pubsub-core';
import { RealtimeChannel } from '@ably/pubsub-core';
import { createClient } from '@ably/pubsub-device';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ChatApi, HistoryQueryParams } from '../../src/core/chat-api.ts';
import { ErrorCode } from '../../src/core/errors.ts';
import {
  ChatMessageAction,
  ChatMessageEvent,
  ChatMessageEventType,
  MessageReactionType,
} from '../../src/core/events.ts';
import { DefaultMessage, emptyMessageReactions, Message } from '../../src/core/message.ts';
import { DefaultMessages, OrderBy } from '../../src/core/messages.ts';
import { Room } from '../../src/core/room.ts';
import {
  channelEventEmitter,
  ChannelEventEmitterReturnType,
  channelStateEventEmitter,
  ChannelStateEventEmitterReturnType,
} from '../helper/channel.ts';
import { makeTestLogger } from '../helper/logger.ts';
import { mockReturningPromiseNull, withAsyncTimeout } from '../helper/promise.ts';
import { waitForUnsubscribeTimes } from '../helper/realtime-subscriptions.ts';
import { makeRandomRoom } from '../helper/room.ts';

interface TestContext {
  realtime: Ably.PubSubRealtimeClient;
  chatApi: ChatApi;
  emulateBackendStateChange: ChannelStateEventEmitterReturnType;
  emulateBackendPublish: ChannelEventEmitterReturnType<Partial<Ably.InboundMessage>>;
  room: Room;
}

interface MockPaginatedResult {
  items: Message[];

  first(): Promise<Ably.PaginatedResult<Message>>;

  next(): Promise<Ably.PaginatedResult<Message> | null>;

  current(): Promise<Ably.PaginatedResult<Message>>;

  hasNext(): boolean;

  isLast(): boolean;
}

const mockPaginatedResultWithItems = async (items: Message[]): Promise<MockPaginatedResult> =>
  await Promise.resolve({
    items,
    first: async () => mockPaginatedResultWithItems(items),
    next: mockReturningPromiseNull(),
    current: async () => mockPaginatedResultWithItems(items),
    hasNext: () => false,
    isLast: () => true,
  });

vi.mock('@ably/pubsub-device');

describe('Messages', () => {
  beforeEach<TestContext>((context) => {
    context.realtime = createClient({ clientId: 'clientId', key: 'key' });
    context.chatApi = new ChatApi(context.realtime, makeTestLogger(), false);
    context.room = makeRandomRoom({ chatApi: context.chatApi, realtime: context.realtime });
    const channel = context.room.channel;
    context.emulateBackendPublish = channelEventEmitter(channel);
    context.emulateBackendStateChange = channelStateEventEmitter(channel);
  });

  describe('sending messages', () => {
    it<TestContext>('should be able to send message and get it back from response', async (context) => {
      const { chatApi } = context;
      const timestamp = Date.now();
      const serial = 'abcdefghij@' + String(timestamp) + '-123';
      vi.spyOn(chatApi, 'sendMessage').mockResolvedValue({
        serial: serial,
        timestamp: timestamp,
        text: 'hello there',
        clientId: 'clientId',
        action: ChatMessageAction.MessageCreate,
        metadata: {},
        headers: {},
        version: {
          serial: serial,
          timestamp: timestamp,
        },
        reactions: emptyMessageReactions(),
      });

      const messagePromise = context.room.messages.send({ text: 'hello there' });

      const message = await messagePromise;

      expect(message).toEqual(
        expect.objectContaining({
          serial: serial,
          text: 'hello there',
          clientId: 'clientId',
          timestamp: new Date(timestamp),
        }),
      );
    });

    it<TestContext>('should be able to send message with headers and metadata and get it back from response', async (context) => {
      const { chatApi, realtime } = context;
      const timestamp = Date.now();
      const serial = 'abcdefghij@' + String(timestamp) + '-123';
      const headers = { something: 'else', abc: '123' };
      const metadata = { hello: { name: 'world', more: ['nested', true] }, 'meta-abc': 'abc', '123': 456, pi: 3.14 };
      vi.spyOn(chatApi, 'sendMessage').mockResolvedValue({
        serial: serial,
        timestamp: timestamp,
        text: 'hello there',
        clientId: 'clientId',
        action: ChatMessageAction.MessageCreate,
        metadata: metadata,
        headers: headers,
        version: {
          serial: serial,
          timestamp: timestamp,
        },
        reactions: emptyMessageReactions(),
      });

      const room = makeRandomRoom({ chatApi, realtime });
      const messagePromise = room.messages.send({
        text: 'hello there',
        headers: headers,
        metadata: metadata,
      });

      const message = await messagePromise;

      expect(message).toEqual(
        expect.objectContaining({
          serial: serial,
          text: 'hello there',
          clientId: 'clientId',
          timestamp: new Date(timestamp),
          headers: { something: 'else', abc: '123' },
          metadata: { hello: { name: 'world', more: ['nested', true] }, 'meta-abc': 'abc', '123': 456, pi: 3.14 },
        }),
      );
    });
  });

  describe('deleting messages', () => {
    // CHA-M9f
    describe.each([
      ['undefined', undefined],
      ['null', null],
      ['empty string', ''],
    ])('when serial is %s', (_, serial: unknown) => {
      it<TestContext>('should throw InvalidArgument error', async (context) => {
        await expect(context.room.messages.delete(serial as string)).rejects.toBeErrorInfoWithCode(
          ErrorCode.InvalidArgument,
        );
      });
    });

    it<TestContext>('should be able to delete a message and get it back from response', async (context) => {
      const { chatApi } = context;
      const sendTimestamp = Date.now();
      const sendSerial = '01672531200001-123@abcdefghij:0';
      vi.spyOn(chatApi, 'sendMessage').mockResolvedValue({
        serial: sendSerial,
        timestamp: sendTimestamp,
        text: 'hello there',
        clientId: 'clientId',
        action: ChatMessageAction.MessageCreate,
        metadata: {},
        headers: {},
        version: {
          serial: sendSerial,
          timestamp: sendTimestamp,
        },
        reactions: emptyMessageReactions(),
      });

      const deleteTimestamp = Date.now();
      vi.spyOn(chatApi, 'deleteMessage').mockResolvedValue({
        serial: sendSerial,
        clientId: 'clientId',
        text: 'hello there',
        metadata: {},
        headers: {},
        action: ChatMessageAction.MessageDelete,
        version: {
          serial: '01672531200001-123@abcdefghij:0',
          timestamp: deleteTimestamp,
          clientId: 'clientId',
          description: undefined,
          metadata: undefined,
        },
        timestamp: sendTimestamp,
        reactions: emptyMessageReactions(),
      });

      const message1 = await context.room.messages.send({ text: 'hello there' });
      const deleteMessage1 = await context.room.messages.delete(message1.serial);

      expect(deleteMessage1).toEqual(
        expect.objectContaining({
          serial: sendSerial,
          text: 'hello there',
          clientId: 'clientId',
          timestamp: new Date(sendTimestamp),
        }),
      );
    });

    it<TestContext>('should be able to delete a message with object containing serial', async (context) => {
      const { room } = context;
      const { chatApi } = context;
      const sendTimestamp = Date.now();
      const sendSerial = '01672531200001-123@abcdefghij:0';
      vi.spyOn(chatApi, 'sendMessage').mockResolvedValue({
        serial: sendSerial,
        timestamp: sendTimestamp,
        text: 'hello there',
        clientId: 'clientId',
        action: ChatMessageAction.MessageCreate,
        metadata: {},
        headers: {},
        version: {
          serial: sendSerial,
          timestamp: sendTimestamp,
        },
        reactions: emptyMessageReactions(),
      });

      const deleteTimestamp = Date.now();
      vi.spyOn(chatApi, 'deleteMessage').mockResolvedValue({
        serial: sendSerial,
        clientId: 'clientId',
        text: 'hello there',
        metadata: {},
        headers: {},
        action: ChatMessageAction.MessageDelete,
        version: {
          serial: '01672531200001-123@abcdefghij:0',
          timestamp: deleteTimestamp,
          clientId: 'clientId',
          description: undefined,
          metadata: undefined,
        },
        timestamp: sendTimestamp,
        reactions: emptyMessageReactions(),
      });

      const message = await room.messages.send({ text: 'hello there' });
      const deleteMessage = await room.messages.delete(message.serial);
      expect(deleteMessage).toEqual(
        expect.objectContaining({
          serial: sendSerial,
          text: 'hello there',
          clientId: 'clientId',
          timestamp: new Date(sendTimestamp),
        }),
      );

      expect(deleteMessage.version).toEqual(expect.objectContaining({ clientId: 'clientId' }));
    });

    it<TestContext>('should be able to delete a message with string serial', async (context) => {
      const { room } = context;
      const { chatApi } = context;
      const sendTimestamp = Date.now();
      const sendSerial = '01672531200001-123@abcdefghij:0';
      vi.spyOn(chatApi, 'sendMessage').mockResolvedValue({
        serial: sendSerial,
        timestamp: sendTimestamp,
        text: 'hello there',
        clientId: 'clientId',
        action: ChatMessageAction.MessageCreate,
        metadata: {},
        headers: {},
        version: {
          serial: sendSerial,
          timestamp: sendTimestamp,
        },
        reactions: emptyMessageReactions(),
      });

      const deleteTimestamp = Date.now();
      vi.spyOn(chatApi, 'deleteMessage').mockResolvedValue({
        serial: sendSerial,
        clientId: 'clientId',
        text: 'hello there',
        metadata: {},
        headers: {},
        action: ChatMessageAction.MessageDelete,
        version: {
          serial: '01672531200001-123@abcdefghij:0',
          timestamp: deleteTimestamp,
          clientId: 'clientId',
          description: undefined,
          metadata: undefined,
        },
        timestamp: sendTimestamp,
        reactions: emptyMessageReactions(),
      });

      const message = await room.messages.send({ text: 'hello there' });
      const deleteMessage = await room.messages.delete(message.serial);
      expect(deleteMessage).toEqual(
        expect.objectContaining({
          serial: sendSerial,
          text: 'hello there',
          clientId: 'clientId',
          timestamp: new Date(sendTimestamp),
        }),
      );

      expect(deleteMessage.version).toEqual(expect.objectContaining({ clientId: 'clientId' }));
    });
  });

  describe('updating messages', () => {
    // CHA-M8g
    describe.each([
      ['undefined', undefined],
      ['null', null],
      ['empty string', ''],
    ])('when serial is %s', (_, serial: unknown) => {
      it<TestContext>('should throw InvalidArgument error', async (context) => {
        await expect(
          context.room.messages.update(serial as string, { text: 'updated text' }),
        ).rejects.toBeErrorInfoWithCode(ErrorCode.InvalidArgument);
      });
    });

    it<TestContext>('should update a message using an object containing serial', async (context) => {
      const { room } = context;
      const { chatApi } = context;
      const sendTimestamp = Date.now();
      const sendSerial = '01672531200001-123@abcdefghij:0';
      vi.spyOn(chatApi, 'sendMessage').mockResolvedValue({
        serial: sendSerial,
        timestamp: sendTimestamp,
        text: 'hello there',
        clientId: 'clientId',
        action: ChatMessageAction.MessageCreate,
        metadata: {},
        headers: {},
        version: {
          serial: sendSerial,
          timestamp: sendTimestamp,
        },
        reactions: emptyMessageReactions(),
      });

      const deleteTimestamp = Date.now();
      vi.spyOn(chatApi, 'updateMessage').mockResolvedValue({
        serial: sendSerial,
        clientId: 'clientId',
        text: 'hello there',
        metadata: {},
        headers: {},
        action: ChatMessageAction.MessageDelete,
        version: {
          serial: '01672531200001-123@abcdefghij:0',
          timestamp: deleteTimestamp,
          clientId: 'clientId',
          description: undefined,
          metadata: undefined,
        },
        timestamp: sendTimestamp,
        reactions: emptyMessageReactions(),
      });

      const message = await room.messages.send({ text: 'hello there' });
      const updateMessage = await room.messages.update(
        message.serial,
        { text: 'hello there' },
        { metadata: { hello: 'world' } },
      );
      expect(updateMessage).toEqual(
        expect.objectContaining({
          serial: sendSerial,
          text: 'hello there',
          clientId: 'clientId',
          timestamp: new Date(sendTimestamp),
        }),
      );

      expect(updateMessage.version).toEqual(expect.objectContaining({ clientId: 'clientId' }));
    });

    it<TestContext>('should update a message using a string serial', async (context) => {
      const { room } = context;
      const { chatApi } = context;
      const sendTimestamp = Date.now();
      const sendSerial = '01672531200001-123@abcdefghij:0';
      vi.spyOn(chatApi, 'sendMessage').mockResolvedValue({
        serial: sendSerial,
        timestamp: sendTimestamp,
        text: 'hello there',
        clientId: 'clientId',
        action: ChatMessageAction.MessageCreate,
        metadata: {},
        headers: {},
        version: {
          serial: sendSerial,
          timestamp: sendTimestamp,
        },
        reactions: emptyMessageReactions(),
      });

      const deleteTimestamp = Date.now();
      vi.spyOn(chatApi, 'updateMessage').mockResolvedValue({
        serial: sendSerial,
        clientId: 'clientId',
        text: 'hello there',
        metadata: {},
        headers: {},
        action: ChatMessageAction.MessageDelete,
        version: {
          serial: '01672531200001-123@abcdefghij:0',
          timestamp: deleteTimestamp,
          clientId: 'clientId',
          description: undefined,
          metadata: undefined,
        },
        timestamp: sendTimestamp,
        reactions: emptyMessageReactions(),
      });

      const message = await room.messages.send({ text: 'hello there' });
      const updateMessage = await room.messages.update(
        message.serial,
        { text: 'hello there' },
        { metadata: { hello: 'world' } },
      );
      expect(updateMessage).toEqual(
        expect.objectContaining({
          serial: sendSerial,
          text: 'hello there',
          clientId: 'clientId',
          timestamp: new Date(sendTimestamp),
        }),
      );

      expect(updateMessage.version).toEqual(expect.objectContaining({ clientId: 'clientId' }));
    });
  });

  describe('getting message versions', () => {
    describe.each([
      ['undefined', undefined],
      ['null', null],
      ['empty string', ''],
    ])('when serial is %s', (_, serial: unknown) => {
      it<TestContext>('should throw InvalidArgument error', async (context) => {
        await expect(context.room.messages.getVersions(serial as string)).rejects.toBeErrorInfoWithCode(
          ErrorCode.InvalidArgument,
        );
      });
    });

    it<TestContext>('should return the paginated result from chatApi', async (context) => {
      const { room, chatApi } = context;
      const serial = '01672531200001-123@abcdefghij:0';
      const timestamp = Date.now();

      const mockVersions = await mockPaginatedResultWithItems([
        {
          serial,
          clientId: 'clientId',
          text: 'original text',
          timestamp: new Date(timestamp),
          metadata: {},
          headers: {},
          action: ChatMessageAction.MessageCreate,
          version: { serial, timestamp: new Date(timestamp) },
          reactions: emptyMessageReactions(),
          isDeleted: false,
          isUpdated: false,
          with: vi.fn(),
        } as unknown as Message,
      ]);

      vi.spyOn(chatApi, 'getMessageVersions').mockResolvedValue(mockVersions);

      const result = await room.messages.getVersions(serial);

      expect(chatApi.getMessageVersions).toHaveBeenCalledWith(room.name, serial);
      expect(result).toBe(mockVersions);
    });
  });

  describe('subscribing to updates', () => {
    it<TestContext>('should subscribe to all message events', async (context) =>
      new Promise<void>((done, reject) => {
        const publishTimestamp = Date.now();
        let eventCount = 0;
        const timeout = setTimeout(() => {
          reject(new Error('did not receive all message events'));
        }, 300);
        context.room.messages.subscribe(() => {
          eventCount++;
          if (eventCount === 3) {
            clearTimeout(timeout);
            done();
          }
        });
        context.emulateBackendPublish({
          clientId: 'yoda',
          name: 'chat.message',
          data: {
            text: 'this message has been deleted',
            metadata: {},
          },
          serial: '01672531200000-123@abcdefghij',
          action: ChatMessageAction.MessageDelete,
          version: { serial: '01672531200000-123@abcdefghij:0', timestamp: 1672531200000 },
          extras: {
            headers: {},
          },
          timestamp: publishTimestamp,
        });
        context.emulateBackendPublish({
          clientId: 'yoda',
          name: 'chat.message',
          data: {
            text: 'some updated text',
            metadata: {},
          },
          serial: '01672531200000-123@abcdefghij',
          action: ChatMessageAction.MessageUpdate,
          version: { serial: '01672531200000-123@abcdefghij:0', timestamp: 1672531200000 },
          extras: {
            headers: {},
          },
          timestamp: publishTimestamp,
        });
        context.emulateBackendPublish({
          clientId: 'yoda',
          name: 'chat.message',
          data: {
            text: 'may the fourth be with you',
            metadata: {},
          },
          version: { serial: '01672531200000-123@abcdefghij:0', timestamp: 1672531200000 },
          serial: '01672531200000-123@abcdefghij',
          action: ChatMessageAction.MessageCreate,
          extras: {
            headers: {},
          },
          timestamp: publishTimestamp,
        });
      }));

    it<TestContext>('unsubscribes from messages', (context) => {
      const { room } = context;
      const receivedMessages: Message[] = [];
      const receivedDeletions: Message[] = [];
      const receivedUpdates: Message[] = [];
      const listener = (message: ChatMessageEvent) => {
        switch (message.type) {
          case ChatMessageEventType.Created: {
            receivedMessages.push(message.message);
            break;
          }
          case ChatMessageEventType.Deleted: {
            receivedDeletions.push(message.message);
            break;
          }
          case ChatMessageEventType.Updated: {
            receivedUpdates.push(message.message);
            break;
          }
        }
      };

      const { unsubscribe } = room.messages.subscribe(listener);

      let publishTimestamp = Date.now();
      let updateTimestamp = Date.now() + 500;
      let deletionTimestamp = Date.now() + 1000;
      context.emulateBackendPublish({
        clientId: 'yoda',
        name: 'chat.message',
        data: {
          text: 'may the fourth be with you',
          metadata: {},
        },
        serial: '01672531200000-123@abcdefghij',
        version: { serial: '01672531200000-123@abcdefghij:0', timestamp: 1672531200000 },
        action: ChatMessageAction.MessageCreate,
        extras: {
          headers: {},
        },
        timestamp: publishTimestamp,
      });
      context.emulateBackendPublish({
        clientId: 'yoda',
        name: 'chat.message',
        data: {
          text: 'I have the high ground now',
          metadata: {},
        },
        serial: '01672531200000-123@abcdefghij',
        action: ChatMessageAction.MessageUpdate,
        extras: {
          headers: {},
        },
        timestamp: updateTimestamp,
        version: { serial: '01672531200000-123@abcdefghij:0', timestamp: 1672531200000 },
      });
      context.emulateBackendPublish({
        clientId: 'yoda',
        name: 'chat.message',
        data: {
          text: 'I have the high ground now',
          metadata: {},
        },
        serial: '01672531200000-123@abcdefghij',
        action: ChatMessageAction.MessageDelete,
        extras: {
          headers: {},
        },
        timestamp: deletionTimestamp,
        version: { serial: '01672531200000-123@abcdefghij:0', timestamp: 1672531200000 },
      });

      expect(receivedMessages).toHaveLength(1);
      expect(receivedDeletions).toHaveLength(1);
      expect(receivedUpdates).toHaveLength(1);
      expect(receivedMessages[0]?.clientId).toEqual('yoda');
      expect(receivedDeletions[0]?.clientId).toEqual('yoda');
      expect(receivedUpdates[0]?.clientId).toEqual('yoda');

      unsubscribe();

      // send, update and delete again when unsubscribed
      publishTimestamp = Date.now();
      updateTimestamp = Date.now() + 500;
      deletionTimestamp = Date.now() + 1000;
      context.emulateBackendPublish({
        clientId: 'yoda',
        name: 'chat.message',
        data: {
          text: 'may the fourth be with you',
          metadata: {},
        },
        serial: '01672535500000-123@abcdefghij',
        version: { serial: '01672535500000-123@abcdefghij:0', timestamp: 1672535500000 },
        action: ChatMessageAction.MessageCreate,
        extras: {
          headers: {},
        },
        timestamp: publishTimestamp,
      });
      context.emulateBackendPublish({
        clientId: 'yoda',
        name: 'chat.message',
        data: {
          text: 'I have the high ground now',
          metadata: {},
        },
        serial: '01672535500000-123@abcdefghij',
        action: ChatMessageAction.MessageUpdate,
        extras: {
          headers: {},
        },
        timestamp: updateTimestamp,
        version: { serial: '01672535600000-123@abcdefghij:0', timestamp: 1672535600000 },
      });
      context.emulateBackendPublish({
        clientId: 'yoda',
        name: 'chat.message',
        data: {
          text: 'I have the high ground now',
          metadata: {},
        },
        serial: '01672535500000-123@abcdefghij',
        action: ChatMessageAction.MessageDelete,
        extras: {
          headers: {},
        },
        timestamp: deletionTimestamp,
        version: { serial: '01672535700000-123@abcdefghij:0', timestamp: 1672535700000 },
      });

      // We should not have received anything new
      expect(receivedMessages).toHaveLength(1);
      expect(receivedDeletions).toHaveLength(1);
      expect(receivedUpdates).toHaveLength(1);
      expect(receivedMessages[0]?.clientId).toEqual('yoda');
      expect(receivedDeletions[0]?.clientId).toEqual('yoda');
      expect(receivedUpdates[0]?.clientId).toEqual('yoda');

      // A double off should not throw
      unsubscribe();
    });

    it<TestContext>('should only unsubscribe the correct subscription', (context) => {
      const { room } = context;

      const sendMessage = (serial: string) => {
        const publishTimestamp = Date.now();
        context.emulateBackendPublish({
          clientId: 'yoda',
          name: 'chat.message',
          data: {
            text: 'may the fourth be with you',
            metadata: {},
          },
          serial: serial,
          version: { serial: serial, timestamp: 0 },
          action: ChatMessageAction.MessageCreate,
          extras: {
            headers: {},
          },
          timestamp: publishTimestamp,
        });
      };

      const received: string[] = [];
      const listener = (message: ChatMessageEvent) => {
        received.push(message.message.serial);
      };
      const subscription1 = room.messages.subscribe(listener);
      const subscription2 = room.messages.subscribe(listener);

      sendMessage('a');
      expect(received).toEqual(['a', 'a']);
      subscription1.unsubscribe();
      sendMessage('b');
      expect(received).toEqual(['a', 'a', 'b']);
      subscription2.unsubscribe();
      sendMessage('c');
      expect(received).toEqual(['a', 'a', 'b']);
    });

    it<TestContext>('should use default values for missing fields in incoming messages', (context) => {
      const room = context.room;
      let receivedMessage: Message | undefined;

      room.messages.subscribe((messageEvent) => {
        receivedMessage = messageEvent.message;
      });

      const inboundMessage = {
        name: 'chat.message',
        data: {
          text: 'may the fourth be with you',
        },
        action: ChatMessageAction.MessageCreate,
        timestamp: 123,
        version: {},
        annotations: {},
      };

      context.emulateBackendPublish(inboundMessage as Ably.InboundMessage);

      expect(receivedMessage).toBeDefined();
      expect(receivedMessage?.clientId).toBe('');
      expect(receivedMessage?.serial).toBe('');
      expect(receivedMessage?.version).toEqual({
        serial: '',
        timestamp: new Date(123),
      });
      expect(receivedMessage?.reactions).toEqual({
        distinct: {},
        unique: {},
        multiple: {},
      });
      expect(receivedMessage?.text).toBe('may the fourth be with you');
      expect(receivedMessage?.metadata).toEqual({});
      expect(receivedMessage?.headers).toEqual({});
    });

    it<TestContext>('should ignore unknown message actions', (context) => {
      const room = context.room;
      let receivedMessageCount = 0;

      room.messages.subscribe(() => {
        receivedMessageCount++;
      });

      const inboundMessage = {
        name: 'chat.message',
        data: {
          text: 'may the fourth be with you',
        },
        action: 'this is not the action you are looking for',
        timestamp: Date.now(),
      };

      context.emulateBackendPublish(inboundMessage as Ably.InboundMessage);

      expect(receivedMessageCount).toBe(0);
    });
  });

  describe('message patches', () => {
    const serial = '01672531200000-123@abcdefghij';
    const baseTimestamp = 1672531200000;
    // The version serial of the n-th change to the message
    const versionSerial = (n: number): string => `${serial}:${String(n).padStart(3, '0')}`;

    const fullMessage = (
      text: string,
      action: ChatMessageAction = ChatMessageAction.MessageCreate,
      versionNumber?: number,
    ): Partial<Ably.InboundMessage> => ({
      clientId: 'agent',
      name: 'chat.message',
      data: { text, metadata: { model: 'test' } },
      serial,
      action,
      version: {
        serial: versionNumber === undefined ? serial : versionSerial(versionNumber),
        timestamp: baseTimestamp + (versionNumber ?? 0),
      },
      extras: { headers: { status: 'streaming' } },
      timestamp: baseTimestamp,
      annotations: { summary: {} },
    });

    const patch = (versionNumber: number, patches: Ably.MessagePatches): Partial<Ably.InboundMessage> =>
      ({
        name: 'chat.message',
        clientId: 'agent',
        serial,
        action: 'message.patch',
        version: { serial: versionSerial(versionNumber), timestamp: baseTimestamp + versionNumber, clientId: 'agent' },
        timestamp: baseTimestamp,
        patches,
        annotations: { summary: {} },
      }) as Partial<Ably.InboundMessage>;

    const appendText = (versionNumber: number, text: string): Partial<Ably.InboundMessage> =>
      patch(versionNumber, { data: [{ op: 'append', path: '/text', data: text }] });

    const deliver = (context: TestContext, message: Partial<Ably.InboundMessage>) => {
      channelEventEmitter(context.room.channel)(message);
    };

    const storedMessage = (text: string, versionNumber: number): Message =>
      new DefaultMessage({
        serial,
        clientId: 'agent',
        text,
        metadata: { model: 'test' },
        headers: { status: 'streaming' },
        action: ChatMessageAction.MessageUpdate,
        version: { serial: versionSerial(versionNumber), timestamp: new Date(baseTimestamp + versionNumber) },
        timestamp: new Date(baseTimestamp),
        reactions: emptyMessageReactions(),
      });

    const subscribeToEvents = (context: TestContext): ChatMessageEvent[] => {
      const events: ChatMessageEvent[] = [];
      context.room.messages.subscribe((event) => {
        events.push(event);
      });
      return events;
    };

    it<TestContext>('should emit an updated event with the full message when a patch arrives', (context) => {
      const events = subscribeToEvents(context);
      const getMessage = vi.spyOn(context.chatApi, 'getMessage');

      deliver(context, fullMessage(''));
      deliver(context, appendText(1, 'Hello'));

      expect(events).toHaveLength(2);
      expect(events[0]?.type).toBe(ChatMessageEventType.Created);
      expect(events[1]?.type).toBe(ChatMessageEventType.Updated);
      expect(events[1]?.message).toEqual(
        expect.objectContaining({
          serial,
          clientId: 'agent',
          text: 'Hello',
          metadata: { model: 'test' },
          headers: { status: 'streaming' },
          action: ChatMessageAction.MessageUpdate,
          timestamp: new Date(baseTimestamp),
          version: { serial: versionSerial(1), timestamp: new Date(baseTimestamp + 1), clientId: 'agent' },
        }),
      );
      expect(getMessage).not.toHaveBeenCalled();
    });

    it<TestContext>('should apply many patches in order, including set and header operations', (context) => {
      const events = subscribeToEvents(context);

      deliver(context, fullMessage(''));
      deliver(context, appendText(1, 'The'));
      deliver(context, appendText(2, ' cat'));
      deliver(context, patch(3, { data: [{ op: 'set', path: '/text', data: 'A dog' }] }));
      deliver(context, appendText(4, ' sat'));
      deliver(
        context,
        patch(5, {
          data: [{ op: 'append', path: '/text', data: '.' }],
          extras: {
            headers: [
              { op: 'set', key: 'status', value: 'complete' },
              { op: 'set', key: 'tokens', value: 4 },
            ],
          },
        }),
      );
      deliver(context, patch(6, { extras: { headers: [{ op: 'remove', key: 'tokens' }] } }));

      expect(events.map((event) => event.type)).toEqual([
        ChatMessageEventType.Created,
        ...Array.from<ChatMessageEventType>({ length: 6 }).fill(ChatMessageEventType.Updated),
      ]);
      expect(events.map((event) => event.message.text)).toEqual([
        '',
        'The',
        'The cat',
        'A dog',
        'A dog sat',
        'A dog sat.',
        'A dog sat.',
      ]);
      expect(events[5]?.message.headers).toEqual({ status: 'complete', tokens: 4 });
      expect(events[6]?.message.headers).toEqual({ status: 'complete' });
      expect(events[6]?.message.version.serial).toBe(versionSerial(6));
    });

    it<TestContext>('should produce events that Message.with() applies in order', (context) => {
      const events = subscribeToEvents(context);

      deliver(context, fullMessage(''));
      deliver(context, appendText(1, 'Hello'));
      deliver(context, appendText(2, ' there'));

      const [created, first, second] = events;
      if (!created || !first || !second) {
        expect.unreachable('expected three events');
      }
      expect(created.message.with(first).with(second).text).toBe('Hello there');
      // An older version never replaces a newer one
      expect(created.message.with(second).with(first).text).toBe('Hello there');
    });

    it<TestContext>('should apply patches to the content of a repair update', (context) => {
      const events = subscribeToEvents(context);

      deliver(context, fullMessage(''));
      deliver(context, appendText(1, 'The c'));
      // The writer repairs the message with its whole content after a failed write
      deliver(context, fullMessage('The cat sat', ChatMessageAction.MessageUpdate, 3));
      deliver(context, appendText(4, ' down'));

      expect(events.map((event) => event.message.text)).toEqual(['', 'The c', 'The cat sat', 'The cat sat down']);
    });

    it<TestContext>('should ignore a patch that is not newer than the message it patches', (context) => {
      const events = subscribeToEvents(context);

      deliver(context, fullMessage(''));
      deliver(context, appendText(2, 'Hello'));
      // A duplicate and an older patch
      deliver(context, appendText(2, 'Hello'));
      deliver(context, appendText(1, 'stale'));
      deliver(context, appendText(3, ' there'));

      expect(events.map((event) => event.message.text)).toEqual(['', 'Hello', 'Hello there']);
    });

    it<TestContext>('should not apply patches to the content of an update that is older than the cached message', (context) => {
      const events = subscribeToEvents(context);

      deliver(context, fullMessage(''));
      deliver(context, appendText(2, 'Hello'));
      // The stale update is still emitted, as any update is, but later patches do not build on it
      deliver(context, fullMessage('stale', ChatMessageAction.MessageUpdate, 1));
      deliver(context, appendText(3, ' there'));

      expect(events.map((event) => event.message.text)).toEqual(['', 'Hello', 'stale', 'Hello there']);
    });

    it<TestContext>('should fetch the latest version once when a patch is for a message it has not seen', async (context) => {
      const events = subscribeToEvents(context);
      let resolveFetch: (message: Message) => void = () => {};
      const getMessage = vi.spyOn(context.chatApi, 'getMessage').mockReturnValue(
        new Promise<Message>((resolve) => {
          resolveFetch = resolve;
        }),
      );

      // The client subscribed mid-stream: it never saw the create, or patches 1 to 4
      deliver(context, appendText(5, 'e'));
      deliver(context, appendText(6, 'f'));
      deliver(context, appendText(7, 'g'));

      // Nothing can be shown until the content the patches apply to is known
      expect(events).toHaveLength(0);
      expect(getMessage).toHaveBeenCalledExactlyOnceWith(context.room.name, serial);

      // The stored message already includes patches 5 and 6, so only patch 7 is applied to it
      resolveFetch(storedMessage('abcdef', 6));
      await vi.waitFor(() => {
        expect(events).toHaveLength(1);
      });
      expect(events[0]?.type).toBe(ChatMessageEventType.Updated);
      expect(events[0]?.message.text).toBe('abcdefg');
      expect(events[0]?.message.version.serial).toBe(versionSerial(7));

      // Later patches are applied without another fetch
      deliver(context, appendText(8, 'h'));
      expect(events[1]?.message.text).toBe('abcdefgh');
      expect(getMessage).toHaveBeenCalledTimes(1);
    });

    it<TestContext>('should skip patches after a failed fetch until a full update arrives', async (context) => {
      const events = subscribeToEvents(context);
      const getMessage = vi
        .spyOn(context.chatApi, 'getMessage')
        .mockRejectedValue(new Ably.ErrorInfo('not found', 40400, 404));

      deliver(context, appendText(5, 'e'));
      expect(getMessage).toHaveBeenCalledTimes(1);
      // Let the failed fetch settle
      await new Promise((resolve) => setTimeout(resolve, 5));
      deliver(context, appendText(6, 'f'));

      expect(events).toHaveLength(0);
      expect(getMessage).toHaveBeenCalledTimes(1);

      deliver(context, fullMessage('abcdefg', ChatMessageAction.MessageUpdate, 7));
      deliver(context, appendText(8, 'h'));

      expect(events.map((event) => event.message.text)).toEqual(['abcdefg', 'abcdefgh']);
    });

    it<TestContext>('should fetch the latest version when a patch fails to apply', async (context) => {
      const events = subscribeToEvents(context);
      const getMessage = vi.spyOn(context.chatApi, 'getMessage').mockResolvedValue(storedMessage('Hello there', 2));

      deliver(context, fullMessage(''));
      deliver(context, appendText(1, 'Hello'));
      // The path does not exist in the message data, so Message.applyPatch throws
      deliver(context, patch(2, { data: [{ op: 'append', path: '/content/0/text', data: ' there' }] }));

      // The failed patch emits nothing by itself
      expect(events.map((event) => event.message.text)).toEqual(['', 'Hello']);
      expect(getMessage).toHaveBeenCalledExactlyOnceWith(context.room.name, serial);

      await vi.waitFor(() => {
        expect(events).toHaveLength(3);
      });
      expect(events[2]?.type).toBe(ChatMessageEventType.Updated);
      expect(events[2]?.message.text).toBe('Hello there');

      deliver(context, appendText(3, '!'));
      expect(events[3]?.message.text).toBe('Hello there!');
      expect(getMessage).toHaveBeenCalledTimes(1);
    });

    it<TestContext>('should ignore patches for a deleted message', (context) => {
      const events = subscribeToEvents(context);
      const getMessage = vi.spyOn(context.chatApi, 'getMessage');

      deliver(context, fullMessage(''));
      deliver(context, appendText(1, 'Hello'));
      deliver(context, fullMessage('Hello', ChatMessageAction.MessageDelete, 2));
      deliver(context, appendText(3, ' there'));

      expect(events.map((event) => event.type)).toEqual([
        ChatMessageEventType.Created,
        ChatMessageEventType.Updated,
        ChatMessageEventType.Deleted,
      ]);
      expect(getMessage).not.toHaveBeenCalled();
    });

    it.each(['detached', 'suspended', 'failed'] as const)(
      'should forget cached messages when the channel becomes %s',
      (state) => {
        const realtime = createClient({ clientId: 'clientId', key: 'key' });
        const chatApi = new ChatApi(realtime, makeTestLogger(), false);
        const room = makeRandomRoom({ chatApi, realtime });
        const context = { room } as TestContext;
        const events = subscribeToEvents(context);
        const getMessage = vi.spyOn(chatApi, 'getMessage').mockReturnValue(new Promise<Message>(() => {}));

        deliver(context, fullMessage(''));
        channelStateEventEmitter(room.channel)({ current: state, previous: 'attached', resumed: false });
        deliver(context, appendText(1, 'Hello'));

        // The patch is not applied to the forgotten message. The latest version is fetched instead.
        expect(events).toHaveLength(1);
        expect(getMessage).toHaveBeenCalledTimes(1);
      },
    );

    it<TestContext>('should forget cached messages when the channel attaches without resuming', (context) => {
      const events = subscribeToEvents(context);
      const getMessage = vi.spyOn(context.chatApi, 'getMessage').mockReturnValue(new Promise<Message>(() => {}));

      deliver(context, fullMessage(''));
      context.emulateBackendStateChange({ current: 'attached', previous: 'attaching', resumed: true });
      deliver(context, appendText(1, 'Hello'));
      expect(events.map((event) => event.message.text)).toEqual(['', 'Hello']);

      // Messages may have been missed, so the next patch cannot safely be applied to the cached message
      context.emulateBackendStateChange({ current: 'attached', previous: 'attached', resumed: false }, true);
      deliver(context, appendText(3, ' there'));

      expect(events).toHaveLength(2);
      expect(getMessage).toHaveBeenCalledTimes(1);
    });

    it<TestContext>('should not emit a fetched message after the room is disposed', async (context) => {
      const messages = context.room.messages as unknown as DefaultMessages;
      const listener = vi.fn();
      let resolveFetch: (message: Message) => void = () => {};
      vi.spyOn(context.chatApi, 'getMessage').mockReturnValue(
        new Promise<Message>((resolve) => {
          resolveFetch = resolve;
        }),
      );
      const emit = vi.spyOn((messages as unknown as { _emitter: { emit: () => void } })._emitter, 'emit');
      context.room.messages.subscribe(listener);

      deliver(context, appendText(5, 'e'));
      messages.dispose();
      resolveFetch(storedMessage('abcde', 5));
      await Promise.resolve();
      await Promise.resolve();

      expect(emit).not.toHaveBeenCalled();
      expect(listener).not.toHaveBeenCalled();
    });

    it<TestContext>('should ignore patches when the realtime client cannot apply them', (context) => {
      const messages = new DefaultMessages(
        'room',
        { rawMessageReactions: false, defaultMessageReactionType: MessageReactionType.Distinct },
        context.room.channel,
        context.chatApi,
        makeTestLogger(),
      );
      const getMessage = vi.spyOn(context.chatApi, 'getMessage');
      const listener = vi.fn();
      messages.subscribe(listener);

      deliver(context, fullMessage(''));
      deliver(context, appendText(1, 'Hello'));

      expect(listener).toHaveBeenCalledTimes(1);
      expect(getMessage).not.toHaveBeenCalled();
      messages.dispose();
    });
  });

  describe('historyBeforeSubscribe', () => {
    it<TestContext>('should throw an error for listener history if not subscribed', async (context) => {
      const { room } = context;

      const { unsubscribe, historyBeforeSubscribe } = room.messages.subscribe(() => {});

      // Unsubscribe the listener
      unsubscribe();

      await expect(historyBeforeSubscribe({ limit: 50 })).rejects.toBeErrorInfo({
        code: ErrorCode.ListenerNotSubscribed,
        message: 'unable to query history; listener has not been subscribed',
        statusCode: 400,
      });
    });

    it<TestContext>('should query listener history with the attachment serial after attaching', async (context) => {
      const testAttachSerial = '01672531200000-123@abcdefghij';
      const testOrderBy = OrderBy.NewestFirst;
      const testLimit = 50;

      const { room, chatApi } = context;

      vi.spyOn(chatApi, 'history').mockImplementation(
        async (roomName, params): Promise<Ably.PaginatedResult<Message>> => {
          expect(roomName).toEqual(room.name);
          expect(params.orderBy).toEqual(testOrderBy);
          expect(params.limit).toEqual(testLimit);
          expect(params.fromSerial).toEqual(testAttachSerial);
          return mockPaginatedResultWithItems([]);
        },
      );

      const msgChannel = room.channel;

      // Force ts to recognize the channel properties
      const channel = msgChannel as RealtimeChannel & {
        properties: {
          attachSerial: string | undefined;
        };
      };

      // Set the serial of the channel attach
      channel.properties.attachSerial = testAttachSerial;

      vi.spyOn(channel, 'whenState').mockImplementation(mockReturningPromiseNull());

      // Subscribe to the messages
      const { historyBeforeSubscribe } = room.messages.subscribe(() => {});

      // This test was failing because now we wait for the channel promise inside
      // DefaultMessages._resolveSubscriptionStart. That got resolved a tick after
      // we changed the channel state below. To address this issue we wait an
      // insignificant amount of time here to ensure the channel promise inside
      // DefaultMessages resolves BEFORE we change the channel state here.
      await withAsyncTimeout(async () => {}, 10);

      // Mock the channel state to be attached
      vi.spyOn(channel, 'state', 'get').mockReturnValue('attached');

      // Initiate an attach state change to resolve the listeners attach point
      context.emulateBackendStateChange({
        current: 'attached',
        previous: 'detached',
        resumed: true,
      });

      // Run a history query for the listener and check the chat api call is made with the channel attachment serial
      await expect(historyBeforeSubscribe({ limit: 50 })).resolves.toBeTruthy();
    });

    it<TestContext>('should query listener history with latest channel serial if already attached to the channel', async (context) => {
      // We should use the latest channel serial if we are already attached to the channel
      const latestChannelSerial = '01672531200000-123@abcdefghij';
      const testOrderBy = OrderBy.NewestFirst;
      const testLimit = 50;

      const { room, chatApi } = context;

      vi.spyOn(chatApi, 'history').mockImplementation(
        async (roomName, params): Promise<Ably.PaginatedResult<Message>> => {
          expect(roomName).toEqual(room.name);
          expect(params.orderBy).toEqual(testOrderBy);
          expect(params.limit).toEqual(testLimit);
          expect(params.fromSerial).toEqual(latestChannelSerial);
          return mockPaginatedResultWithItems([]);
        },
      );

      const msgChannel = room.channel;

      // Force ts to recognize the channel properties
      const channel = msgChannel as RealtimeChannel & {
        properties: {
          channelSerial: string | undefined;
        };
        state: Ably.ChannelState;
      };

      // Mock the channel state to be attached so we should query with the channel serial
      vi.spyOn(channel, 'state', 'get').mockReturnValue('attached');

      // Set the serial of the channel (attachment serial)
      channel.properties.channelSerial = latestChannelSerial;

      // Subscribe to the messages
      const { historyBeforeSubscribe } = room.messages.subscribe(() => {});

      // Run a history query for the listener and check the chat api call is made with the channel serial
      await expect(historyBeforeSubscribe({ limit: 50 })).resolves.toBeTruthy();
    });

    it<TestContext>('when attach occurs, should query with correct params if listener registered before attach', async (context) => {
      const firstAttachmentSerial = '01772531200000-001@108uyDJAgBOihn12345678';
      const testOrderBy = OrderBy.NewestFirst;
      const testLimit = 50;

      let expectFunction: (roomName: string, params: HistoryQueryParams) => void = () => {};

      const { room, chatApi } = context;

      vi.spyOn(chatApi, 'history').mockImplementation(
        async (roomName, params): Promise<Ably.PaginatedResult<Message>> => {
          expectFunction(roomName, params);
          return mockPaginatedResultWithItems([]);
        },
      );

      const msgChannel = room.channel;
      const channel = msgChannel as RealtimeChannel & {
        properties: {
          attachSerial: string | undefined;
          fromSerial: string | undefined;
        };
      };

      // Set the serials for before attachment testing
      channel.properties.attachSerial = firstAttachmentSerial;

      const { historyBeforeSubscribe } = room.messages.subscribe(() => {});

      // wait
      await withAsyncTimeout(async () => {}, 10);

      // Mock the channel state to be attached
      vi.spyOn(channel, 'state', 'get').mockReturnValue('attached');

      // Initiate an attach state change to resolve the listeners attach point
      context.emulateBackendStateChange({
        current: 'attached',
        previous: 'detached',
        resumed: false,
      });

      // Check we are using the attachSerial
      expectFunction = (roomName: string, params: HistoryQueryParams) => {
        expect(roomName).toEqual(room.name);
        expect(params.orderBy).toEqual(testOrderBy);
        expect(params.limit).toEqual(testLimit);
        expect(params.fromSerial).toEqual(firstAttachmentSerial);
      };

      // Run a history query for the listener and check the chat api call is made with the channel attachment serial
      await expect(historyBeforeSubscribe({ limit: 50 })).resolves.toBeTruthy();

      // Now update the attach serial
      const secondAttachmentSerial = '01992531200000-001@108hhDJ2dBOihn12345678';
      channel.properties.attachSerial = secondAttachmentSerial;

      // Initiate a re-attach without resume, should cause all listener points to reset to new attach serial
      context.emulateBackendStateChange({
        current: 'attached',
        previous: 'detached',
        resumed: false,
      });

      // Check we are now using the new attachSerial
      expectFunction = (_: string, params: HistoryQueryParams) => {
        expect(params.fromSerial).toEqual(secondAttachmentSerial);
      };

      // Run a history query for the listener and check the chat api call is made with the channel attachment serial
      await expect(historyBeforeSubscribe({ limit: 50 })).resolves.toBeTruthy();

      // Test the case where we receive an attached state change with resume.

      // Change attach serial again
      channel.properties.attachSerial = '01122531200000-001@108hhDJ2dBOihn12345678';

      // Initiate a re-attach this time with resume, should not cause listener points to reset to new attach serial
      context.emulateBackendStateChange({
        current: 'attached',
        previous: 'detached',
        resumed: true,
      });

      // Check we are using the previous attachSerial
      expectFunction = (_: string, params: HistoryQueryParams) => {
        expect(params.fromSerial).toEqual(secondAttachmentSerial);
      };

      // Run a history query for the listener and check the chat api call is made with the previous attach serial
      await expect(historyBeforeSubscribe({ limit: 50 })).resolves.toBeTruthy();
    });

    it<TestContext>('when attach occurs, should query with correct params if listener register after attach', async (context) => {
      // Testing the case where the channel is already attached and we have a channel serial set
      const firstChannelSerial = '01992531200000-001@abghhDJ2dBOihn12345678';
      const firstAttachSerial = '01992531200000-001@ackhhDJ2dBOihn12345678';
      const testOrderBy = OrderBy.NewestFirst;
      const testLimit = 50;

      let expectFunction: (roomName: string, params: HistoryQueryParams) => void = () => {};

      const { room, chatApi } = context;

      vi.spyOn(chatApi, 'history').mockImplementation(
        async (roomName, params): Promise<Ably.PaginatedResult<Message>> => {
          expectFunction(roomName, params);
          return mockPaginatedResultWithItems([]);
        },
      );

      const msgChannel = room.channel;
      const channel = msgChannel as RealtimeChannel & {
        properties: {
          attachSerial: string | undefined;
          channelSerial: string | undefined;
        };
      };

      vi.spyOn(channel, 'whenState').mockImplementation(mockReturningPromiseNull());

      // Set the serials for the channel
      channel.properties.channelSerial = firstChannelSerial;
      channel.properties.attachSerial = firstAttachSerial;

      // Mock the channel state to be attached
      vi.spyOn(channel, 'state', 'get').mockReturnValue('attached');

      // Subscribe to the messages
      const { historyBeforeSubscribe } = room.messages.subscribe(() => {});

      // Check we are using the channel serial
      expectFunction = (roomName: string, params: HistoryQueryParams) => {
        expect(roomName).toEqual(room.name);
        expect(params.orderBy).toEqual(testOrderBy);
        expect(params.limit).toEqual(testLimit);
        expect(params.fromSerial).toEqual(firstChannelSerial);
      };

      // Run a history query for the listener and check the chat api call is made with the channel serial
      await expect(historyBeforeSubscribe({ limit: 50 })).resolves.toBeTruthy();

      // Change the attach and channel serials
      const secondChannelSerial = '01992531200000-001@108hhDJ2hpOihn12345678';
      const secondAttachSerial = '01992531200000-001@108hGGJ2hpOill12345678';
      channel.properties.channelSerial = secondChannelSerial;
      channel.properties.attachSerial = secondAttachSerial;

      // Initiate a re-attach this time with resume, should not cause listener points to reset to new attach serial
      context.emulateBackendStateChange({
        current: 'attached',
        previous: 'attached',
        resumed: true,
      });

      // Check we are using the previous channel serial
      expectFunction = (_: string, params: HistoryQueryParams) => {
        expect(params.fromSerial).toEqual(firstChannelSerial);
      };

      // Run a history query for the listener and check the chat api call is made with the first channel serial
      await expect(historyBeforeSubscribe({ limit: 50 })).resolves.toBeTruthy();

      // Initiate a re-attach this time without resume, should cause listener points to reset to new attach serial
      context.emulateBackendStateChange({
        current: 'attached',
        previous: 'attached',
        resumed: false,
      });

      // Check we are using the new attach serial
      expectFunction = (_: string, params: HistoryQueryParams) => {
        expect(params.fromSerial).toEqual(secondAttachSerial);
      };

      // Run a history query for the listener and check the chat api call is made with the attach serial
      await expect(historyBeforeSubscribe({ limit: 50 })).resolves.toBeTruthy();
    });

    it<TestContext>('when update occurs, should query with correct params', async (context) => {
      // We have tested most of the state change handling logic in previous tests, this test is to ensure that the correct
      // update state change logic is followed when the current and previous states are 'attached'

      const firstChannelSerial = '01992531200000-001@108hhDJ2hpInKn12345678';
      const firstAttachSerial = '01992531200000-001@108hhDJBiKOihn12345678';
      const testOrderBy = OrderBy.NewestFirst;
      const testLimit = 50;

      let expectFunction: (roomName: string, params: HistoryQueryParams) => void = () => {};

      const { room, chatApi } = context;

      vi.spyOn(chatApi, 'history').mockImplementation(
        async (roomName, params): Promise<Ably.PaginatedResult<Message>> => {
          expectFunction(roomName, params);
          return mockPaginatedResultWithItems([]);
        },
      );

      const msgChannel = room.channel;
      const channel = msgChannel as RealtimeChannel & {
        properties: {
          attachSerial: string | undefined;
          channelSerial: string | undefined;
        };
      };

      // Mock the whenState to resolve immediately
      vi.spyOn(channel, 'whenState').mockImplementation(mockReturningPromiseNull());

      // Set the serials for the channel
      channel.properties.channelSerial = firstChannelSerial;
      channel.properties.attachSerial = firstAttachSerial;

      // Mock the channel state to be attached
      vi.spyOn(channel, 'state', 'get').mockReturnValue('attached');

      // Subscribe to the messages
      const { historyBeforeSubscribe } = room.messages.subscribe(() => {});

      // Check we are using the channel serial
      expectFunction = (roomName: string, params: HistoryQueryParams) => {
        expect(roomName).toEqual(room.name);
        expect(params.orderBy).toEqual(testOrderBy);
        expect(params.limit).toEqual(testLimit);
        expect(params.fromSerial).toEqual(firstChannelSerial);
      };

      // Run a history query for the listener and check the chat api call is made with the channel serial
      await historyBeforeSubscribe({ limit: 50 });

      // Change the attach and channel serials
      const secondChannelSerial = '01992531200000-001@108StIJ2hpOihn12345678';
      const secondAttachSerial = '01992531200000-001@108DrInOhpOihn12345678';
      channel.properties.channelSerial = secondChannelSerial;
      channel.properties.attachSerial = secondAttachSerial;

      // Initiate a re-attach this time with resume, should not cause listener points to reset to new attach serial
      context.emulateBackendStateChange(
        {
          current: 'attached',
          previous: 'attached',
          resumed: true,
        },
        true,
      );

      // Check we are using the previous channel serial
      expectFunction = (_: string, params: HistoryQueryParams) => {
        expect(params.fromSerial).toEqual(firstChannelSerial);
      };

      // Run a history query for the listener and check the chat api call is made with the previous channel serial
      await expect(historyBeforeSubscribe({ limit: 50 })).resolves.toBeTruthy();

      // Initiate a re-attach this time without resume, should cause listener points to reset to new attach serial
      context.emulateBackendStateChange(
        {
          current: 'attached',
          previous: 'attached',
          resumed: false,
        },
        true,
      );

      // Check we are using the new attach serial
      expectFunction = (_: string, params: HistoryQueryParams) => {
        expect(params.fromSerial).toEqual(secondAttachSerial);
      };

      // Run a history query for the listener and check the chat api call is made with the new attach serial
      await expect(historyBeforeSubscribe({ limit: 50 })).resolves.toBeTruthy();

      // Change the attach serial again
      channel.properties.attachSerial = '01992531200000-001@108DrInRiKGihn12345678';

      // Initiate a update this time without matching previous and current states, should not trigger
      // listener points to reset to new attach serial
      context.emulateBackendStateChange(
        {
          current: 'attached',
          previous: 'attached',
          resumed: false,
        },
        true,
      );

      // Check we are using the new attach serial
      expectFunction = (_: string, params: HistoryQueryParams) => {
        expect(params.fromSerial).toEqual(channel.properties.attachSerial);
      };

      // Run a history query for the listener and check the chat api call is made with the previous attach serial
      await expect(historyBeforeSubscribe({ limit: 50 })).resolves.toBeTruthy();
    });
  });

  describe('dispose', () => {
    it<TestContext>('should dispose and clean up all realtime channel subscriptions', async (context) => {
      const { room } = context;
      const channel = room.channel;
      const messages = room.messages as unknown as DefaultMessages;

      // Mock channel methods
      vi.spyOn(channel, 'unsubscribe').mockImplementation(() => {});
      const mockChannelOff = vi.spyOn(channel, 'off').mockImplementation(() => {});

      // Act - dispose messages
      messages.dispose();

      // Assert - verify the listeners were unsubscribed
      await waitForUnsubscribeTimes(channel, 2); // Messages events, plus one from reactions
      expect(mockChannelOff).toHaveBeenCalledTimes(3); // Attached, update and inactive state listeners
    });

    it<TestContext>('should dispose and clean up all listeners and subscriptions', (context) => {
      const { room } = context;
      const messages = room.messages as unknown as DefaultMessages;

      // Add some listeners to verify cleanup
      const listener1 = vi.fn();
      const listener2 = vi.fn();

      room.messages.subscribe(listener1);
      room.messages.subscribe(listener2);

      // Emulate a message event and check the listener was called
      context.emulateBackendPublish({
        clientId: 'yoda',
        name: 'chat.message',
        data: {
          text: 'this message has been deleted',
          metadata: {},
        },
        serial: '01672531200000-123@abcdefghij',
        action: ChatMessageAction.MessageDelete,
        version: { serial: '01672531200000-123@abcdefghij', timestamp: 1672531200000, clientId: 'yoda' },
        extras: {
          headers: {},
        },
        timestamp: Date.now(),
      });

      // Verify that the listeners were called
      expect(listener1).toHaveBeenCalledTimes(1);
      expect(listener2).toHaveBeenCalledTimes(1);

      // Reset the listeners
      listener1.mockClear();
      listener2.mockClear();

      // Act - dispose messages
      messages.dispose();

      // Assert - verify the listeners were unsubscribed
      expect(messages.hasListeners()).toBe(false);

      // Generate a message event and check the listener was not called
      context.emulateBackendPublish({
        clientId: 'yoda',
        name: 'chat.message',
        data: {
          text: 'this message has been deleted',
          metadata: {},
        },
        serial: '01672531200000-123@abcdefghij',
        action: ChatMessageAction.MessageDelete,
        version: { serial: '01672531200000-123@abcdefghij', timestamp: 1672531200000, clientId: 'yoda' },
        extras: {
          headers: {},
        },
        timestamp: Date.now(),
      });

      // Verify that the listeners were not called
      expect(listener1).not.toHaveBeenCalled();
      expect(listener2).not.toHaveBeenCalled();
    });

    it<TestContext>('should dispose message reactions when disposing messages', (context) => {
      const { room } = context;
      const messages = room.messages as unknown as DefaultMessages;

      // Mock the reactions dispose method
      const mockReactionsDispose = vi
        .spyOn(room.messages.reactions as unknown as { dispose(): void }, 'dispose')
        .mockImplementation(() => {});

      // Act - dispose messages
      messages.dispose();

      // Assert - verify reactions dispose was called
      expect(mockReactionsDispose).toHaveBeenCalledTimes(1);
    });

    it<TestContext>('should not fail when disposing multiple times', (context) => {
      const { room } = context;
      const messages = room.messages as unknown as DefaultMessages;

      // Act & Assert - should not throw
      expect(() => {
        messages.dispose();
        messages.dispose();
      }).not.toThrow();
    });
  });
});
