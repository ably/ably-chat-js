import * as Ably from '@ably/pubsub-core';

import { ChatMessageAction, RealtimeMessageName } from './events.js';
import { Logger } from './logger.js';
import { Message } from './message.js';
import { parseMessage } from './message-parser.js';
import { ApplyMessagePatch } from './realtime-extensions.js';

/**
 * The number of messages, by default, that a {@link MessagePatchApplier} keeps so that patches can be applied to them.
 */
const DefaultMaxCachedMessages = 200;

/**
 * How long to wait before each attempt to fetch the latest version of a message that a patch cannot be applied to.
 * The first attempt is immediate. The later ones give the stored message time to catch up with the realtime channel.
 */
const DefaultRecoveryDelaysMs: readonly number[] = [0, 300, 1000];

/**
 * The actions of the realtime messages that carry the whole of a chat message.
 */
const FullMessageActions: ReadonlySet<string> = new Set([
  ChatMessageAction.MessageCreate,
  ChatMessageAction.MessageUpdate,
]);

/**
 * What a {@link MessagePatchApplier} knows about one message.
 */
interface CachedMessage {
  /**
   * The realtime message that patches are applied to. If undefined, there is no content that patches can safely be
   * applied to, so patches for the message are skipped until a full `message.create` or `message.update` arrives.
   */
  raw?: Ably.Message;

  /**
   * The version serial of the newest version of the message that has been seen.
   */
  versionSerial: string;

  /**
   * Whether `raw` was built from a message fetched over REST after a patch could not be applied.
   */
  recovered: boolean;
}

/**
 * The state of an attempt to fetch the latest version of a message that a patch could not be applied to.
 */
interface Recovery {
  /**
   * The patches received for the message while the fetch is in flight, in the order they arrived.
   */
  patches: HeldPatch[];

  /**
   * The version serial of the patch that started the recovery.
   */
  firstVersionSerial: string;

  /**
   * The version serial of the patch that was received last.
   */
  lastVersionSerial: string;

  /**
   * Ends the wait before the next attempt, if one is in progress.
   */
  wake?: () => void;
}

/**
 * A patch that is waiting for the message it applies to.
 */
interface HeldPatch {
  patch: Ably.InboundMessage;
  versionSerial: string;
}

/**
 * The dependencies and settings of a {@link MessagePatchApplier}.
 */
export interface MessagePatchApplierParams {
  /**
   * The Pub/Sub SDK's `Message.applyPatch`, or undefined if the realtime client does not provide it.
   */
  applyPatch: ApplyMessagePatch | undefined;

  /**
   * Fetches the latest stored version of a message.
   */
  fetchLatest: (serial: string) => Promise<Message>;

  /**
   * Called with the latest version of a message, each time a patch changes it.
   */
  onPatched: (message: Message) => void;

  /**
   * The logger to use.
   */
  logger: Logger;

  /**
   * The most messages to keep. Defaults to {@link DefaultMaxCachedMessages}.
   */
  maxCachedMessages?: number;

  /**
   * The wait before each attempt to fetch a message. Defaults to {@link DefaultRecoveryDelaysMs}.
   */
  recoveryDelaysMs?: readonly number[];
}

/**
 * Turns the `message.patch` messages on a room's channel into full chat messages.
 *
 * A patch carries only a change, so it has to be applied to the message it changes. This class keeps a bounded,
 * least-recently-used cache of the realtime messages it has seen for that purpose. If it has no content that a patch
 * can safely be applied to, it fetches the latest stored version of the message instead, and applies only the patches
 * that it can prove follow that version without a gap.
 * @internal
 */
export class MessagePatchApplier {
  private readonly _applyPatch: ApplyMessagePatch | undefined;
  private readonly _fetchLatest: (serial: string) => Promise<Message>;
  private readonly _onPatched: (message: Message) => void;
  private readonly _logger: Logger;
  private readonly _maxCachedMessages: number;
  private readonly _recoveryDelaysMs: readonly number[];
  private readonly _cache = new Map<string, CachedMessage>();
  private readonly _recoveries = new Map<string, Recovery>();
  private _warnedUnsupported = false;

  constructor(params: MessagePatchApplierParams) {
    this._applyPatch = params.applyPatch;
    this._fetchLatest = params.fetchLatest;
    this._onPatched = params.onPatched;
    this._logger = params.logger;
    this._maxCachedMessages = params.maxCachedMessages ?? DefaultMaxCachedMessages;
    this._recoveryDelaysMs = params.recoveryDelaysMs ?? DefaultRecoveryDelaysMs;
  }

  /**
   * The number of messages currently held.
   * @returns The number of messages.
   */
  get size(): number {
    return this._cache.size;
  }

