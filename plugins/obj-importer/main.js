// Wavefront OBJ to binary glTF. Runs in Studio's plugin sandbox: `hsr.onImport`
// receives the file and returns the .glb bytes.

/** One object per `o` or `g`, faces fanned into triangles, corners shared by their v/vt/vn. */
function parse(text) {
  const v = [], vt = [], vn = [];
  const objects = [];
  let current = null;
  const object = (name) => (current = { name, keys: new Map(), corners: [], indices: [] }, objects.push(current), current);
  const at = (list, raw, size) => {
    if (!raw) return null;
    const i = Number.parseInt(raw, 10);
    const item = list[i < 0 ? list.length + i : i - 1];
    if (!item || item.length < size) throw new Error(`a face points past the end of its list: ${raw}`);
    return item;
  };
  for (const line of text.split(/\r?\n/)) {
    const [kind, ...rest] = line.trim().split(/\s+/);
    if (kind === "v") v.push(rest.slice(0, 3).map(Number));
    else if (kind === "vt") vt.push([Number(rest[0]), 1 - Number(rest[1] ?? 0)]);
    else if (kind === "vn") vn.push(rest.slice(0, 3).map(Number));
    else if (kind === "o" || kind === "g") object(rest.join(" ") || `Object ${objects.length + 1}`);
    else if (kind === "f") {
      const o = current ?? object("Object 1");
      const ids = rest.map((corner) => {
        let id = o.keys.get(corner);
        if (id === undefined) {
          const [p, t, n] = corner.split("/");
          id = o.corners.length;
          o.keys.set(corner, id);
          o.corners.push({ p: at(v, p, 3), t: at(vt, t, 2), n: at(vn, n, 3) });
        }
        return id;
      });
      for (let i = 1; i + 1 < ids.length; i++) o.indices.push(ids[0], ids[i], ids[i + 1]);
    }
  }
  return objects.filter((o) => o.indices.length);
}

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
  const json = { asset: { version: "2.0", generator: "OBJ importer" }, scene: 0, scenes: [{ nodes: nodes.map((_, i) => i) }], nodes, meshes, accessors, bufferViews: views, buffers: [{ byteLength: length }] };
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

hsr.onImport(async (file) => toGlb(parse(await file.text())));
