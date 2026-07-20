import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { CHAT_LAYER_COLOR, CHAT_LAYER_COLOR_NUMBER } from "./layerPalette";

export type KnowledgeCategory = {
  id: string;
  displayName: string;
  color: string;
  height: number;
};

export type KnowledgeRelation = {
  id: string;
  displayName: string;
  directed: boolean;
  color: string;
};

export type KnowledgeProfile = {
  id: string;
  displayName: string;
  categories: KnowledgeCategory[];
  relations: KnowledgeRelation[];
  agents: Array<{ id: string; displayName: string; task: string; enabled: boolean }>;
};

export type LayerMessage = { id: string; parentId: string | null; content: string; role: string };
export type KnowledgeNote = {
  id: string;
  profileId: string;
  categoryId: string;
  title: string;
  content: string;
  messageIds: string[];
  source: { kind: "manual" | "agent"; agentId?: string; model?: string };
  confidence?: number | null;
  metadata?: Record<string, unknown>;
};
export type KnowledgeReference = { kind: "note" | "message"; id: string };
export type NoteConnection = {
  id: string;
  profileId: string;
  relationId: string;
  source: KnowledgeReference;
  target: KnowledgeReference;
  directed: boolean;
};
export type LayerSelection = { kind: "message" | "note"; id: string } | null;

type Options = {
  messages: LayerMessage[];
  notes: KnowledgeNote[];
  connections: NoteConnection[];
  profile: KnowledgeProfile;
  visibleCategoryIds: Set<string>;
  selected: LayerSelection;
  agentSelectedRefs?: Set<string>;
  focusLayerId?: string;
  expandedFilesystemIds?: Set<string>;
  filesystemFocusRevision?: number;
  filesystemFocusId?: string | null;
  expandedCodeStructureIds?: Set<string>;
  codeStructureFocusRevision?: number;
  codeStructureFocusId?: string | null;
  expandedBehaviorIds?: Set<string>;
  behaviorFocusRevision?: number;
  behaviorFocusId?: string | null;
  onSelectionChange: (selection: LayerSelection) => void;
  onToggleFilesystem?: (noteId: string) => void;
  onToggleCodeStructure?: (noteId: string) => void;
  onToggleBehavior?: (noteId: string) => void;
};

export type FilesystemVisual = {
  position: THREE.Vector3;
  width: number;
  depth: number;
  treeDepth: number;
  expanded: boolean;
  hasChildren: boolean;
};

let savedCamera: { position: THREE.Vector3; target: THREE.Vector3 } | null = null;
let savedFocusLayerId = "all";
let savedFilesystemFocusRevision = 0;
let savedCodeStructureFocusRevision = 0;
let savedBehaviorFocusRevision = 0;
let lastEntityClick: { key: string; at: number } | null = null;
const LAYER_SPACING_SCALE = 1.6;

