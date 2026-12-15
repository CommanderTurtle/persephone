import { z } from "zod";
import type { Output, Tool } from "./rpc.ts";

export const words = (text: string): Output[] => [{ type: "text", text: text.slice(0, 48000) || "(empty)" }];

export function tool<T extends z.ZodObject>(
  name: string,
  description: string,
  schema: T,
  run: (args: z.output<T>, signal: AbortSignal) => Output[] | Promise<Output[]>,
): Tool {
  const { $schema, ...parameters } = z.toJSONSchema(schema, { target: "draft-7", io: "input" });
  return {
    name,
    description,
    parameters: { ...parameters, additionalProperties: false },
    async invoke(value, signal) {
      signal.throwIfAborted();
      return run(schema.parse(value), signal);
    },
  };
}
