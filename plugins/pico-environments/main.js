// Pico system environments to binary glTF. Runs in Studio's plugin sandbox.
//
// Pico ships every environment in one APK (com.picoxr.systemenv): each is
// a zip, assets/scene/<Name>/<name>.bundle, stored uncompressed. Inside:
//   AssetInfo.json   guid, type and source path of every asset
//   <n>.scene.data   the entity tree as JSON, or (Beachfront Cinema) binary:
//                    a header of section ends, then entities, each a name,
//                    parent, children, enable byte and protobuf components
//                    numbered as the JSON's `__index` numbers them
//   <guid>.<type>.data  assets: mesh, texture, materialinstance, shader_origin_mtlx, ...
// Assets are protobuf messages, each opened by a type tag (0x02, a length
// byte, a C++ type name). A repeated field of messages is announced once by
// its key and a type tag, then each element follows with the same key.
// Byte buffers are a type tag, a varint length and the raw bytes.
//
// What comes across: the entity tree (names, transforms), meshes (position,
// normal, UVs 0 and 1, tangent, vertex colour where the material reads it),
// materials (MaterialX graphs compiled to WGSL via STUDIO_materials_shader,
// with base colour traced as fallback for skinned meshes, opaque, masked,
// alpha or additive blend, culling), textures (ASTC 2D and cubemaps as KTX,
// passed through as stored, HDR too; RGBA8 and R8 as PNG; RGBA8 cubemaps as
// KTX; RGBA16F and R11F_G11F_B10F as RGBA16F KTX), skeletons and their bone
// animations (glTF skins and clips), sounds (KHR_audio_emitter: ambient ones
// heard everywhere, object ones from their entity) and the image light
// (STUDIO_environment). Not: particles, timelines, video textures and
// material animations; the import's log counts what was left out.

const NO_PARENT = 4294967295;

// ─── Zip, read in slices so a 2 GB APK is never held whole ─────────────

async function bytesOf(blob, start, end) {
  return new Uint8Array(await blob.slice(start, end).arrayBuffer());
}

