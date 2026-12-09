// A native panel, a menu command and a form. Runs sandboxed; changes go
// through hsr.scene, inside hsr.scene.edit so each is one undo step.

let settings = { spacing: 1, columns: 4, axis: [1, 0, 0] };
let selected = [];

const draw = () =>
  hsr.ui.panel("arrange", [
    { type: "text", text: selected.length ? `${selected.length} selected` : "Select objects to arrange.", tone: selected.length ? undefined : "dim" },
    {
      type: "tabs",
      id: "layout",
      tabs: [
        { label: "Line", children: [{ type: "vector", id: "axis", label: "Direction", value: settings.axis }] },
        { label: "Grid", children: [{ type: "number", id: "columns", label: "Columns", value: settings.columns, min: 1, max: 100, step: 1 }] },
      ],
    },
    { type: "number", id: "spacing", label: "Spacing", value: settings.spacing, min: 0, step: 0.1, unit: "m" },
    { type: "divider" },
    {
      type: "stack",
      direction: "row",
      children: [
        { type: "button", id: "line", label: "Line up", disabled: selected.length < 2 },
        { type: "button", id: "grid", label: "Grid", primary: true, disabled: selected.length < 2 },
      ],
    },
  ]);

async function arrange(grid) {
  const start = (await hsr.scene.get(selected[0])).transform?.position ?? [0, 0, 0];
  await hsr.scene.edit(async () => {
    for (const [i, key] of selected.entries()) {
      const s = settings.spacing;
      const position = grid
        ? [start[0] + (i % settings.columns) * s, start[1], start[2] + Math.floor(i / settings.columns) * s]
        : settings.axis.map((a, k) => start[k] + a * s * i);
      await hsr.scene.setTransform(key, { position });
    }
  });
}

async function rename() {
  const keys = selected.length ? selected : await hsr.scene.selection();
  if (!keys.length) return hsr.ui.ask({ title: "Nothing selected", message: "Select the objects to rename first." });
  selected = keys;
  const values = await hsr.ui.form({
    title: "Rename in turn",
    submit: "Rename",
    tree: [
      { type: "input", id: "base", label: "Name", value: "Object" },
      { type: "number", id: "first", label: "First number", value: 1, min: 0, step: 1 },
    ],
  });
  if (!values) return;
  await hsr.scene.edit(async () => {
    for (const [i, key] of keys.entries()) await hsr.scene.rename(key, `${values.base} ${values.first + i}`);
  });
}

for (const id of ["axis", "columns", "spacing"]) hsr.ui.on("arrange", id, async (v) => ((settings[id] = v), await hsr.storage.set("settings", settings)));
hsr.ui.on("arrange", "line", () => arrange(false));
hsr.ui.on("arrange", "grid", () => arrange(true));
hsr.on("selection", (keys) => ((selected = keys), draw()));
hsr.commands.add({ id: "rename", label: "Rename Selected in Turn…" }, rename);

(async () => {
  settings = { ...settings, ...((await hsr.storage.get("settings")) ?? {}) };
  selected = await hsr.scene.selection();
  draw();
})();
