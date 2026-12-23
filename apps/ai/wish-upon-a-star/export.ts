// SPDX-License-Identifier: AGPL-3.0-only
// A one-time conversion, and deliberately not a step of the wish. ComfyUI's /prompt takes the prompt
// form of a graph, and the editor writes that form itself when a workflow is exported — so exporting
// from ComfyUI (Menu → Export → Save (API Format)) is the primary path, and this script is the same
// answer for anyone who would rather keep the file in a script. It has to be run against a started
// ComfyUI, because only that server knows which classes it has loaded.
//
//   bun apps/ai/wish-upon-a-star/export.ts "<saved workflow>.json" "<api format>.json" [--url http://127.0.0.1:8188]
//
// Point `workflow:` at the result. Every wish after that replaces only the values its `fields:` name
// and posts the file otherwise as it stands: no node is added, no value is taken from the server.
import { readFileSync, writeFileSync } from "node:fs";
import { objectInfo } from "./shelf.ts";
import { promptFor } from "./graph.ts";

const flag = process.argv.indexOf("--url");
const url = flag < 0 ? "http://127.0.0.1:8188" : process.argv[flag + 1] ?? "";
const [file, out] = [process.argv[2] ?? "", process.argv[3] ?? ""];
if (!file || !out) throw new Error("Usage: export.ts <saved workflow>.json <api format>.json [--url http://host:port]");
if (file === out) throw new Error("The exported file must not overwrite the saved workflow it reads");
if (!url.startsWith("http://")) throw new Error("ComfyUI is asked over loopback http only");

const saved = JSON.parse(readFileSync(file, "utf8")) as { nodes?: unknown };
if (!Array.isArray(saved?.nodes))
  throw new Error(file + " holds no nodes array, so it is not a saved editor workflow — copy an API-format export into the place workflow: names instead");

const graph = promptFor(saved, (await objectInfo(url, new AbortController().signal)).accepted);
writeFileSync(out, JSON.stringify(graph, null, 2) + "\n", { mode: 0o600 });
const classes = new Set(Object.values(graph).map((node) => node.class_type));
console.log(file + " → " + out + ": " + Object.keys(graph).length + " nodes across " + classes.size + " classes, all of them loaded by " + url);
