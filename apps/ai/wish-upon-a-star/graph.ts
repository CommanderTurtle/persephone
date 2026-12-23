// SPDX-License-Identifier: AGPL-3.0-only

// The operator saves workflows in the editor's own format: nodes carrying a
// named copy of every widget value, links as tuples, and subgraph definitions
// that instance nodes reference by uuid. ComfyUI executes the prompt form: a
// map of node id to class and inputs, with every subgraph instance inlined and
// every UI-only control (a seed's "fixed" button, for example) gone.
//
// A wish never runs this: it posts the operator's own API-format export with a handful
// of values replaced. This is for `export.ts` alone — the one-time conversion for
// someone who would rather write the export from a script than save it from the menu.
// It matches a ComfyUI-authored prompt exactly on a graph whose saved file is unchanged
// since that run (verified against the `prompt` chunk written into an output png), and
// on a graph edited afterwards it keeps subtrees the editor leaves out. The editor's own
// export is the authority; this only ever refuses to write something link-broken.
//
// No name is guessed here. Widget values come from `widgets_values_named`,
// connections come from the link table, and subgraph sockets come from the
// definition's own boundary records. The input names a class accepts come from
// the caller: `/object_info` of the very server that runs the graph. Expanded
// nodes keep the editor's own id scheme, `instance:inner`.

type Ref = { id: string; slot: number };
// The document writes its own links as tuples and every subgraph definition
// writes its links as records, so both are read through one shape.
type Link = { id: number; origin: number; originSlot: number; target: number; targetSlot: number };
type RawLink = [number, number, number, number, number, string] | Record<string, number>;
const linkOf = (raw: RawLink): Link =>
  Array.isArray(raw)
    ? { id: raw[0], origin: raw[1], originSlot: raw[2], target: raw[3], targetSlot: raw[4] }
    : { id: raw.id!, origin: raw.origin_id!, originSlot: raw.origin_slot!, target: raw.target_id!, targetSlot: raw.target_slot! };
type Slot = { name: string; type?: string; link?: number | null };
type UINode = {
  id: number;
  type: string;
  mode?: number;
  inputs?: Slot[] | null;
  outputs?: { name: string }[] | null;
  widgets_values_named?: Record<string, unknown> | null;
};
type Socket = { name: string; linkIds?: number[] | null };
type Subgraph = {
  id: string;
  nodes: UINode[];
  links: RawLink[];
  inputs?: Socket[] | null;
  outputs?: Socket[] | null;
  inputNode: { id: number };
  outputNode: { id: number };
};
export type Workflow = {
  nodes: UINode[];
  links: RawLink[];
  definitions?: { subgraphs?: Subgraph[] } | null;
};
export type Prompt = Record<string, { class_type: string; inputs: Record<string, unknown> }>;

const MUTE = 2;
const BYPASS = 4;

// One graph level: the document, or one inlined instance. Boundary values are
// resolved on demand and remembered, because a subgraph may consume another
// subgraph's output in either order.
class Scope {
  readonly links = new Map<number, Link>();
  private readonly given = new Map<string, Ref | undefined>();
  private readonly returns = new Map<number, Ref | undefined>();
  constructor(
    readonly prefix: string,
    readonly nodes: UINode[],
    links: RawLink[],
    readonly defs: Map<string, Subgraph>,
    readonly def?: Subgraph,
    readonly instance?: { node: UINode; parent: Scope },
  ) {
    for (const link of links.map(linkOf)) this.links.set(link.id, link);
  }

  // What this instance was handed, under the name the definition gave the
  // socket. Inner links address the input node by slot, so socket order is the
  // slot order. A socket the instance left unconnected yields nothing, and the
  // inner node then keeps its own value, exactly as in the editor.
  input(name: string): Ref | undefined {
    if (!this.instance) return undefined;
    if (!this.given.has(name)) {
      const slot = this.instance.node.inputs?.find((s) => s.name === name);
      this.given.set(name, slot?.link ? this.instance.parent.link(slot.link) : undefined);
    }
    return this.given.get(name);
  }

  inputSlot(slot: number) {
    const name = this.def?.inputs?.[slot]?.name;
    if (!name) throw new Error("Subgraph has no input slot " + slot);
    return this.input(name);
  }

  // What this instance gives back: the inner socket feeding the definition's
  // output node, matched to this instance's own output order.
  output(slot: number): Ref | undefined {
    if (!this.returns.has(slot)) {
      // The instance lists its sockets in its own order, so match the
      // definition's boundary record by name and fall back to position.
      const mine = this.instance?.node.outputs?.[slot]?.name;
      const named = this.def?.outputs?.find((o) => o.name === mine) ?? this.def?.outputs?.[slot];
      const link = named?.linkIds?.map((id) => this.links.get(id)).find(Boolean);
      if (!link) throw new Error("Subgraph output " + (named?.name ?? slot) + " is unconnected");
      this.returns.set(slot, this.follow({ id: this.prefix + link.origin, slot: link.originSlot }));
    }
    return this.returns.get(slot);
  }

  link(id: number): Ref | undefined {
    const link = this.links.get(id);
    if (!link) throw new Error("Link " + id + " is missing");
    if (this.def && link.origin === this.def.outputNode.id)
      throw new Error("A subgraph cannot read its own output node");
    if (this.def && link.origin === this.def.inputNode.id) return this.inputSlot(link.originSlot);
    return this.follow({ id: this.prefix + link.origin, slot: link.originSlot });
  }

