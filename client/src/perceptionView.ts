import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";

const CLEAN_CLICK_MAX_DISTANCE = 5;
const CLEAN_CLICK_MAX_DURATION_MS = 450;
const LINK_PICK_DISTANCE_PX = 18;
const NODE_DIRECT_PICK_DISTANCE_PX = 11;
const NODE_VISUAL_WIDTH = 22;
const NODE_VISUAL_HEIGHT = 8;

type CameraState = {
  position: THREE.Vector3;
  target: THREE.Vector3;
};

let lastCameraState: CameraState | null = null;

export type GraphNode = {
  id: string;
  type: string;
  metadata?: Record<string, unknown>;
  information?: Record<string, unknown>;
  position?: {
    x: number;
    y: number;
    z: number;
  };
};

export type GraphLink = {
  id: string;
  relation: string;
  source: string;
  target: string;
  metadata?: Record<string, unknown>;
  information?: Record<string, unknown>;
};

export type GraphSelection =
  | {
      kind: "node";
      id: string;
    }
  | {
      kind: "link";
      id: string;
    };

export type GraphContextMenuRequest = {
  clientX: number;
  clientY: number;
};

type PerceptionViewOptions = {
  nodes: GraphNode[];
  links: GraphLink[];
  selected: GraphSelection | null;
  onSelectionChange: (selection: GraphSelection | null) => void;
  onContextMenu: (request: GraphContextMenuRequest) => void;
};

type PointerStart = {
  x: number;
  y: number;
  time: number;
};

type LinkRenderData = {
  positions: Float32Array;
  ids: string[];
  endpoints: Map<string, Float32Array>;
};

type ScreenPoint = {
  x: number;
  y: number;
};

