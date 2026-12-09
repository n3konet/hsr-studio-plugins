// Build the store: check every plugin under plugins/, pack each as a
// .hsrplugin, sign it, and write index.json (format 1) for Studio
// (HSR Studio's docs/plugins.md, Store).
//
//   node scripts/build.mjs            check only, as on a pull request
//   node scripts/build.mjs dist       pack, sign and index into dist/
//
// Signing reads the private key from PLUGIN_SIGNING_KEY (PEM text) and its
// id from PLUGIN_KEY_ID (default "store-1"); Studio carries the public key
// under that id. Without a key, dist/ is built unsigned for a local look.
import { createHash, createPrivateKey, sign } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";

const SOURCE = process.env.STORE_SOURCE ?? "https://github.com/n3konet/hsr-studio-plugins/tree/main/plugins";
const SIGNATURE = "signature.json";
const META = "store.json";
const REVOKED = "revoked.json";
const MAX_UNPACKED = 50 * 2 ** 20;
const MAX_PACKED = 20 * 2 ** 20;
const ID = /^[a-z0-9][a-z0-9.-]{1,63}$/;
const COMMAND_ID = /^[a-z0-9-]{1,32}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const VERSION = /^\d+\.\d+\.\d+$/;

const errors = [];
const fail = (where, why) => errors.push(`${where}: ${why}`);

function files(dir) {
  const out = new Map();
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const path = join(d, name);
      if (name.startsWith(".")) continue;
      if (statSync(path).isDirectory()) walk(path);
      else out.set(relative(dir, path).split("\\").join("/"), readFileSync(path));
    }
  };
  walk(dir);
  return out;
}

/** What a plugin may do, in the words Studio's install dialog uses (editor/src/plugins/host.ts, permissions). */
function can(m) {
  if (m.access === "full") return ["Full access to Studio, your homes and your files"];
  return [
    ...(m.importers ?? []).map((i) => `Import ${i.extensions.join(", ")} files`),
    ...(m.panels ?? []).map((p) => `Add the "${p.title}" panel`),
    (m.permissions ?? []).includes("edit") ? "Change the open home" : "Read the open home",
    m.panels?.some((p) => p.ui) ? "Its own panel pages can reach the internet" : m.network?.length ? `Connect to ${m.network.join(", ")}` : "No internet access",
  ];
}

/** The signed text: Studio's verify.ts checks the same lines. */
function signedText(plugin) {
  const lines = [...plugin.entries()]
    .filter(([path]) => path !== SIGNATURE)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([path, bytes]) => `${createHash("sha256").update(bytes).digest("hex")}  ${path}\n`);
  return "hsr-plugin-v1\n" + lines.join("");
}

/** A deflated zip, no zip64; Studio's unzip reads it. */
function zip(entries) {
  const locals = [];
  const central = [];
  let at = 0;
  for (const [name, data] of entries) {
    const path = Buffer.from(name);
    const packed = deflateRawSync(data, { level: 9 });
    const crc = crc32(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(0x0800, 6); // UTF-8 names
    head.writeUInt16LE(8, 8);
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(packed.length, 18);
    head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(path.length, 26);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4);
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(0x0800, 8);
    dir.writeUInt16LE(8, 10);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(packed.length, 20);
    dir.writeUInt32LE(data.length, 24);
    dir.writeUInt16LE(path.length, 28);
    dir.writeUInt32LE(at, 42);
    locals.push(head, path, packed);
    central.push(dir, path);
    at += head.length + path.length + packed.length;
  }
  const size = central.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(size, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...locals, ...central, end]);
}

function checkCommands(where, m, entry) {
  if (m.commands === undefined) return;
  if (!Array.isArray(m.commands) || m.commands.length > 8) return fail(where, "commands must be a list of at most 8");
  if (m.commands.length && !entry) return fail(where, "commands need a main script");
  const seen = new Set();
  for (const [i, c] of m.commands.entries()) {
    if (!c || typeof c !== "object" || Array.isArray(c)) {
      fail(where, `commands[${i}] must be an object`);
      continue;
    }
    if (typeof c.id !== "string" || !COMMAND_ID.test(c.id)) fail(where, `commands[${i}].id must be 1-32 lowercase letters, digits or dashes`);
    else if (seen.has(c.id)) fail(where, `command id "${c.id}" is used twice`);
    else seen.add(c.id);
    if (typeof c.label !== "string" || !c.label.trim() || c.label.length > 64) fail(where, `commands[${i}].label must be 1-64 characters`);
  }
}