/** The entries of the zip `blob`, by name: where each one's data is and how it is stored. */
async function zipEntries(blob) {
  const tailStart = Math.max(0, blob.size - 65557);
  const tail = await bytesOf(blob, tailStart, blob.size);
  const view = new DataView(tail.buffer);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("it isn't a zip");
  const count = view.getUint16(eocd + 10, true);
  const cdSize = view.getUint32(eocd + 12, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  if (cdOffset === 0xffffffff || count === 0xffff) throw new Error("it's a ZIP64 archive, which this plugin doesn't read");
  const cd = await bytesOf(blob, cdOffset, cdOffset + cdSize);
  const v = new DataView(cd.buffer);
  const entries = new Map();
  const names = new TextDecoder();
  for (let i = 0, n = 0; n < count; n++) {
    if (v.getUint32(i, true) !== 0x02014b50) throw new Error("its zip directory is damaged");
    const method = v.getUint16(i + 10, true);
    const csize = v.getUint32(i + 20, true);
    const size = v.getUint32(i + 24, true);
    const nameLen = v.getUint16(i + 28, true);
    const extraLen = v.getUint16(i + 30, true);
    const commentLen = v.getUint16(i + 32, true);
    const local = v.getUint32(i + 42, true);
    entries.set(names.decode(cd.subarray(i + 46, i + 46 + nameLen)), { method, csize, size, local });
    i += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** Where an entry's data starts: past its local header, whose lengths can differ from the directory's. */
async function dataStart(blob, entry) {
  const h = new DataView((await bytesOf(blob, entry.local, entry.local + 30)).buffer);
  if (h.getUint32(0, true) !== 0x04034b50) throw new Error("a zip entry is damaged");
  return entry.local + 30 + h.getUint16(26, true) + h.getUint16(28, true);
}

/** A stored entry as a slice of `blob`, without reading it. */
async function storedSlice(blob, entry) {
  if (entry.method !== 0) throw new Error("an environment is compressed inside the APK");
  const start = await dataStart(blob, entry);
  return blob.slice(start, start + entry.size);
}

async function readEntry(blob, entry) {
  const start = await dataStart(blob, entry);
  const raw = blob.slice(start, start + entry.csize);
  if (entry.method === 0) return new Uint8Array(await raw.arrayBuffer());
  if (entry.method !== 8) throw new Error(`a zip entry uses compression method ${entry.method}`);
  const out = new Uint8Array(await new Response(raw.stream().pipeThrough(new DecompressionStream("deflate-raw"))).arrayBuffer());
  if (out.length !== entry.size) throw new Error("a zip entry inflated to the wrong size");
  return out;
}

// ─── Pico's protobuf ────────────────────────────────────────────────────

const text = new TextDecoder();

function varint(b, at) {
  let value = 0;
  let scale = 1;
  for (;;) {
    if (at >= b.length) throw new Error("a message ends inside a number");
    const c = b[at++];
    value += (c & 0x7f) * scale;
    if (c < 0x80) return [value, at];
    scale *= 128;
  }
}

/** The type tag at `at`, if one is there: [type name, where the body starts]. */
function typeTag(b, at) {
  if (b[at] !== 2 || at + 2 > b.length) return null;
  const n = b[at + 1];
  if (at + 2 + n > b.length) return null;
  const name = text.decode(b.subarray(at + 2, at + 2 + n));
  return /^[\w:<> ,]+::[\w:<> ,]+$/.test(name) ? [name, at + 2 + n] : null;
}

/** A message's fields by number, each a list of numbers or byte arrays. */
function message(b) {
  const fields = new Map();
  let at = typeTag(b, 0)?.[1] ?? 0;
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  while (at < b.length) {
    const [key, next] = varint(b, at);
    const wire = key % 8;
    let value;
    if (wire === 0) [value, at] = varint(b, next);
    else if (wire === 1) (value = view.getFloat64(next, true)), (at = next + 8);
    else if (wire === 5) (value = view.getFloat32(next, true)), (at = next + 4);
    else if (wire === 2) {
      const tag = typeTag(b, next);
      if (tag && tag[1] < b.length && varint(b, tag[1])[0] === key) {
        at = tag[1]; // a repeated field's type, announced once
        continue;
      }
      const [len, start] = varint(b, next);
      value = b.subarray(start, start + len);
      at = start + len;
    } else throw new Error(`a message has wire type ${wire}`);
    const f = Math.floor(key / 8);
    if (!fields.has(f)) fields.set(f, []);
    fields.get(f).push(value);
  }
  return fields;
}

const one = (m, f) => m.get(f)?.[0];
const str = (m, f) => (m.has(f) ? text.decode(one(m, f)) : "");
const all = (m, f) => m.get(f) ?? [];

/** A byte buffer field: its type tag, its length, its bytes. */
function buffer(b) {
  const at = typeTag(b, 0)?.[1] ?? 0;
  const [len, start] = varint(b, at);
  return b.subarray(start, start + len);
}

const packed = (b) => {
  const out = [];
  for (let at = 0; at < b.length; ) {
    let v;
    [v, at] = varint(b, at);
    out.push(v);
  }
  return out;
};

// ─── The binary scene and asset index (Beachfront Cinema) ──────────────

/** Fields read from binary components, by C++ type, numbered as the JSON's `__index`; a list names its element type. */
const SCHEMA = {
  "spatial::ecs::TransformComponent": { 1: "Position", 2: "Rotation", 3: "Scale" },
  "spatial::math::TVector3<float>": { 1: "x", 2: "y", 3: "z" },
  "spatial::math::TQuaternion<float>": { 1: "x", 2: "y", 3: "z", 4: "w" },
  "spatial::ecs::ModelComponent": { 1: "m_Mesh", 2: ["m_Materials", "spatial::ecs::resource::MaterialReference"] },
  "spatial::ecs::resource::MeshResourceReference": { 1: "name", 2: "location", 10: "skeletonResLocation" },
  "spatial::ecs::resource::MaterialReference": { 1: "name", 2: "location", 30: "materialIndex" },
  "spatial::ecs::resource::ResourceLocation": { 1: "type", 2: "path" },
  "spatial::ecs::resource::TextureResourceReference": { 1: "name", 2: "location" },
  "spatial::ecs::StageEnvironmentLightingComponent": { 2: "mIblTextureOne", 4: "mIntensity" },
  "spatial::ecs::AnimGraphComponentPersistentData": { 1: ["animationResources", "spatial::ecs::AnimationResourcePersistentData"] },
  "spatial::ecs::AnimationResourcePersistentData": { 1: "animName", 2: "animGuid", 3: "animKey" },
  "spatial::ecs::AudioResourceLibraryComponentPersistentData": { 1: ["audioResources", "spatial::ecs::AudioResourcePersistentData"] },
  "spatial::ecs::AudioResourcePersistentData": { 1: "audioName", 2: "audioGuid", 3: "audioKey" },
  "spatial::ecs::AmbientAudioComponent": { 1: "gain" },
  "spatial::ecs::ObjectAudioComponent": { 3: "gain", 5: "attenuationMode", 6: "minDistance", 7: "maxDistance" },
  "spatial::ecs::TimelineComponentPersistentData": { 1: "timelineResource" },
  "spatial::ecs::TimelineResourcePersistentData": { 1: "timelineName", 2: "timelineGuid" },
};

/** A binary component as the JSON scenes spell it, for the fields SCHEMA names. */
function decode(bytes, type = typeTag(bytes, 0)?.[0]) {
  const fields = SCHEMA[type];
  const out = {};
  if (!fields) return out;
  for (const [f, values] of message(bytes)) {
    if (!fields[f]) continue;
    const [name, element] = Array.isArray(fields[f]) ? fields[f] : [fields[f]];
    const v = values[0];
    if (element) out[name] = { __elements: values.map((e) => decode(e, element)) };
    else out[name] = typeof v === "number" ? v : typeTag(v, 0) ? decode(v) : text.decode(v);
  }
  return out;
}

const SCENE_MAGIC = 0xa69bea24;

/** A binary scene's entities, shaped as the JSON's. */
function binaryScene(b) {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b.length < 20 || view.getUint32(0, true) !== SCENE_MAGIC) throw new Error("the scene is in a form this plugin doesn't know");
  // Four section ends follow the magic: header, summary, asset references, entities.
  let at = view.getUint32(12, true);
  const end = view.getUint32(16, true);
  if (end > b.length || at > end) throw new Error("the scene is shorter than its header says");
  const take = (n) => {
    if (at + n > end) throw new Error("the scene ends inside an entity");
    at += n;
    return b.subarray(at - n, at);
  };
  const u32 = () => (take(4), view.getUint32(at - 4, true));
  const entities = [];
  for (let count = u32(); count > 0; count--) {
    const id = u32();
    const name = text.decode(take(u32()));
    const parent = u32();
    const children = [];
    for (let n = u32(); n > 0; n--) children.push(u32());
    const enable = take(1)[0] !== 0;
    const elements = [];
    for (let n = u32(); n > 0; n--) {
      take(8); // zero, then the type name's hash
      const typeName = text.decode(take(u32()));
      elements.push({ typeName, detail: decode(take(u32())) });
    }
    entities.push({ id, name, parent, children, enable, elements });
  }
  return { entities };
}

/** A binary asset index, shaped as the JSON's elements. */
const binaryAssetInfo = (b) =>
  all(message(b), 1).map((raw) => {
    const m = message(raw);
    return { type: str(m, 1), guid: one(m, 2), name: str(m, 3), path: str(m, 4), dependencies: all(m, 5).map((d) => text.decode(d)) };
  });

// ─── Skeletons and animations ──────────────────────────────────────────

const vector = (raw, n) => {
  const m = message(raw);
  return Array.from({ length: n }, (_, i) => one(m, i + 1) ?? 0);
};

/** A skeleton's joints: full path name, parent index (zigzag, -1 for a root), inverse bind matrix (columns) and rest pose. */
function joints(bytes) {
  return all(message(bytes), 1).map((raw) => {
    const j = message(raw);
    const z = one(j, 2) ?? 0;
    const pose = message(one(j, 4));
    return {
      name: str(j, 1),
      parent: z % 2 ? -(z + 1) / 2 : z / 2,
      inverseBind: all(message(one(j, 3)), 1).flatMap((column) => vector(column, 4)),
      translation: vector(one(pose, 1), 3),
      rotation: vector(one(pose, 2), 4),
      scale: vector(one(pose, 3), 3),
    };
  });
}

const PATHS = { 2: "translation", 3: "rotation", 4: "scale" };

/** An animation clip's bone tracks: joint path, glTF path, times (seconds) and values. Tracks of other kinds are counted. */
function clip(bytes) {
  const outer = message(message(bytes).get(2)?.[0] ?? new Uint8Array());
  const c = message(buffer(one(outer, 4) ?? new Uint8Array()));
  const basic = message(one(c, 1) ?? new Uint8Array());
  const tracks = [];
  for (const [field, path] of Object.entries(PATHS))
    for (const raw of all(c, Number(field))) {
      const t = message(raw);
      const keys = message(one(t, 3));
      const times = one(keys, 1);
      const values = buffer(one(keys, 5));
      const width = path === "rotation" ? 4 : 3;
      const count = times.length / 8;
      if (!Number.isInteger(count) || values.length !== count * width * 4) continue;
      const seconds = new Float32Array(count);
      const view = new DataView(times.buffer, times.byteOffset, times.byteLength);
      for (let i = 0; i < count; i++) seconds[i] = view.getFloat64(i * 8, true);
      tracks.push({ joint: str(t, 1), path, interpolation: str(t, 2) === "Step" ? "STEP" : "LINEAR", seconds, values, width });
    }
  return { name: str(basic, 1), tracks };
}

// ─── MaterialX: parse, trace base colour, and compile to WGSL ──────────

/** Elements, nodedefs and nodegraphs of a MaterialX document. */
function parseMtlx(xml) {
  const nodes = new Map();
  const nodedefs = new Map();
  const nodegraphs = new Map();
  const stack = [];
  const attrs = (s) => Object.fromEntries([...s.matchAll(/([\w:]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
  for (const m of xml.matchAll(/<(\/?)([\w:.]+)([^>]*?)(\/?)>/g)) {
    const [, close, tag, rest, selfClose] = m;
    if (tag.startsWith("?") || tag.startsWith("!")) continue;
    if (close) {
      stack.pop();
      continue;
    }
    const a = attrs(rest);
    const parent = stack[stack.length - 1];
    let el = null;
    if (tag === "input" || tag === "output") {
      if (parent?.node) parent.node[tag === "input" ? "inputs" : "outputs"].set(a.name, a);
      else if (parent?.def) parent.def[tag === "input" ? "inputs" : "outputs"].set(a.name, a);
      else if (tag === "output" && parent?.graph) parent.graph.outputs.set(a.name, a);
    } else if (tag === "nodedef") {
      const def = { name: a.name, node: a.node, inputs: new Map(), outputs: new Map() };
      if (a.node) nodedefs.set(a.node, def);
      el = { def };
    } else if (tag === "nodegraph") {
      const graph = { name: a.name, nodedef: a.nodedef, nodes: new Map(), outputs: new Map() };
      if (a.nodedef) nodegraphs.set(a.nodedef, graph);
      if (a.name) nodegraphs.set(a.name, graph);
      el = { graph };
    } else if (tag !== "materialx" && !tag.startsWith("xi:") && a.name) {
      const graph = stack.find((s) => s.graph)?.graph ?? null;
      const node = { tag, name: a.name, type: a.type ?? "", nodedef: a.nodedef ?? "", inputs: new Map(), outputs: new Map() };
      (graph ? graph.nodes : nodes).set(a.name, node);
      el = { node };
    }
    if (!selfClose) stack.push(el ?? {});
  }
  return { nodes, nodedefs, nodegraphs };
}

const COLOR_INPUTS = ["base_color", "color", "diffuseColor", "baseColor", "emission_color"];

/** The surface's base colour: the texture parameter and colour parameter feeding it, and whether it is unlit and reads vertex colour. */
function traceBaseColor(parsed) {
  const { nodes, nodedefs, nodegraphs } = parsed;
  const list = [...nodes.values()];
  const material = list.find((n) => n.type === "material");
  const surfaceName = [...(material?.inputs.values() ?? [])].find((i) => i.type === "surfaceshader")?.nodename;
  const surface = (surfaceName && nodes.get(surfaceName)) || list.find((n) => n.type === "surfaceshader");
  const allNodes = [...list, ...[...nodegraphs.values()].flatMap((g) => [...g.nodes.values()])];
  const out = { texture: null, color: null, unlit: !!surface && /unlit/i.test(surface.tag), vertexColor: allNodes.some((n) => n.tag === "geomcolor") };
  const start = [...(surface?.inputs.values() ?? [])].find((i) => COLOR_INPUTS.includes(i.name));
  if (!start) return out;
  const queue = [[start, nodes]];
  const seen = new Set();
  while (queue.length && !(out.texture && out.color)) {
    const [input, scope] = queue.shift();
    if (input.interfacename && /^color[34]$/.test(input.type) && !out.color) out.color = input.interfacename;
    let target = null;
    let nextScope = scope;
    if (input.nodegraph) {
      const g = nodegraphs.get(input.nodegraph);
      const go = g?.outputs.get(input.output ?? "out");
      if (go?.nodename) (target = g.nodes.get(go.nodename)), (nextScope = g.nodes);
    } else if (input.nodename) {
      target = scope.get(input.nodename);
    }
    if (!target || seen.has(target)) continue;
    seen.add(target);
    const file = [...target.inputs.values()].find((i) => i.type === "filename");
    if (file && !out.texture) out.texture = file.interfacename ?? `${target.name}_${file.name}`;
    const def = nodedefs.get(target.tag);
    const sub = def && nodegraphs.get(def.name);
    if (sub) {
      const go = sub.outputs.get(input.output ?? "out") ?? [...sub.outputs.values()][0];
      if (go?.nodename) queue.push([{ nodename: go.nodename, output: go.output }, sub.nodes]);
    }
    for (const i of target.inputs.values()) queue.push([i, nextScope]);
  }
  return out;
}

/** Decode a Pico material uniform (field 14) into a typed JS value. */
function decodeUniform(u) {
  const b = u.bytes;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const floats = (n) => (b.length >= n * 4 ? Array.from({ length: n }, (_, i) => v.getFloat32(i * 4, true)) : null);
  if (u.type === "FLOAT") return { type: "float", val: floats(1) };
  if (u.type === "FLOAT2") return { type: "vector2", val: floats(2) };
  if (u.type === "FLOAT3") return { type: "vector3", val: floats(3) };
  if (u.type === "FLOAT4") return { type: "vector4", val: floats(4) };
  if (u.type === "INT") return { type: "integer", val: b.length >= 4 ? [v.getInt32(0, true)] : [0] };
  if (u.type === "UINT") return { type: "integer", val: b.length >= 4 ? [v.getUint32(0, true)] : [0] };
  if (u.type === "BOOL") return { type: "boolean", val: [b.length > 0 && b[0] !== 0] };
  if (u.type === "MAT4") return { type: "matrix44", val: floats(16) };
  return null;
}

const WGSL_TYPE = {
  float: "f32",
  integer: "i32",
  boolean: "bool",
  vector2: "vec2<f32>",
  vector3: "vec3<f32>",
  color3: "vec3<f32>",
  vector4: "vec4<f32>",
  color4: "vec4<f32>",
  matrix33: "mat3x3<f32>",
  matrix44: "mat4x4<f32>",
};

const normType = (t) => (t === "color3" ? "vector3" : t === "color4" ? "vector4" : t || "float");
const vecWidth = (t) => ({ float: 1, integer: 1, boolean: 1, vector2: 2, vector3: 3, vector4: 4 })[normType(t)] ?? 0;

/** Format a finite JS number as a valid WGSL f32 literal. */
function f32(n) {
  if (!Number.isFinite(n)) return "0.0";
  const s = Number(n.toPrecision(7)).toString();
  return /[.eE]/.test(s) ? s : `${s}.0`;
}

function parseLiteral(type, raw) {
  const t = normType(type);
  if (t === "boolean") return { type: "boolean", code: raw === "true" || raw === "1" ? "true" : "false", literal: raw === "true" || raw === "1" };
  if (t === "integer") {
    const n = Math.trunc(Number(raw || 0)) || 0;
    return { type: "integer", code: `${n}i`, literal: n };
  }
  const nums = (raw ?? "")
    .split(",")
    .map((s) => Number(s.trim()))
    .map((n) => (Number.isFinite(n) ? n : 0));
  if (t === "float") return { type: "float", code: f32(nums[0] ?? 0), literal: nums[0] ?? 0 };
  if (t === "vector2") return { type: "vector2", code: `vec2<f32>(${f32(nums[0] ?? 0)}, ${f32(nums[1] ?? 0)})` };
  if (t === "vector3") return { type: "vector3", code: `vec3<f32>(${f32(nums[0] ?? 0)}, ${f32(nums[1] ?? 0)}, ${f32(nums[2] ?? 0)})` };
  if (t === "vector4") return { type: "vector4", code: `vec4<f32>(${f32(nums[0] ?? 0)}, ${f32(nums[1] ?? 0)}, ${f32(nums[2] ?? 0)}, ${f32(nums[3] ?? 0)})` };
  if (t === "matrix33") {
    const a = Array.from({ length: 9 }, (_, i) => f32(nums[i] ?? (i % 4 === 0 ? 1 : 0)));
    return { type: "matrix33", code: `mat3x3<f32>(vec3<f32>(${a[0]}, ${a[1]}, ${a[2]}), vec3<f32>(${a[3]}, ${a[4]}, ${a[5]}), vec3<f32>(${a[6]}, ${a[7]}, ${a[8]}))` };
  }
  if (t === "matrix44") {
    const a = Array.from({ length: 16 }, (_, i) => f32(nums[i] ?? (i % 5 === 0 ? 1 : 0)));
    return {
      type: "matrix44",
      code: `mat4x4<f32>(vec4<f32>(${a.slice(0, 4).join(", ")}), vec4<f32>(${a.slice(4, 8).join(", ")}), vec4<f32>(${a.slice(8, 12).join(", ")}), vec4<f32>(${a.slice(12, 16).join(", ")}))`,
    };
  }
  return { type: "float", code: "0.0", literal: 0 };
}

function uniformExpr(u, targetType) {
  const t = normType(targetType || u.type);
  if (u.wgsl) return castExpr({ type: normType(u.type || t), code: u.wgsl }, t);
  const v = u.val ?? [0];
  if (t === "boolean") return { type: "boolean", code: v[0] ? "true" : "false", literal: !!v[0] };
  if (t === "integer") {
    const n = Math.trunc(Number(v[0] ?? 0)) || 0;
    return { type: "integer", code: `${n}i`, literal: n };
  }
  if (t === "float") return { type: "float", code: f32(Number(v[0] ?? 0)), literal: Number(v[0] ?? 0) };
  if (t === "vector2") return { type: "vector2", code: `vec2<f32>(${f32(v[0] ?? 0)}, ${f32(v[1] ?? v[0] ?? 0)})` };
  if (t === "vector3") return { type: "vector3", code: `vec3<f32>(${f32(v[0] ?? 0)}, ${f32(v[1] ?? v[0] ?? 0)}, ${f32(v[2] ?? v[0] ?? 0)})` };
  if (t === "vector4") return { type: "vector4", code: `vec4<f32>(${f32(v[0] ?? 0)}, ${f32(v[1] ?? v[0] ?? 0)}, ${f32(v[2] ?? v[0] ?? 0)}, ${f32(v[3] ?? 1)})` };
  if (t === "matrix44" && v.length >= 16) {
    const a = v.map(f32);
    return {
      type: "matrix44",
      code: `mat4x4<f32>(vec4<f32>(${a.slice(0, 4).join(", ")}), vec4<f32>(${a.slice(4, 8).join(", ")}), vec4<f32>(${a.slice(8, 12).join(", ")}), vec4<f32>(${a.slice(12, 16).join(", ")}))`,
    };
  }
  return parseLiteral(t, "");
}

function castExpr(expr, targetType) {
  const from = normType(expr.type);
  const to = normType(targetType);
  if (from === to) return expr;
  const c = expr.code;
  if (to === "boolean") {
    if (from === "float") return { type: "boolean", code: `((${c}) != 0.0)` };
    if (from === "integer") return { type: "boolean", code: `((${c}) != 0i)` };
    return { type: "boolean", code: "false" };
  }
  if (to === "integer") {
    if (from === "float") return { type: "integer", code: `i32(${c})` };
    if (from === "boolean") return { type: "integer", code: `select(0i, 1i, ${c})` };
    return { type: "integer", code: "0i" };
  }
  if (to === "float") {
    if (from === "integer") return { type: "float", code: `f32(${c})` };
    if (from === "boolean") return { type: "float", code: `select(0.0, 1.0, ${c})` };
    if (vecWidth(from) >= 2) return { type: "float", code: `(${c}).x` };
    return { type: "float", code: "0.0" };
  }
  if (to === "vector2") {
    if (from === "float" || from === "integer" || from === "boolean") return { type: "vector2", code: `vec2<f32>(${castExpr(expr, "float").code})` };
    if (from === "vector3" || from === "vector4") return { type: "vector2", code: `(${c}).xy` };
  }
  if (to === "vector3") {
    if (from === "float" || from === "integer" || from === "boolean") return { type: "vector3", code: `vec3<f32>(${castExpr(expr, "float").code})` };
    if (from === "vector2") return { type: "vector3", code: `vec3<f32>(${c}, 0.0)` };
    if (from === "vector4") return { type: "vector3", code: `(${c}).xyz` };
  }
  if (to === "vector4") {
    if (from === "float" || from === "integer" || from === "boolean") return { type: "vector4", code: `vec4<f32>(${castExpr(expr, "float").code})` };
    if (from === "vector2") return { type: "vector4", code: `vec4<f32>(${c}, 0.0, 1.0)` };
    if (from === "vector3") return { type: "vector4", code: `vec4<f32>(${c}, 1.0)` };
  }
  return parseLiteral(to, "");
}

/**
 * Compile a Pico MaterialX graph (with this materialinstance's texture paths
 * and uniform values baked in) into a Studio custom WGSL `shade(s: Surface)`
 * fragment shader. Returns null when the graph has no `_unlit_surfaceshader`.
 */
/** VrShell's capture of the open window, bound by this name (`DynamicAmbienceSystem`, libshell 210). */
const WINDOW_CAPTURE = "AmbienceSpatial_Tx";

/**
 * Meta Theatre's window light (`theater_lightmap`, forward pass): the window's colour tints the
 * surface by its chroma and adds
 * ScreenDriveLevel x mix(ScreenDriveFloor, 1, luminance), capped at ScreenMaxLevel, before the albedo
 * multiplies it. ScreenMaxLevel 4 and ScreenDriveFloor 0.6 are the Theatre material's values. The
 * Theatre bakes each surface's share in its lightmap alpha (0 to 0.47, median 0.2 over its lit
 * texels, whatever way they face); Pico has none, so the share is derived: the window's solid angle
 * from its centre, cosine-weighted at the window and half-Lambert at the surface (no shadows). The Theatre averages the colour over a 4x4 grid
 * weighted by facing and distance (16 samples a pixel, too slow on a Quest 2 across a whole scene);
 * here it is one sample: the part of the window the surface faces, from a mip about 2 texels across
 * (derived). Pico's albedo maps have their light baked in,
 * so the light multiplies their hue at a derived mid-grey reflectance (0.5), not the map itself.
 */
const WINDOW_LIGHT = `fn windowLight(rgb: vec3<f32>, albedo: vec3<f32>, p: vec3<f32>, n: vec3<f32>) -> vec3<f32> {
    let hw = matParams.ScreenRightHalfWidth.w;
    let hh = matParams.ScreenUpHalfHeight.w;
    if (!(matParams.ScreenCenterEnabled.w > 0.5 && hw > 0.001 && hh > 0.001)) { return rgb; }
    let centre = matParams.ScreenCenterEnabled.xyz;
    let r = normalize(matParams.ScreenRightHalfWidth.xyz);
    let u = normalize(matParams.ScreenUpHalfHeight.xyz);
    // The window's front is the side the viewer sits on, whichever way VrShell's axes turn.
    let normal = normalize(cross(r, u));
    let facing = select(-normal, normal, dot(normal, WINDOW_EYE - centre) >= 0.0);
    let d = p - centre;
    let d2 = max(dot(d, d), 0.04);
    let dir = d * inverseSqrt(d2);
    // No shadows in HSR: half-Lambert at the surface keeps faces turned away from the window dark.
    let towards = clamp(dot(n, -dir) * 0.5 + 0.5, 0.0, 1.0);
    let mask = clamp(max(dot(facing, dir), 0.0) * towards * 4.0 * hw * hh / (3.14159265 * d2), 0.0, 1.0);
    // The part of the window this surface faces, from a mip about 2 texels across. The sampler wraps,
    // so uv stays between that mip's texel centres: past them a side would blend in the opposite one.
    let uv = clamp(vec2<f32>(dot(d, r) / hw, -dot(d, u) / hh) * 0.5 + vec2<f32>(0.5), vec2<f32>(0.25), vec2<f32>(0.75));
    let c = textureSampleLevel(${WINDOW_CAPTURE}, linearWrapSampler, uv, max(f32(textureNumLevels(${WINDOW_CAPTURE})) - 2.0, 0.0)).rgb;
    let luma = dot(c, vec3<f32>(0.299, 0.587, 0.114));
    // A dark part of the window has no reliable hue: fade its chroma to white rather than amplify noise.
    let chroma = mix(vec3<f32>(1.0), c / max(luma, 1e-3), smoothstep(0.0, 0.05, luma));
    let tint = max(vec3<f32>(0.0), mix(vec3<f32>(1.0), chroma, vec3<f32>(mask * matParams.AmbienceChromaLevel)));
    // Pico's albedo maps carry baked light: keep their hue at a mid-grey reflectance.
    let reflectance = clamp(albedo / max(dot(albedo, vec3<f32>(0.299, 0.587, 0.114)), 1e-3) * 0.5, vec3<f32>(0.0), vec3<f32>(1.0));
    let base = rgb * tint;
    let lit = base / max(reflectance, vec3<f32>(1e-3));
    // The Theatre tints the added light by \`tint\`, which its baked share already scales; Pico's lower
    // share leaves that near white, so the added light takes half the window's colour (derived).
    // The Theatre scales all its light by the brightness VrShell pushes per draw (0.2 while playing).
    let brightness = max(pushConstants.color.r, max(pushConstants.color.g, pushConstants.color.b));
    let add = vec3<f32>(mask * matParams.ScreenDriveLevel * brightness * mix(0.6, 1.0, luma)) * max(vec3<f32>(0.0), mix(vec3<f32>(1.0), chroma, vec3<f32>(0.5 * matParams.AmbienceChromaLevel)));
    return base + reflectance * min(add, max(vec3<f32>(0.0), vec3<f32>(4.0) - lit));
}`;

/** Standing eye height (metres) used as fallback when lifting Pico's eye-at-origin scenes onto HSR's y = 0 floor. */
const EYE_HEIGHT = 1.6;
/** Seated eye height (metres), for a cinema scene with no seat under the viewer. */
const SEATED_EYE_HEIGHT = 1.15;
/** A chair's seat height (metres, derived): a cinema's seat under the viewer is lifted to it. */
const SEAT_HEIGHT = 0.45;
/**
 * Meta Theatre's window distance (metres): its WallPlacementComponent sits 10.7 m from the origin.
 * On Pico's 65 m screen the placed window was out of the pointer's reach (Quest 2, VrShell 210), so a
 * farther screen becomes a window at this distance with the same angular size. Both screen lights come
 * from that window, so nothing between it and the old screen lights up behind it.
 */
const THEATRE_WINDOW_DISTANCE = 10.7;

async function compileMtlx(parsed, textures, uniforms, blend, resolveTex, worldOffsetY = 0, reach = 0) {
  const { nodes, nodedefs, nodegraphs } = parsed;
  const list = [...nodes.values()];
  const material = list.find((n) => n.type === "material");
  const surfaceName = [...(material?.inputs.values() ?? [])].find((i) => i.type === "surfaceshader")?.nodename;
  const surface = (surfaceName && nodes.get(surfaceName)) || list.find((n) => n.type === "surfaceshader");
  if (!surface || !/unlit/i.test(surface.tag)) return null;

  const vertName = [...(material?.inputs.values() ?? [])].find((i) => i.type === "vertexshader")?.nodename;
  const gmNode = (vertName && nodes.get(vertName)) || list.find((n) => n.tag === "geometrymodifier");
  const gmOverrides = new Map();
  if (gmNode) {
    for (const [k, inp] of gmNode.inputs) if (inp.nodename || inp.interfacename) gmOverrides.set(k, inp);
  }

  const lines = [];
  const helpers = new Set();
  const bound = new Map(); // `${path}|${cube?1:0}` -> { wgsl, index, srgb, cube }
  // The base colour texture, which the window light multiplies (as Meta's Theatre applies it to albedo).
  const albedoName = traceBaseColor(parsed).texture;
  const albedoPath = albedoName ? textures.get(albedoName) ?? null : null;
  let albedo = null;
  let nextVar = 0;
  let usesUv1 = false;
  let usesVertexColor = false;
  let usesVideo = false;

  const emit = (type, code) => {
    const t = normType(type);
    const v = `v${nextVar++}`;
    lines.push(`    let ${v}: ${WGSL_TYPE[t]} = ${code};`);
    return { type: t, code: v };
  };

  async function bindTexture(path, cube, name = null) {
    if (!path) return null;
    const key = `${path}|${cube ? 1 : 0}`;
    if (bound.has(key)) return bound.get(key);
    const tex = await resolveTex(path, cube);
    if (!tex) return null;
    const entry = { wgsl: name ?? `t${bound.size}`, index: tex.index, srgb: tex.srgb, cube: tex.cube };
    bound.set(key, entry);
    return entry;
  }

  const wrapAxis = (code, mode) => {
    const m = String(mode ?? "").toLowerCase();
    // MaterialX / Pico integer enum: 0=constant, 1=clamp, 2=periodic, 3=mirror.
    if (m === "clamp" || m === "clamp_to_edge" || m === "constant" || m === "0" || m === "1") return `clamp(${code}, 0.0, 1.0)`;
    if (m === "mirror" || m === "3") return `(1.0 - abs(fract((${code}) * 0.5) * 2.0 - 1.0))`;
    return code;
  };

  function sampleColor(entry, sampleCode, outType) {
    const raw = emit("vector4", sampleCode);
    let rgba = raw;
    if (entry.srgb) {
      helpers.add("srgb");
      rgba = emit("vector4", `vec4<f32>(mxSrgb(${raw.code}.rgb), ${raw.code}.a)`);
    }
    return castExpr(rgba, outType);
  }

  const rootCtx = { scope: nodes, prefix: "", ifaces: new Map(), memo: new Map(), allowGm: true };

  function lookupString(ctx, node, name, defVal = "") {
    const inp = node.inputs.get(name);
    if (!inp) return defVal;
    if (inp.interfacename) {
      if (ctx.ifaces.has(inp.interfacename)) return ctx.ifaces.get(inp.interfacename).str ?? defVal;
      const u = uniforms.get(inp.interfacename) ?? uniforms.get(`${ctx.prefix}${inp.interfacename}`);
      if (u?.val?.length) return String(u.val[0]);
      return inp.value ?? defVal;
    }
    const u = uniforms.get(`${ctx.prefix}${node.name}_${name}`);
    if (u?.val?.length) return String(u.val[0]);
    return inp.value ?? defVal;
  }

  function resolveFilename(ctx, node, name) {
    const inp = node.inputs.get(name);
    if (!inp) return null;
    if (inp.nodename) {
      const target = ctx.scope.get(inp.nodename);
      if (!target) return null;
      if (target.tag === "dot") return resolveFilename(ctx, target, "in");
      if (target.tag === "constant") return resolveFilename(ctx, target, "value");
      return null;
    }
    if (inp.interfacename) {
      if (ctx.ifaces.has(inp.interfacename)) return ctx.ifaces.get(inp.interfacename).filename ?? null;
      return textures.get(inp.interfacename) ?? textures.get(`${ctx.prefix}${inp.interfacename}`) ?? null;
    }
    return textures.get(`${ctx.prefix}${node.name}_${name}`) ?? null;
  }

  async function evalInput(ctx, node, name, wantType, fallback = "") {
    const inp = node.inputs.get(name);
    const t = normType(wantType || inp?.type || "float");
    if (!inp) return parseLiteral(t, fallback);
    if (inp.nodename) {
      const res = await evalNode(ctx, inp.nodename, inp.output);
      return castExpr(res, t);
    }
    if (inp.nodegraph) {
      const g = nodegraphs.get(inp.nodegraph);
      const go = g?.outputs.get(inp.output ?? "out") ?? [...(g?.outputs.values() ?? [])][0];
      if (g && go?.nodename) {
        const sub = { scope: g.nodes, prefix: ctx.prefix, ifaces: ctx.ifaces, memo: new Map(), allowGm: ctx.allowGm };
        return castExpr(await evalNode(sub, go.nodename, go.output), t);
      }
      return parseLiteral(t, fallback);
    }
    if (inp.interfacename) {
      if (ctx.ifaces.has(inp.interfacename)) {
        const boundArg = ctx.ifaces.get(inp.interfacename);
        if (boundArg.expr) return castExpr(boundArg.expr, t);
      }
      const u = uniforms.get(inp.interfacename) ?? uniforms.get(`${ctx.prefix}${inp.interfacename}`);
      if (u) return uniformExpr(u, t);
      return parseLiteral(t, inp.value ?? fallback);
    }
    const u = uniforms.get(`${ctx.prefix}${node.name}_${name}`) ?? (node === surface ? uniforms.get(name) : undefined);
    if (u) return uniformExpr(u, t);
    return parseLiteral(t, inp.value ?? fallback);
  }

  async function evalNode(ctx, nodeName, outputName) {
    const node = ctx.scope.get(nodeName);
    if (!node) return parseLiteral("float", "0");
    if (ctx.memo.has(nodeName)) {
      const cached = ctx.memo.get(nodeName);
      if (cached instanceof Map) return cached.get(outputName) ?? [...cached.values()][0];
      return cached;
    }

    const tag = node.tag;
    const outType = normType(node.type);
    const in1Type = normType(node.inputs.get("in1")?.type || outType);
    const in2Type = normType(node.inputs.get("in2")?.type || outType);
    let result;

    // User-defined nodedef / nodegraph call.
    const def = nodedefs.get(tag);
    const graph = def && nodegraphs.get(def.name);
    if (def && graph) {
      const subIfaces = new Map();
      const subPrefix = `${ctx.prefix}${node.name}_`;
      for (const [inName, defIn] of def.inputs) {
        const callIn = node.inputs.get(inName);
        if (defIn.type === "filename") {
          const fn = callIn ? resolveFilename(ctx, node, inName) : textures.get(`${subPrefix}${inName}`) ?? null;
          subIfaces.set(inName, { filename: fn });
        } else if (defIn.type === "string") {
          const sv = callIn ? lookupString(ctx, node, inName, defIn.value ?? "") : defIn.value ?? "";
          subIfaces.set(inName, { str: sv });
        } else {
          const expr = callIn
            ? await evalInput(ctx, node, inName, defIn.type, defIn.value ?? "")
            : uniforms.has(`${subPrefix}${inName}`)
              ? uniformExpr(uniforms.get(`${subPrefix}${inName}`), defIn.type)
              : parseLiteral(defIn.type, defIn.value ?? "");
          subIfaces.set(inName, { expr });
        }
      }
      const subCtx = { scope: graph.nodes, prefix: subPrefix, ifaces: subIfaces, memo: new Map(), allowGm: ctx.allowGm };
      const outs = new Map();
      for (const [oName, oAttr] of graph.outputs) {
        const val = oAttr.nodename
          ? castExpr(await evalNode(subCtx, oAttr.nodename, oAttr.output), oAttr.type)
          : parseLiteral(oAttr.type, oAttr.value ?? "");
        outs.set(oName, val);
      }
      result = outs.size === 1 && node.type !== "multioutput" ? [...outs.values()][0] : outs;
      ctx.memo.set(nodeName, result);
      return result instanceof Map ? result.get(outputName) ?? [...result.values()][0] : result;
    }

    if (tag === "dot") {
      result = await evalInput(ctx, node, "in", outType);
    } else if (tag === "constant") {
      result = await evalInput(ctx, node, "value", outType);
    } else if (tag === "pi") {
      result = { type: "float", code: "3.14159265" };
    } else if (tag === "time") {
      const fps = await evalInput(ctx, node, "fps", "float", "1");
      result = emit("float", `(s.time * ${fps.code})`);
    } else if (tag === "texcoord") {
      const idx = (await evalInput(ctx, node, "index", "integer", "0")).literal ?? 0;
      const gmKey = `uv${idx}`;
      if (ctx.allowGm && gmOverrides.has(gmKey)) {
        const gmCtx = { ...rootCtx, allowGm: false };
        result = castExpr(await evalInput(gmCtx, gmNode, gmKey, outType), outType);
      } else if (idx === 1) {
        usesUv1 = true;
        result = { type: "vector2", code: "s.lightmapUv" };
      } else {
        result = { type: "vector2", code: "s.uv" };
      }
    } else if (tag === "geomcolor") {
      if (ctx.allowGm && gmOverrides.has("color")) {
        const gmCtx = { ...rootCtx, allowGm: false };
        result = castExpr(await evalInput(gmCtx, gmNode, "color", "vector4"), outType);
      } else {
        usesVertexColor = true;
        result = castExpr({ type: "vector4", code: "s.color" }, outType);
      }
    } else if (tag === "position") {
      const sp = lookupString(ctx, node, "space", "object");
      if (sp === "world") result = worldOffsetY ? emit("vector3", `(s.world - vec3<f32>(0.0, ${f32(worldOffsetY)}, 0.0))`) : { type: "vector3", code: "s.world" };
      else {
        helpers.add("object");
        result = emit("vector3", "mxObjPos(s.world)");
      }
    } else if (tag === "normal") {
      const sp = lookupString(ctx, node, "space", "object");
      if (sp === "world") result = { type: "vector3", code: "s.geometric" };
      else {
        helpers.add("object");
        result = emit("vector3", "mxObjDir(s.geometric)");
      }
    } else if (tag === "tangent") {
      const sp = lookupString(ctx, node, "space", "object");
      if (sp === "world") result = { type: "vector3", code: "s.tangent" };
      else {
        helpers.add("object");
        result = emit("vector3", "mxObjDir(s.tangent)");
      }
    } else if (tag === "bitangent") {
      const sp = lookupString(ctx, node, "space", "object");
      if (sp === "world") result = { type: "vector3", code: "s.bitangent" };
      else {
        helpers.add("object");
        result = emit("vector3", "mxObjDir(s.bitangent)");
      }
    } else if (tag === "_viewdirection") {
      const sp = lookupString(ctx, node, "space", "world");
      if (sp === "world") result = { type: "vector3", code: "s.toCamera" };
      else {
        helpers.add("object");
        result = emit("vector3", "mxObjDir(s.toCamera)");
      }
    } else if (tag === "_cameraposition") {
      const sp = lookupString(ctx, node, "space", "world");
      if (sp === "world") {
        result = worldOffsetY
          ? emit("vector3", `(globalUniforms.worldCameraPos[0].xyz - vec3<f32>(0.0, ${f32(worldOffsetY)}, 0.0))`)
          : { type: "vector3", code: "globalUniforms.worldCameraPos[0].xyz" };
      } else {
        helpers.add("object");
        result = emit("vector3", "mxObjPos(globalUniforms.worldCameraPos[0].xyz)");
      }
    } else if (tag === "_surface_screen_position") {
      helpers.add("screen");
      result = emit("vector4", "mxScreenPos(s.world)");
    } else if (tag === "_geometry_modifier_model_to_world") {
      result = { type: "matrix44", code: "pushConstants.worldFromModel" };
    } else if (tag === "add" || tag === "subtract" || tag === "multiply" || tag === "divide") {
      const op = { add: "+", subtract: "-", multiply: "*", divide: "/" }[tag];
      const a = await evalInput(ctx, node, "in1", in1Type, "0");
      const b = await evalInput(ctx, node, "in2", in2Type, tag === "multiply" || tag === "divide" ? "1" : "0");
      if (tag === "multiply" && (/^matrix/.test(a.type) || /^matrix/.test(b.type))) {
        // Matrix products as MaterialX's GLSL emits them (`in1 * in2`, column-major as WGSL): a
        // matrix33 times a vector3 is the LTC screen light's transform, and a cast would zero it.
        result = emit(outType, `(${a.code} * ${b.code})`);
      } else {
        const ca = castExpr(a, outType);
        const cb = castExpr(b, outType);
        result = emit(outType, `(${ca.code} ${op} ${cb.code})`);
      }
    } else if (tag === "modulo") {
      const a = castExpr(await evalInput(ctx, node, "in1", outType, "0"), outType);
      const b = castExpr(await evalInput(ctx, node, "in2", outType, "1"), outType);
      result = emit(outType, `(${a.code} - ${b.code} * floor(${a.code} / ${b.code}))`);
    } else if (tag === "absval") {
      const a = castExpr(await evalInput(ctx, node, "in", outType, "0"), outType);
      result = emit(outType, `abs(${a.code})`);
    } else if (tag === "oneminus") {
      const a = castExpr(await evalInput(ctx, node, "in", outType, "0"), outType);
      const one = castExpr({ type: "float", code: "1.0" }, outType);
      result = emit(outType, `(${one.code} - ${a.code})`);
    } else if (tag === "min" || tag === "max") {
      const a = castExpr(await evalInput(ctx, node, "in1", outType, "0"), outType);
      const b = castExpr(await evalInput(ctx, node, "in2", outType, "0"), outType);
      result = emit(outType, `${tag}(${a.code}, ${b.code})`);
    } else if (tag === "clamp") {
      const a = castExpr(await evalInput(ctx, node, "in", outType, "0"), outType);
      const lo = castExpr(await evalInput(ctx, node, "low", outType, "0"), outType);
      const hi = castExpr(await evalInput(ctx, node, "high", outType, "1"), outType);
      result = emit(outType, `clamp(${a.code}, ${lo.code}, ${hi.code})`);
    } else if (tag === "smoothstep") {
      const a = castExpr(await evalInput(ctx, node, "in", outType, "0"), outType);
      const lo = castExpr(await evalInput(ctx, node, "low", outType, "0"), outType);
      const hi = castExpr(await evalInput(ctx, node, "high", outType, "1"), outType);
      helpers.add(outType === "vector2" ? "smoothstep2" : "smoothstep");
      result = emit(outType, `${outType === "vector2" ? "mxSmoothstep2" : "mxSmoothstep"}(${lo.code}, ${hi.code}, ${a.code})`);
    } else if (tag === "step") {
      const a = castExpr(await evalInput(ctx, node, "in", outType, "0"), outType);
      const e = castExpr(await evalInput(ctx, node, "edge", outType, "0"), outType);
      result = emit(outType, `step(${e.code}, ${a.code})`);
    } else if (tag === "mix") {
      const fg = castExpr(await evalInput(ctx, node, "fg", outType, "0"), outType);
      const bg = castExpr(await evalInput(ctx, node, "bg", outType, "0"), outType);
      const m = castExpr(await evalInput(ctx, node, "mix", node.inputs.get("mix")?.type || "float", "0"), outType);
      result = emit(outType, `mix(${bg.code}, ${fg.code}, ${m.code})`);
    } else if (tag === "power") {
      const a = castExpr(await evalInput(ctx, node, "in1", outType, "1"), outType);
      const b = castExpr(await evalInput(ctx, node, "in2", outType, "1"), outType);
      const eps = castExpr({ type: "float", code: "1e-6" }, outType);
      result = emit(outType, `pow(max(${a.code}, ${eps.code}), ${b.code})`);
    } else if (tag === "sqrt") {
      const a = castExpr(await evalInput(ctx, node, "in", outType, "0"), outType);
      const z = castExpr({ type: "float", code: "0.0" }, outType);
      result = emit(outType, `sqrt(max(${a.code}, ${z.code}))`);
    } else if (tag === "ln") {
      const a = castExpr(await evalInput(ctx, node, "in", outType, "1"), outType);
      const eps = castExpr({ type: "float", code: "1e-6" }, outType);
      result = emit(outType, `log(max(${a.code}, ${eps.code}))`);
    } else if (tag === "sin" || tag === "floor" || tag === "sign") {
      const a = castExpr(await evalInput(ctx, node, "in", outType, "0"), outType);
      result = emit(outType, `${tag}(${a.code})`);
    } else if (tag === "fractional") {
      const a = castExpr(await evalInput(ctx, node, "in", outType, "0"), outType);
      result = emit(outType, `fract(${a.code})`);
    } else if (tag === "asin") {
      const a = castExpr(await evalInput(ctx, node, "in", outType, "0"), outType);
      result = emit(outType, `asin(clamp(${a.code}, -1.0, 1.0))`);
    } else if (tag === "atan2") {
      const y = await evalInput(ctx, node, "iny", "float", "0");
      const x = await evalInput(ctx, node, "inx", "float", "1");
      result = emit("float", `atan2(${y.code}, ${x.code})`);
    } else if (tag === "ddx") {
      const a = castExpr(await evalInput(ctx, node, "x", outType, "0"), outType);
      result = emit(outType, `dpdx(${a.code})`);
    } else if (tag === "ddy") {
      const a = castExpr(await evalInput(ctx, node, "y", outType, "0"), outType);
      result = emit(outType, `dpdy(${a.code})`);
    } else if (tag === "dotproduct") {
      const t = normType(node.inputs.get("in1")?.type || "vector3");
      const a = castExpr(await evalInput(ctx, node, "in1", t, "0"), t);
      const b = castExpr(await evalInput(ctx, node, "in2", t, "0"), t);
      result = emit("float", `dot(${a.code}, ${b.code})`);
    } else if (tag === "crossproduct") {
      const a = await evalInput(ctx, node, "in1", "vector3", "0");
      const b = await evalInput(ctx, node, "in2", "vector3", "0");
      result = emit("vector3", `cross(${a.code}, ${b.code})`);
    } else if (tag === "normalize") {
      const a = castExpr(await evalInput(ctx, node, "in", outType, "0"), outType);
      helpers.add(outType === "vector2" ? "norm2" : "norm3");
      result = emit(outType, `${outType === "vector2" ? "mxNorm2" : "mxNorm3"}(${a.code})`);
    } else if (tag === "magnitude") {
      const t = normType(node.inputs.get("in")?.type || "vector3");
      const a = castExpr(await evalInput(ctx, node, "in", t, "0"), t);
      result = emit("float", `length(${a.code})`);
    } else if (tag === "distance") {
      const t = normType(node.inputs.get("in1")?.type || "vector3");
      const a = castExpr(await evalInput(ctx, node, "in1", t, "0"), t);
      const b = castExpr(await evalInput(ctx, node, "in2", t, "0"), t);
      result = emit("float", `distance(${a.code}, ${b.code})`);
    } else if (tag === "reflect") {
      const a = await evalInput(ctx, node, "in", "vector3", "0");
      const n = await evalInput(ctx, node, "normal", "vector3", "0, 1, 0");
      result = emit("vector3", `reflect(${a.code}, ${n.code})`);
    } else if (tag === "transpose") {
      const a = await evalInput(ctx, node, "in", outType);
      result = emit(outType, `transpose(${a.code})`);
    } else if (tag === "transformmatrix") {
      const a = await evalInput(ctx, node, "in", "vector3", "0");
      const m = await evalInput(ctx, node, "mat", "matrix33");
      result = emit("vector3", `(${m.code} * ${a.code})`);
    } else if (tag === "combine2") {
      const a = await evalInput(ctx, node, "in1", node.inputs.get("in1")?.type || "float", "0");
      const b = await evalInput(ctx, node, "in2", node.inputs.get("in2")?.type || "float", "0");
      result = emit(outType, `${WGSL_TYPE[outType]}(${a.code}, ${b.code})`);
    } else if (tag === "combine3") {
      const elt = outType === "matrix33" ? "vector3" : "float";
      const a = await evalInput(ctx, node, "in1", elt, "0");
      const b = await evalInput(ctx, node, "in2", elt, "0");
      const c = await evalInput(ctx, node, "in3", elt, "0");
      result = emit(outType, `${WGSL_TYPE[outType]}(${a.code}, ${b.code}, ${c.code})`);
    } else if (tag === "combine4") {
      const a = await evalInput(ctx, node, "in1", "float", "0");
      const b = await evalInput(ctx, node, "in2", "float", "0");
      const c = await evalInput(ctx, node, "in3", "float", "0");
      const d = await evalInput(ctx, node, "in4", "float", "0");
      result = emit("vector4", `vec4<f32>(${a.code}, ${b.code}, ${c.code}, ${d.code})`);
    } else if (tag === "separate2" || tag === "separate3" || tag === "separate4") {
      const inT = normType(node.inputs.get("in")?.type || (tag === "separate2" ? "vector2" : tag === "separate3" ? "vector3" : "vector4"));
      const a = await evalInput(ctx, node, "in", inT);
      const outs = new Map();
      if (inT === "matrix44") {
        for (let i = 0; i < 4; i++) outs.set(`out${i}`, emit("vector4", `${a.code}[${i}]`));
      } else {
        const xyzw = ["x", "y", "z", "w"];
        const rgba = ["r", "g", "b", "a"];
        const n = vecWidth(inT);
        for (let i = 0; i < n; i++) {
          const lane = { type: "float", code: `${a.code}.${xyzw[i]}` };
          outs.set(`out${xyzw[i]}`, lane);
          outs.set(`out${rgba[i]}`, lane);
        }
      }
      result = outs;
    } else if (tag === "swizzle") {
      const inT = normType(node.inputs.get("in")?.type || "vector4");
      const a = await evalInput(ctx, node, "in", inT);
      const ch = lookupString(ctx, node, "channels", "x");
      const map = { x: "x", y: "y", z: "z", w: "w", r: "x", g: "y", b: "z", a: "w" };
      const parts = [...ch].map((c) => (c === "0" ? "0.0" : c === "1" ? "1.0" : vecWidth(inT) === 1 ? a.code : `${a.code}.${map[c] ?? "x"}`));
      const need = vecWidth(outType);
      while (parts.length < need) parts.push(parts[parts.length - 1] ?? "0.0");
      const slice = parts.slice(0, Math.max(1, need));
      result = emit(outType, slice.length === 1 ? slice[0] : `vec${slice.length}<f32>(${slice.join(", ")})`);
    } else if (tag === "convert") {
      const inT = normType(node.inputs.get("in")?.type || "float");
      const a = await evalInput(ctx, node, "in", inT);
      result = emit(outType, castExpr(a, outType).code);
    } else if (tag === "ifgreater" || tag === "ifequal") {
      const cmpType = normType(node.inputs.get("value1")?.type || "float");
      const v1 = await evalInput(ctx, node, "value1", cmpType, "0");
      const v2 = await evalInput(ctx, node, "value2", cmpType, "0");
      const in1 = castExpr(await evalInput(ctx, node, "in1", outType, "0"), outType);
      const in2 = castExpr(await evalInput(ctx, node, "in2", outType, "0"), outType);
      const op = tag === "ifgreater" ? ">" : "==";
      result = emit(outType, `select(${in2.code}, ${in1.code}, ${v1.code} ${op} ${v2.code})`);
    } else if (tag === "switch") {
      const which = await evalInput(ctx, node, "which", "integer", "0");
      if (which.literal !== undefined) {
        const k = Math.max(0, Math.min(9, which.literal));
        result = castExpr(await evalInput(ctx, node, `in${k + 1}`, outType, "0"), outType);
      } else {
        let acc = castExpr(await evalInput(ctx, node, "in1", outType, "0"), outType);
        for (let i = 1; i < 10; i++) {
          if (!node.inputs.has(`in${i + 1}`)) continue;
          const branch = castExpr(await evalInput(ctx, node, `in${i + 1}`, outType, "0"), outType);
          acc = emit(outType, `select(${acc.code}, ${branch.code}, ${which.code} == ${i}i)`);
        }
        result = acc;
      }
    } else if (tag === "place2d") {
      helpers.add("place2d");
      const uv = await evalInput(ctx, node, "texcoord", "vector2", "0, 0");
      const pivot = await evalInput(ctx, node, "pivot", "vector2", "0, 0");
      const scale = await evalInput(ctx, node, "scale", "vector2", "1, 1");
      const rot = await evalInput(ctx, node, "rotate", "float", "0");
      const off = await evalInput(ctx, node, "offset", "vector2", "0, 0");
      result = emit("vector2", `mxPlace2d(${uv.code}, ${pivot.code}, ${scale.code}, ${rot.code}, ${off.code})`);
    } else if (tag === "normal_map_decode") {
      const a = await evalInput(ctx, node, "in", "vector3", "0.5, 0.5, 1");
      result = emit("vector3", `(${a.code} * 2.0 - vec3<f32>(1.0))`);
    } else if (tag === "normalmap") {
      helpers.add("normalmap");
      const a = await evalInput(ctx, node, "in", "vector3", "0.5, 0.5, 1");
      const sc = await evalInput(ctx, node, "scale", "float", "1");
      const nInp = node.inputs.get("normal");
      const tInp = node.inputs.get("tangent");
      const n = nInp && (nInp.nodename || nInp.interfacename || nInp.nodegraph) ? await evalInput(ctx, node, "normal", "vector3", "0, 1, 0") : { type: "vector3", code: "s.geometric" };
      const t = tInp && (tInp.nodename || tInp.interfacename || tInp.nodegraph) ? await evalInput(ctx, node, "tangent", "vector3", "1, 0, 0") : { type: "vector3", code: "s.tangent" };
      result = emit("vector3", `mxNormalMap(${a.code}, ${n.code}, ${t.code}, ${sc.code})`);
    } else if (tag === "image" || tag === "mipmapbiasimage" || tag === "Texture2DLOD" || tag === "tiledimage" || tag === "UsdUVTexture") {
      const path = resolveFilename(ctx, node, "file");
      const entry = await bindTexture(path, false);
      const uvInput = tag === "UsdUVTexture" ? "st" : "texcoord";
      const uvAttr = node.inputs.get(uvInput);
      const uvWired = uvAttr && (uvAttr.nodename || uvAttr.interfacename || uvAttr.nodegraph);
      let uv = uvWired ? await evalInput(ctx, node, uvInput, "vector2", "0, 0") : { type: "vector2", code: "s.uv" };
      if (tag === "tiledimage") {
        const tiling = await evalInput(ctx, node, "uvtiling", "vector2", "1, 1");
        const offset = await evalInput(ctx, node, "uvoffset", "vector2", "0, 0");
        uv = emit("vector2", `(${uv.code} * ${tiling.code} + ${offset.code})`);
      }
      const umode = lookupString(ctx, node, tag === "UsdUVTexture" ? "wrapS" : tag === "Texture2DLOD" ? "u_wrap_mode" : "uaddressmode", "periodic");
      const vmode = lookupString(ctx, node, tag === "UsdUVTexture" ? "wrapT" : tag === "Texture2DLOD" ? "v_wrap_mode" : "vaddressmode", "periodic");
      const noFlipV = tag === "Texture2DLOD" && (await evalInput(ctx, node, "no_flip_v", "boolean", "false")).literal === true;
      const ux = wrapAxis(`${uv.code}.x`, umode);
      const vyRaw = wrapAxis(`${uv.code}.y`, vmode);
      // MaterialX UVs are bottom-left (v=0 bottom); WebGPU/KTX/PNG texels are top-left (v=0 top).
      const vy = noFlipV ? vyRaw : `(1.0 - ${vyRaw})`;
      const sampleUv = `vec2<f32>(${ux}, ${vy})`;
      let sampled;
      if (!entry) {
        const fb = node.inputs.has("fallback") ? await evalInput(ctx, node, "fallback", "vector4", "0, 0, 0, 1") : await evalInput(ctx, node, "default", tag === "UsdUVTexture" ? "vector4" : outType, "0, 0, 0, 1");
        sampled = fb;
      } else if (tag === "Texture2DLOD") {
        const lod = await evalInput(ctx, node, "lod", "float", "0");
        sampled = sampleColor(entry, `textureSampleLevel(${entry.wgsl}, linearWrapSampler, ${sampleUv}, max(${lod.code}, 0.0))`, outType);
      } else if (tag === "mipmapbiasimage") {
        const bias = await evalInput(ctx, node, "bias", "float", "0");
        helpers.add("biasimage");
        sampled = sampleColor(entry, `mxSampleBias(${entry.wgsl}, ${sampleUv}, ${bias.code})`, outType);
      } else {
        sampled = sampleColor(entry, `textureSample(${entry.wgsl}, linearWrapSampler, ${sampleUv})`, tag === "UsdUVTexture" ? "vector4" : outType);
      }
      if (entry && !albedo && path === albedoPath) albedo = castExpr(sampled, "vector3").code;
      if (tag === "UsdUVTexture") {
        const sc = await evalInput(ctx, node, "scale", "vector4", "1, 1, 1, 1");
        const bi = await evalInput(ctx, node, "bias", "vector4", "0, 0, 0, 0");
        const c = emit("vector4", `(${castExpr(sampled, "vector4").code} * ${sc.code} + ${bi.code})`);
        result = new Map([
          ["rgba", c],
          ["rgb", { type: "vector3", code: `${c.code}.rgb` }],
          ["r", { type: "float", code: `${c.code}.r` }],
          ["g", { type: "float", code: `${c.code}.g` }],
          ["b", { type: "float", code: `${c.code}.b` }],
          ["a", { type: "float", code: `${c.code}.a` }],
        ]);
      } else {
        result = sampled;
      }
    } else if (tag === "TextureCube") {
      const path = resolveFilename(ctx, node, "file");
      const entry = await bindTexture(path, true);
      const dir = await evalInput(ctx, node, "texcoord", "vector3", "0, 1, 0");
      const bias = await evalInput(ctx, node, "bias", "float", "0");
      if (entry && entry.cube) {
        result = sampleColor(entry, `textureSampleBias(${entry.wgsl}, linearWrapSampler, ${dir.code}, clamp(${bias.code}, -16.0, 15.99))`, outType);
      } else {
        // Fallback to the scene's global IBL reflection cubemap when no material cube is bound.
        result = castExpr(emit("vector4", `textureSampleBias(globalIblReflectionCubeMap, linearWrapSampler, ${dir.code}, clamp(${bias.code}, -16.0, 15.99))`), outType);
      }
    } else if (tag === "videoreflectiontexture" || tag === "videotexture") {
      // Pico's video (its blurred copy for reflections) is VrShell's window capture: the texture
      // its dynamic ambience fills by this name while a window is open (libshell 210).
      usesVideo = true;
      await bindTexture(WINDOW_CAPTURE, false, WINDOW_CAPTURE);
      const uv = castExpr(await evalInput(ctx, node, "texcoord", "vector2", "0, 0"), "vector2");
      const lod = node.inputs.has("lod") ? castExpr(await evalInput(ctx, node, "lod", "float", "0"), "float").code : "0.0";
      const sampled = emit("vector4", `textureSampleLevel(${WINDOW_CAPTURE}, linearWrapSampler, clamp(${uv.code}, vec2<f32>(0.0), vec2<f32>(1.0)), max(${lod}, 0.0))`);
      result =
        tag === "videotexture"
          ? sampled
          : new Map([
              ["out", sampled],
              ["texture_size", emit("vector2", `vec2<f32>(textureDimensions(${WINDOW_CAPTURE}))`)],
            ]);
    } else if (tag === "debug_value") {
      result = { type: "vector3", code: "vec3<f32>(0.0)" };
    } else {
      result = parseLiteral(outType, "");
    }

    ctx.memo.set(nodeName, result);
    return result instanceof Map ? result.get(outputName) ?? [...result.values()][0] : result;
  }

  const colorFrom = lines.length;
  const color = await evalInput(rootCtx, surface, "color", "vector3", "0, 0, 0");
  const flat = constantValue(color.code, lines.slice(colorFrom));
  const opacity = await evalInput(rootCtx, surface, "opacity", "float", "1");
  const threshold = await evalInput(rootCtx, surface, "opacityThreshold", "float", "0");
  const toneMap = await evalInput(rootCtx, surface, "applyPostProcessToneMap", "boolean", "false");

  if (blend === "MASKED") {
    lines.push(`    if (${opacity.code} < ${threshold.code}) { discard; }`);
  }
  let litRgb = color.code;
  const windowLit = reach > 0 && albedo && (blend === "OPAQUE" || blend === "MASKED");
  if (windowLit) {
    await bindTexture(WINDOW_CAPTURE, false, WINDOW_CAPTURE);
    helpers.add("windowLight");
    usesVideo = true;
    litRgb = emit("vector3", `windowLight(${color.code}, ${albedo}, s.world, s.normal)`).code;
  }
  // A blended layer that paints one dark colour through a mask is a shadow decal (Seychelles' palm
  // shadows): over sand it reads as shade, but over a darker rock the same colour lightens it. Drawn as
  // a multiply by that colour at the mask's strength, it darkens whatever it lies on (derived: Pico
  // states alpha blending; its own preview shows rocks inside the shadow untouched).
  const darken = blend === "TRANSPARENT" && flat?.length === 3 && 0.2126 * flat[0] + 0.7152 * flat[1] + 0.0722 * flat[2] <= 0.18;
  if (darken) {
    lines.push(`    return vec4<f32>(mix(vec3<f32>(1.0), max(${color.code}, vec3<f32>(0.0)), clamp(${opacity.code}, 0.0, 1.0)), 1.0);`);
  } else {
    const finalRgb = toneMap.literal === true ? `look(${litRgb})` : `max(${litRgb}, vec3<f32>(0.0))`;
    const finalAlpha = blend === "OPAQUE" || blend === "MASKED" ? "1.0" : `clamp(${opacity.code}, 0.0, 1.0)`;
    lines.push(`    return vec4<f32>(${finalRgb}, ${finalAlpha});`);
  }

  const preamble = [];
  if (helpers.has("srgb")) {
    preamble.push(
      `fn mxSrgb(c: vec3<f32>) -> vec3<f32> {\n    let x = max(c, vec3<f32>(0.0));\n    return select(pow((x + vec3<f32>(0.055)) / 1.055, vec3<f32>(2.4)), x / 12.92, x <= vec3<f32>(0.04045));\n}`,
    );
  }
  if (helpers.has("smoothstep")) {
    preamble.push(
      `fn mxSmoothstep(lo: f32, hi: f32, x: f32) -> f32 {\n    let d = hi - lo;\n    let t = clamp(select(0.0, (x - lo) / d, abs(d) > 1e-6), 0.0, 1.0);\n    return t * t * (3.0 - 2.0 * t);\n}`,
    );
  }
  if (helpers.has("smoothstep2")) {
    preamble.push(
      `fn mxSmoothstep2(lo: vec2<f32>, hi: vec2<f32>, x: vec2<f32>) -> vec2<f32> {\n    let d = hi - lo;\n    let t = clamp(select(vec2<f32>(0.0), (x - lo) / d, abs(d) > vec2<f32>(1e-6)), vec2<f32>(0.0), vec2<f32>(1.0));\n    return t * t * (vec2<f32>(3.0) - 2.0 * t);\n}`,
    );
  }
  if (helpers.has("norm3")) {
    preamble.push(`fn mxNorm3(v: vec3<f32>) -> vec3<f32> {\n    let l = length(v);\n    return select(vec3<f32>(0.0, 1.0, 0.0), v / l, l > 1e-6);\n}`);
  }
  if (helpers.has("norm2")) {
    preamble.push(`fn mxNorm2(v: vec2<f32>) -> vec2<f32> {\n    let l = length(v);\n    return select(vec2<f32>(1.0, 0.0), v / l, l > 1e-6);\n}`);
  }
  if (helpers.has("object")) {
    preamble.push(
      `fn mxInvMat3(m: mat3x3<f32>) -> mat3x3<f32> {\n    let c0 = cross(m[1], m[2]);\n    let c1 = cross(m[2], m[0]);\n    let c2 = cross(m[0], m[1]);\n    let d = dot(m[0], c0);\n    let invD = select(0.0, 1.0 / d, abs(d) > 1e-12);\n    return transpose(mat3x3<f32>(c0, c1, c2)) * invD;\n}\nfn mxObjPos(w: vec3<f32>) -> vec3<f32> {\n    let m = mat3x3<f32>(pushConstants.worldFromModel[0].xyz, pushConstants.worldFromModel[1].xyz, pushConstants.worldFromModel[2].xyz);\n    return mxInvMat3(m) * (w - pushConstants.worldFromModel[3].xyz);\n}\nfn mxObjDir(w: vec3<f32>) -> vec3<f32> {\n    let m = mat3x3<f32>(pushConstants.worldFromModel[0].xyz, pushConstants.worldFromModel[1].xyz, pushConstants.worldFromModel[2].xyz);\n    let d = mxInvMat3(m) * w;\n    let l = length(d);\n    return select(vec3<f32>(0.0, 1.0, 0.0), d / l, l > 1e-6);\n}`,
    );
  }
  if (helpers.has("screen")) {
    preamble.push(
      `fn mxScreenPos(w: vec3<f32>) -> vec4<f32> {\n    let clip = globalUniforms.clipFromWorld[0] * vec4<f32>(w, 1.0);\n    let invW = select(1.0, 1.0 / clip.w, abs(clip.w) > 1e-6);\n    let ndc = clip.xyz * invW;\n    return vec4<f32>((ndc.xy * 0.5 + vec2<f32>(0.5)) * globalUniforms.viewportSize, ndc.z, invW);\n}`,
    );
  }
  if (helpers.has("biasimage")) {
    // Pico's materials sharpen distant texture with a negative mip bias (-2 on Xiata's mountains, in all nine
    // environments). One tap at that bias skips texels and crawls on Quest 2's screen. Four rotated-grid taps
    // inside the pixel, each filtering its own share of it, keep detail down to bias -1 without the shimmer.
    preamble.push(
      `fn mxSampleBias(t: texture_2d<f32>, uv: vec2<f32>, bias: f32) -> vec4<f32> {\n    let dx = dpdx(uv);\n    let dy = dpdy(uv);\n    let k = exp2(clamp(bias, -1.0, 15.99));\n    let gx = dx * k;\n    let gy = dy * k;\n    var c = textureSampleGrad(t, linearWrapSampler, uv + dx * 0.125 + dy * 0.375, gx, gy);\n    c += textureSampleGrad(t, linearWrapSampler, uv + dx * 0.375 - dy * 0.125, gx, gy);\n    c += textureSampleGrad(t, linearWrapSampler, uv - dx * 0.125 - dy * 0.375, gx, gy);\n    c += textureSampleGrad(t, linearWrapSampler, uv - dx * 0.375 + dy * 0.125, gx, gy);\n    return c * 0.25;\n}`,
    );
  }
  if (helpers.has("place2d")) {
    preamble.push(
      `fn mxPlace2d(uv: vec2<f32>, pivot: vec2<f32>, scale: vec2<f32>, rotDeg: f32, offset: vec2<f32>) -> vec2<f32> {\n    var c = uv - offset - pivot;\n    let r = -radians(rotDeg);\n    let cr = cos(r);\n    let sr = sin(r);\n    c = vec2<f32>(c.x * cr - c.y * sr, c.x * sr + c.y * cr);\n    let sc = select(scale, vec2<f32>(1.0), abs(scale) < vec2<f32>(1e-6));\n    return c / sc + pivot;\n}`,
    );
  }
  if (helpers.has("normalmap")) {
    preamble.push(
      `fn mxNormalMap(ts: vec3<f32>, n: vec3<f32>, t: vec3<f32>, scale: f32) -> vec3<f32> {\n    let m = ts * 2.0 - vec3<f32>(1.0);\n    let b = cross(n, t);\n    let r = t * (m.x * scale) + b * (m.y * scale) + n * m.z;\n    let l = length(r);\n    return select(n, r / l, l > 1e-6);\n}`,
    );
  }

  if (helpers.has("windowLight")) {
    preamble.push(`const WINDOW_EYE = vec3<f32>(0.0, ${f32(worldOffsetY)}, 0.0);`, WINDOW_LIGHT);
  }

  const source = `${preamble.join("\n")}\nfn shade(s: Surface) -> vec4<f32> {\n${lines.join("\n")}\n}\n`;
  const texBindings = {};
  for (const entry of bound.values()) texBindings[entry.wgsl] = { index: entry.index };
  return { source, textures: texBindings, usesUv1, vertexColor: usesVertexColor, usesVideo, windowLit, darken };
}

/**
 * The numbers `code` stands for when it is built from literals only (vector constructors, swizzles and
 * variables `lines` defines from them), else null.
 */
function constantValue(code, lines) {
  const defs = new Map();
  for (const l of lines) {
    const m = /^\s*let (v\d+): [^=]+ = (.*);$/.exec(l);
    if (m) defs.set(m[1], m[2]);
  }
  const value = (src, depth = 0) => {
    if (depth > 32) return null;
    let at = 0;
    const space = () => {
      while (src[at] === " ") at++;
    };
    const expr = () => {
      space();
      let out;
      const num = /^-?\d+(\.\d+)?(e-?\d+)?/.exec(src.slice(at));
      const ctor = /^vec[234]<f32>\(/.exec(src.slice(at));
      const name = /^v\d+/.exec(src.slice(at));
      if (num) {
        at += num[0].length;
        out = [Number(num[0])];
      } else if (ctor) {
        at += ctor[0].length;
        out = [];
        for (;;) {
          const part = expr();
          if (!part) return null;
          out.push(...part);
          space();
          if (src[at] === ",") at++;
          else if (src[at] === ")") break;
          else return null;
        }
        at++;
      } else if (name && defs.has(name[0])) {
        at += name[0].length;
        out = value(defs.get(name[0]), depth + 1);
      } else if (src[at] === "(") {
        at++;
        out = expr();
        space();
        if (src[at++] !== ")") return null;
      } else return null;
      const swizzle = /^\.([xyzw]+)/.exec(src.slice(at));
      if (out && swizzle) {
        at += swizzle[0].length;
        out = [...swizzle[1]].map((c) => out["xyzw".indexOf(c)]);
        if (out.some((v) => v === undefined)) return null;
      }
      return out;
    };
    const out = expr();
    space();
    return out && at === src.length && out.every(Number.isFinite) ? out : null;
  };
  return value(code);
}

// ─── Textures ──────────────────────────────────────────────────────────

const ASTC_KTX = { "4x4": 0x93b0, "5x4": 0x93b1, "5x5": 0x93b2, "6x5": 0x93b3, "6x6": 0x93b4, "8x5": 0x93b5, "8x6": 0x93b6, "8x8": 0x93b7, "10x5": 0x93b8, "10x6": 0x93b9, "10x8": 0x93ba, "10x10": 0x93bb, "12x10": 0x93bc, "12x12": 0x93bd };

/** A KTX 1 file holding `levels` of a texture; a cubemap's level holds its six faces, as Studio reads KTX. */
function ktx(internalFormat, width, height, levels, faces = 1) {
  const header = new DataView(new ArrayBuffer(64));
  [0xab, 0x4b, 0x54, 0x58, 0x20, 0x31, 0x31, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a].forEach((c, i) => header.setUint8(i, c));
  // endianness, glType, glTypeSize, glFormat, internal, base internal (RGBA), w, h, depth, array, faces, levels, key-values
  [0x04030201, 0, 1, 0, internalFormat, 0x1908, width, height, 0, 0, faces, levels.length, 0].forEach((v, i) => header.setUint32(12 + i * 4, v, true));
  const parts = [new Uint8Array(header.buffer)];
  for (const level of levels) {
    const size = new DataView(new ArrayBuffer(4));
    size.setUint32(0, level.length, true);
    parts.push(new Uint8Array(size.buffer), level, new Uint8Array((4 - (level.length % 4)) % 4));
  }
  return parts;
}

const CRC = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  let c = 0xffffffff;
  for (let i = 4; i < 8 + data.length; i++) c = CRC[(c ^ out[i]) & 0xff] ^ (c >>> 8);
  v.setUint32(8 + data.length, (c ^ 0xffffffff) >>> 0);
  return out;
}

/** A PNG of 8-bit pixels with `channels` (1 grey, 4 RGBA). */
async function png(pixels, width, height, channels) {
  const row = width * channels;
  const raw = new Uint8Array((row + 1) * height);
  for (let y = 0; y < height; y++) raw.set(pixels.subarray(y * row, (y + 1) * row), y * (row + 1) + 1);
  const zlib = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer());
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  ihdr.set([8, channels === 4 ? 6 : 0, 0, 0, 0], 8);
  return [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib), chunk("IEND", new Uint8Array())];
}

/** A texture asset's description and pixels, V1 or V2. */
function textureData(bytes) {
  const m = message(bytes);
  // V2 wraps the description in its own message and moves the pixels to field 2.
  const v2 = typeTag(bytes, 0)?.[0].endsWith("_V2");
  const d = v2 ? message(one(m, 1)) : m;
  const pixels = buffer(one(m, v2 ? 2 : 11));
  const sizes = packed(one(d, v2 ? 11 : 12) ?? new Uint8Array());
  return { width: one(d, 1), height: one(d, 2), type: str(d, 7), format: str(d, 8), pixels, sizes: sizes.length ? sizes : [pixels.length] };
}

/** The pixels split at the stored mip sizes, or null when they run short. */
function levelsOf(t) {
  const levels = [];
  let at = 0;
  for (const size of t.sizes) {
    if (at + size > t.pixels.length) return null;
    levels.push(t.pixels.subarray(at, at + size));
    at += size;
  }
  return levels;
}

/** R11F_G11F_B10F texels as RGBA16F: the same 5-bit exponents, the mantissas widened, so exact. */
function halfFromPacked(bytes) {
  const n = bytes.length >> 2;
  const out = new Uint16Array(n * 4);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < n; i++) {
    const v = view.getUint32(i * 4, true);
    out[i * 4] = (v & 0x7ff) << 4;
    out[i * 4 + 1] = ((v >>> 11) & 0x7ff) << 4;
    out[i * 4 + 2] = ((v >>> 22) & 0x3ff) << 5;
    out[i * 4 + 3] = 0x3c00; // 1.0
  }
  return new Uint8Array(out.buffer);
}

const RGBA8_KTX = 0x8058;
const RGBA16F = 0x881a;

/** Box-downsample 6 RGBA8 cubemap faces of `size` down to `dst` so a 2048px uncompressed cube stays within memory. */
function downsampleCubeRgba8(pixels, size, dst) {
  const step = Math.max(1, Math.floor(size / dst));
  const out = new Uint8Array(dst * dst * 6 * 4);
  const n = step * step;
  for (let face = 0; face < 6; face++) {
    const fSrc = face * size * size * 4;
    const fDst = face * dst * dst * 4;
    for (let y = 0; y < dst; y++)
      for (let x = 0; x < dst; x++) {
        let r = 0, g = 0, b = 0, a = 0;
        for (let dy = 0; dy < step; dy++)
          for (let dx = 0; dx < step; dx++) {
            const i = fSrc + ((y * step + dy) * size + (x * step + dx)) * 4;
            r += pixels[i]; g += pixels[i + 1]; b += pixels[i + 2]; a += pixels[i + 3];
          }
        const o = fDst + (y * dst + x) * 4;
        out[o] = Math.round(r / n); out[o + 1] = Math.round(g / n); out[o + 2] = Math.round(b / n); out[o + 3] = Math.round(a / n);
      }
  }
  return out;
}

/** A texture asset as image file parts and its MIME type, or why it can't come across. */
async function image(bytes, allowCube = false) {
  const t = textureData(bytes);
  const cube = t.type === "TEXTURE_CUBEMAP";
  if (t.type !== "TEXTURE_2D" && !(allowCube && cube)) return { skip: `a ${t.type.toLowerCase().replace("texture_", "")} texture` };
  const srgb = t.format.startsWith("SRGB");
  const faces = cube ? 6 : 1;
  const levels = levelsOf(t);
  if (!levels) return { skip: "a texture shorter than its mip sizes" };
  const astc = /ASTC_(\d+x\d+)$/.exec(t.format);
  if (astc) {
    // HDR blocks too: Studio reads the blocks and keeps those textures linear.
    const code = ASTC_KTX[astc[1]];
    if (!code) return { skip: `an ASTC ${astc[1]} texture` };
    return { parts: ktx(code, t.width, t.height, levels, faces), mime: "image/ktx", srgb, cube };
  }
  if (t.format === "RGBA16F") return { parts: ktx(RGBA16F, t.width, t.height, levels, faces), mime: "image/ktx", srgb: false, cube };
  if (t.format === "R11F_G11F_B10F") return { parts: ktx(RGBA16F, t.width, t.height, levels.map(halfFromPacked), faces), mime: "image/ktx", srgb: false, cube };
  const channels = { RGBA8: 4, SRGB8_A8: 4, R8: 1 }[t.format];
  if (!channels) return { skip: `a ${t.format} texture` };
  if (cube) {
    if (channels !== 4 || t.pixels.length < t.width * t.height * 6 * 4) return { skip: `a ${t.format} cubemap` };
    if (t.width > 512) {
      const small = downsampleCubeRgba8(levels[0], t.width, 512);
      return { parts: ktx(RGBA8_KTX, 512, 512, [small], 6), mime: "image/ktx", srgb, cube: true };
    }
    return { parts: ktx(RGBA8_KTX, t.width, t.height, levels, 6), mime: "image/ktx", srgb, cube: true };
  }
  if (t.pixels.length < t.width * t.height * channels) return { skip: "a texture shorter than its size" };
  return { parts: await png(t.pixels, t.width, t.height, channels), mime: "image/png", srgb, cube: false };
}

// ─── The image light ───────────────────────────────────────────────────

/** Direction through texel (u, v) in [-1, 1] of cube face 0..5 (+X, -X, +Y, -Y, +Z, -Z), as Studio's own cubes. */
function cubeDir(face, u, v) {
  const d = [[1, -v, -u], [-1, -v, u], [u, 1, v], [u, -1, -v], [u, -v, 1], [-u, -v, -1]][face];
  const len = Math.hypot(d[0], d[1], d[2]);
  return [d[0] / len, d[1] / len, d[2] / len];
}

const halfToFloat = (h) => {
  const e = (h >> 10) & 0x1f;
  const m = h & 0x3ff;
  return e ? 2 ** (e - 15) * (1 + m / 1024) : 2 ** -14 * (m / 1024);
};

function floatToHalf(f) {
  if (!(f > 0)) return 0;
  if (f >= 65504) return 0x7bff;
  const e = Math.floor(Math.log2(f));
  if (e < -14) return Math.round(f / 2 ** -24);
  const m = Math.round((f / 2 ** e - 1) * 1024);
  return m === 1024 ? ((e + 16) << 10) : ((e + 15) << 10) | m;
}

/**
 * The reflection cube as stored (RGBA16F) and a diffuse cube convolved from
 * its 16-texel level: what Studio's lit materials sample. Pico lights its
 * materials from the same cube through spherical harmonics Filament
 * computes at load, so the diffuse cube is derived.
 */
function environment(bytes) {
  const t = textureData(bytes);
  if (t.type !== "TEXTURE_CUBEMAP" || t.format !== "R11F_G11F_B10F") return { skip: `an image light of ${t.format}` };
  const levels = levelsOf(t);
  if (!levels) return { skip: "an image light shorter than its mip sizes" };
  const halves = levels.map(halfFromPacked);
  const reflection = ktx(RGBA16F, t.width, t.height, halves, 6);
  // The smallest level of 16 texels or more is plenty for a cosine-weighted sum.
  let at = halves.length - 1;
  while (at > 0 && t.width >> at < 16) at--;
  const size = Math.max(1, t.width >> at);
  const src = new Uint16Array(halves[at].slice().buffer);
  const samples = [];
  for (let face = 0; face < 6; face++)
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) {
        const [u, v] = [((x + 0.5) / size) * 2 - 1, ((y + 0.5) / size) * 2 - 1];
        const i = ((face * size + y) * size + x) * 4;
        const weight = 4 / (size * size) / (1 + u * u + v * v) ** 1.5; // the texel's solid angle
        samples.push([cubeDir(face, u, v), [0, 1, 2].map((c) => halfToFloat(src[i + c]) * weight)]);
      }
  const out = 8;
  const diffuse = new Uint16Array(out * out * 6 * 4);
  for (let face = 0; face < 6; face++)
    for (let y = 0; y < out; y++)
      for (let x = 0; x < out; x++) {
        const n = cubeDir(face, ((x + 0.5) / out) * 2 - 1, ((y + 0.5) / out) * 2 - 1);
        const sum = [0, 0, 0];
        for (const [d, c] of samples) {
          const cos = n[0] * d[0] + n[1] * d[1] + n[2] * d[2];
          if (cos > 0) for (let k = 0; k < 3; k++) sum[k] += c[k] * cos;
        }
        const i = ((face * out + y) * out + x) * 4;
        for (let k = 0; k < 3; k++) diffuse[i + k] = floatToHalf(sum[k] / Math.PI);
        diffuse[i + 3] = 0x3c00;
      }
  return { reflection, diffuse: ktx(RGBA16F, out, out, [new Uint8Array(diffuse.buffer)], 6) };
}

// ─── glTF ──────────────────────────────────────────────────────────────

const ATTRIBUTES = {
  POSITION: ["POSITION", { FLOAT3: [5126, "VEC3"] }],
  NORMAL: ["NORMAL", { FLOAT3: [5126, "VEC3"] }],
  UV0: ["TEXCOORD_0", { FLOAT2: [5126, "VEC2"] }],
  UV1: ["TEXCOORD_1", { FLOAT2: [5126, "VEC2"] }],
  TANGENT: ["TANGENT", { FLOAT4: [5126, "VEC4"] }],
  COLOR: ["COLOR_0", { UBYTE4: [5121, "VEC4"], FLOAT4: [5126, "VEC4"] }],
  BONE_INDICES: ["JOINTS_0", { USHORT4: [5123, "VEC4"], UBYTE4: [5121, "VEC4"] }],
  BONE_WEIGHTS: ["WEIGHTS_0", { FLOAT4: [5126, "VEC4"] }],
};

class Gltf {
  constructor() {
    this.json = { asset: { version: "2.0", generator: "Pico environments plugin" }, scene: 0, scenes: [{ nodes: [] }], nodes: [], meshes: [], materials: [], textures: [], images: [], samplers: [{}], accessors: [], bufferViews: [], buffers: [{ byteLength: 0 }] };
    this.parts = [];
    this.length = 0;
  }

  /** Append bytes to the binary chunk, 4-aligned; its buffer view. */
  view(parts, extra = {}) {
    const offset = this.length;
    let size = 0;
    for (const p of parts) (this.parts.push(p), (size += p.length));
    const pad = (4 - (size % 4)) % 4;
    if (pad) this.parts.push(new Uint8Array(pad));
    this.length += size + pad;
    this.json.bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: size, ...extra });
    return this.json.bufferViews.length - 1;
  }

  accessor(a) {
    this.json.accessors.push(a);
    return this.json.accessors.length - 1;
  }

  async glb() {
    this.json.buffers[0].byteLength = this.length;
    const json = new TextEncoder().encode(JSON.stringify(this.json));
    const jsonPad = (4 - (json.length % 4)) % 4;
    const total = 12 + 8 + json.length + jsonPad + 8 + this.length;
    if (total > 512 * 2 ** 20) throw new Error(`the model would be ${Math.round(total / 2 ** 20)} MB, over Studio's 512 MB`);
    // Single flat allocation instead of Blob + arrayBuffer() which doubled peak memory (~800 MB).
    const out = new Uint8Array(total);
    const view = new DataView(out.buffer);
    view.setUint32(0, 0x46546c67, true);
    view.setUint32(4, 2, true);
    view.setUint32(8, total, true);
    view.setUint32(12, json.length + jsonPad, true);
    view.setUint32(16, 0x4e4f534a, true);
    out.set(json, 20);
    out.fill(0x20, 20 + json.length, 20 + json.length + jsonPad);
    let offset = 20 + json.length + jsonPad;
    view.setUint32(offset, this.length, true);
    view.setUint32(offset + 4, 0x004e4942, true);
    offset += 8;
    for (let i = 0; i < this.parts.length; i++) {
      const part = this.parts[i];
      out.set(part, offset);
      offset += part.byteLength;
      this.parts[i] = null;
    }
    this.parts = [];
    return out;
  }
}