export function mountPerceptionView(
  container: HTMLElement,
  options: PerceptionViewOptions,
): () => void {
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setClearColor(0xf7f9fc, 1);
  container.append(renderer.domElement);

  const scene = new THREE.Scene();
  scene.fog = new THREE.FogExp2(0xf7f9fc, 0.0048);

  const camera = new THREE.PerspectiveCamera(48, 1, 0.1, 1000);
  camera.position.copy(lastCameraState?.position ?? new THREE.Vector3(0, 42, 190));

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.copy(lastCameraState?.target ?? new THREE.Vector3(0, 0, 0));
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.minDistance = 12;
  controls.maxDistance = 340;

  const layout = layoutNodes(options.nodes);
  const nodePositions = createNodePositions(options.nodes, layout);
  const linkData = createLinkPositions(options.links, layout);

  const linkGeometry = new THREE.BufferGeometry();
  linkGeometry.setAttribute("position", new THREE.BufferAttribute(linkData.positions, 3));
  const linkMaterial = new THREE.LineBasicMaterial({
    color: 0x5b6f86,
    transparent: true,
    opacity: 0.38,
    depthWrite: false,
  });
  const links = new THREE.LineSegments(linkGeometry, linkMaterial);
  scene.add(links);

  const nodeGeometry = new THREE.BufferGeometry();
  nodeGeometry.setAttribute("position", new THREE.BufferAttribute(nodePositions, 3));
  nodeGeometry.setAttribute(
    "color",
    new THREE.BufferAttribute(createNodeColors(options.nodes), 3),
  );
  const nodeMaterial = new THREE.PointsMaterial({
    size: 5,
    vertexColors: true,
    transparent: true,
    opacity: 0.95,
    sizeAttenuation: true,
  });
  const nodes = new THREE.Points(nodeGeometry, nodeMaterial);
  scene.add(nodes);

  const nodeLabels = createNodeLabels(options.nodes, layout, options.selected);
  nodeLabels.forEach((label) => scene.add(label));

  const nodeSelectionGeometry = new THREE.BufferGeometry();
  const nodeSelectionMaterial = new THREE.PointsMaterial({
    size: 8.5,
    color: 0x102030,
    sizeAttenuation: true,
    depthWrite: false,
  });
  const nodeSelectionBorder = new THREE.Points(
    nodeSelectionGeometry,
    nodeSelectionMaterial,
  );
  nodeSelectionBorder.renderOrder = 0;
  nodes.renderOrder = 1;
  nodeSelectionBorder.visible = false;
  scene.add(nodeSelectionBorder);

  const linkSelectionGeometry = new THREE.BufferGeometry();
  const linkSelectionMaterial = new THREE.LineBasicMaterial({
    color: 0x102030,
    transparent: true,
    opacity: 0.95,
  });
  const linkSelectionBorder = new THREE.LineSegments(
    linkSelectionGeometry,
    linkSelectionMaterial,
  );
  linkSelectionBorder.visible = false;
  scene.add(linkSelectionBorder);

  scene.add(new THREE.AmbientLight(0xffffff, 0.9));

  const raycaster = new THREE.Raycaster();
  raycaster.params.Points!.threshold = 10;
  const pointer = new THREE.Vector2();

  const pick = (event: PointerEvent | MouseEvent): GraphSelection | null => {
    const rect = renderer.domElement.getBoundingClientRect();
    pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointer, camera);

    const [nodeHit] = raycaster.intersectObject(nodes);
    const nodeId =
      nodeHit?.index !== undefined ? options.nodes[nodeHit.index]?.id : undefined;
    const nodeSelection: GraphSelection | null = nodeId
      ? {
          kind: "node",
          id: nodeId,
        }
      : null;
    const nodeScreenDistance =
      nodeId !== undefined
        ? screenDistanceToNode(event, renderer.domElement, camera, layout, nodeId)
        : Number.POSITIVE_INFINITY;
    const linkSelection = pickLinkByScreenDistance(event, renderer.domElement, camera, linkData);

    if (nodeSelection && nodeScreenDistance <= NODE_DIRECT_PICK_DISTANCE_PX) {
      return nodeSelection;
    }

    if (linkSelection) {
      return {
        kind: "link",
        id: linkSelection.id,
      };
    }

    return nodeSelection;
  };

  const setSelection = (selection: GraphSelection | null) => {
    if (!selection) {
      hideSelectionBorder();
      options.onSelectionChange(null);
      return;
    }

    updateSelectionBorder(selection);

    options.onSelectionChange(selection);
  };

  const hideSelectionBorder = () => {
    nodeSelectionBorder.visible = false;
    linkSelectionBorder.visible = false;
  };

  const updateSelectionBorder = (selection: GraphSelection) => {
    hideSelectionBorder();

    if (selection.kind === "node") {
      const position = layout.get(selection.id);
      if (!position) {
        return;
      }

    nodeSelectionGeometry.setAttribute(
        "position",
        new THREE.BufferAttribute(
          new Float32Array([position.x, position.y, position.z]),
          3,
        ),
      );
      nodeSelectionBorder.visible = true;
      return;
    }

    const endpoints = getLinkEndpoints(selection.id, linkData);
    if (!endpoints) {
      return;
    }

    linkSelectionGeometry.setAttribute(
      "position",
      new THREE.BufferAttribute(endpoints, 3),
    );
    linkSelectionBorder.visible = true;
  };

  if (options.selected) {
    updateSelectionBorder(options.selected);
  }

  let pointerStart: PointerStart | null = null;

  const handlePointerDown = (event: PointerEvent) => {
    if (event.button !== 0) {
      return;
    }

    pointerStart = {
      x: event.clientX,
      y: event.clientY,
      time: performance.now(),
    };
  };

  const handlePointerUp = (event: PointerEvent) => {
    if (event.button !== 0 || !pointerStart) {
      return;
    }

    const distance = Math.hypot(event.clientX - pointerStart.x, event.clientY - pointerStart.y);
    const duration = performance.now() - pointerStart.time;
    pointerStart = null;

    if (distance > CLEAN_CLICK_MAX_DISTANCE || duration > CLEAN_CLICK_MAX_DURATION_MS) {
      return;
    }

    setSelection(pick(event));
  };

  const handleContextMenu = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    options.onContextMenu({
      clientX: event.clientX,
      clientY: event.clientY,
    });
  };

  renderer.domElement.addEventListener("pointerdown", handlePointerDown);
  renderer.domElement.addEventListener("pointerup", handlePointerUp);
  renderer.domElement.addEventListener("contextmenu", handleContextMenu);

  const resizeObserver = new ResizeObserver(() => {
    const width = Math.max(container.clientWidth, 1);
    const height = Math.max(container.clientHeight, 1);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    renderer.setSize(width, height, false);
  });
  resizeObserver.observe(container);

  let animationFrame = 0;
  const animate = () => {
    animationFrame = window.requestAnimationFrame(animate);
    controls.update();
    lastCameraState = {
      position: camera.position.clone(),
      target: controls.target.clone(),
    };
    renderer.render(scene, camera);
  };
  animate();

  return () => {
    window.cancelAnimationFrame(animationFrame);
    resizeObserver.disconnect();
    renderer.domElement.removeEventListener("pointerdown", handlePointerDown);
    renderer.domElement.removeEventListener("pointerup", handlePointerUp);
    renderer.domElement.removeEventListener("contextmenu", handleContextMenu);
    lastCameraState = {
      position: camera.position.clone(),
      target: controls.target.clone(),
    };
    controls.dispose();
    nodeSelectionGeometry.dispose();
    nodeSelectionMaterial.dispose();
    nodeLabels.forEach((label) => {
      const material = label.material as THREE.SpriteMaterial;
      material.map?.dispose();
      material.dispose();
    });
    linkSelectionGeometry.dispose();
    linkSelectionMaterial.dispose();
    nodeGeometry.dispose();
    nodeMaterial.dispose();
    linkGeometry.dispose();
    linkMaterial.dispose();
    renderer.dispose();
    renderer.domElement.remove();
  };
}