function loadRevoked() {
  if (!existsSync(REVOKED)) return [];
  let raw;
  try {
    raw = JSON.parse(readFileSync(REVOKED, "utf8"));
  } catch {
    fail(REVOKED, "isn't valid JSON");
    return [];
  }
  if (!Array.isArray(raw)) {
    fail(REVOKED, "must be a JSON array");
    return [];
  }
  const list = [];
  for (const [i, item] of raw.entries()) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      fail(REVOKED, `[${i}] must be an object`);
      continue;
    }
    const sha256 = typeof item.sha256 === "string" ? item.sha256.toLowerCase() : "";
    if (!SHA256.test(sha256)) fail(REVOKED, `[${i}].sha256 must be 64 lowercase hex characters`);
    if (typeof item.reason !== "string" || !item.reason.trim() || item.reason.length > 200) fail(REVOKED, `[${i}].reason must be 1-200 characters`);
    list.push({ sha256, reason: item.reason.trim() });
  }
  return list;
}

function check(folder, plugin) {
  const where = `plugins/${folder}`;
  let m;
  let meta;
  try {
    m = JSON.parse(plugin.get("manifest.json")?.toString() ?? "");
  } catch {
    return fail(where, "manifest.json is missing or isn't JSON");
  }
  try {
    meta = JSON.parse(plugin.get(META)?.toString() ?? "");
  } catch {
    return fail(where, `${META} is missing or isn't JSON`);
  }
  if (typeof m.id !== "string" || !ID.test(m.id)) fail(where, "id must be lowercase letters, digits, dots and dashes");
  if (typeof m.name !== "string" || !m.name.trim()) fail(where, "name is missing");
  if (typeof m.version !== "string" || !VERSION.test(m.version)) fail(where, "version must be like 1.2.3");
  if (typeof meta.author !== "string" || !meta.author.trim()) fail(where, `${META} needs an author`);
  if (plugin.has(SIGNATURE)) fail(where, `remove ${SIGNATURE}; the store signs plugins itself`);
  const entry = m.main ?? null;
  if (entry && !plugin.has(entry)) fail(where, `main "${entry}" isn't in the folder`);
  for (const p of m.panels ?? []) if (p.ui && !plugin.has(p.ui)) fail(where, `panel ui "${p.ui}" isn't in the folder`);
  if (!entry && !(m.panels ?? []).some((p) => p.ui)) fail(where, "needs main or a panel with ui");
  checkCommands(where, m, entry);
  const size = [...plugin.values()].reduce((n, b) => n + b.length, 0);
  if (size > MAX_UNPACKED) fail(where, "is larger than 50 MB");
  return { m, meta };
}

const out = process.argv[2];
const key = process.env.PLUGIN_SIGNING_KEY ? createPrivateKey(process.env.PLUGIN_SIGNING_KEY) : null;
const keyId = process.env.PLUGIN_KEY_ID ?? "store-1";
const revoked = loadRevoked();
const index = [];
const ids = new Set();
if (out) {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, "packages"), { recursive: true });
}
for (const folder of readdirSync("plugins").sort()) {
  if (!statSync(join("plugins", folder)).isDirectory()) continue;
  const plugin = files(join("plugins", folder));
  const checked = check(folder, plugin);
  if (!checked) continue;
  const { m, meta } = checked;
  if (ids.has(m.id)) fail(`plugins/${folder}`, `id ${m.id} is used twice`);
  ids.add(m.id);
  if (!out) continue;
  plugin.delete(META);
  const text = signedText(plugin);
  const contentSha256 = createHash("sha256").update(text).digest("hex");
  if (key) {
    const signature = sign(null, Buffer.from(text), key).toString("base64");
    plugin.set(SIGNATURE, Buffer.from(JSON.stringify({ key: keyId, signature }, null, 2) + "\n"));
  }
  const packed = zip([...plugin.entries()]);
  if (packed.length > MAX_PACKED) fail(`plugins/${folder}`, "packs larger than 20 MB");
  const name = `packages/${m.id}-${m.version}.hsrplugin`;
  writeFileSync(join(out, name), packed);
  index.push({
    id: m.id,
    name: m.name,
    version: m.version,
    description: m.description ?? "",
    author: meta.author,
    source: `${SOURCE}/${folder}`,
    access: m.access === "full" ? "full" : "sandbox",
    can: can(m),
    package: name,
    sha256: createHash("sha256").update(packed).digest("hex"),
    contentSha256,
    size: packed.length,
  });
}
if (errors.length) {
  console.error(errors.join("\n"));
  process.exit(1);
}
if (out) {
  writeFileSync(join(out, "index.json"), JSON.stringify({ format: 1, plugins: index, revoked }, null, 2) + "\n");
  writeFileSync(join(out, ".nojekyll"), "");
  console.log(`${index.length} plugins into ${out}${key ? `, signed with ${keyId}` : ", unsigned"}`);
} else console.log(`${ids.size} plugins checked`);