// ─── Timeline settled state & video-screen geometry ────────────────────

const safeStr = (m, f) => {
  const v = one(m, f);
  return v instanceof Uint8Array ? text.decode(v) : "";
};

/**
 * Decode a Pico `.timeline.data` asset into its settled end-of-timeline state:
 * - `materials`: Map<materialPathSuffix, Map<paramName, decodedUniform>>
 * - `transforms`: Map<entityPath, { Position, Rotation, Scale }>
 */
function parseTimelineSettled(bytes) {
  const materials = new Map();
  const transforms = new Map();
  const top = message(bytes);
  const genBytes = one(top, 2);
  if (!(genBytes instanceof Uint8Array)) return { materials, transforms };
  const gen = message(genBytes);
  for (const tb of all(gen, 6)) {
    const t = message(tb);
    for (const trb of all(t, 8)) {
      for (const ab of all(message(trb), 7)) {
        const ac = message(ab);
        const atype = safeStr(ac, 2);
        const payload = one(ac, 3);
        if (!(payload instanceof Uint8Array)) continue;
        let inner;
        try {
          inner = buffer(payload);
        } catch {
          continue;
        }
        const im = message(inner);
        const end = (one(im, 5) ?? 0) + (one(im, 20) ?? 0);
        if (atype === "ShaderGraph") {
          const mat = safeStr(im, 40);
          const param = safeStr(im, 32);
          const ptype = safeStr(im, 33);
          const pv = one(im, 35);
          if (!mat || !param || !(pv instanceof Uint8Array)) continue;
          const raw = one(message(pv), 2);
          if (!(raw instanceof Uint8Array)) continue;
          const dec = decodeUniform({ type: ptype, bytes: buffer(raw) });
          if (!dec) continue;
          if (!materials.has(mat)) materials.set(mat, new Map());
          const prev = materials.get(mat).get(param);
          if (!prev || end >= prev.end) materials.get(mat).set(param, { end, dec });
        } else if (atype === "TransformTo") {
          const ep = safeStr(im, 4);
          const ti = one(im, 31);
          if (!ep || !(ti instanceof Uint8Array)) continue;
          const tm = message(ti);
          const rot = one(tm, 1) instanceof Uint8Array ? message(one(tm, 1)) : null;
          const pos = one(tm, 2) instanceof Uint8Array ? message(one(tm, 2)) : null;
          const scl = one(tm, 3) instanceof Uint8Array ? message(one(tm, 3)) : null;
          const prev = transforms.get(ep);
          if (!prev || end >= prev.end) {
            transforms.set(ep, {
              end,
              Position: pos ? { x: one(pos, 1) ?? 0, y: one(pos, 2) ?? 0, z: one(pos, 3) ?? 0 } : null,
              Rotation: rot ? { x: one(rot, 1) ?? 0, y: one(rot, 2) ?? 0, z: one(rot, 3) ?? 0, w: one(rot, 4) ?? 1 } : null,
              Scale: scl ? { x: one(scl, 1) ?? 1, y: one(scl, 2) ?? 1, z: one(scl, 3) ?? 1 } : null,
            });
          }
        }
      }
    }
  }
  const settledMaterials = new Map();
  for (const [mat, params] of materials) {
    const out = new Map();
    for (const [k, v] of params) out.set(k, v.dec);
    settledMaterials.set(mat, out);
  }
  return { materials: settledMaterials, transforms };
}