function layoutNodes(nodes: GraphNode[]): Map<string, THREE.Vector3> {
  const layout = new Map<string, THREE.Vector3>();
  const radius = Math.max(14, Math.sqrt(Math.max(nodes.length, 1)) * 5.5);
  const types = Array.from(new Set(nodes.map((node) => node.type || "default"))).sort();
  const typeCenter = (types.length - 1) / 2;

  nodes.forEach((node, index) => {
    if (node.position) {
      layout.set(node.id, new THREE.Vector3(node.position.x, node.position.y, node.position.z));
      return;
    }

    const angle = (index / Math.max(nodes.length, 1)) * Math.PI * 2;
    const ring = 0.55 + (index % 5) * 0.12;
    const y = ((index % 7) - 3) * 1.2;
    const z = (types.indexOf(node.type || "default") - typeCenter) * 12;
    layout.set(
      node.id,
      new THREE.Vector3(
        Math.cos(angle) * radius * ring,
        y,
        z + Math.sin(angle) * radius * ring * 0.24,
      ),
    );
  });

  return layout;
}

function createNodeLabels(
  nodes: GraphNode[],
  layout: Map<string, THREE.Vector3>,
  selected: GraphSelection | null,
): THREE.Sprite[] {
  return nodes.map((node) => {
    const sprite = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: createNodeLabelTexture(node, selected?.kind === "node" && selected.id === node.id),
        transparent: true,
        depthWrite: false,
      }),
    );
    const position = layout.get(node.id) ?? new THREE.Vector3();
    sprite.position.copy(position);
    sprite.position.y += 3.8;
    sprite.scale.set(NODE_VISUAL_WIDTH, NODE_VISUAL_HEIGHT, 1);
    sprite.renderOrder = 2;
    return sprite;
  });
}