export function mountLayerExplorer(container: HTMLElement, options: Options): () => void {
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setClearColor(0xf8f6f1, 1);
  container.append(renderer.domElement);

  const scene = new THREE.Scene();
  scene.fog = new THREE.FogExp2(0xf8f6f1, 0.0012);
  const camera = new THREE.PerspectiveCamera(46, 1, 0.1, 3000);
  camera.position.copy(savedCamera?.position ?? new THREE.Vector3(105, 115, 185));
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.copy(savedCamera?.target ?? new THREE.Vector3(45, 45, 0));
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.minDistance = 18;
  controls.maxDistance = 1400;

  scene.add(new THREE.HemisphereLight(0xffffff, 0x9b968c, 2.1));
  const keyLight = new THREE.DirectionalLight(0xffffff, 1.2);
  keyLight.position.set(90, 150, 80);
  scene.add(keyLight);

  const messagePositions = layoutMessages(options.messages);
  const notePositions = layoutNotes(options.notes.filter((note) => !["filesystem", "codeStructure", "behaviorFlow"].includes(note.categoryId)), messagePositions, options.profile.categories);
  const filesystemCategory = options.profile.categories.find((category) => category.id === "filesystem");
  const filesystemVisuals = layoutCompoundHierarchy(
    options.notes.filter((note) => note.categoryId === "filesystem"),
    options.connections,
    options.expandedFilesystemIds ?? new Set(),
    visualLayerHeight(filesystemCategory?.height ?? 144),
    "filesystem",
  );
  filesystemVisuals.forEach((visual, noteId) => notePositions.set(noteId, visual.position));
  const codeStructureCategory = options.profile.categories.find((category) => category.id === "codeStructure");
  const codeStructureVisuals = layoutCompoundHierarchy(
    options.notes.filter((note) => note.categoryId === "codeStructure"),
    options.connections,
    options.expandedCodeStructureIds ?? new Set(),
    visualLayerHeight(codeStructureCategory?.height ?? 168),
    "codeStructure",
  );
  codeStructureVisuals.forEach((visual, noteId) => notePositions.set(noteId, visual.position));
  const behaviorCategory = options.profile.categories.find((category) => category.id === "behaviorFlow");
  const behaviorVisuals = layoutCompoundHierarchy(
    options.notes.filter((note) => note.categoryId === "behaviorFlow"),
    options.connections,
    options.expandedBehaviorIds ?? new Set(),
    visualLayerHeight(behaviorCategory?.height ?? 192),
    "behaviorFlow",
  );
  behaviorVisuals.forEach((visual, noteId) => notePositions.set(noteId, visual.position));
  if (!savedCamera && messagePositions.size) {
    const center = new THREE.Box3().setFromPoints(Array.from(messagePositions.values())).getCenter(new THREE.Vector3());
    const visibleHeights = options.profile.categories.filter((category) => options.visibleCategoryIds.has(category.id)).map((category) => visualLayerHeight(category.height));
    if (options.visibleCategoryIds.has("chat")) visibleHeights.push(0);
    const layerCenter = (Math.max(0, ...visibleHeights) + Math.min(0, ...visibleHeights)) / 2;
    controls.target.set(center.x, layerCenter, center.z);
    camera.position.set(center.x, layerCenter + 170, center.z - 310);
    controls.update();
  }

  if (options.focusLayerId && options.focusLayerId !== "all" && options.focusLayerId !== savedFocusLayerId) {
    const category = options.profile.categories.find((item) => item.id === options.focusLayerId);
    const focusHeight = options.focusLayerId === "chat" ? 0 : visualLayerHeight(category?.height ?? 0);
    const focusCenter = new THREE.Box3().setFromPoints([
      ...(options.focusLayerId === "chat" ? Array.from(messagePositions.values()) : []),
      ...Array.from(notePositions.values()).filter((position) => Math.abs(position.y - focusHeight) < 12),
    ]).getCenter(new THREE.Vector3());
    controls.target.set(focusCenter.x, focusHeight, focusCenter.z);
    camera.position.set(focusCenter.x, focusHeight + 44, focusCenter.z + 88);
    controls.update();
  }
  savedFocusLayerId = options.focusLayerId ?? "all";

  if ((options.filesystemFocusRevision ?? 0) !== savedFilesystemFocusRevision && options.filesystemFocusId) {
    const visual = filesystemVisuals.get(options.filesystemFocusId);
    if (visual) {
      controls.target.copy(visual.position);
      camera.position.set(
        visual.position.x,
        visual.position.y + Math.max(48, visual.depth * 0.75),
        visual.position.z + Math.max(62, visual.depth * 1.05),
      );
      controls.update();
    }
    savedFilesystemFocusRevision = options.filesystemFocusRevision ?? 0;
  }
  if ((options.codeStructureFocusRevision ?? 0) !== savedCodeStructureFocusRevision && options.codeStructureFocusId) {
    const visual = codeStructureVisuals.get(options.codeStructureFocusId);
    if (visual) {
      controls.target.copy(visual.position);
      camera.position.set(visual.position.x, visual.position.y + Math.max(48, visual.depth * 0.75), visual.position.z + Math.max(62, visual.depth * 1.05));
      controls.update();
    }
    savedCodeStructureFocusRevision = options.codeStructureFocusRevision ?? 0;
  }
  if ((options.behaviorFocusRevision ?? 0) !== savedBehaviorFocusRevision && options.behaviorFocusId) {
    const visual = behaviorVisuals.get(options.behaviorFocusId);
    if (visual) {
      controls.target.copy(visual.position);
      camera.position.set(visual.position.x, visual.position.y + Math.max(48, visual.depth * 0.75), visual.position.z + Math.max(62, visual.depth * 1.05));
      controls.update();
    }
    savedBehaviorFocusRevision = options.behaviorFocusRevision ?? 0;
  }

  const chatVisible = options.visibleCategoryIds.has("chat");
  if (chatVisible) addLayerPlane(scene, 0, 0xd9d4c9, "Chat");
  options.profile.categories.forEach((category) => {
    if (options.visibleCategoryIds.has(category.id)) addLayerPlane(scene, visualLayerHeight(category.height), parseColor(category.color), category.displayName);
  });

  const pickables: THREE.Mesh[] = [];

  if (chatVisible) options.messages.forEach((message) => {
    const position = messagePositions.get(message.id)!;
    addEntityRectangle(scene, pickables, position, CHAT_LAYER_COLOR_NUMBER, {
      kind: "message",
      id: message.id,
    }, (options.selected?.kind === "message" && options.selected.id === message.id) || Boolean(options.agentSelectedRefs?.has(`message:${message.id}`)));
    scene.add(createLabel(preview(message.content, 25) || "Untitled entity", position.clone().add(new THREE.Vector3(0, 2.5, 0)), CHAT_LAYER_COLOR, 14, true));
    if (message.parentId && messagePositions.has(message.parentId)) {
      addLine(scene, messagePositions.get(message.parentId)!, position, 0x9da8b2, 0.55);
    }
  });

  const visibleNotes = options.notes.filter((note) => notePositions.has(note.id)).sort((left, right) => {
    const leftVisual = filesystemVisuals.get(left.id) ?? codeStructureVisuals.get(left.id) ?? behaviorVisuals.get(left.id);
    const rightVisual = filesystemVisuals.get(right.id) ?? codeStructureVisuals.get(right.id) ?? behaviorVisuals.get(right.id);
    return (leftVisual?.treeDepth ?? 0) - (rightVisual?.treeDepth ?? 0);
  });
  const visibleNoteIds = new Set(visibleNotes.filter((note) => options.visibleCategoryIds.has(note.categoryId)).map((note) => note.id));
  visibleNotes.forEach((note) => {
    if (!options.visibleCategoryIds.has(note.categoryId)) return;
    const category = options.profile.categories.find((item) => item.id === note.categoryId);
    const position = notePositions.get(note.id)!;
    const filesystemVisual = filesystemVisuals.get(note.id);
    const codeStructureVisual = codeStructureVisuals.get(note.id);
    const behaviorVisual = behaviorVisuals.get(note.id);
    const compoundVisual = filesystemVisual ?? codeStructureVisual ?? behaviorVisual;
    const isFile = filesystemVisual && note.metadata?.entityType === "file";
    const isCodeLeaf = codeStructureVisual && !codeStructureVisual.hasChildren;
    const color = isFile || isCodeLeaf
      ? lightenColor(parseColor(category?.color ?? "#777777"), 0.3)
      : parseColor(category?.color ?? "#777777");
    addEntityRectangle(scene, pickables, position, color, {
      kind: "note",
      id: note.id,
    }, (options.selected?.kind === "note" && options.selected.id === note.id) || Boolean(options.agentSelectedRefs?.has(`note:${note.id}`)), compoundVisual ? {
      width: compoundVisual.width,
      depth: compoundVisual.depth,
      expanded: compoundVisual.expanded,
      nested: compoundVisual.treeDepth > 0,
      file: Boolean(isFile),
    } : undefined);
    const labelPosition = compoundVisual?.expanded
      ? position.clone().add(new THREE.Vector3(0, 2.4, -compoundVisual.depth / 2 + 2.7))
      : position.clone().add(new THREE.Vector3(0, 2.5, 0));
    const expansionMark = compoundVisual?.hasChildren ? `${compoundVisual.expanded ? "▾" : "▸"} ` : "";
    scene.add(createLabel(`${expansionMark}${preview(note.title, 25) || "Untitled entity"}`, labelPosition, category?.color ?? "#777777", compoundVisual ? 12 : 14, true));
    if (chatVisible) note.messageIds.forEach((messageId) => {
      const origin = messagePositions.get(messageId);
      if (origin) addLine(scene, origin, position, parseColor(category?.color ?? "#777777"), 0.28);
    });
  });

  options.connections.forEach((connection) => {
    if (!chatVisible && (connection.source.kind === "message" || connection.target.kind === "message")) return;
    if ((connection.source.kind === "note" && !visibleNoteIds.has(connection.source.id)) || (connection.target.kind === "note" && !visibleNoteIds.has(connection.target.id))) return;
    if (connection.relationId === "contains" && connection.source.kind === "note" && connection.target.kind === "note") {
      const sourceNote = options.notes.find((note) => note.id === connection.source.id);
      const targetNote = options.notes.find((note) => note.id === connection.target.id);
      if (sourceNote?.categoryId === targetNote?.categoryId && ["filesystem", "codeStructure", "behaviorFlow"].includes(sourceNote?.categoryId ?? "")) return;
    }
    const source = referencePosition(connection.source, messagePositions, notePositions);
    const target = referencePosition(connection.target, messagePositions, notePositions);
    if (!source || !target) return;
    const relation = options.profile.relations.find((item) => item.id === connection.relationId);
    if (connection.directed) addArrow(scene, source, target, parseColor(relation?.color ?? "#6f7880"));
    else addLine(scene, source, target, parseColor(relation?.color ?? "#6f7880"), 0.85);
  });

  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  let pointerDown: { x: number; y: number } | null = null;
  const onPointerDown = (event: PointerEvent) => { pointerDown = { x: event.clientX, y: event.clientY }; };
  const onPointerUp = (event: PointerEvent) => {
    if (!pointerDown || Math.hypot(event.clientX - pointerDown.x, event.clientY - pointerDown.y) > 5) {
      pointerDown = null;
      return;
    }
    pointerDown = null;
    const bounds = renderer.domElement.getBoundingClientRect();
    pointer.set(((event.clientX - bounds.left) / bounds.width) * 2 - 1, -((event.clientY - bounds.top) / bounds.height) * 2 + 1);
    raycaster.setFromCamera(pointer, camera);
    const hit = raycaster.intersectObjects(pickables, false)[0];
    const selection = hit ? hit.object.userData.selection as Exclude<LayerSelection, null> : null;
    options.onSelectionChange(selection);
    if (selection?.kind === "note") {
      const note = options.notes.find((item) => item.id === selection.id);
      const clickKey = `note:${selection.id}`;
      const now = performance.now();
      if (note?.categoryId === "filesystem" && note.metadata?.entityType === "folder" && lastEntityClick?.key === clickKey && now - lastEntityClick.at < 450) {
        lastEntityClick = null;
        options.onToggleFilesystem?.(selection.id);
      } else if (note?.categoryId === "codeStructure" && codeStructureVisuals.get(note.id)?.hasChildren && lastEntityClick?.key === clickKey && now - lastEntityClick.at < 450) {
        lastEntityClick = null;
        options.onToggleCodeStructure?.(selection.id);
      } else if (note?.categoryId === "behaviorFlow" && behaviorVisuals.get(note.id)?.hasChildren && lastEntityClick?.key === clickKey && now - lastEntityClick.at < 450) {
        lastEntityClick = null;
        options.onToggleBehavior?.(selection.id);
      } else {
        lastEntityClick = { key: clickKey, at: now };
      }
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
  const animate = () => {
    frame = requestAnimationFrame(animate);
    controls.update();
    renderer.render(scene, camera);
  };
  animate();

  return () => {
    savedCamera = { position: camera.position.clone(), target: controls.target.clone() };
    cancelAnimationFrame(frame);
    observer.disconnect();
    controls.dispose();
    renderer.domElement.removeEventListener("pointerdown", onPointerDown);
    renderer.domElement.removeEventListener("pointerup", onPointerUp);
    scene.traverse((object) => {
      const mesh = object as THREE.Mesh;
      mesh.geometry?.dispose?.();
      const material = mesh.material;
      if (Array.isArray(material)) material.forEach((item) => item.dispose());
      else material?.dispose?.();
    });
    renderer.dispose();
    renderer.domElement.remove();
  };
}

export function layoutMessages(messages: LayerMessage[]): Map<string, THREE.Vector3> {
  const children = new Map<string | null, LayerMessage[]>();
  messages.forEach((message) => {
    const siblings = children.get(message.parentId);
    if (siblings) siblings.push(message);
    else children.set(message.parentId, [message]);
  });
  const positions = new Map<string, THREE.Vector3>();
  let leaf = 0;
  const place = (message: LayerMessage, depth: number): number => {
    const descendants = children.get(message.id) ?? [];
    const row = descendants.length ? average(descendants.map((child) => place(child, depth + 1))) : leaf++;
    positions.set(message.id, new THREE.Vector3(depth * -42, 0, (row - Math.max(0, leaf - 1) / 2) * 34));
    return row;
  };
  (children.get(null) ?? []).forEach((root) => place(root, 0));
  return positions;
}

export function layoutNotes(notes: KnowledgeNote[], messages: Map<string, THREE.Vector3>, categories: KnowledgeCategory[]): Map<string, THREE.Vector3> {
  const positions = new Map<string, THREE.Vector3>();
  const grouped = new Map<string, KnowledgeNote[]>();
  notes.forEach((note) => {
    const key = `${note.categoryId}:${note.messageIds.slice().sort().join(",")}`;
    const group = grouped.get(key);
    if (group) group.push(note);
    else grouped.set(key, [note]);
  });
  grouped.forEach((group) => group.forEach((note, index) => {
    const origins = note.messageIds.map((id) => messages.get(id)).filter((item): item is THREE.Vector3 => Boolean(item));
    const center = origins.length ? origins.reduce((sum, item) => sum.add(item), new THREE.Vector3()).multiplyScalar(1 / origins.length) : new THREE.Vector3();
    const angle = hash(note.id) * Math.PI * 2 + index * 2.4;
    const radius = 7 + Math.sqrt(index + 1) * 5 + Math.min(18, origins.length * 2);
    const height = visualLayerHeight(categories.find((category) => category.id === note.categoryId)?.height ?? 20);
    positions.set(note.id, new THREE.Vector3(center.x + Math.cos(angle) * radius, height, center.z + Math.sin(angle) * radius));
  }));
  return positions;
}

export function layoutCompoundHierarchy(
  notes: KnowledgeNote[],
  connections: NoteConnection[],
  expandedIds: Set<string>,
  height: number,
  mode: "filesystem" | "codeStructure" | "behaviorFlow",
): Map<string, FilesystemVisual> {
  const notesById = new Map(notes.map((note) => [note.id, note]));
  const children = new Map<string, string[]>();
  connections.forEach((connection) => {
    if (connection.relationId !== "contains" || connection.source.kind !== "note" || connection.target.kind !== "note") return;
    if (!notesById.has(connection.source.id) || !notesById.has(connection.target.id)) return;
    const current = children.get(connection.source.id);
    if (current) current.push(connection.target.id);
    else children.set(connection.source.id, [connection.target.id]);
  });
  children.forEach((ids) => ids.sort((left, right) => {
    const leftNote = notesById.get(left)!;
    const rightNote = notesById.get(right)!;
    const typeOrder = Number(leftNote.metadata?.entityType === "file") - Number(rightNote.metadata?.entityType === "file");
    return typeOrder || leftNote.title.localeCompare(rightNote.title);
  }));
  const containedIds = new Set(Array.from(children.values()).flat());

  const root = mode === "filesystem" ? notes.find((note) => note.metadata?.relativePath === ".") : undefined;
  const scriptScopeIds = mode === "codeStructure" ? notes.filter((note) => note.metadata?.symbolKind === "script").map((note) => note.id) : [];
  const topLevelCandidates = mode === "codeStructure"
    ? scriptScopeIds.length ? scriptScopeIds : notes.filter((note) => !containedIds.has(note.id)).map((note) => note.id)
    : mode === "filesystem" ? root ? children.get(root.id) ?? [] : notes.filter((note) => {
      const relativePath = String(note.metadata?.relativePath ?? "");
      return relativePath && !relativePath.includes("/");
    }).map((note) => note.id)
      : notes.filter((note) => !containedIds.has(note.id)).map((note) => note.id);
  const topFolders = mode === "filesystem" ? topLevelCandidates.filter((id) => notesById.get(id)?.metadata?.entityType === "folder") : [];
  const topLevel = (topFolders.length ? topFolders : topLevelCandidates).sort((left, right) => notesById.get(left)!.title.localeCompare(notesById.get(right)!.title));

  type Measured = { width: number; depth: number; children: string[]; columns: number; childWidth: number; childDepth: number };
  const measurements = new Map<string, Measured>();
  const measure = (noteId: string, visiting = new Set<string>()): Measured => {
    const note = notesById.get(noteId);
    const file = note?.metadata?.entityType === "file" || (mode === "codeStructure" && note?.metadata?.symbolKind !== "script" && !(children.get(noteId)?.length));
    const directChildren = expandedIds.has(noteId) && !visiting.has(noteId) ? children.get(noteId) ?? [] : [];
    if (!directChildren.length) {
      const result = { width: file ? 13 : 17, depth: file ? 7 : 9, children: [], columns: 0, childWidth: 0, childDepth: 0 };
      measurements.set(noteId, result);
      return result;
    }
    const nextVisiting = new Set(visiting).add(noteId);
    const childMeasurements = directChildren.map((childId) => measure(childId, nextVisiting));
    const columns = Math.min(4, Math.max(1, Math.ceil(Math.sqrt(directChildren.length))));
    const rows = Math.ceil(directChildren.length / columns);
    const childWidth = Math.max(...childMeasurements.map((item) => item.width));
    const childDepth = Math.max(...childMeasurements.map((item) => item.depth));
    const gap = 4;
    const result = {
      width: Math.max(24, columns * childWidth + (columns + 1) * gap),
      depth: Math.max(16, rows * childDepth + (rows + 1) * gap + 5),
      children: directChildren,
      columns,
      childWidth,
      childDepth,
    };
    measurements.set(noteId, result);
    return result;
  };
  topLevel.forEach((id) => measure(id));

  const visuals = new Map<string, FilesystemVisual>();
  const place = (noteId: string, x: number, z: number, treeDepth: number) => {
    const measured = measurements.get(noteId) ?? measure(noteId);
    const position = new THREE.Vector3(x, height + treeDepth * 1.8, z);
    visuals.set(noteId, { position, width: measured.width, depth: measured.depth, treeDepth, expanded: measured.children.length > 0, hasChildren: Boolean(children.get(noteId)?.length) });
    const gap = 4;
    measured.children.forEach((childId, index) => {
      const column = index % measured.columns;
      const row = Math.floor(index / measured.columns);
      const childX = x - measured.width / 2 + gap + measured.childWidth / 2 + column * (measured.childWidth + gap);
      const childZ = z - measured.depth / 2 + 8 + gap + measured.childDepth / 2 + row * (measured.childDepth + gap);
      place(childId, childX, childZ, treeDepth + 1);
    });
  };

  const topMeasurements = topLevel.map((id) => measurements.get(id) ?? measure(id));
  const columns = Math.min(4, Math.max(1, Math.ceil(Math.sqrt(topLevel.length))));
  const cellWidth = Math.max(18, ...topMeasurements.map((item) => item.width)) + 14;
  const cellDepth = Math.max(10, ...topMeasurements.map((item) => item.depth)) + 14;
  const rows = Math.ceil(topLevel.length / columns);
  topLevel.forEach((noteId, index) => {
    const column = index % columns;
    const row = Math.floor(index / columns);
    place(noteId, (column - (columns - 1) / 2) * cellWidth, (row - (rows - 1) / 2) * cellDepth, 0);
  });
  return visuals;
}

function addLayerPlane(scene: THREE.Scene, height: number, color: number, label: string) {
  const grid = new THREE.GridHelper(260, 26, color, color);
  grid.position.y = height;
  (grid.material as THREE.Material).transparent = true;
  (grid.material as THREE.Material).opacity = height === 0 ? 0.22 : 0.11;
  scene.add(grid);
  scene.add(createLabel(label, new THREE.Vector3(-18, height + 3, -108), `#${color.toString(16).padStart(6, "0")}`, 18));
}

function addLine(scene: THREE.Scene, source: THREE.Vector3, target: THREE.Vector3, color: number, opacity: number) {
  const geometry = new THREE.BufferGeometry().setFromPoints([source, target]);
  const material = new THREE.LineBasicMaterial({ color, transparent: true, opacity, depthWrite: false });
  scene.add(new THREE.Line(geometry, material));
}

function addArrow(scene: THREE.Scene, source: THREE.Vector3, target: THREE.Vector3, color: number) {
  const direction = target.clone().sub(source);
  const length = direction.length();
  if (length < 0.01) return;
  direction.normalize();
  scene.add(new THREE.ArrowHelper(direction, source, length, color, Math.min(5, length * 0.18), Math.min(2.4, length * 0.09)));
}

function createLabel(text: string, position: THREE.Vector3, color: string, fontSize: number, compact = false): THREE.Sprite {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d")!;
  canvas.width = 512;
  canvas.height = 64;
  const renderedText = preview(text, 34);
  context.font = `600 ${fontSize * 2}px Inter, sans-serif`;
  const backgroundWidth = compact ? Math.min(456, Math.max(150, context.measureText(renderedText).width + 42)) : 476;
  const backgroundX = (canvas.width - backgroundWidth) / 2;
  context.fillStyle = compact ? "rgba(255, 255, 255, 0.86)" : "rgba(248, 246, 241, 0.9)";
  context.strokeStyle = "rgba(111, 111, 106, 0.24)";
  context.lineWidth = 2;
  context.beginPath();
  context.roundRect(backgroundX, 7, backgroundWidth, 50, 12);
  context.fill();
  context.stroke();
  context.fillStyle = compact ? "#26313a" : color;
  context.textAlign = "center";
  context.fillText(renderedText, 256, 42);
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(canvas), transparent: true, depthWrite: false }));
  sprite.position.copy(position);
  sprite.scale.set(compact ? 35 : 46, compact ? 4.4 : 5.75, 1);
  return sprite;
}