/** Final `xformOp:scale` keyframe `[sx, sy, sz]` of a non-bone `PAnimationGroup` clip, or null. */
function parseFinalTransformScale(bytes) {
  try {
    const m = message(bytes);
    const commonBytes = one(m, 2);
    if (!(commonBytes instanceof Uint8Array)) return null;
    const common = message(commonBytes);
    if (safeStr(common, 1) !== "Group") return null;
    const targetName = safeStr(common, 2);
    const grpBytes = one(common, 4);
    if (!targetName || !(grpBytes instanceof Uint8Array)) return null;
    const grp = message(buffer(grpBytes));
    for (const cb of all(grp, 3)) {
      const va = message(cb);
      const basic = one(va, 1) instanceof Uint8Array ? message(one(va, 1)) : null;
      if (!basic || safeStr(basic, 1) !== "xformOp:scale") continue;
      const kfsBytes = one(va, 3);
      if (!(kfsBytes instanceof Uint8Array)) continue;
      const bufBytes = one(message(kfsBytes), 5);
      if (!(bufBytes instanceof Uint8Array)) continue;
      const raw = buffer(bufBytes);
      if (raw.length < 12) continue;
      const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
      const o = raw.length - 12;
      return { targetName, scale: { x: dv.getFloat32(o, true), y: dv.getFloat32(o + 4, true), z: dv.getFloat32(o + 8, true) } };
    }
  } catch {
    return null;
  }
  return null;
}