  /**
   * Records a version of a message received on the channel that is not a patch. A `message.create` or
   * `message.update` carries the whole message, so it becomes the content that later patches are applied to. Any
   * other action, such as a `message.delete`, leaves no content that is known to be current, so patches for the
   * message are then skipped until the next create or update.
   * @param message The realtime message.
   */
  handleMessage(message: Ably.InboundMessage): void {
    const serial = message.serial;
    if (!serial) {
      return;
    }

    const versionSerial = message.version.serial || serial;
    const recovery = this._recoveries.get(serial);
    if (recovery) {
      // Either way the fetch is no longer wanted. A message at least as new as every held patch replaces them all.
      // An older one means versions are arriving out of order, so the held patches cannot be trusted to be complete,
      // and the message waits for a full update that is newer than them.
      this._abortRecovery(serial, recovery);
      if (versionSerial < recovery.lastVersionSerial) {
        this._logger.debug('MessagePatchApplier.handleMessage(); message is older than held patches, giving up', {
          serial,
          versionSerial,
        });
        this._set(serial, { versionSerial: recovery.lastVersionSerial, recovered: false });
        return;
      }
    } else {
      const cached = this._cache.get(serial);
      if (cached && versionSerial < cached.versionSerial) {
        this._logger.debug('MessagePatchApplier.handleMessage(); message is older than the cached version, ignoring', {
          serial,
          versionSerial,
          cachedVersionSerial: cached.versionSerial,
        });
        return;
      }
    }

    this._set(serial, {
      raw: FullMessageActions.has(message.action) ? message : undefined,
      versionSerial,
      recovered: false,
    });
  }

  /**
   * Handles a `message.patch` received on the channel. If the patch changes the message, the latest version of the
   * message is passed to `onPatched`, now or once the latest stored version has been fetched.
   * @param patch The realtime `message.patch` message.
   */
  handlePatch(patch: Ably.InboundMessage): void {
    const serial = patch.serial;
    const versionSerial = patch.version.serial;
    this._logger.trace('MessagePatchApplier.handlePatch();', { serial, versionSerial });

    if (!this._applyPatch) {
      if (!this._warnedUnsupported) {
        this._warnedUnsupported = true;
        this._logger.warn(
          'MessagePatchApplier.handlePatch(); the realtime client cannot apply message patches, so patched messages will only change when a full update arrives',
        );
      }
      return;
    }

    // A patch that cannot be ordered against the other versions of its message, such as an ephemeral one, is not
    // part of the stored message, so leaving it out keeps the message the same as the stored one.
    if (!serial || !versionSerial) {
      this._logger.debug('MessagePatchApplier.handlePatch(); patch has no serial or version serial, ignoring', {
        serial,
        versionSerial,
      });
      return;
    }

    const recovery = this._recoveries.get(serial);
    if (recovery) {
      recovery.patches.push({ patch, versionSerial });
      recovery.lastVersionSerial = versionSerial;
      return;
    }

    const cached = this._cache.get(serial);
    if (!cached) {
      this._logger.debug('MessagePatchApplier.handlePatch(); patch is for an unknown message, fetching it', { serial });
      this._startRecovery(serial, patch, versionSerial, this._applyPatch);
      return;
    }

    if (!cached.raw) {
      this._logger.debug('MessagePatchApplier.handlePatch(); waiting for a full update of the message, ignoring', {
        serial,
      });
      return;
    }

    if (versionSerial <= cached.versionSerial) {
      this._logger.debug('MessagePatchApplier.handlePatch(); patch is not newer than the cached version, ignoring', {
        serial,
        versionSerial,
        cachedVersionSerial: cached.versionSerial,
      });
      return;
    }

    let patched: Ably.Message;
    try {
      patched = this._applyPatch(cached.raw, patch);
    } catch (error: unknown) {
      this._logger.error('MessagePatchApplier.handlePatch(); unable to apply patch', { serial, versionSerial, error });
      if (cached.recovered) {
        // The content came from the stored message and the patch still does not fit, so fetching again cannot help.
        this._set(serial, { versionSerial: cached.versionSerial, recovered: false });
      } else {
        this._startRecovery(serial, patch, versionSerial, this._applyPatch);
      }
      return;
    }

    this._set(serial, { raw: patched, versionSerial, recovered: cached.recovered });
    this._onPatched(parseMessage(patched as Ably.InboundMessage));
  }

  /**
   * Forgets every message and abandons every fetch in flight. Called when the messages on the channel are no longer
   * known to be continuous, and when the room is detached or released.
   */
  clear(): void {
    this._logger.trace('MessagePatchApplier.clear();');
    for (const [serial, recovery] of this._recoveries) {
      this._abortRecovery(serial, recovery);
    }
    this._cache.clear();
  }

