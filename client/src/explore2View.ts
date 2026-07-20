import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { CHAT_LAYER_COLOR_NUMBER } from "./layerPalette";
import {
  layoutCompoundHierarchy,
  layoutMessages,
  layoutNotes,
  visualLayerHeight,
  type FilesystemVisual,
  type KnowledgeNote,
  type KnowledgeProfile,
  type LayerMessage,
  type LayerSelection,
  type NoteConnection,
} from "./layerExplorer";

type Options = {
  messages: LayerMessage[];
  notes: KnowledgeNote[];
  connections: NoteConnection[];
  profile: KnowledgeProfile;
  visibleCategoryIds: Set<string>;
  selected: LayerSelection;
  expandedFilesystemIds: Set<string>;
  expandedCodeStructureIds: Set<string>;
  expandedBehaviorIds: Set<string>;
  focusLayerId: string;
  focusEntityId?: string | null;
  onSelectionChange: (selection: LayerSelection) => void;
  onToggleHierarchy: (noteId: string) => void;
};

type EntityVisual = {
  key: string;
  selection: Exclude<LayerSelection, null>;
  position: THREE.Vector3;
  width: number;
  height: number;
  depth: number;
  color: number;
  opacity: number;
  categoryId: string;
  label: string;
  labelPriority: number;
};

export type Explore2Controller = {
  destroy: () => void;
  setSelection: (selection: LayerSelection) => void;
  setVisibleCategories: (categoryIds: Set<string>) => void;
  focusLayer: (layerId: string) => void;
};

let savedCamera: { position: THREE.Vector3; target: THREE.Vector3 } | null = null;