function trsMatrix(tr) {
  const p = tr?.Position ?? {};
  const r = tr?.Rotation ?? {};
  const s = tr?.Scale ?? {};
  const [px, py, pz] = [p.x ?? 0, p.y ?? 0, p.z ?? 0];
  const [x, y, z, w] = [r.x ?? 0, r.y ?? 0, r.z ?? 0, r.w ?? 1];
  const [sx, sy, sz] = [s.x ?? 1, s.y ?? 1, s.z ?? 1];
  const [xx, yy, zz, xy, xz, yz, wx, wy, wz] = [x * x, y * y, z * z, x * y, x * z, y * z, w * x, w * y, w * z];
  return [
    (1 - 2 * (yy + zz)) * sx, 2 * (xy + wz) * sx, 2 * (xz - wy) * sx, 0,
    2 * (xy - wz) * sy, (1 - 2 * (xx + zz)) * sy, 2 * (yz + wx) * sy, 0,
    2 * (xz + wy) * sz, 2 * (yz - wx) * sz, (1 - 2 * (xx + yy)) * sz, 0,
    px, py, pz, 1,
  ];
}

function mulMat4(a, b) {
  const out = new Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

/**
 * Downmix a 4-channel PCM or float WAV in First-Order Ambisonics (ACN/SN3D: W, Y, Z, X)
 * into standard 2-channel stereo WAV. Quest HSR's `SoundPlatformComponent` flags 4-channel
 * `SND ` assets as ambisonic and rejects them on standard 3D emitters; stereo plays natively
 * on Quest and in Studio headphones while halving the audio footprint.
 */
function downmixFoaWavToStereo(wav) {
  if (wav.length < 44 || text.decode(wav.subarray(0, 4)) !== "RIFF" || text.decode(wav.subarray(8, 12)) !== "WAVE") return wav;
  const dv = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  let off = 12;
  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataOff = -1;
  let dataLen = 0;
  while (off + 8 <= wav.length) {
    const id = text.decode(wav.subarray(off, off + 4));
    const size = dv.getUint32(off + 4, true);
    if (id === "fmt " && size >= 16) {
      const rawFmt = dv.getUint16(off + 8, true);
      audioFormat = rawFmt === 0xfffe && size >= 40 ? dv.getUint16(off + 32, true) : rawFmt;
      channels = dv.getUint16(off + 10, true);
      sampleRate = dv.getUint32(off + 12, true);
      bitsPerSample = dv.getUint16(off + 22, true);
    } else if (id === "data") {
      dataOff = off + 8;
      dataLen = Math.min(size, wav.length - dataOff);
    }
    off += 8 + size + (size & 1);
  }
  // Pico ships 16-bit, 24-bit, 32-bit integer and 32-bit float ambisonic clips; read each as -1..1.
  const at = { "1:16": (o) => dv.getInt16(o, true) / 32768, "1:24": (o) => ((dv.getUint8(o) | (dv.getUint8(o + 1) << 8) | (dv.getInt8(o + 2) << 16)) / 8388608), "1:32": (o) => dv.getInt32(o, true) / 2147483648, "3:32": (o) => dv.getFloat32(o, true) }[`${audioFormat}:${bitsPerSample}`];
  if (!at || channels !== 4 || dataOff < 0 || !sampleRate) return wav;
  const width = bitsPerSample / 8;
  const frames = Math.floor(dataLen / (4 * width));
  const stereoDataLen = frames * 4;
  const out = new Uint8Array(44 + stereoDataLen);
  const odv = new DataView(out.buffer);
  out.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  odv.setUint32(4, 36 + stereoDataLen, true);
  out.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
  out.set([0x66, 0x6d, 0x74, 0x20], 12); // fmt 
  odv.setUint32(16, 16, true);
  odv.setUint16(20, 1, true); // PCM
  odv.setUint16(22, 2, true); // stereo
  odv.setUint32(24, sampleRate, true);
  odv.setUint32(28, sampleRate * 4, true); // byte rate
  odv.setUint16(32, 4, true); // block align
  odv.setUint16(34, 16, true); // bits per sample
  out.set([0x64, 0x61, 0x74, 0x61], 36); // data
  odv.setUint32(40, stereoDataLen, true);
  for (let i = 0; i < frames; i++) {
    const src = dataOff + i * 4 * width;
    const w = at(src);
    const y = at(src + width);
    const x = at(src + 3 * width);
    // SN3D front-biased virtual stereo pair (W is unity pressure, X front, Y left).
    const l = Math.max(-32768, Math.min(32767, Math.round((w + 0.3536 * x + 0.5 * y) * 32768)));
    const r = Math.max(-32768, Math.min(32767, Math.round((w + 0.3536 * x - 0.5 * y) * 32768)));
    const dst = 44 + i * 4;
    odv.setInt16(dst, l, true);
    odv.setInt16(dst + 2, r, true);
  }
  return out;
}

function transformPoint(m, p) {
  return [
    m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
    m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
    m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
  ];
}

// ─── One environment ───────────────────────────────────────────────────

async function convertBundle(bundle, label) {
  const entries = await zipEntries(bundle);
  const read = (name) => {
    const e = entries.get(name);
    if (!e) throw new Error(`${label} has no ${name}`);
    return readEntry(bundle, e);
  };
  const infoBytes = await read("AssetInfo.json");
  // `{` opens the JSON form; the binary form is a protobuf of the same fields.
  const info = infoBytes[0] === 0x7b ? JSON.parse(text.decode(infoBytes)).assetInfo.__elements : binaryAssetInfo(infoBytes);
  const byPath = new Map();
  const byGuid = new Map();
  for (const a of info) {
    byGuid.set(a.guid, a);
    if (!byPath.has(`${a.type}:${a.path}`)) byPath.set(`${a.type}:${a.path}`, a);
  }
  const file = (a) => `${a.guid}.${a.type}.data`;
  const sceneName = [...entries.keys()].find((n) => n.endsWith(".scene.data"));
  if (!sceneName) throw new Error(`${label} has no scene`);
  const sceneBytes = await read(sceneName);
  const scene = sceneBytes[0] === 0x7b ? JSON.parse(text.decode(sceneBytes)) : binaryScene(sceneBytes);

  const gltf = new Gltf();
  const notes = new Map();
  const note = (what) => notes.set(what, (notes.get(what) ?? 0) + 1);
  let heard = Date.now();
  const alive = async (what) => {
    if (Date.now() - heard < 15_000) return;
    heard = Date.now();
    await hsr.log(`Pico environments: ${what}`);
  };

  const images = new Map();
  async function texture(path, allowCube = false) {
    if (path === WINDOW_CAPTURE) {
      // What the capture holds with no window open: nothing, so no light.
      if (!images.has(path)) {
        gltf.json.images.push({ name: "window capture (none)", mimeType: "image/png", bufferView: gltf.view(await png(new Uint8Array([0, 0, 0, 255]), 1, 1, 4)) });
        gltf.json.textures.push({ sampler: 0, source: gltf.json.images.length - 1 });
        images.set(path, { index: gltf.json.textures.length - 1, srgb: false, cube: false });
      }
      return images.get(path);
    }
    const a = byPath.get(`texture:${path}`);
    if (!a) return note("a material names a texture the bundle doesn't have"), null;
    if (images.has(a.guid)) {
      const hit = images.get(a.guid);
      if (hit || !allowCube) return hit;
    }
    const img = await image(await read(file(a)), allowCube);
    let out = null;
    if (img.skip) {
      if (allowCube || !img.skip.includes("cubemap")) note(`left out ${img.skip}`);
    } else {
      gltf.json.images.push({ name: a.name, mimeType: img.mime, bufferView: gltf.view(img.parts) });
      gltf.json.textures.push({ sampler: 0, source: gltf.json.images.length - 1 });
      out = { index: gltf.json.textures.length - 1, srgb: img.srgb, cube: img.cube };
    }
    if (out || allowCube) images.set(a.guid, out);
    await alive(`${images.size} textures`);
    return out;
  }

  const shaders = [];
  const shaderBySource = new Map();
  const encoder = new TextEncoder();
  function addShader(name, source) {
    if (shaderBySource.has(source)) return shaderBySource.get(source);
    const index = shaders.length;
    shaders.push({ name, bufferView: gltf.view([encoder.encode(source)]) });
    shaderBySource.set(source, index);
    return index;
  }

  let uv1Dummy = null;
  async function dummyLightmapTexture() {
    if (uv1Dummy !== null) return uv1Dummy;
    const parts = await png(new Uint8Array([255, 255, 255, 255]), 1, 1, 4);
    gltf.json.images.push({ name: "uv1_dummy", mimeType: "image/png", bufferView: gltf.view(parts) });
    gltf.json.textures.push({ sampler: 0, source: gltf.json.images.length - 1 });
    uv1Dummy = gltf.json.textures.length - 1;
    return uv1Dummy;
  }

  const parsedGraphs = new Map();
  const mtlxXmlCache = new Map();
  async function readMtlxXml(matPath) {
    const a = byPath.get(`materialinstance:${matPath}`);
    if (!a) return null;
    if (mtlxXmlCache.has(a.guid)) return mtlxXmlCache.get(a.guid);
    const m = message(await read(file(a)));
    const shader = byPath.get(`shader:${str(m, 3)}`);
    const graph = [...(shader?.dependencies ?? []), ...(a.dependencies ?? [])].find((d) => d.endsWith("_mtlx"));
    const mtlxAsset = graph && byPath.get(`shader_origin_mtlx:${graph}`);
    const xml = mtlxAsset ? text.decode(await read(file(mtlxAsset))) : null;
    mtlxXmlCache.set(a.guid, xml);
    return xml;
  }

  // Read the entry timeline's settled shader/transform state (when present) so opening
  // animations settle to their resting state instead of freezing at frame 0.
  const component = (e, name) => e.elements.find((el) => el.typeName === name)?.detail;
  // Pico's draw orders, shifted below 0: VrShell's windows draw at the default 0, and blended scenery
  // ordered after them covered them (headset: Xiata's river and tree cards over windows).
  const lastOrder = Math.max(0, ...scene.entities.map((e) => component(e, "DrawOrderGroupComponent")?.order).filter(Number.isInteger));
  const byId = new Map(scene.entities.map((e) => [e.id, e]));
  const rootEntity = scene.entities.find((e) => e.parent === NO_PARENT) ?? scene.entities[0];
  const entityRelPath = (e) => {
    const parts = [];
    for (let cur = e; cur && cur.id !== rootEntity?.id && cur.parent !== NO_PARENT; cur = byId.get(cur.parent)) {
      parts.unshift(cur.name);
    }
    return "/" + parts.join("/");
  };

  let settledMaterials = new Map();
  let settledTransforms = new Map();
  const entryTimeline = scene.entities.find(
    (e) => e.enable !== false && component(e, "TimelineComponent")?.timelineResource?.timelineName === "Timeline" && (e.parent === rootEntity?.id || e.parent === NO_PARENT),
  );
  const entryTlPath = entryTimeline && component(entryTimeline, "TimelineComponent")?.timelineResource?.timelineGuid;
  const entryTlAsset = entryTlPath ? byPath.get(`timeline:${entryTlPath}`) : info.find((a) => a.type === "timeline" && a.path.endsWith("/Root/Timeline"));
  if (entryTlAsset) {
    const parsedTl = parseTimelineSettled(await read(file(entryTlAsset)));
    settledMaterials = parsedTl.materials;
    settledTransforms = parsedTl.transforms;
    if (settledMaterials.size) note("applied the entry timeline's settled material state");
  }

  // Detect dual-mode material uniform states across alternate timelines (e.g. stopped vs playing
  // cinema brightness timelines animating the same float uniform to two distinct values [dim, bright]).
  const modeValues = new Map(); // materialSuffix -> Map<paramName, Set<number>>
  for (const a of info) {
    if (a.type !== "timeline" || a.guid === entryTlAsset?.guid) continue;
    const parsed = parseTimelineSettled(await read(file(a)));
    for (const [mat, params] of parsed.materials) {
      for (const [param, dec] of params) {
        if (dec.type !== "float" || !dec.val?.length || !Number.isFinite(dec.val[0])) continue;
        let byParam = modeValues.get(mat);
        if (!byParam) modeValues.set(mat, (byParam = new Map()));
        let vals = byParam.get(param);
        if (!vals) byParam.set(param, (vals = new Set()));
        vals.add(Math.round(dec.val[0] * 1000) / 1000);
      }
    }
  }
  const dualModeMaterials = new Map(); // materialSuffix -> Map<paramName, [dim, bright]>
  for (const [mat, byParam] of modeValues) {
    for (const [param, vals] of byParam) {
      if (vals.size !== 2) continue;
      const [lo, hi] = [...vals].sort((a, b) => a - b);
      if (hi - lo < 0.05) continue;
      let dm = dualModeMaterials.get(mat);
      if (!dm) dualModeMaterials.set(mat, (dm = new Map()));
      dm.set(param, [lo, hi]);
    }
  }

  // Detect any video screen entity (a ModelComponent whose MaterialX graph uses `<videotexture`)
  // so we can place an HSR window surface (`hsr_window`) there and aim LTC reflections at it.
  const transformScales = new Map();
  for (const a of info) {
    if (a.type !== "animation") continue;
    const sc = parseFinalTransformScale(await read(file(a)));
    if (sc) transformScales.set(sc.targetName, sc.scale);
  }
  const videoScreens = [];
  for (const e of scene.entities) {
    const model = component(e, "ModelComponent");
    if (!model?.m_Mesh?.location?.path) continue;
    const refs = model.m_Materials?.__elements ?? [];
    let hasVideoScreen = false;
    for (const r of refs) {
      const xml = await readMtlxXml(r.location?.path);
      if (xml && /<videotexture\b/.test(xml)) {
        hasVideoScreen = true;
        break;
      }
    }
    if (!hasVideoScreen) continue;
    const ma = byPath.get(`mesh:${model.m_Mesh.location.path}`);
    if (!ma) continue;
    const mm = message(await read(file(ma)));
    const count = one(mm, 3);
    const stride = one(message(one(mm, 4)), 3);
    const verts = buffer(one(mm, 8));
    let posOff = null;
    for (const raw of all(mm, 5)) {
      const at = message(raw);
      if (str(at, 1) === "POSITION") posOff = one(at, 4) ?? 0;
    }
    if (!count || !stride || posOff === null) continue;
    const dv = new DataView(verts.buffer, verts.byteOffset, verts.byteLength);
    let lmin = [Infinity, Infinity, Infinity];
    let lmax = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < count; i++) {
      const p = [dv.getFloat32(i * stride + posOff, true), dv.getFloat32(i * stride + posOff + 4, true), dv.getFloat32(i * stride + posOff + 8, true)];
      for (let k = 0; k < 3; k++) {
        lmin[k] = Math.min(lmin[k], p[k]);
        lmax[k] = Math.max(lmax[k], p[k]);
      }
    }
    const chain = [];
    for (let cur = e; cur; cur = byId.get(cur.parent)) chain.unshift(cur);
    let world = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    for (const cur of chain) {
      const tr = component(cur, "TransformComponent");
      const settled = settledTransforms.get(entityRelPath(cur));
      const animScale = transformScales.get(cur.name);
      const eff = {
        Position: settled?.Position ?? tr?.Position,
        Rotation: settled?.Rotation ?? tr?.Rotation,
        Scale: animScale ?? settled?.Scale ?? tr?.Scale,
      };
      world = mulMat4(world, trsMatrix(eff));
    }
    let wmin = [Infinity, Infinity, Infinity];
    let wmax = [-Infinity, -Infinity, -Infinity];
    for (let cx = 0; cx < 2; cx++) {
      for (let cy = 0; cy < 2; cy++) {
        for (let cz = 0; cz < 2; cz++) {
          const wp = transformPoint(world, [cx ? lmax[0] : lmin[0], cy ? lmax[1] : lmin[1], cz ? lmax[2] : lmin[2]]);
          for (let k = 0; k < 3; k++) {
            wmin[k] = Math.min(wmin[k], wp[k]);
            wmax[k] = Math.max(wmax[k], wp[k]);
          }
        }
      }
    }
    const spanX = wmax[0] - wmin[0];
    const spanY = wmax[1] - wmin[1];
    const spanZ = wmax[2] - wmin[2];
    const center = [(wmin[0] + wmax[0]) / 2, (wmin[1] + wmax[1]) / 2, (wmin[2] + wmax[2]) / 2];
    const width = Math.max(spanX, spanZ);
    const height = spanY;
    if (width > 0.1 && height > 0.1) {
      // Yaw around Y so the window surface's +Z faces the viewer at the origin.
      const yaw = Math.atan2(-center[0], -center[2]);
      const rotation = Math.abs(yaw) > 0.05 ? [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)] : [0, 0, 0, 1];
      videoScreens.push({
        entityId: e.id,
        center,
        width,
        height,
        rotation,
        LB: [wmin[0], wmin[1], center[2]],
        RB: [wmax[0], wmin[1], center[2]],
        RT: [wmax[0], wmax[1], center[2]],
        LT: [wmin[0], wmax[1], center[2]],
      });
    }
  }
  const primaryScreen = videoScreens[0] ?? null;
  const screenDistance = primaryScreen ? Math.hypot(...primaryScreen.center) : 0;
  // No screen, no window light: only a cinema lights its scenery from the window (0 turns it off).
  const reach = !primaryScreen ? 0 : Math.max(1, screenDistance / THEATRE_WINDOW_DISTANCE);

  // Determine how far to lift Pico's eye-at-origin scene onto HSR's y = 0 floor:
  // - Cinema scenes (with a video screen) seat the viewer: the seat under the eye (within r < 0.4 m)
  //   goes to a chair's height, so a seated person sits on it; no seat, the seated eye height.
  // - Standing scenes measure the lowest floor geometry directly beneath the origin (within r < 2 m)
  //   so seated rooms with higher floors (e.g. -1.34 m) sit flush at y = 0 instead of floating.
  let liftY = primaryScreen ? SEATED_EYE_HEIGHT : EYE_HEIGHT;
  {
    let floorY = Infinity;
    let seatY = -Infinity;
    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const visitFloor = async (e, pm) => {
      if (e.enable === false) return;
      const tr = component(e, "TransformComponent");
      const m = mulMat4(pm, trsMatrix(tr));
      const model = component(e, "ModelComponent");
      if (model?.m_Mesh?.location?.path) {
        const ma = byPath.get(`mesh:${model.m_Mesh.location.path}`);
        if (ma) {
          const mm = message(await read(file(ma)));
          const count = one(mm, 3);
          const stride = one(message(one(mm, 4)), 3);
          const verts = buffer(one(mm, 8));
          let posOff = null;
          for (const raw of all(mm, 5)) {
            const at = message(raw);
            if (str(at, 1) === "POSITION") posOff = one(at, 4) ?? 0;
          }
          if (count && stride && posOff !== null) {
            const dv = new DataView(verts.buffer, verts.byteOffset, verts.byteLength);
            for (let i = 0; i < count; i++) {
              const p = transformPoint(m, [
                dv.getFloat32(i * stride + posOff, true),
                dv.getFloat32(i * stride + posOff + 4, true),
                dv.getFloat32(i * stride + posOff + 8, true),
              ]);
              const r = Math.hypot(p[0], p[2]);
              if (r < 2.0 && p[1] >= -1.85 && p[1] <= -1.05 && p[1] < floorY) floorY = p[1];
              if (r < 0.4 && p[1] >= -1.3 && p[1] <= -0.3 && p[1] > seatY) seatY = p[1];
            }
          }
        }
      }
      for (const id of e.children ?? []) {
        const child = byId.get(id);
        if (child) await visitFloor(child, m);
      }
    };
    for (const e of scene.entities) if (e.parent === NO_PARENT && e.enable !== false) await visitFloor(e, identity);
    if (primaryScreen) {
      if (Number.isFinite(seatY)) liftY = Math.max(1.0, Math.min(1.65, SEAT_HEIGHT - seatY));
    } else if (Number.isFinite(floorY)) liftY = Math.max(1.15, Math.min(1.65, -floorY));
  }

  const materials = new Map();
  async function material(path, skinned = false) {
    const a = byPath.get(`materialinstance:${path}`);
    if (!a) return note("a model names a material the bundle doesn't have"), null;
    const key = `${a.guid}:${skinned ? 1 : 0}`;
    if (materials.has(key)) return materials.get(key);
    const m = message(await read(file(a)));
    const matName = str(m, 1) || a.name;
    const mat = { name: matName, pbrMetallicRoughness: { metallicFactor: 0, roughnessFactor: 1 } };
    const blend = str(m, 5) || "OPAQUE";
    if (blend === "TRANSPARENT" || blend === "ADD") mat.alphaMode = "BLEND";
    if (blend === "MASKED") mat.alphaMode = "MASK";
    if (str(m, 12) === "NONE") mat.doubleSided = true;
    const textures = new Map(all(m, 13).map((t) => message(t)).map((t) => [str(t, 1), str(t, 2)]));
    const rawUniforms = new Map(all(m, 14).map((u) => message(u)).map((u) => [str(u, 1), { type: str(u, 2), bytes: buffer(one(u, 4) ?? new Uint8Array()) }]));
    const uniforms = new Map();
    for (const [k, u] of rawUniforms) {
      const dec = decodeUniform(u);
      if (dec) uniforms.set(k, dec);
    }
    // Overlay settled uniforms from the entry timeline when it targets this material.
    for (const [suffix, overrides] of settledMaterials) {
      if (path === suffix || path.endsWith(suffix)) {
        for (const [k, dec] of overrides) uniforms.set(k, dec);
      }
    }
    // Bind dual-mode stopped/playing timeline parameters (e.g. Brightness_0/Brightness_1) to the
    // brightness VrShell pushes per draw in Theatre view. Meta's theater_lightmap scales its output by
    // pushConstants.color; VrShell 210 logs "environment brightness -> 1.00" when stopped and 0.20 on
    // play. ScreenDriveLevel stays put across play and pause (headset check), so it can't pick the mode.
    for (const [suffix, modes] of dualModeMaterials) {
      if (path === suffix || path.endsWith(suffix)) {
        for (const [k, [dimVal, brightVal]] of modes) {
          uniforms.set(k, {
            type: "float",
            val: [brightVal],
            wgsl: `mix(${f32(brightVal)}, ${f32(dimVal)}, clamp((1.0 - max(pushConstants.color.r, max(pushConstants.color.g, pushConstants.color.b))) / 0.8, 0.0, 1.0))`,
          });
          note("mapped: dual-mode timeline brightness driven by VrShell's Theatre view brightness (derived: 1.0 stopped, 0.2 playing, from its log)");
        }
      }
    }
    // Blended/additive intro effects whose settled opacity is zero contribute nothing and are dropped.
    if (blend === "ADD" || blend === "TRANSPARENT") {
      const op = uniforms.get("Opacity") ?? uniforms.get("opacity");
      if (op?.val?.length && op.val[0] <= 0) {
        const invisible = { invisible: true };
        materials.set(key, invisible);
        return invisible;
      }
    }
    const shader = byPath.get(`shader:${str(m, 3)}`);
    // The graph is a dependency of the shader, or (binary index) of the material itself.
    const graph = [...(shader?.dependencies ?? []), ...(a.dependencies ?? [])].find((d) => d.endsWith("_mtlx"));
    const mtlxAsset = graph && byPath.get(`shader_origin_mtlx:${graph}`);
    let parsed = null;
    if (mtlxAsset) {
      if (!parsedGraphs.has(mtlxAsset.guid)) parsedGraphs.set(mtlxAsset.guid, parseMtlx(text.decode(await read(file(mtlxAsset)))));
      parsed = parsedGraphs.get(mtlxAsset.guid);
    }
    // Sync LTC video-reflection area-light corners & intensity to VrShell's live cinema window
    // rectangle (`ScreenCenterEnabled/RightHalfWidth/UpHalfHeight` + `ScreenDriveLevel`), falling
    // back to the bundle's detected video screen when no live rectangle is active.
    if (primaryScreen && uniforms.has("LightPoint_LB") && uniforms.has("LightPoint_RB") && uniforms.has("LightPoint_RT") && uniforms.has("LightPoint_LT")) {
      const xml = await readMtlxXml(path);
      if (xml && /<videoreflectiontexture\b/.test(xml)) {
        const cornerExpr = (sx, sy, fb) => {
          const c = `(matParams.ScreenCenterEnabled.xyz - vec3<f32>(0.0, ${f32(liftY)}, 0.0))`;
          const rx = `(normalize(matParams.ScreenRightHalfWidth.xyz) * matParams.ScreenRightHalfWidth.w)`;
          const uy = `(normalize(matParams.ScreenUpHalfHeight.xyz) * matParams.ScreenUpHalfHeight.w)`;
          const f = `vec3<f32>(${f32(fb[0])}, ${f32(fb[1])}, ${f32(fb[2])})`;
          return `select(${f}, (${c} ${sx} ${rx} ${sy} ${uy}), matParams.ScreenCenterEnabled.w > 0.5)`;
        };
        uniforms.set("LightPoint_LB", { type: "vector3", val: primaryScreen.LB, wgsl: cornerExpr("-", "-", primaryScreen.LB) });
        uniforms.set("LightPoint_RB", { type: "vector3", val: primaryScreen.RB, wgsl: cornerExpr("+", "-", primaryScreen.RB) });
        uniforms.set("LightPoint_RT", { type: "vector3", val: primaryScreen.RT, wgsl: cornerExpr("+", "+", primaryScreen.RT) });
        uniforms.set("LightPoint_LT", { type: "vector3", val: primaryScreen.LT, wgsl: cornerExpr("-", "+", primaryScreen.LT) });
        const li = uniforms.get("LightIntensity");
        if (li && li.type === "float" && li.val?.length) {
          uniforms.set("LightIntensity", {
            type: "float",
            val: li.val,
            wgsl: `(${f32(li.val[0])} * step(0.5, matParams.ScreenCenterEnabled.w) * clamp(matParams.ScreenDriveLevel / 0.25, 0.0, 2.0))`,
          });
        }
      }
    }
    const trace = parsed ? traceBaseColor(parsed) : { texture: textures.has("baseColor") ? "baseColor" : null, color: rawUniforms.has("baseColor") ? "baseColor" : null, unlit: str(m, 2) === "UNLIT", vertexColor: false };

    const shaderBlend = blend === "ADD" ? "additive" : blend === "TRANSPARENT" ? "alpha" : "opaque";
    let vertexColor = trace.vertexColor;
    let hasCustomShader = false;

    if (!skinned && parsed) {
      const compiled = await compileMtlx(parsed, textures, uniforms, blend, texture, liftY, reach);
      if (compiled) {
        if (compiled.usesVideo) note("derived: video light from the open window (AmbienceSpatial_Tx), dark until one plays");
        if (compiled.windowLit) note("derived: Meta Theatre's window light on materials with an albedo map, each surface's share the window's solid angle");
        const shaderIndex = addShader(matName, compiled.source);
        mat.extensions = {
          ...mat.extensions,
          STUDIO_materials_shader: { shader: shaderIndex, textures: compiled.textures, blend: compiled.darken ? "multiply" : shaderBlend },
        };
        if (compiled.darken) note("derived: dark blended layers (shadow decals) multiply what they lie on, so rocks in a shadow darken instead of turning its colour");
        if (blend === "MASKED") {
          delete mat.alphaMode;
          delete mat.alphaCutoff;
        }
        if (compiled.usesUv1) {
          mat.extensions.STUDIO_materials_lightmap = { lightmapTexture: { index: await dummyLightmapTexture(), texCoord: 1 } };
        }
        vertexColor = compiled.vertexColor || trace.vertexColor;
        hasCustomShader = true;
      }
    }

    if (!hasCustomShader) {
      // Skinned meshes and graphless materials: populate base colour (and a small custom shader for graphless unlit).
      let baseTex = null;
      if (trace.texture && textures.get(trace.texture)) {
        baseTex = await texture(textures.get(trace.texture));
      }
      const color = trace.color && rawUniforms.get(trace.color);
      if (color && /^FLOAT[34]$/.test(color.type) && color.bytes.length >= 12) {
        const f = new DataView(color.bytes.buffer, color.bytes.byteOffset, color.bytes.byteLength);
        const c = [0, 1, 2].map((i) => f.getFloat32(i * 4, true));
        mat.pbrMetallicRoughness.baseColorFactor = [...c, color.type === "FLOAT4" ? f.getFloat32(12, true) : 1];
      }
      const cutoff = rawUniforms.get("opacityThreshold");
      if (mat.alphaMode === "MASK" && cutoff?.bytes.length === 4) mat.alphaCutoff = new DataView(cutoff.bytes.buffer, cutoff.bytes.byteOffset, 4).getFloat32(0, true);

      if (!skinned && trace.unlit && (blend === "ADD" || textures.has("opacity") || (baseTex && !baseTex.cube))) {
        const opacityTex = textures.get("opacity") ? await texture(textures.get("opacity")) : null;
        const boundTex = {};
        const lines = ["    let uv = vec2<f32>(s.uv.x, 1.0 - s.uv.y);"];
        let needSrgb = false;
        const factor = mat.pbrMetallicRoughness.baseColorFactor ?? [1, 1, 1, 1];
        if (baseTex && !baseTex.cube) {
          boundTex.t0 = { index: baseTex.index };
          lines.push("    let b = textureSample(t0, linearWrapSampler, uv);");
          if (baseTex.srgb) (needSrgb = true), lines.push("    var rgb = mxSrgb(b.rgb);");
          else lines.push("    var rgb = b.rgb;");
          lines.push("    var a = b.a;");
        } else {
          lines.push("    var rgb = vec3<f32>(1.0);");
          lines.push("    var a = 1.0;");
        }
        lines.push(`    rgb = rgb * vec3<f32>(${f32(factor[0])}, ${f32(factor[1])}, ${f32(factor[2])});`);
        lines.push(`    a = a * ${f32(factor[3])};`);
        if (opacityTex && !opacityTex.cube) {
          boundTex.t1 = { index: opacityTex.index };
          lines.push("    a = a * textureSample(t1, linearWrapSampler, uv).r;");
        }
        lines.push(`    return vec4<f32>(max(rgb, vec3<f32>(0.0)), ${blend === "OPAQUE" ? "1.0" : "clamp(a, 0.0, 1.0)"});`);
        const pre = needSrgb
          ? `fn mxSrgb(c: vec3<f32>) -> vec3<f32> {\n    let x = max(c, vec3<f32>(0.0));\n    return select(pow((x + vec3<f32>(0.055)) / 1.055, vec3<f32>(2.4)), x / 12.92, x <= vec3<f32>(0.04045));\n}\n`
          : "";
        const src = `${pre}fn shade(s: Surface) -> vec4<f32> {\n${lines.join("\n")}\n}\n`;
        mat.extensions = {
          ...mat.extensions,
          STUDIO_materials_shader: { shader: addShader(matName, src), textures: boundTex, blend: shaderBlend },
        };
      } else {
        if (trace.unlit) mat.extensions = { ...mat.extensions, KHR_materials_unlit: {} };
        if (baseTex && !baseTex.cube) mat.pbrMetallicRoughness.baseColorTexture = { index: baseTex.index };
        if (skinned && blend === "ADD") {
          mat.extensions = {
            ...mat.extensions,
            STUDIO_materials_shader: { shader: addShader("skinned_additive", "fn shade(s: Surface) -> vec4<f32> { return s.lit; }\n"), textures: {}, blend: "additive" },
          };
        }
      }
    }

    gltf.json.materials.push(mat);
    const out = { index: gltf.json.materials.length - 1, vertexColor };
    materials.set(key, out);
    return out;
  }

  const meshes = new Map();
  async function mesh(path) {
    const a = byPath.get(`mesh:${path}`);
    if (!a) return note("a model names a mesh the bundle doesn't have"), null;
    if (meshes.has(a.guid)) return meshes.get(a.guid);
    const m = message(await read(file(a)));
    const count = one(m, 3);
    const stride = one(message(one(m, 4)), 3);
    const vertices = buffer(one(m, 8));
    const indices = buffer(one(m, 9));
    if (!count || !stride || vertices.length < count * stride) throw new Error(`${label}: mesh ${a.name} is shorter than its vertices`);
    const vertexView = gltf.view([vertices.subarray(0, count * stride)], { byteStride: stride });
    const attributes = {};
    let uv0Offset = null;
    for (const raw of all(m, 5)) {
      const at = message(raw);
      const [name, format, normalized, offset] = [str(at, 1), str(at, 2), one(at, 3), one(at, 4) ?? 0];
      const known = ATTRIBUTES[name];
      const kind = known?.[1][format];
      if (!kind) {
        if (!/^UV[23]$/.test(name)) note(`left out ${name} ${format} vertex data`);
        continue;
      }
      const acc = { bufferView: vertexView, byteOffset: offset, componentType: kind[0], count, type: kind[1] };
      if (normalized) acc.normalized = true;
      if (name === "POSITION") {
        const v = new DataView(vertices.buffer, vertices.byteOffset, vertices.byteLength);
        const [min, max] = [[Infinity, Infinity, Infinity], [-Infinity, -Infinity, -Infinity]];
        for (let i = 0; i < count; i++)
          for (let k = 0; k < 3; k++) {
            const x = v.getFloat32(i * stride + offset + k * 4, true);
            min[k] = Math.min(min[k], x);
            max[k] = Math.max(max[k], x);
          }
        Object.assign(acc, { min, max });
      }
      if (name === "UV0") uv0Offset = offset;
      attributes[known[0]] = gltf.accessor(acc);
    }
    let flippedUv0 = null;
    if (attributes.JOINTS_0 !== undefined && uv0Offset !== null) {
      // Skinned meshes draw on Studio's stock unlit shader instead of custom WGSL, so flip their UV0.y.
      const v = new DataView(vertices.buffer, vertices.byteOffset, vertices.byteLength);
      const flipped = new Float32Array(count * 2);
      for (let i = 0; i < count; i++) {
        flipped[i * 2] = v.getFloat32(i * stride + uv0Offset, true);
        flipped[i * 2 + 1] = 1 - v.getFloat32(i * stride + uv0Offset + 4, true);
      }
      flippedUv0 = gltf.accessor({ bufferView: gltf.view([new Uint8Array(flipped.buffer)]), componentType: 5126, count, type: "VEC2" });
    }
    if (attributes.POSITION === undefined) throw new Error(`${label}: mesh ${a.name} has no positions`);
    const wide = str(m, 1) !== "USHORT";
    const indexView = gltf.view([indices]);
    const parts = all(m, 7).map((raw) => {
      const p = message(raw);
      if (str(p, 6) && str(p, 6) !== "TRIANGLES") note(`left out ${str(p, 6).toLowerCase()} parts`);
      return { indices: gltf.accessor({ bufferView: indexView, byteOffset: (one(p, 1) ?? 0) * (wide ? 4 : 2), componentType: wide ? 5125 : 5123, count: one(p, 2) ?? 0, type: "SCALAR" }), ok: !str(p, 6) || str(p, 6) === "TRIANGLES" };
    });
    const out = { name: a.name, attributes, flippedUv0, parts };
    meshes.set(a.guid, out);
    await alive(`${meshes.size} meshes`);
    return out;
  }

  /** Raw float bytes as an accessor of `count` `type`s; `minmax` adds the bounds glTF requires of animation times. */
  const floats = (bytes, count, type, minmax) => {
    const acc = { bufferView: gltf.view([bytes]), componentType: 5126, count, type };
    if (minmax) Object.assign(acc, { min: [minmax[0]], max: [minmax[1]] });
    return gltf.accessor(acc);
  };

  const skeletons = new Map();
  async function skeleton(path) {
    const a = byPath.get(`skeleton:${path}`);
    if (!a) return note("a model names a skeleton the bundle doesn't have"), null;
    if (!skeletons.has(a.guid)) skeletons.set(a.guid, joints(await read(file(a))));
    return skeletons.get(a.guid);
  }

  const clips = new Map();
  async function animation(path) {
    const a = byPath.get(`animation:${path}`);
    if (!a) return note("a model names an animation the bundle doesn't have"), null;
    if (!clips.has(a.guid)) clips.set(a.guid, clip(await read(file(a))));
    return clips.get(a.guid);
  }

  /** The skeleton's joints as nodes under `owner` (a skinned mesh's vertices sit in its space) and the mesh's skin. */
  function skin(owner, list) {
    const first = gltf.json.nodes.length;
    for (const j of list) gltf.json.nodes.push({ name: j.name.split("/").pop(), translation: j.translation, rotation: j.rotation, scale: j.scale });
    for (const [i, j] of list.entries()) {
      const parent = j.parent >= 0 && j.parent < list.length ? gltf.json.nodes[first + j.parent] : owner;
      (parent.children ??= []).push(first + i);
    }
    const matrices = new Float32Array(list.flatMap((j) => (j.inverseBind.length === 16 ? j.inverseBind : [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])));
    const ibm = gltf.accessor({ bufferView: gltf.view([new Uint8Array(matrices.buffer)]), componentType: 5126, count: list.length, type: "MAT4" });
    gltf.json.skins ??= [];
    gltf.json.skins.push({ joints: list.map((_, i) => first + i), inverseBindMatrices: ibm });
    return { index: gltf.json.skins.length - 1, first, list };
  }

  /** `clip`'s bone tracks on the joints of `rig`, as a glTF animation. */
  function animate(rig, c, name) {
    const byName = new Map(rig.list.map((j, i) => [j.name, i]));
    const byLeaf = new Map();
    for (const [i, j] of rig.list.entries()) byLeaf.set(j.name.split("/").pop(), byLeaf.has(j.name.split("/").pop()) ? -1 : i);
    const samplers = [];
    const channels = [];
    for (const t of c.tracks) {
      const i = byName.get(t.joint) ?? byLeaf.get(t.joint.split("/").pop());
      if (i === undefined || i < 0) {
        note("left out animation tracks for bones the skeleton doesn't have");
        continue;
      }
      // Models sharing a clip share its keys.
      t.input ??= floats(new Uint8Array(t.seconds.buffer), t.seconds.length, "SCALAR", [t.seconds[0], t.seconds[t.seconds.length - 1]]);
      t.output ??= floats(t.values, t.seconds.length, t.width === 4 ? "VEC4" : "VEC3");
      samplers.push({ input: t.input, output: t.output, interpolation: t.interpolation });
      channels.push({ sampler: samplers.length - 1, target: { node: rig.first + i, path: t.path } });
    }
    if (!channels.length) return note("left out material and other non-bone animations");
    gltf.json.animations ??= [];
    gltf.json.animations.push({ name, samplers, channels });
  }

  const sounds = { audio: [], sources: [], emitters: [], global: [] };
  const clipsOfSound = new Map();
  async function sound(path) {
    const a = byPath.get(`audio:${path}`);
    const f = a && byPath.get(`audiofile:${a.dependencies?.[0]}`);
    if (!f) return note("a sound names audio the bundle doesn't have"), null;
    // Read `.audio.data` Configuration (field 1) -> isLoop (field 4) and spatialization (field 6):
    // drop non-looping one-shots (intro clips and interval birds/thunder) and downmix 4-channel
    // First-Order Ambisonics (ACN_SN3D_1st) to stereo so Quest HSR's SoundPlatformComponent plays them.
    const am = message(await read(file(a)));
    const cfg = one(am, 1);
    const cfgMsg = cfg instanceof Uint8Array ? message(cfg) : null;
    const isLoop = cfgMsg ? one(cfgMsg, 4) !== 0 : true;
    if (!isLoop) return note("left out one-shot / interval sounds that don't loop"), null;
    const spatial = cfgMsg ? safeStr(cfgMsg, 6) : "";
    const isFoa = spatial.startsWith("ACN_SN3D");
    const clipKey = `${f.guid}:${isFoa ? 1 : 0}`;
    if (!clipsOfSound.has(clipKey)) {
      let wav = await read(file(f));
      if (text.decode(wav.subarray(0, 4)) !== "RIFF") return note("left out sounds that aren't WAV"), null;
      if (isFoa) {
        const down = downmixFoaWavToStereo(wav);
        if (down !== wav) note("derived: downmixed 4-channel ACN_SN3D ambisonic audio to stereo for HSR playback");
        wav = down;
      }
      sounds.audio.push({ name: f.name, bufferView: gltf.view([wav]), mimeType: "audio/wav" });
      clipsOfSound.set(clipKey, sounds.audio.length - 1);
    }
    sounds.sources.push({ audio: clipsOfSound.get(clipKey), loop: true, autoPlay: true });
    return sounds.sources.length - 1;
  }

  // Derived: Pico masters ambient beds about 10 dB hotter than Meta's homes do. Measured as RMS
  // (omni channel for ambisonics) after gain: Pico's 8 ambient beds median -39.5 dB, Meta's
  // heard-everywhere ambisonic beds (Space Station, Central, Desert Terrace) median -50 dB.
  const AMBIENT_TRIM = 10 ** (-10 / 20);

  const FALLOFF = {
    ATTENUATION_MODE_LINEAR: { distanceModel: "linear" },
    ATTENUATION_MODE_INVERSE: { distanceModel: "inverse" },
    // The draft's exponential model with rolloff 2 is (distance / ref)^-2: the inverse square.
    ATTENUATION_MODE_INVERSE_SQUARE: { distanceModel: "exponential", rolloffFactor: 2 },
  };

  /** An entity's sounds as one emitter: an ambient one heard everywhere, an object one from the entity. */
  async function emitter(e, n) {
    const library = component(e, "AudioResourceLibraryComponent");
    const ambient = component(e, "AmbientAudioComponent");
    const object = component(e, "ObjectAudioComponent");
    if (!library || !(ambient || object)) return;
    const sources = [];
    for (const r of library.audioResources?.__elements ?? []) {
      const s = await sound(r.audioGuid);
      if (s !== null) sources.push(s);
    }
    if (!sources.length) return;
    const em = { name: e.name, gain: (ambient ?? object).gain ?? 1, sources };
    if (ambient) {
      em.gain *= AMBIENT_TRIM;
      note("derived: ambient sounds 10 dB quieter, to match the loudness of Meta's home ambience");
      em.type = "global";
      sounds.global.push(sounds.emitters.length);
    } else {
      const falloff = FALLOFF[object.attenuationMode];
      if (!falloff) note(`played ${object.attenuationMode} sound falloff as inverse`);
      em.type = "positional";
      em.positional = { ...(falloff ?? {}), refDistance: Math.max(object.minDistance ?? 1, 1e-3), maxDistance: object.maxDistance ?? 10_000 };
      n.extensions = { ...n.extensions, KHR_audio_emitter: { emitter: sounds.emitters.length } };
    }
    sounds.emitters.push(em);
  }

  let light = null;
  async function imageLight(e) {
    const c = component(e, "StageEnvironmentLightingComponent");
    if (!c || light) return;
    const a = byPath.get(`texture:${c.mIblTextureOne?.location?.path}`);
    if (!a) return note("left out an image light the bundle doesn't have");
    const env = environment(await read(file(a)));
    if (env.skip) return note(`left out ${env.skip}`);
    if ((c.mIntensity ?? 1) !== 1) note(`left out the image light's intensity (${c.mIntensity})`);
    const texture = (parts) => {
      gltf.json.images.push({ name: a.name, mimeType: "image/ktx", bufferView: gltf.view(parts) });
      gltf.json.textures.push({ sampler: 0, source: gltf.json.images.length - 1 });
      return gltf.json.textures.length - 1;
    };
    light = { reflectionTexture: texture(env.reflection), diffuseTexture: texture(env.diffuse) };
  }

  const videoScreenIds = new Set(videoScreens.map((s) => s.entityId));
  async function node(e, isTop = false) {
    const t = component(e, "TransformComponent");
    const n = { name: e.name };
    if (t) {
      const [p, r, s] = [t.Position ?? {}, t.Rotation ?? {}, t.Scale ?? {}];
      n.translation = [p.x ?? 0, (p.y ?? 0) + (isTop ? liftY : 0), p.z ?? 0];
      n.rotation = [r.x ?? 0, r.y ?? 0, r.z ?? 0, r.w ?? 1];
      n.scale = [s.x ?? 1, s.y ?? 1, s.z ?? 1];
    } else if (isTop) {
      n.translation = [0, liftY, 0];
    }
    for (const el of e.elements) if (el.typeName === "ParticleComponent") note("left out particle systems");
    if (component(e, "TimelineComponent")) note("left out timelines");
    gltf.json.nodes.push(n);
    const index = gltf.json.nodes.length - 1;
    await imageLight(e);
    await emitter(e, n);
    const model = component(e, "ModelComponent");
    if (model?.m_Mesh?.location?.path && !videoScreenIds.has(e.id)) {
      const geometry = await mesh(model.m_Mesh.location.path);
      const bones = model.m_Mesh.skeletonResLocation?.path;
      const rig = geometry?.attributes.JOINTS_0 !== undefined && bones ? await skeleton(bones) : null;
      if (geometry) {
        // A material's slot is its materialIndex, or its place in the list when the indices don't tell
        // the slots apart (Xiata's horses: mane, shadow and body all say 0, in part order).
        const refs = model.m_Materials?.__elements ?? [];
        const indexed = new Set(refs.map((r) => r.materialIndex ?? 0)).size === refs.length;
        const slots = new Map(refs.map((r, i) => [indexed ? (r.materialIndex ?? 0) : i, r.location.path]));
        const primitives = [];
        for (const [i, part] of geometry.parts.entries()) {
          if (!part.ok) continue;
          const mat = slots.has(i) ? await material(slots.get(i), !!rig?.length) : null;
          if (mat?.invisible) {
            note("left out transparent/additive meshes whose opacity is zero");
            continue;
          }
          const attributes = { ...geometry.attributes };
          if (!mat?.vertexColor) delete attributes.COLOR_0;
          if (rig?.length && geometry.flippedUv0 !== null) {
            attributes.TEXCOORD_0 = geometry.flippedUv0;
          } else if (!rig?.length) {
            delete attributes.JOINTS_0;
            delete attributes.WEIGHTS_0;
          }
          primitives.push({ attributes, indices: part.indices, ...(mat ? { material: mat.index } : {}) });
        }
        if (primitives.length) {
          // Pico draws a DrawOrderGroup's blended members in its order (Xiata's river: base, then additive
          // waves). VrShell sorts blended draws by renderOrderOffset, then by bounds, so without it the
          // layers swap as the viewer moves and the water flickers.
          const order = component(e, "DrawOrderGroupComponent")?.order;
          const blended = primitives.some((p) => {
            const m = gltf.json.materials[p.material];
            return m?.alphaMode === "BLEND" || (m?.extensions?.STUDIO_materials_shader?.blend ?? "opaque") !== "opaque";
          });
          // Pico sorts a group as one draw at its container, and Xiata's containers sit at the origin where
          // the viewer stands: every other blended mesh is farther, so it draws first (headset: its far
          // ridge cards drew over the tree cards when left at 0).
          // shortcut: assumes containers near the viewer; compare distances if one sits out in the scene.
          if (blended && lastOrder > 0) n.extras = { ...n.extras, hsr_order: Number.isInteger(order) ? order - lastOrder - 1 : -lastOrder - 2 };
          gltf.json.meshes.push({ name: geometry.name, primitives });
          n.mesh = gltf.json.meshes.length - 1;
          if (!rig?.length && component(e, "AnimGraphComponent")) note("left out animations of models without a skeleton");
          if (rig?.length) {
            const made = skin(n, rig);
            n.skin = made.index;
            for (const r of component(e, "AnimGraphComponent")?.animationResources?.__elements ?? []) {
              const c = await animation(r.animGuid);
              if (c) animate(made, c, `${e.name} ${r.animName || c.name}`);
            }
          }
        }
      }
    }
    const children = n.children ?? [];
    for (const id of e.children ?? []) {
      const child = byId.get(id);
      if (child && child.enable !== false) children.push(await node(child, false));
    }
    if (children.length) n.children = children;
    return index;
  }

  for (const e of scene.entities) if (e.parent === NO_PARENT && e.enable !== false) gltf.json.scenes[0].nodes.push(await node(e, true));
  for (const [rank, s] of videoScreens.entries()) {
    gltf.json.nodes.push({
      name: rank === 0 ? "Window surface" : `Window surface ${rank + 1}`,
      translation: [s.center[0] / reach, s.center[1] / reach + liftY, s.center[2] / reach],
      rotation: s.rotation,
      extras: { hsr_window: { width: s.width / reach, height: s.height / reach, rank } },
    });
    gltf.json.scenes[0].nodes.push(gltf.json.nodes.length - 1);
    note("mapped: video screen as an HSR window surface (WallPlacementComponent)");
    if (reach > 1) note(`derived: the window at Meta Theatre's ${THEATRE_WINDOW_DISTANCE} m, the same angular size, so the pointer reaches it, and the screen light comes from it, not the screen ${screenDistance.toFixed(0)} m out`);
  }
  const dropped = prune(gltf.json);
  if (dropped) note(`left out ${dropped} objects that hold nothing HSR uses (Pico's material, draw order and deformation holders, empty groups)`);
  // Pico puts the viewer's eyes at the origin; lifting the scene by `liftY` aligns the floor
  // (or seated cinema eye level) with HSR's origin spawn.
  note(`derived: lifted the scene by ${liftY.toFixed(2)} m for HSR's origin spawn`);
  if (!gltf.json.meshes.length) throw new Error(`${label} has no meshes this plugin reads`);
  const used = new Set(gltf.json.materials.filter((m) => m.extensions?.KHR_materials_unlit).length ? ["KHR_materials_unlit"] : []);
  if (shaders.length) {
    gltf.json.extensions = { ...gltf.json.extensions, STUDIO_shaders: { shaders } };
    used.add("STUDIO_shaders");
    used.add("STUDIO_materials_shader");
  }
  if (uv1Dummy !== null) used.add("STUDIO_materials_lightmap");
  if (light) {
    gltf.json.extensions = { ...gltf.json.extensions, STUDIO_environment: light };
    used.add("STUDIO_environment");
    note("derived: the diffuse image light, convolved from the reflection cube");
  }
  if (sounds.emitters.length) {
    gltf.json.extensions = { ...gltf.json.extensions, KHR_audio_emitter: { audio: sounds.audio, sources: sounds.sources, emitters: sounds.emitters } };
    if (sounds.global.length) gltf.json.scenes[0].extensions = { KHR_audio_emitter: { emitters: sounds.global } };
    used.add("KHR_audio_emitter");
  }
  if (used.size) gltf.json.extensionsUsed = [...used];
  const glb = await gltf.glb();
  const said = [...notes].map(([what, n]) => (n > 1 ? `${what} (${n})` : what));
  const count = (k) => gltf.json[k]?.length ?? 0;
  await hsr.log(
    `Pico environments: ${label}: ${count("meshes")} meshes, ${count("materials")} materials, ${count("images")} textures, ${count("skins")} skeletons, ${count("animations")} animations, ${sounds.emitters.length} sounds${said.length ? `; ${said.join("; ")}` : ""}`,
  );
  return { name: label, glb };
}

