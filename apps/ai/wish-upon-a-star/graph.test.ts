import { test, expect } from "bun:test";
import { promptFor } from "./graph.ts";

// A graph written the way the editor writes one. Two modern grouped inputs: a dynamic combo
// (`sampling_mode`, whose branch members sit beside it) and an autogrowing list (`values`, whose rows
// are slots the class never declares by name). Both carry a member fed by a link, and one node carries
// a UI-only control the class has no name for.
const grouped = {
  nodes: [
    {
      id: 1,
      type: "SeedNode",
      inputs: [],
      outputs: [{ name: "value", type: "INT" }],
      widgets_values_named: { seed: 422329154419145, control_after_generate: "randomize" },
    },
    {
      id: 2257,
      type: "TextGenerate",
      inputs: [
        { name: "clip", type: "MODEL", link: null },
        { name: "sampling_mode.seed", type: "INT", link: 7 },
      ],
      outputs: [{ name: "output", type: "STRING" }],
      widgets_values_named: {
        clip: "CheckPointLoader",
        prompt: "a lighthouse at dusk",
        sampling_mode: "on",
        "sampling_mode.temperature": 0.7,
        "sampling_mode.top_p": 0.95,
        control_after_generate: "fixed",
      },
    },
    {
      id: 4484,
      type: "ComfyMathExpression",
      inputs: [
        { name: "expression", type: "STRING", link: null },
        { name: "values", type: "COMFY_AUTOGROW_V3", link: null },
        { label: "a", name: "values.a", type: "FLOAT,INT,BOOLEAN", link: 8 },
      ],
      outputs: [{ name: "output", type: "FLOAT" }],
      widgets_values_named: { expression: "a / 2" },
    },
  ],
  links: [
    [7, 1, 0, 2257, 0, "INT"],
    [8, 1, 0, 4484, 0, "INT"],
  ],
};

// What `/object_info` of a server that has finished loading declares: the group names, never their
// members, and never the UI-only control.
const loaded = {
  SeedNode: ["seed", "control_after_generate"],
  TextGenerate: ["clip", "prompt", "max_length", "sampling_mode"],
  ComfyMathExpression: ["expression", "values"],
};

test("a grouped member is posted under the name the editor wrote, not a name of our own", () => {
  const prompt = promptFor(grouped, loaded);
  expect(prompt["2257"]!.inputs.sampling_mode).toBe("on"); // the group value selects the branch
  expect(prompt["2257"]!.inputs["sampling_mode.temperature"]).toBe(0.7);
  expect(prompt["2257"]!.inputs["sampling_mode.top_p"]).toBe(0.95);
  expect(prompt["2257"]!.inputs["sampling_mode.seed"]).toEqual(["1", 0]); // a member fed by a link
  expect(prompt["4484"]!.inputs["values.a"]).toEqual(["1", 0]); // an autogrowing list row
  expect(prompt["4484"]!.inputs.expression).toBe("a / 2");
  // A member renamed to its bare leaf is refused by a running ComfyUI, so the dotted key is the only
  // form worth posting and nothing under a bare member name should leak out.
  expect("temperature" in prompt["2257"]!.inputs).toBe(false);
  expect("a" in prompt["4484"]!.inputs).toBe(false);
  // The container slot itself has no value of its own; ComfyUI assembles it from the members.
  expect("values" in prompt["4484"]!.inputs).toBe(false);
});

test("a control the class has no name for stays out", () => {
  const prompt = promptFor(grouped, loaded);
  expect("control_after_generate" in prompt["2257"]!.inputs).toBe(false); // named, but not declared here
  expect(prompt["1"]!.inputs.control_after_generate).toBe("randomize"); // declared, so kept
});

test("a class the server has not loaded stops the submission by name", () => {
  // Mid-restart, `/object_info` is missing the custom nodes; posting anyway would ship every one of
  // those nodes with no values, and the finished server would run the graph and produce nothing.
  const err = () => promptFor(grouped, { SeedNode: ["seed"] });
  expect(err).toThrow(/ComfyMathExpression, TextGenerate|TextGenerate, ComfyMathExpression/);
  expect(err).not.toThrow(/SeedNode/);
});

// The shape a real graph grew: a model loader on bypass, nothing wired into it, and its name sitting
// in a widget the prompt cannot link. Answering that socket with the bypassed node's own id is what
// made ComfyUI answer "Exception when validating inner node: '<id>'" and drop every output of the
// chain — the editor leaves the consumer unconnected instead, where its own widget takes over.
test("a bypassed node with nothing behind it leaves its consumer unconnected", () => {
  const bypassed = {
    nodes: [
      {
        id: 1,
        type: "UNETLoader",
        mode: 4,
        inputs: [],
        outputs: [{ name: "MODEL", type: "MODEL", links: [7] }],
        widgets_values_named: { unet_name: "v1.safetensors" },
      },
      {
        id: 2,
        type: "KSampler",
        inputs: [{ name: "model", type: "MODEL", link: 7 }],
        outputs: [{ name: "LATENT", type: "LATENT", links: [8] }],
        widgets_values_named: { seed: 7 },
      },
      {
        id: 3,
        type: "SaveImage",
        inputs: [{ name: "samples", type: "LATENT", link: 8 }],
        outputs: [{ name: "OUTPUT_NODE", type: "VALUE" }],
        widgets_values_named: {},
      },
    ],
    links: [
      [7, 1, 0, 2, 0, "MODEL"],
      [8, 2, 0, 3, 0, "LATENT"],
    ],
  };
  const known = { UNETLoader: ["unet_name"], KSampler: ["model", "seed"], SaveImage: ["samples"] };
  const prompt = promptFor(bypassed, known);
  expect(Object.hasOwn(prompt, "1")).toBe(false); // the bypassed loader is not in the graph anyone runs
  expect(prompt["2"]!.inputs.model).toBeUndefined(); // and nothing points at it either
  expect(prompt["3"]!.inputs.samples).toEqual(["2", 0]); // the rest of the chain is intact
});