  private _set(serial: string, entry: CachedMessage): void {
    // Re-inserting moves the entry to the end of the map, which makes the first entry the least recently used
    this._cache.delete(serial);
    this._cache.set(serial, entry);
    for (const oldest of this._cache.keys()) {
      if (this._cache.size <= this._maxCachedMessages) {
        break;
      }
      this._cache.delete(oldest);
    }
  }

  private _abortRecovery(serial: string, recovery: Recovery): void {
    // Removing the recovery is what abandons it: see _isAbandoned
    this._recoveries.delete(serial);
    recovery.wake?.();
  }

  private _isAbandoned(serial: string, recovery: Recovery): boolean {
    return this._recoveries.get(serial) !== recovery;
  }

  private _startRecovery(
    serial: string,
    patch: Ably.InboundMessage,
    versionSerial: string,
    applyPatch: ApplyMessagePatch,
  ): void {
    const recovery: Recovery = {
      patches: [{ patch, versionSerial }],
      firstVersionSerial: versionSerial,
      lastVersionSerial: versionSerial,
    };
    this._recoveries.set(serial, recovery);
    void this._recover(serial, recovery, applyPatch);
  }

  /**
   * Fetches the latest stored version of a message and applies the held patches that follow it.
   *
   * The stored version is only used as the content for later patches if it is at least as new as the first held
   * patch. Every change before that patch is then part of it, and every change after it was received in order on the
   * channel, so nothing is missing. A stored version older than that might lack changes that were never received, so
   * the fetch is retried, and if it never catches up the message is left to wait for a full update.
   * @param serial The serial of the message.
   * @param recovery The state of this recovery.
   * @param applyPatch The function that applies a patch.
   */
  private async _recover(serial: string, recovery: Recovery, applyPatch: ApplyMessagePatch): Promise<void> {
    const firstPatchVersion = recovery.firstVersionSerial;
    let latest: Message | undefined;
    let continuous = false;

    for (const delayMs of this._recoveryDelaysMs) {
      if (delayMs > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, delayMs);
          recovery.wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }
      if (this._isAbandoned(serial, recovery)) {
        return;
      }

      try {
        latest = await this._fetchLatest(serial);
      } catch (error: unknown) {
        if (this._isAbandoned(serial, recovery)) {
          return;
        }
        this._logger.debug('MessagePatchApplier._recover(); unable to fetch message', { serial, error });
        latest = undefined;
        break;
      }
      if (this._isAbandoned(serial, recovery)) {
        return;
      }

      if (latest.action === ChatMessageAction.MessageDelete || latest.version.serial >= firstPatchVersion) {
        continuous = true;
        break;
      }
      this._logger.debug('MessagePatchApplier._recover(); stored message is older than the patch', {
        serial,
        storedVersionSerial: latest.version.serial,
        firstPatchVersion,
      });
    }

    this._recoveries.delete(serial);

    if (!latest || !continuous) {
      // Changes between the stored version and the held patches may be missing, so wait for a full update instead
      this._logger.error('MessagePatchApplier._recover(); unable to find the message that the patch applies to', {
        serial,
        firstPatchVersion,
      });
      this._set(serial, { versionSerial: recovery.lastVersionSerial, recovered: false });
      return;
    }

    if (latest.action === ChatMessageAction.MessageDelete) {
      this._set(serial, { versionSerial: latest.version.serial, recovered: false });
      return;
    }

    let raw = rawMessageFromChatMessage(latest);
    let versionSerial = latest.version.serial;
    let patchedMessage = latest;
    let usable = true;
    for (const { patch, versionSerial: patchVersion } of recovery.patches) {
      if (patchVersion <= versionSerial) {
        continue;
      }
      try {
        raw = applyPatch(raw, patch);
      } catch (error: unknown) {
        this._logger.error('MessagePatchApplier._recover(); unable to apply patch to fetched message', {
          serial,
          versionSerial: patchVersion,
          error,
        });
        usable = false;
        break;
      }
      versionSerial = patchVersion;
      patchedMessage = parseMessage(raw as Ably.InboundMessage);
    }

    this._set(serial, { raw: usable ? raw : undefined, versionSerial, recovered: true });
    this._onPatched(patchedMessage);
  }
}

/**
 * Builds the realtime message that a chat message fetched over REST corresponds to, so that patches can be applied
 * to it.
 * @param message The chat message.
 * @returns The realtime message.
 */
const rawMessageFromChatMessage = (message: Message): Ably.Message => ({
  name: RealtimeMessageName.ChatMessage,
  serial: message.serial,
  clientId: message.clientId,
  timestamp: message.timestamp.getTime(),
  action: message.action,
  data: { text: message.text, metadata: message.metadata },
  extras: {
    headers: message.headers,
    ...(message.userClaim !== undefined && { userClaim: message.userClaim }),
  },
  version: {
    ...message.version,
    timestamp: message.version.timestamp.getTime(),
  },
  annotations: { summary: {} },
});