/**
 * Drop the nodes that hold nothing a home uses: a node stays when it draws,
 * plays a sound, carries Studio extras, is a joint or an animation target,
 * or has a child that stays. Pico's material, draw order and deformation
 * holders are entities of their own, and become empty nodes otherwise.
 * Returns how many went.
 */
function prune(json) {
  const nodes = json.nodes;
  const pinned = new Set();
  for (const s of json.skins ?? []) for (const j of s.joints) pinned.add(j);
  for (const a of json.animations ?? []) for (const c of a.channels) pinned.add(c.target.node);
  const keep = new Map();
  const kept = (i) => {
    if (!keep.has(i)) {
      const n = nodes[i];
      const own = n.mesh !== undefined || n.skin !== undefined || n.extensions || n.extras || pinned.has(i);
      // Every child is visited, so each one's answer is known before its parent's.
      const child = (n.children ?? []).map(kept).some(Boolean);
      keep.set(i, own || child);
    }
    return keep.get(i);
  };
  json.scenes[0].nodes.forEach(kept);
  const index = new Map();
  const next = [];
  nodes.forEach((n, i) => {
    if (!kept(i)) return;
    index.set(i, next.length);
    next.push(n);
  });
  if (next.length === nodes.length) return 0;
  for (const n of next) {
    if (!n.children) continue;
    n.children = n.children.filter((c) => index.has(c)).map((c) => index.get(c));
    if (!n.children.length) delete n.children;
  }
  json.scenes[0].nodes = json.scenes[0].nodes.filter((c) => index.has(c)).map((c) => index.get(c));
  for (const s of json.skins ?? []) {
    s.joints = s.joints.map((j) => index.get(j));
    if (s.skeleton !== undefined) s.skeleton = index.get(s.skeleton);
  }
  for (const a of json.animations ?? []) for (const c of a.channels) c.target.node = index.get(c.target.node);
  const dropped = nodes.length - next.length;
  json.nodes = next;
  return dropped;
}