function createNodeLabelTexture(node: GraphNode, selected: boolean): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 320;
  canvas.height = 112;
  const context = canvas.getContext("2d");
  if (!context) {
    return new THREE.CanvasTexture(canvas);
  }

  const color = nodeTypeColor(node.type || "default");
  const text = shortLabel(nodeLabel(node));

  context.clearRect(0, 0, canvas.width, canvas.height);
  roundedRect(context, 8, 12, 304, 78, 18);
  context.fillStyle = "#ffffff";
  context.fill();
  context.lineWidth = selected ? 10 : 6;
  context.strokeStyle = selected ? "#102030" : color.getStyle();
  context.stroke();
  context.fillStyle = "#172033";
  context.font = "600 24px Inter, system-ui, sans-serif";
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.fillText(text, canvas.width / 2, 52, 268);

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
}

function roundedRect(
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  context.beginPath();
  context.moveTo(x + radius, y);
  context.lineTo(x + width - radius, y);
  context.quadraticCurveTo(x + width, y, x + width, y + radius);
  context.lineTo(x + width, y + height - radius);
  context.quadraticCurveTo(x + width, y + height, x + width - radius, y + height);
  context.lineTo(x + radius, y + height);
  context.quadraticCurveTo(x, y + height, x, y + height - radius);
  context.lineTo(x, y + radius);
  context.quadraticCurveTo(x, y, x + radius, y);
  context.closePath();
}

function shortLabel(label: string): string {
  const words = label.split(/\s+/).filter(Boolean).slice(0, 4);
  const text = words.join(" ");
  return text.length > 34 ? `${text.slice(0, 31)}...` : text;
}

function nodeLabel(node: GraphNode): string {
  const label =
    node.information?.label ??
    node.information?.name ??
    node.information?.title ??
    node.id;

  return String(label);
}

function createNodePositions(
  nodes: GraphNode[],
  layout: Map<string, THREE.Vector3>,
): Float32Array {
  const positions = new Float32Array(nodes.length * 3);

  nodes.forEach((node, index) => {
    const position = layout.get(node.id) ?? new THREE.Vector3();
    const offset = index * 3;
    positions[offset] = position.x;
    positions[offset + 1] = position.y;
    positions[offset + 2] = position.z;
  });

  return positions;
}

function createLinkPositions(
  links: GraphLink[],
  layout: Map<string, THREE.Vector3>,
): LinkRenderData {
  const validLinks = links.filter((link) => layout.has(link.source) && layout.has(link.target));
  const positions = new Float32Array(validLinks.length * 2 * 3);
  const ids: string[] = [];
  const endpoints = new Map<string, Float32Array>();

  validLinks.forEach((link, index) => {
    const source = layout.get(link.source)!;
    const target = layout.get(link.target)!;
    const offset = index * 6;
    positions[offset] = source.x;
    positions[offset + 1] = source.y;
    positions[offset + 2] = source.z;
    positions[offset + 3] = target.x;
    positions[offset + 4] = target.y;
    positions[offset + 5] = target.z;
    const linkId = link.id || `link-${index + 1}`;
    ids.push(linkId);
    endpoints.set(
      linkId,
      new Float32Array([
        source.x,
        source.y,
        source.z,
        target.x,
        target.y,
        target.z,
      ]),
    );
  });

  return { positions, ids, endpoints };
}

function getLinkEndpoints(
  linkId: string,
  linkData: Pick<LinkRenderData, "endpoints">,
): Float32Array | undefined {
  return linkData.endpoints.get(linkId);
}