function addEntityRectangle(
  scene: THREE.Scene,
  pickables: THREE.Mesh[],
  position: THREE.Vector3,
  color: number,
  selection: Exclude<LayerSelection, null>,
  selected: boolean,
  style?: { width: number; depth: number; expanded: boolean; nested: boolean; file: boolean },
) {
  const width = style?.width ?? (selected ? 18 : 16);
  const depth = style?.depth ?? (selected ? 10.5 : 9);
  const height = style ? (style.expanded ? 0.75 : style.file ? 0.85 : 1.15) : selected ? 2.2 : 1.35;
  const geometry = new THREE.BoxGeometry(width, height, depth);
  const opacity = style?.expanded ? selected ? 0.28 : 0.17 : selected ? 0.64 : style ? 0.46 : 0.34;
  const fill = new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthWrite: false });
  const mesh = new THREE.Mesh(geometry, fill);
  mesh.position.copy(position);
  mesh.userData.selection = selection;
  scene.add(mesh);
  pickables.push(mesh);

  const edges = new THREE.LineSegments(
    new THREE.EdgesGeometry(geometry),
    new THREE.LineBasicMaterial({ color: selected ? 0x173746 : style?.expanded ? 0x315f66 : color, transparent: true, opacity: selected ? 1 : style?.expanded ? 0.96 : 0.82 }),
  );
  edges.position.copy(position);
  scene.add(edges);
}

function referencePosition(reference: KnowledgeReference, messages: Map<string, THREE.Vector3>, notes: Map<string, THREE.Vector3>) {
  return reference.kind === "message" ? messages.get(reference.id) : notes.get(reference.id);
}
function parseColor(color: string) { return Number.parseInt(color.replace("#", ""), 16); }
function lightenColor(color: number, amount: number) { return new THREE.Color(color).lerp(new THREE.Color(0xffffff), amount).getHex(); }
export function visualLayerHeight(height: number) { return height * LAYER_SPACING_SCALE; }
function preview(value: string, length: number) { const compact = value.replace(/\s+/g, " ").trim(); return compact.length > length ? `${compact.slice(0, length - 1)}…` : compact; }
function average(values: number[]) { return values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length); }
function hash(value: string) { let result = 0; for (let index = 0; index < value.length; index += 1) result = (result * 31 + value.charCodeAt(index)) >>> 0; return (result % 10000) / 10000; }