// ─── The import ────────────────────────────────────────────────────────

/** The picture Pico ships beside an environment's bundle, shrunk to a JPEG data URL; undefined when there's none or it won't decode. */
async function preview(file, entries, folder) {
  const png = [...entries].find(([name]) => name.startsWith(folder) && /^[^/]+\.png$/i.test(name.slice(folder.length)));
  if (!png) return undefined;
  try {
    const bitmap = await createImageBitmap(new Blob([await readEntry(file, png[1])]), { resizeWidth: 352, resizeQuality: "medium" });
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    canvas.getContext("2d").drawImage(bitmap, 0, 0);
    bitmap.close();
    const jpeg = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.82 });
    return new FileReaderSync().readAsDataURL(jpeg);
  } catch {
    return undefined;
  }
}

/** "CoastalRetreat" as "Coastal Retreat". */
const pretty = (name) => name.replace(/([a-z])([A-Z])/g, "$1 $2");

hsr.onImport(async (file) => {
  if (/\.bundle$/i.test(file.name)) return convertBundle(file, pretty(file.name.replace(/\.bundle$/i, "")));
  const entries = await zipEntries(file);
  const found = [...entries].filter(([name]) => /^assets\/scene\/[^/]+\/[^/]+\.bundle$/.test(name)).map(([name, entry]) => ({ name: pretty(name.split("/")[2]), folder: name.slice(0, name.lastIndexOf("/") + 1), entry }));
  if (!found.length) return null; // not Pico's: Studio opens it as a home
  found.sort((a, b) => a.name.localeCompare(b.name));
  let chosen = found[0];
  if (found.length > 1) {
    const images = await Promise.all(found.map((f) => preview(file, entries, f.folder)));
    const values = await hsr.ui.form({
      title: "Choose an environment",
      submit: "Import",
      tree: [
        { type: "text", text: `${file.name} holds ${found.length} Pico environments.`, tone: "dim" },
        { type: "list", id: "env", selected: "0", items: found.map((f, i) => ({ id: String(i), label: f.name, detail: `${Math.round(f.entry.size / 2 ** 20)} MB`, image: images[i] })) },
      ],
    });
    if (!values) throw new Error("No environment was chosen");
    chosen = found[Number(values.env)] ?? found[0];
  }
  return convertBundle(await storedSlice(file, chosen.entry), chosen.name);
});
