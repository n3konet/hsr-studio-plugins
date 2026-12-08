// STL to binary glTF. Runs in Studio's plugin sandbox: `hsr.onImport`
// receives the file, asks which unit it is in (STL doesn't say), and
// returns the .glb bytes. Studio reads .gltf, .obj and .fbx itself; a
// plugin like this one adds a format it doesn't.

/** STL's triangles as one object, flat shaded: binary when the size says so, text otherwise. */
function parse(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = bytes.length >= 84 ? view.getUint32(80, true) : -1;
  const triangles = [];
  if (count >= 0 && bytes.length === 84 + count * 50) {
    for (let t = 0; t < count; t++) {
      const at = 84 + t * 50;
      const f = (i) => view.getFloat32(at + i * 4, true);
      triangles.push({ n: [f(0), f(1), f(2)], p: [3, 6, 9].map((i) => [f(i), f(i + 1), f(i + 2)]) });
    }
  } else {
    let n = null;
    let p = [];
    for (const line of new TextDecoder().decode(bytes).split(/\r?\n/)) {
      const [kind, ...rest] = line.trim().split(/\s+/);
      if (kind === "facet") (n = rest.slice(1, 4).map(Number)), (p = []);
      else if (kind === "vertex") p.push(rest.slice(0, 3).map(Number));
      else if (kind === "endfacet" && p.length === 3) triangles.push({ n, p });
    }
  }
  if (!triangles.length) throw new Error("the file has no triangles");
  return triangles;
}

/** STL is Z up in the unit the person picks; glTF is Y up in metres. */
function toObject(name, triangles, scale) {
  const o = { name, corners: [], indices: [] };
  const turn = (v, s) => [v[0] * s, v[2] * s, -v[1] * s];
  for (const t of triangles) {
    const [a, b, c] = t.p.map((v) => turn(v, scale));
    // A normal the file leaves zero comes from the corners, as STL readers do.
    const e1 = b.map((x, i) => x - a[i]), e2 = c.map((x, i) => x - a[i]);
    let n = turn(t.n, 1);
    if (!n.some((x) => x)) n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    const len = Math.hypot(...n) || 1;
    for (const p of [a, b, c]) {
      o.indices.push(o.corners.length);
      o.corners.push({ p, n: n.map((x) => x / len), t: null });
    }
  }
  return o;
}

const UNITS = { mm: 0.001, cm: 0.01, m: 1, in: 0.0254 };

function toGlb(objects) {
  if (!objects.length) throw new Error("the file has no faces");
  const parts = [], views = [], accessors = [], meshes = [], nodes = [];
  let length = 0;
  const add = (array, type, count, target, minmax) => {
    const bytes = new Uint8Array(array.buffer);
    views.push({ buffer: 0, byteOffset: length, byteLength: bytes.length, target });
    parts.push(bytes);
    length += bytes.length;
    accessors.push({ bufferView: views.length - 1, componentType: array instanceof Uint32Array ? 5125 : 5126, count, type, ...minmax });
    return accessors.length - 1;
  };
  for (const o of objects) {
    const n = o.corners.length;
    const p = new Float32Array(n * 3);
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    o.corners.forEach((c, i) => {
      for (let k = 0; k < 3; k++) {
        p[i * 3 + k] = c.p[k];
        min[k] = Math.min(min[k], p[i * 3 + k]);
        max[k] = Math.max(max[k], p[i * 3 + k]);
      }
    });
    const attributes = { POSITION: add(p, "VEC3", n, 34962, { min, max }) };
    if (o.corners.every((c) => c.n)) attributes.NORMAL = add(new Float32Array(o.corners.flatMap((c) => c.n)), "VEC3", n, 34962);
    if (o.corners.every((c) => c.t)) attributes.TEXCOORD_0 = add(new Float32Array(o.corners.flatMap((c) => c.t)), "VEC2", n, 34962);
    const indices = add(new Uint32Array(o.indices), "SCALAR", o.indices.length, 34963);
    meshes.push({ name: o.name, primitives: [{ attributes, indices }] });
    nodes.push({ name: o.name, mesh: meshes.length - 1 });
  }
  const bin = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) bin.set(part, (offset += part.length) - part.length);
  const json = { asset: { version: "2.0", generator: "STL importer" }, scene: 0, scenes: [{ nodes: nodes.map((_, i) => i) }], nodes, meshes, accessors, bufferViews: views, buffers: [{ byteLength: length }] };
  return glb(json, bin);
}

/** A .glb container: header, JSON chunk, BIN chunk, each padded to 4 bytes. */
function glb(json, bin) {
  const pad = (bytes, fill) => {
    const out = new Uint8Array((bytes.length + 3) & ~3).fill(fill);
    out.set(bytes);
    return out;
  };
  const j = pad(new TextEncoder().encode(JSON.stringify(json)), 0x20);
  const b = pad(bin, 0);
  const out = new Uint8Array(12 + 8 + j.length + 8 + b.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, out.length, true);
  view.setUint32(12, j.length, true);
  view.setUint32(16, 0x4e4f534a, true);
  out.set(j, 20);
  view.setUint32(20 + j.length, b.length, true);
  view.setUint32(24 + j.length, 0x004e4942, true);
  out.set(b, 28 + j.length);
  return out;
}

hsr.onImport(async (file) => {
  const triangles = parse(new Uint8Array(await file.arrayBuffer()));
  const last = (await hsr.storage.get("unit")) ?? "mm";
  const values = await hsr.ui.form({
    title: `Import ${file.name}`,
    submit: "Import",
    tree: [
      { type: "text", text: `${triangles.length} triangles. STL doesn't say which unit it was made in.`, tone: "dim" },
      { type: "select", id: "unit", label: "Unit", value: last, options: [
        { value: "mm", label: "Millimetres" },
        { value: "cm", label: "Centimetres" },
        { value: "m", label: "Metres" },
        { value: "in", label: "Inches" },
      ] },
    ],
  });
  if (!values) throw new Error("The import was cancelled");
  const unit = UNITS[values.unit] ? values.unit : "mm";
  await hsr.storage.set("unit", unit);
  return toGlb([toObject(file.name.replace(/\.stl$/i, ""), triangles, UNITS[unit])]);
});
