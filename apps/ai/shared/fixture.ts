import type { Client, MessageCreateOptions } from "discord.js";
import type { Hit } from "./discord.ts";

export function fixture() {
  const posted: MessageCreateOptions[] = [],
    dm: MessageCreateOptions[] = [],
    // A modal can only be an interaction's own response, so an app that wants a typed answer opens
    // one from a control before anything is deferred. Whatever it opens lands here for the test to read.
    modals: unknown[] = [];
  const client = {
    channels: {
      fetch: async (id: string) => ({
        guildId: "30",
        isSendable: () => true,
        send: async (m: MessageCreateOptions) => {
          if (id !== "40") throw new Error("wrong room");
          posted.push(m);
        },
      }),
    },
    users: {
      send: async (id: string, m: MessageCreateOptions) => {
        if (id !== "10") throw new Error("wrong owner");
        dm.push(m);
      },
    },
  } as unknown as Client;
  // A `text` answer makes this a modal submit: the typed value, not a button.
  function hit(action: string, opts: Record<string, unknown> = {}, user = "20"): Hit {
    const modal = opts.text !== undefined;
    return {
      showModal: async (m: unknown) => void modals.push(m),
      isButton: () => !modal && action.includes(":"),
      isChatInputCommand: () => !modal && !action.includes(":"),
      isModalSubmit: () => modal,
      fields: modal ? { getTextInputValue: () => String(opts.text) } : undefined,
      user: { id: user, username: "asker" },
      commandName: action,
      customId: action,
      id: "1",
      guildId: "30",
      channelId: "40",
      options: {
        getString: (k: string) => opts[k] ?? null,
        // A slash command's person option: Discord hands the picked user, and the app only ever needs
        // the id out of it.
        getUser: (k: string) => (opts[k] ?? null) as { id: string; username: string } | null,
        getBoolean: (k: string) => opts[k],
        getAttachment: (k: string) => opts[k] ?? null,
      },
    } as unknown as Hit;
  }
  return { client, posted, dm, modals, hit, p: { user: "20", guild: "30", channel: "40" } };
}
