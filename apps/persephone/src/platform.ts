/** Transport IDs are opaque. Never give the model a reply destination or a token. */
export interface Message {
  id: string;
  room: string;
  sender: string;
  /** Transport-authenticated aliases only; never parsed from the message text. */
  senderAlt?: string;
  roleGranted?: boolean;
  chunkIndex?: number;
  /** Ephemeral interaction reply handle, retained only for this turn. */
  respond?(text: string, signal: AbortSignal): Promise<void>;
  text: string;
  direct: boolean;
  addressed: boolean;
  thread?: string;
  guild?: string;
  author?: string;
  /** Minimal, non-secret reply metadata (for example Teams service URL). */
  route?: Record<string, string>;
}
export type Receive = (message: Message) => Promise<void | boolean>;
export interface Transport {
  listen(receive: Receive, signal: AbortSignal, observe?: (m: Message) => void): Promise<void>;
  prepare?(message: Message, signal: AbortSignal): Promise<Message>;
  finish?(message: Message, ok: boolean, signal: AbortSignal): Promise<void>;
  sendHome?(
    destination: { id: string; threadId?: string | undefined },
    text: string,
    signal: AbortSignal,
  ): Promise<void>;
  send(message: Message, text: string, signal: AbortSignal): Promise<void>;
  react?(message: Message, emoji: string, signal: AbortSignal): Promise<void>;
  publish?(message: Message, media: Media, signal: AbortSignal): Promise<void>;
  /**
   * Up to 100 human messages in one room, newest first, older than `before` (unset: start at the
   * newest). Only a public archive asks, so a connector without a backlog read returns undefined.
   */
  history?(room: string, before: string | undefined, signal: AbortSignal): Promise<HistoryPage | undefined>;
}

export interface HistoryPage {
  rows: Archived[];
  /** Pagination belongs to the unfiltered transport page, not the accepted human entries. */
  before?: string;
}

/** One archived channel message, already narrowed to what a public log keeps. */
export interface Archived {
  sender?: string;
  id: string;
  at: number;
  author: string;
  body: string;
}
export interface Media {
  cards: object[][];
  images: Map<string, { bytes: Uint8Array; type: "image/png" | "image/avif"; description: string }>;
}
export type Options = Record<string, unknown>;
export type Secret = (envName: string) => string;
export type Factory = (options: Options, secret: Secret) => Transport;
