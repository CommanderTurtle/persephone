import { dirname, isAbsolute, resolve } from "node:path";
import { z } from "zod";

const name = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/);

// One file saying what this machine serves. Each entry names a service and points at the
// configuration that defines it, resolved from the manifest's own directory so the set moves
// as a unit. Naming a service in the manifest is what makes `serve wish` mean anything for an
// application, whose own file has no id of its own.
const schema = z.strictObject({
  omp: z.string().min(1).default("omp"),
  root: z.string().refine(isAbsolute, "Use an absolute path").optional(),
  services: z
    .array(z.strictObject({ name, config: z.string().min(1), enabled: z.boolean().default(true) }))
    .min(1),
});

// `enabled: false` is how a bot gets turned off without deleting its configuration: the entry
// stays valid, keeps its name reserved, and is never started, checked or sent to.
export function readManifest(input: unknown, file: string) {
  const parsed = schema.safeParse(input);
  // A ZodError has no printable `message` for the CLI, which prints its generic hint for
  // anything that is not a plain Error. Naming the file and the key is the whole diagnosis.
  if (!parsed.success)
    throw new Error(
      `Manifest ${file}: ` +
        [...new Set(parsed.error.issues.map((i) => (i.path.join(".") || "services") + " " + i.message))].join("; "),
    );
  const directory = dirname(file);
  const names = new Set<string>();
  const paths = new Set<string>();
  const services = parsed.data.services.map((entry) => {
    if (names.has(entry.name))
      throw new Error(`Manifest ${file}: duplicate service name ${entry.name}`);
    names.add(entry.name);
    const path = isAbsolute(entry.config) ? entry.config : resolve(directory, entry.config);
    // Two enabled services on one file would start the same profiles, or the same bot, twice
    // under two names. A disabled entry starts nothing, so it may still name that file.
    if (entry.enabled) {
      if (paths.has(path))
        throw new Error(`Manifest ${file}: ${entry.name} reuses the configuration of another service: ${path}`);
      paths.add(path);
    }
    return { ...entry, path };
  });
  return { omp: parsed.data.omp, root: parsed.data.root, services };
}
