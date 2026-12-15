import { z } from "zod";
import { tool, words } from "./tool.ts";
import type { Media } from "./platform.ts";

const href = z
  .url()
  .max(512)
  .refine((raw) => {
    const u = new URL(raw);
    return u.protocol === "https:" && !u.username && !u.password;
  });
const singleEmoji = new RegExp("^\\p{RGI_Emoji}$", "v");
export const emoji = z
  .string()
  .max(32)
  .refine((e) => singleEmoji.test(e));
const link = z.strictObject({ url: href, label: z.string().min(1).max(80), emoji: emoji.optional() });
const text = z
  .strictObject({
    type: z.literal("text"),
    text: z.string().min(1).max(2000),
    thumbnail: href.optional(),
    button: link.optional(),
  })
  .refine((b) => !(b.thumbnail && b.button));
const gallery = z.strictObject({
  type: z.literal("gallery"),
  images: z
    .array(
      z.strictObject({
        image: href,
        caption: z.string().max(256).optional(),
        spoiler: z.boolean().optional(),
      }),
    )
    .min(1)
    .max(10),
});
const separator = z.strictObject({
  type: z.literal("separator"),
  divider: z.boolean().optional(),
  large: z.boolean().optional(),
});
const buttons = z.strictObject({ type: z.literal("buttons"), buttons: z.array(link).min(1).max(5) });
function button(value: z.output<typeof link>) {
  return {
    type: 2,
    style: 5,
    url: value.url,
    label: value.label,
    ...(value.emoji ? { emoji: { name: value.emoji } } : {}),
  };
}

export function card(media: Media) {
  return tool(
    "_card",
    "Queue a Discord card after the reply. HTTPS images and link buttons only.",
    z.strictObject({
      blocks: z
        .array(z.discriminatedUnion("type", [text, gallery, separator, buttons]))
        .min(1)
        .max(6),
      accent: z
        .string()
        .regex(/^#[\da-fA-F]{6}$/)
        .optional(),
      boxed: z.boolean().optional(),
      spoiler: z.boolean().optional(),
    }),
    ({ blocks, accent, boxed = true, spoiler = false }) => {
      if (
        media.cards.length >= 2 ||
        blocks.reduce((n, b) => n + (b.type === "text" ? b.text.length : 0), 0) > 4000
      )
        throw new Error("Card limit");
      const content = blocks.map((b) => {
        switch (b.type) {
          case "text": {
            const body = { type: 10, content: b.text };
            if (!b.button && !b.thumbnail) return body;
            return {
              type: 9,
              components: [body],
              accessory: b.button ? button(b.button) : { type: 11, media: { url: b.thumbnail } },
            };
          }
          case "gallery":
            return {
              type: 12,
              items: b.images.map((i) => ({
                media: { url: i.image },
                description: i.caption,
                spoiler: i.spoiler,
              })),
            };
          case "separator":
            return { type: 14, divider: b.divider ?? true, spacing: b.large ? 2 : 1 };
          case "buttons":
            return { type: 1, components: b.buttons.map(button) };
        }
      });
      media.cards.push(
        boxed || spoiler || accent
          ? [
              {
                type: 17,
                accent_color: accent ? parseInt(accent.slice(1), 16) : undefined,
                spoiler,
                components: content,
              },
            ]
          : content,
      );
      return words("Card queued.");
    },
  );
}