export function mountExplore2(container: HTMLElement, options: Options): Explore2Controller {
  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
  renderer.setClearColor(0xf8f6f1, 1);
  container.append(renderer.domElement);

  const scene = new THREE.Scene();
  scene.fog = new THREE.FogExp2(0xf8f6f1, 0.0010);
  const camera = new THREE.PerspectiveCamera(46, 1, 0.1, 5000);
  camera.position.copy(savedCamera?.position ?? new THREE.Vector3(0, 260, 360));
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.copy(savedCamera?.target ?? new THREE.Vector3());
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.minDistance = 12;
  controls.maxDistance = 2500;

  scene.add(new THREE.HemisphereLight(0xffffff, 0xa39c90, 1.8));
  const visuals = buildVisuals(options);
  const visualByKey = new Map(visuals.map((visual) => [visual.key, visual]));
  const noteById = new Map(options.notes.map((note) => [note.id, note]));
  const categoryObjects = new Map<string, THREE.Object3D[]>();
  const pickMeshes: THREE.InstancedMesh[] = [];
  const instancedGroups = buildInstancedEntities(scene, visuals, pickMeshes, categoryObjects);
  const planes = buildPlanes(scene, options.profile, categoryObjects);
  const labelObjects = buildSemanticLabels(scene, visuals, categoryObjects);
  let visibleCategories = new Set(options.visibleCategoryIds);
  let connectionLines: THREE.LineSegments | null = null;
  let selected = options.selected;

  const selectionOutline = new THREE.Mesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshBasicMaterial({ color: 0x102f40, wireframe: true, transparent: true, opacity: 1, depthTest: false }),
  );
  selectionOutline.renderOrder = 20;
  scene.add(selectionOutline);

  const metrics = document.createElement("div");
  metrics.className = "explore2-metrics";
  container.append(metrics);

  const setSelection = (next: LayerSelection) => {
    selected = next;
    const visual = next ? visualByKey.get(`${next.kind}:${next.id}`) : undefined;
    selectionOutline.visible = Boolean(visual && visibleCategories.has(visual.categoryId));
    if (visual) {
      selectionOutline.position.copy(visual.position);
      selectionOutline.scale.set(visual.width + 1.2, visual.height + 0.7, visual.depth + 1.2);
    }
  };

  const rebuildConnections = () => {
    if (connectionLines) {
      scene.remove(connectionLines);
      connectionLines.geometry.dispose();
      (connectionLines.material as THREE.Material).dispose();
    }
    connectionLines = buildBatchedConnections(options, visualByKey, visibleCategories);
    scene.add(connectionLines);
  };

  const setVisibleCategories = (categoryIds: Set<string>) => {
    visibleCategories = new Set(categoryIds);
    categoryObjects.forEach((objects, categoryId) => objects.forEach((object) => { object.visible = visibleCategories.has(categoryId); }));
    setSelection(selected);
    rebuildConnections();
  };

  const focusLayer = (layerId: string) => {
    const height = layerId === "chat" || layerId === "all"
      ? layerId === "all" ? averageHeight(options.profile.categories.filter((category) => visibleCategories.has(category.id))) : 0
      : visualLayerHeight(options.profile.categories.find((category) => category.id === layerId)?.height ?? 0);
    const layerVisuals = visuals.filter((visual) => layerId === "all"
      ? visibleCategories.has(visual.categoryId)
      : visual.categoryId === layerId);
    const center = layerVisuals.length ? new THREE.Box3().setFromPoints(layerVisuals.map((visual) => visual.position)).getCenter(new THREE.Vector3()) : new THREE.Vector3();
    controls.target.set(center.x, height, center.z);
    camera.position.set(center.x, height + 48, center.z + 96);
    controls.update();
  };

  setVisibleCategories(visibleCategories);
  setSelection(selected);
  if (options.focusEntityId) {
    const visual = visualByKey.get(`note:${options.focusEntityId}`);
    if (visual) {
      controls.target.copy(visual.position);
      camera.position.set(visual.position.x, visual.position.y + Math.max(48, visual.depth * 0.7), visual.position.z + Math.max(68, visual.depth));
      controls.update();
    }
  } else if (!savedCamera) {
    focusLayer(options.focusLayerId);
  }

  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  let pointerStart: { x: number; y: number } | null = null;
  let lastClick: { key: string; at: number } | null = null;
  const onPointerDown = (event: PointerEvent) => { pointerStart = { x: event.clientX, y: event.clientY }; };
  const onPointerUp = (event: PointerEvent) => {
    if (!pointerStart || Math.hypot(event.clientX - pointerStart.x, event.clientY - pointerStart.y) > 5) return;
    const bounds = renderer.domElement.getBoundingClientRect();
    pointer.set(((event.clientX - bounds.left) / bounds.width) * 2 - 1, -((event.clientY - bounds.top) / bounds.height) * 2 + 1);
    raycaster.setFromCamera(pointer, camera);
    const hit = raycaster.intersectObjects(pickMeshes.filter((mesh) => mesh.visible), false)[0];
    const mesh = hit?.object as THREE.InstancedMesh | undefined;
    const refs = mesh?.userData.references as Array<Exclude<LayerSelection, null>> | undefined;
    const next = hit && hit.instanceId !== undefined ? refs?.[hit.instanceId] ?? null : null;
    setSelection(next);
    options.onSelectionChange(next);
    if (next?.kind === "note") {
      const key = `note:${next.id}`;
      const now = performance.now();
      const note = noteById.get(next.id);
      const expandable = options.connections.some((connection) => connection.relationId === "contains" && connection.source.kind === "note" && connection.source.id === next.id);
      if (expandable && ["filesystem", "codeStructure", "behaviorFlow"].includes(note?.categoryId ?? "") && lastClick?.key === key && now - lastClick.at < 450) {
        lastClick = null;
        options.onToggleHierarchy(next.id);
      } else lastClick = { key, at: now };
    }
  };
  renderer.domElement.addEventListener("pointerdown", onPointerDown);
  renderer.domElement.addEventListener("pointerup", onPointerUp);

  const resize = () => {
    const width = Math.max(1, container.clientWidth);
    const height = Math.max(1, container.clientHeight);
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
  };
  const observer = new ResizeObserver(resize);
  observer.observe(container);
  resize();

  let frame = 0;
  let lastMetricsUpdate = 0;
  const animate = (time: number) => {
    frame = requestAnimationFrame(animate);
    controls.update();
    renderer.render(scene, camera);
    if (time - lastMetricsUpdate > 1000) {
      const visibleCount = visuals.filter((visual) => visibleCategories.has(visual.categoryId)).length;
      metrics.textContent = `${visibleCount.toLocaleString()} visible entities · ${renderer.info.render.calls} draw calls · instanced`;
      lastMetricsUpdate = time;
    }
  };
  frame = requestAnimationFrame(animate);

  return {
    setSelection,
    setVisibleCategories,
    focusLayer,
    destroy: () => {
      savedCamera = { position: camera.position.clone(), target: controls.target.clone() };
      cancelAnimationFrame(frame);
      observer.disconnect();
      renderer.domElement.removeEventListener("pointerdown", onPointerDown);
      renderer.domElement.removeEventListener("pointerup", onPointerUp);
      controls.dispose();
      scene.traverse((object) => {
        const mesh = object as THREE.Mesh;
        mesh.geometry?.dispose?.();
        const material = mesh.material;
        if (Array.isArray(material)) material.forEach((item) => item.dispose());
        else material?.dispose?.();
      });
      renderer.dispose();
      renderer.domElement.remove();
      metrics.remove();
      void instancedGroups;
      void labelObjects;
    },
  };
}