  // Follow inlined-instance and bypass indirection until a real prompt node. A bypassed node with
  // nothing behind it — a model loader on bypass whose name is a widget, say — has no replacement to
  // hand on, and answering with its own id is how a prompt ends up linking a node it never contains:
  // ComfyUI then answers "Exception when validating inner node: '<id>'" and ignores the output.
  // Nothing is the honest answer, which is what the editor does with that socket, leaving the
  // consumer's own widget in charge.
  private follow(ref: Ref, seen = new Set<string>()): Ref | undefined {
    for (;;) {
      const key = ref.id + "." + ref.slot;
      if (seen.has(key)) throw new Error("Subgraph cycle at " + key);
      seen.add(key);
      const inside = scopes.get(ref.id);
      if (inside) {
        const returned = inside.output(ref.slot);
        if (!returned) return undefined;
        ref = returned;
        continue;
      }
      if (bypass.has(ref.id)) {
        const around = bypass.get(ref.id);
        if (!around) return undefined;
        ref = around;
        continue;
      }
      return ref;
    }
  }
}

let scopes = new Map<string, Scope>();
let bypass = new Map<string, Ref | undefined>();
let muted = new Set<string>();

function flatten(scope: Scope, out: { id: string; node: UINode; scope: Scope }[]) {
  for (const node of scope.nodes) {
    const def = scope.defs.get(node.type);
    const id = scope.prefix + node.id;
    if ((node.mode ?? 0) === MUTE) {
      muted.add(id);
      continue;
    }
    // A note has no socket to execute from, so it never reaches a prompt.
    if (!(node.outputs?.length ?? 0) && !def) {
      muted.add(id);
      continue;
    }
    if (!def) {
      out.push({ id, node, scope });
      continue;
    }
    const inside = new Scope(id + ":", def.nodes, def.links, scope.defs, def, { node, parent: scope });
    scopes.set(id, inside);
    flatten(inside, out);
  }
}

export function promptFor(doc: unknown, known: Record<string, string[]>): Prompt {
  const saved = doc as Workflow;
  if (!saved || !Array.isArray(saved.nodes) || !Array.isArray(saved.links))
    throw new Error("Expected a saved ComfyUI workflow");
  scopes = new Map();
  bypass = new Map();
  muted = new Set();
  const defs = new Map((saved.definitions?.subgraphs ?? []).map((d) => [d.id, d]));
  const top = new Scope("", saved.nodes, saved.links, defs);
  const flat: { id: string; node: UINode; scope: Scope }[] = [];
  flatten(top, flat);
  // A graph is only worth posting to a server that can run every node in it. While ComfyUI is still
  // importing custom nodes its `/object_info` is missing entries, and a node whose class is absent
  // would otherwise be posted with none of its values at all — which the finished server answers by
  // ignoring every output and executing nothing. Say which nodes instead.
  const missing = new Set<string>();
  // Two passes: a bypassed node may sit behind another bypassed one, and resolving the replacement
  // while the map is still being filled makes the answer depend on the order the file lists them in.
  for (const { id, node } of flat) if ((node.mode ?? 0) === BYPASS) bypass.set(id, undefined);
  for (const { id, node, scope } of flat)
    if ((node.mode ?? 0) === BYPASS)
      bypass.set(id, (node.inputs ?? []).map((s) => (s.link ? scope.link(s.link) : undefined)).find(Boolean));
  const prompt: Prompt = {};
  for (const { id, node, scope } of flat) {
    if (bypass.has(id)) continue;
    const declared = known[node.type];
    if (!declared) missing.add(node.type);
    const accepts = new Set(declared ?? []);
    const inputs: Record<string, unknown> = {};
    // A grouped input — the dynamic combo or autogrowing list a modern graph is built out of — is one
    // declared name, and the editor writes the group's members beside it as `group.member`, which the
    // class does not declare. ComfyUI folds those dotted names into the group itself, so they are
    // posted exactly as written, links included: a member posted under its bare name is refused
    // ("Required input is missing") and one posted nested inside the group value is refused at
    // execution. Anything the class declares under no name at all — a seed widget's "fixed" button —
    // stays out.
    const declaredUnder = (name: string) => {
      for (let at = name.indexOf("."); at > 0; at = name.indexOf(".", at + 1)) if (accepts.has(name.slice(0, at))) return true;
      return false;
    };
    const put = (name: string, value: unknown) => {
      if ((accepts.has(name) || declaredUnder(name)) && !(name in inputs)) inputs[name] = value;
    };
    for (const slot of node.inputs ?? []) {
      if (!slot.link) continue;
      const ref = scope.link(slot.link);
      if (ref && !muted.has(ref.id)) put(slot.name, [ref.id, ref.slot]);
    }
    for (const [name, value] of Object.entries(node.widgets_values_named ?? {})) put(name, value);
    prompt[id] = { class_type: node.type, inputs };
  }
  if (missing.size)
    throw new Error(
      "ComfyUI cannot run this graph: it has not loaded " +
        [...missing].sort().join(", ") +
        " — its custom nodes are still starting.",
    );
  // A prompt that links a node it never sent is answered by ComfyUI with an unresolvable inner node
  // and every output of that chain ignored, so the converter reads its own output before anyone has
  // to learn this from a console line three minutes into a generation.
  for (const [id, node] of Object.entries(prompt))
    for (const [field, value] of Object.entries(node.inputs))
      if (Array.isArray(value) && value.length === 2 && !Object.hasOwn(prompt, String(value[0])))
        throw new Error("Nothing to run: " + id + "." + field + " links to node " + value[0] + ", which the graph does not contain");
  return prompt;
}