function pickLinkByScreenDistance(
  event: PointerEvent | MouseEvent,
  canvas: HTMLCanvasElement,
  camera: THREE.Camera,
  linkData: Pick<LinkRenderData, "ids" | "endpoints">,
): { id: string; distance: number } | null {
  const pointerPosition = eventToCanvasPoint(event, canvas);
  let nearest: { id: string; distance: number } | null = null;

  linkData.ids.forEach((id) => {
    const endpoints = linkData.endpoints.get(id);
    if (!endpoints) {
      return;
    }

    const source = vectorToScreen(
      new THREE.Vector3(endpoints[0], endpoints[1], endpoints[2]),
      camera,
      canvas,
    );
    const target = vectorToScreen(
      new THREE.Vector3(endpoints[3], endpoints[4], endpoints[5]),
      camera,
      canvas,
    );

    if (!source || !target) {
      return;
    }

    const distance = pointToSegmentDistance(pointerPosition, source, target);
    if (distance <= LINK_PICK_DISTANCE_PX && (!nearest || distance < nearest.distance)) {
      nearest = { id, distance };
    }
  });

  return nearest;
}

function screenDistanceToNode(
  event: PointerEvent | MouseEvent,
  canvas: HTMLCanvasElement,
  camera: THREE.Camera,
  layout: Map<string, THREE.Vector3>,
  nodeId: string | undefined,
): number {
  if (!nodeId) {
    return Number.POSITIVE_INFINITY;
  }

  const position = layout.get(nodeId);
  if (!position) {
    return Number.POSITIVE_INFINITY;
  }

  const screenPosition = vectorToScreen(position, camera, canvas);
  if (!screenPosition) {
    return Number.POSITIVE_INFINITY;
  }

  const pointerPosition = eventToCanvasPoint(event, canvas);
  return Math.hypot(pointerPosition.x - screenPosition.x, pointerPosition.y - screenPosition.y);
}

function eventToCanvasPoint(
  event: PointerEvent | MouseEvent,
  canvas: HTMLCanvasElement,
): ScreenPoint {
  const rect = canvas.getBoundingClientRect();
  return {
    x: event.clientX - rect.left,
    y: event.clientY - rect.top,
  };
}

function vectorToScreen(
  vector: THREE.Vector3,
  camera: THREE.Camera,
  canvas: HTMLCanvasElement,
): ScreenPoint | null {
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) {
    return null;
  }

  const projected = vector.clone().project(camera);
  if (!Number.isFinite(projected.x) || !Number.isFinite(projected.y)) {
    return null;
  }

  return {
    x: ((projected.x + 1) / 2) * rect.width,
    y: ((-projected.y + 1) / 2) * rect.height,
  };
}

function pointToSegmentDistance(point: ScreenPoint, start: ScreenPoint, end: ScreenPoint): number {
  const segmentX = end.x - start.x;
  const segmentY = end.y - start.y;
  const segmentLengthSquared = segmentX * segmentX + segmentY * segmentY;

  if (segmentLengthSquared === 0) {
    return Math.hypot(point.x - start.x, point.y - start.y);
  }

  const projection =
    ((point.x - start.x) * segmentX + (point.y - start.y) * segmentY) /
    segmentLengthSquared;
  const t = Math.max(0, Math.min(1, projection));
  return Math.hypot(point.x - (start.x + t * segmentX), point.y - (start.y + t * segmentY));
}

function createNodeColors(nodes: GraphNode[]): Float32Array {
  const colors = new Float32Array(nodes.length * 3);

  nodes.forEach((node, index) => {
    const color = nodeTypeColor(node.type || "default");
    const offset = index * 3;
    colors[offset] = color.r;
    colors[offset + 1] = color.g;
    colors[offset + 2] = color.b;
  });

  return colors;
}

function nodeTypeColor(type: string): THREE.Color {
  const palette = [new THREE.Color(0x2878b8), new THREE.Color(0xf28f3b), new THREE.Color(0x2fbf71)];
  return palette[Math.abs(hashString(type)) % palette.length];
}

function hashString(value: string): number {
  return Array.from(value).reduce((total, character) => total + character.charCodeAt(0), 0);
}

function disposeMaterial(material: THREE.Material | THREE.Material[]): void {
  if (Array.isArray(material)) {
    material.forEach((item) => item.dispose());
    return;
  }

  material.dispose();
}