function buildVisuals(options: Options): EntityVisual[] {
  const messagePositions = layoutMessages(options.messages);
  const genericNotePositions = layoutNotes(options.notes.filter((note) => !["filesystem", "codeStructure", "behaviorFlow"].includes(note.categoryId)), messagePositions, options.profile.categories);
  const filesystem = layoutCompoundHierarchy(options.notes.filter((note) => note.categoryId === "filesystem"), options.connections, options.expandedFilesystemIds, visualLayerHeight(options.profile.categories.find((category) => category.id === "filesystem")?.height ?? 144), "filesystem");
  const code = layoutCompoundHierarchy(options.notes.filter((note) => note.categoryId === "codeStructure"), options.connections, options.expandedCodeStructureIds, visualLayerHeight(options.profile.categories.find((category) => category.id === "codeStructure")?.height ?? 168), "codeStructure");
  const behavior = layoutCompoundHierarchy(options.notes.filter((note) => note.categoryId === "behaviorFlow"), options.connections, options.expandedBehaviorIds, visualLayerHeight(options.profile.categories.find((category) => category.id === "behaviorFlow")?.height ?? 192), "behaviorFlow");
  const visuals: EntityVisual[] = options.messages.map((message) => ({
    key: `message:${message.id}`, selection: { kind: "message", id: message.id }, position: messagePositions.get(message.id)!,
    width: 16, height: 1.4, depth: 9, color: CHAT_LAYER_COLOR_NUMBER, opacity: 0.45, categoryId: "chat",
    label: preview(message.content, 34) || "Untitled entity", labelPriority: 0,
  }));
  options.notes.forEach((note) => {
    const compound = filesystem.get(note.id) ?? code.get(note.id) ?? behavior.get(note.id);
    const position = compound?.position ?? genericNotePositions.get(note.id);
    if (!position) return;
    const category = options.profile.categories.find((item) => item.id === note.categoryId);
    let color = parseColor(category?.color ?? "#777777");
    const leaf = compound && !compound.hasChildren;
    if (note.metadata?.entityType === "file" || (note.categoryId === "codeStructure" && leaf)) color = lightenColor(color, 0.28);
    visuals.push({
      key: `note:${note.id}`, selection: { kind: "note", id: note.id }, position,
      width: compound?.width ?? 16, height: compound?.expanded ? 0.7 : 1.1, depth: compound?.depth ?? 9,
      color, opacity: compound?.expanded ? 0.18 : 0.48, categoryId: note.categoryId,
      label: `${compound?.hasChildren ? compound.expanded ? "▾ " : "▸ " : ""}${note.title || "Untitled entity"}`,
      labelPriority: compound?.treeDepth === 0 ? 1 : note.source.kind === "manual" ? 2 : 10,
    });
  });
  return visuals;
}

function buildInstancedEntities(scene: THREE.Scene, visuals: EntityVisual[], pickMeshes: THREE.InstancedMesh[], categoryObjects: Map<string, THREE.Object3D[]>) {
  const groups = new Map<string, EntityVisual[]>();
  visuals.forEach((visual) => {
    const key = `${visual.categoryId}:${visual.color}:${visual.opacity}`;
    const group = groups.get(key);
    if (group) group.push(visual);
    else groups.set(key, [visual]);
  });
  const dummy = new THREE.Object3D();
  const meshes: THREE.InstancedMesh[] = [];
  groups.forEach((items) => {
    const mesh = new THREE.InstancedMesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshBasicMaterial({ color: items[0].color, transparent: true, opacity: items[0].opacity, depthWrite: false }),
      items.length,
    );
    items.forEach((item, index) => {
      dummy.position.copy(item.position);
      dummy.scale.set(item.width, item.height, item.depth);
      dummy.updateMatrix();
      mesh.setMatrixAt(index, dummy.matrix);
    });
    mesh.instanceMatrix.needsUpdate = true;
    mesh.userData.references = items.map((item) => item.selection);
    mesh.userData.categoryId = items[0].categoryId;
    scene.add(mesh);
    pickMeshes.push(mesh);
    meshes.push(mesh);
    categoryObjects.set(items[0].categoryId, [...(categoryObjects.get(items[0].categoryId) ?? []), mesh]);
  });
  return meshes;
}

function buildPlanes(scene: THREE.Scene, profile: KnowledgeProfile, categoryObjects: Map<string, THREE.Object3D[]>) {
  const planes = new Map<string, THREE.Object3D>();
  const add = (id: string, height: number, color: number) => {
    const grid = new THREE.GridHelper(420, 28, color, color);
    grid.position.y = height;
    (grid.material as THREE.Material).transparent = true;
    (grid.material as THREE.Material).opacity = id === "chat" ? 0.18 : 0.08;
    grid.userData.categoryId = id;
    scene.add(grid);
    planes.set(id, grid);
    categoryObjects.set(id, [...(categoryObjects.get(id) ?? []), grid]);
  };
  add("chat", 0, CHAT_LAYER_COLOR_NUMBER);
  profile.categories.forEach((category) => add(category.id, visualLayerHeight(category.height), parseColor(category.color)));
  return planes;
}

function buildSemanticLabels(scene: THREE.Scene, visuals: EntityVisual[], categoryObjects: Map<string, THREE.Object3D[]>) {
  const labelBudget = visuals.length > 10_000 ? 48 : visuals.length > 3_000 ? 96 : 220;
  const labels = visuals.slice().sort((left, right) => left.labelPriority - right.labelPriority).slice(0, labelBudget).map((visual) => {
    const sprite = createLabel(visual.label);
    sprite.position.copy(visual.position).add(new THREE.Vector3(0, 2.5, 0));
    sprite.userData.categoryId = visual.categoryId;
    scene.add(sprite);
    categoryObjects.set(visual.categoryId, [...(categoryObjects.get(visual.categoryId) ?? []), sprite]);
    return sprite;
  });
  return labels;
}

function buildBatchedConnections(options: Options, visuals: Map<string, EntityVisual>, visibleCategories: Set<string>): THREE.LineSegments {
  const segments: Array<{ source: THREE.Vector3; target: THREE.Vector3; color: number }> = [];
  options.messages.forEach((message) => {
    if (!message.parentId || !visibleCategories.has("chat")) return;
    const source = visuals.get(`message:${message.parentId}`);
    const target = visuals.get(`message:${message.id}`);
    if (source && target) segments.push({ source: source.position, target: target.position, color: 0x8795a0 });
  });
  const noteById = new Map(options.notes.map((note) => [note.id, note]));
  options.notes.forEach((note) => {
    const target = visuals.get(`note:${note.id}`);
    if (!target || !visibleCategories.has(note.categoryId) || !visibleCategories.has("chat")) return;
    note.messageIds.forEach((messageId) => {
      const source = visuals.get(`message:${messageId}`);
      if (source) segments.push({ source: source.position, target: target.position, color: 0xa4adb0 });
    });
  });
  options.connections.forEach((connection) => {
    const source = visuals.get(`${connection.source.kind}:${connection.source.id}`);
    const target = visuals.get(`${connection.target.kind}:${connection.target.id}`);
    if (!source || !target || !visibleCategories.has(source.categoryId) || !visibleCategories.has(target.categoryId)) return;
    const sourceNote = connection.source.kind === "note" ? noteById.get(connection.source.id) : undefined;
    const targetNote = connection.target.kind === "note" ? noteById.get(connection.target.id) : undefined;
    if (connection.relationId === "contains" && sourceNote?.categoryId === targetNote?.categoryId && ["filesystem", "codeStructure", "behaviorFlow"].includes(sourceNote?.categoryId ?? "")) return;
    const relation = options.profile.relations.find((item) => item.id === connection.relationId);
    segments.push({ source: source.position, target: target.position, color: parseColor(relation?.color ?? "#7c858d") });
  });
  const positions = new Float32Array(segments.length * 6);
  const colors = new Float32Array(segments.length * 6);
  segments.forEach((segment, index) => {
    positions.set([segment.source.x, segment.source.y, segment.source.z, segment.target.x, segment.target.y, segment.target.z], index * 6);
    const color = new THREE.Color(segment.color);
    colors.set([color.r, color.g, color.b, color.r, color.g, color.b], index * 6);
  });
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  return new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.5, depthWrite: false }));
}

function createLabel(text: string): THREE.Sprite {
  const canvas = document.createElement("canvas");
  canvas.width = 512;
  canvas.height = 64;
  const context = canvas.getContext("2d")!;
  const rendered = preview(text, 34);
  context.font = "600 24px Inter, sans-serif";
  const width = Math.min(470, Math.max(145, context.measureText(rendered).width + 38));
  context.fillStyle = "rgba(255,255,255,.84)";
  context.beginPath();
  context.roundRect((512 - width) / 2, 8, width, 48, 10);
  context.fill();
  context.fillStyle = "#26313a";
  context.textAlign = "center";
  context.fillText(rendered, 256, 40);
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(canvas), transparent: true, depthWrite: false }));
  sprite.scale.set(34, 4.25, 1);
  return sprite;
}

function parseColor(color: string) { return Number.parseInt(color.replace("#", ""), 16); }
function lightenColor(color: number, amount: number) { return new THREE.Color(color).lerp(new THREE.Color(0xffffff), amount).getHex(); }
function preview(value: string, length: number) { const compact = value.replace(/\s+/g, " ").trim(); return compact.length > length ? `${compact.slice(0, length - 1)}…` : compact; }
function averageHeight(categories: KnowledgeProfile["categories"]) { return categories.length ? categories.reduce((sum, category) => sum + visualLayerHeight(category.height), 0) / categories.length : 0; }
