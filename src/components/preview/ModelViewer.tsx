import { useEffect, useRef, useState } from "react";
import {
  AnimationMixer,
  Box3,
  Color,
  DirectionalLight,
  GridHelper,
  Group,
  HemisphereLight,
  Mesh,
  MeshStandardMaterial,
  NeutralToneMapping,
  PerspectiveCamera,
  RepeatWrapping,
  Scene,
  SRGBColorSpace,
  TextureLoader,
  Vector3,
  WebGLRenderer,
  type AnimationClip,
  type BufferGeometry,
  type Material,
  type Object3D,
  type Texture,
} from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { FBXLoader } from "three/examples/jsm/loaders/FBXLoader.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { MTLLoader } from "three/examples/jsm/loaders/MTLLoader.js";
import { OBJLoader } from "three/examples/jsm/loaders/OBJLoader.js";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";

import { logEvent } from "../../core/logger";
import { getLocale, msg } from "../../i18n";
import { previewFileKind } from "../../types/preview";
import { IconGrid, IconReload, IconTexture, IconWireframe } from "../ui/Icons";
import { fileExtension, formatBytes, parentFolder, parseMtllib, urlBase } from "./preview-format";

/**
 * A 3D model — OBJ (with its MTL and textures), glTF/GLB, FBX or STL — on an
 * orbit camera framed to its size, lit by a sky light and a sun, over an
 * optional grid. A texture picked from disk can be laid on every mesh, to
 * try what a bot painted on what another bot modelled.
 *
 * Loaded on demand (see FileTab): this module is what pulls three.js in.
 * The container's data-loaded / data-meshes / data-vertices / data-error
 * are what the E2E reads, since a canvas says nothing.
 */

interface LoadedModel {
  object: Object3D;
  clips: AnimationClip[];
  /** Materials named by the file that did not load. */
  missing: string[];
  /** glTF's UVs run top-down: a texture laid on it must not be flipped. */
  textureFlipY: boolean;
}

async function loadObj(url: string): Promise<LoadedModel> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  const text = await response.text();
  const loader = new OBJLoader();
  const missing: string[] = [];
  // OBJLoader takes one material set: the first library that loads. Its
  // textures resolve next to it, inside the folder main granted.
  for (const library of parseMtllib(text)) {
    try {
      const materials = await new MTLLoader().setPath(urlBase(url)).loadAsync(library);
      materials.preload();
      loader.setMaterials(materials);
      break;
    } catch (error) {
      missing.push(library);
      logEvent("warn", "preview.mtl_failed", {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { object: loader.parse(text), clips: [], missing, textureFlipY: true };
}

async function loadModel(url: string, extension: string): Promise<LoadedModel> {
  switch (extension) {
    case ".obj":
      return loadObj(url);
    case ".gltf":
    case ".glb": {
      const gltf = await new GLTFLoader().loadAsync(url);
      return { object: gltf.scene, clips: gltf.animations, missing: [], textureFlipY: false };
    }
    case ".fbx": {
      const group = await new FBXLoader().loadAsync(url);
      return { object: group, clips: group.animations, missing: [], textureFlipY: true };
    }
    case ".stl": {
      const geometry = await new STLLoader().loadAsync(url);
      const material = new MeshStandardMaterial({
        color: 0xb4b8c0,
        roughness: 0.7,
        metalness: 0.05,
        vertexColors: Boolean((geometry as BufferGeometry & { hasColors?: boolean }).hasColors),
      });
      return { object: new Mesh(geometry, material), clips: [], missing: [], textureFlipY: true };
    }
    default:
      throw new Error(extension || "?");
  }
}

function materialsOf(object: Object3D): Material[] {
  const material = (object as Mesh).material;
  if (!material) return [];
  return Array.isArray(material) ? material : [material];
}

function disposeMaterial(material: Material): void {
  for (const value of Object.values(material)) {
    if (value && typeof value === "object" && (value as Texture).isTexture) {
      (value as Texture).dispose();
    }
  }
  material.dispose();
}

/** Frees what the GPU holds for everything under `root`. */
function disposeTree(root: Object3D): void {
  const geometries = new Set<BufferGeometry>();
  const materials = new Set<Material>();
  root.traverse((child) => {
    const geometry = (child as Mesh).geometry;
    if (geometry) geometries.add(geometry);
    for (const material of materialsOf(child)) materials.add(material);
  });
  geometries.forEach((geometry) => geometry.dispose());
  materials.forEach(disposeMaterial);
}

/** A theme token as a three.js color (themes repaint the tokens). */
function tokenColor(element: Element, token: string, fallback: string): Color {
  const value = getComputedStyle(element).getPropertyValue(token).trim();
  const color = new Color(fallback);
  if (value && /^(#|rgb|hsl)/iu.test(value)) {
    color.setStyle(value);
  }
  return color;
}

/** 1, 2 or 5 times a power of ten, at least `value`: a grid of round size. */
function roundUp(value: number): number {
  const power = 10 ** Math.floor(Math.log10(Math.max(value, 1e-6)));
  for (const step of [1, 2, 5, 10]) {
    if (step * power >= value) return step * power;
  }
  return 10 * power;
}

interface Stage {
  renderer: WebGLRenderer;
  model: Object3D | null;
  grid: GridHelper | null;
  textureFlipY: boolean;
  requestRender: () => void;
}

type Status =
  | { state: "loading" }
  | { state: "ready"; meshes: number; vertices: number; hasUv: boolean; missing: string[] }
  | { state: "error"; message: string };

export default function ModelViewer({
  url,
  path,
  bytes,
  visible,
}: {
  url: string;
  path: string;
  bytes: number;
  /** On screen (the dock open): off, the scene is not drawn. */
  visible: boolean;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const stageElementRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stageRef = useRef<Stage | null>(null);
  const visibleRef = useRef(visible);
  const wireframeRef = useRef(false);
  const [status, setStatus] = useState<Status>({ state: "loading" });
  const [wireframe, setWireframe] = useState(false);
  const [gridOn, setGridOn] = useState(true);
  const [reloadKey, setReloadKey] = useState(0);
  const [texture, setTexture] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);
  const extension = fileExtension(path);

  useEffect(() => {
    const container = containerRef.current;
    const stageElement = stageElementRef.current;
    const canvas = canvasRef.current;
    if (!container || !stageElement || !canvas) {
      return;
    }
    let disposed = false;
    setStatus({ state: "loading" });
    setTexture(null);
    setNotice(null);

    let renderer: WebGLRenderer;
    try {
      renderer = new WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance" });
    } catch (error) {
      logEvent("warn", "preview.webgl_unavailable", {
        message: error instanceof Error ? error.message : String(error),
      });
      setStatus({ state: "error", message: msg.preview.model.noWebgl });
      return;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = SRGBColorSpace;
    renderer.toneMapping = NeutralToneMapping;

    const scene = new Scene();
    const camera = new PerspectiveCamera(45, 1, 0.01, 1000);
    camera.position.set(2, 1.5, 2);
    const controls = new OrbitControls(camera, canvas);
    controls.enableDamping = true;
    scene.add(new HemisphereLight(0xffffff, 0x3c4048, 1.6));
    const sun = new DirectionalLight(0xffffff, 2.2);
    scene.add(sun, sun.target);
    const pivot = new Group();
    scene.add(pivot);

    let needsRender = true;
    const requestRender = () => {
      needsRender = true;
    };
    controls.addEventListener("change", requestRender);

    const stage: Stage = { renderer, model: null, grid: null, textureFlipY: true, requestRender };
    stageRef.current = stage;
    let gridSize = 10;
    let mixer: AnimationMixer | null = null;

    const buildGrid = () => {
      const visibleBefore = stage.grid?.visible ?? true;
      if (stage.grid) {
        scene.remove(stage.grid);
        disposeTree(stage.grid);
      }
      const grid = new GridHelper(
        gridSize,
        20,
        tokenColor(container, "--border-strong", "#3a3e46"),
        tokenColor(container, "--border-subtle", "#23262c"),
      );
      grid.visible = visibleBefore;
      scene.add(grid);
      stage.grid = grid;
    };

    const paintTheme = () => {
      scene.background = tokenColor(container, "--surface-pane", "#0b0c0e");
      buildGrid();
      requestRender();
    };
    paintTheme();
    // Settings may switch the theme with the model on screen.
    const themeObserver = new MutationObserver(paintTheme);
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["style", "data-theme", "data-theme-id"],
    });

    const resize = () => {
      const width = stageElement.clientWidth;
      const height = stageElement.clientHeight;
      if (width === 0 || height === 0) {
        return;
      }
      renderer.setSize(width, height, false);
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
      requestRender();
    };
    const resizeObserver =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(resize);
    resizeObserver?.observe(stageElement);
    resize();

    let last = performance.now();
    renderer.setAnimationLoop(() => {
      const now = performance.now();
      const delta = (now - last) / 1000;
      last = now;
      if (!visibleRef.current) {
        return;
      }
      if (mixer) {
        mixer.update(delta);
        needsRender = true;
      }
      if (controls.update()) {
        needsRender = true;
      }
      if (needsRender) {
        needsRender = false;
        renderer.render(scene, camera);
      }
    });

    loadModel(url, extension)
      .then((loaded) => {
        if (disposed) {
          disposeTree(loaded.object);
          return;
        }
        const { object } = loaded;
        const box = new Box3().setFromObject(object);
        if (box.isEmpty()) {
          disposeTree(object);
          setStatus({ state: "error", message: msg.preview.model.empty });
          return;
        }
        const size = box.getSize(new Vector3());
        const center = box.getCenter(new Vector3());
        // Centered over the origin, standing on the grid.
        object.position.sub(new Vector3(center.x, box.min.y, center.z));
        pivot.add(object);
        stage.model = object;
        stage.textureFlipY = loaded.textureFlipY;

        const radius = Math.max(size.length() / 2, 1e-3);
        const distance = (radius / Math.sin((camera.fov * Math.PI) / 360)) * 1.1;
        const target = new Vector3(0, size.y / 2, 0);
        camera.near = distance / 200;
        camera.far = distance * 200;
        camera.position.copy(target).add(new Vector3(1, 0.6, 1).normalize().multiplyScalar(distance));
        camera.updateProjectionMatrix();
        controls.target.copy(target);
        controls.update();
        sun.position.copy(target).add(new Vector3(radius * 2, radius * 3, radius * 1.5));
        sun.target.position.copy(target);
        gridSize = roundUp(Math.max(size.x, size.z) * 2.5);
        buildGrid();

        if (loaded.clips.length > 0) {
          mixer = new AnimationMixer(object);
          mixer.clipAction(loaded.clips[0]).play();
        }

        let meshes = 0;
        let vertices = 0;
        let hasUv = false;
        object.traverse((child) => {
          const mesh = child as Mesh;
          if (!mesh.isMesh) return;
          meshes += 1;
          vertices += mesh.geometry.attributes.position?.count ?? 0;
          if (mesh.geometry.attributes.uv) hasUv = true;
          for (const material of materialsOf(mesh)) {
            if ("wireframe" in material) {
              (material as MeshStandardMaterial).wireframe = wireframeRef.current;
            }
          }
        });
        setStatus({ state: "ready", meshes, vertices, hasUv, missing: loaded.missing });
        requestRender();
      })
      .catch((error: unknown) => {
        if (disposed) return;
        const detail = error instanceof Error ? error.message : String(error);
        logEvent("warn", "preview.model_failed", { extension, message: detail });
        setStatus({ state: "error", message: `${msg.preview.model.failed}: ${detail}` });
      });

    return () => {
      disposed = true;
      stageRef.current = null;
      themeObserver.disconnect();
      resizeObserver?.disconnect();
      renderer.setAnimationLoop(null);
      controls.removeEventListener("change", requestRender);
      controls.dispose();
      mixer?.stopAllAction();
      disposeTree(scene);
      scene.background = null;
      renderer.dispose();
      // Chromium allows a handful of live WebGL contexts: give this one back
      // now rather than at garbage collection.
      renderer.forceContextLoss();
    };
  }, [url, extension, reloadKey]);

  useEffect(() => {
    visibleRef.current = visible;
    if (visible) stageRef.current?.requestRender();
  }, [visible]);

  useEffect(() => {
    wireframeRef.current = wireframe;
    const stage = stageRef.current;
    stage?.model?.traverse((child) => {
      for (const material of materialsOf(child)) {
        if ("wireframe" in material) {
          (material as MeshStandardMaterial).wireframe = wireframe;
        }
      }
    });
    stage?.requestRender();
  }, [wireframe, status]);

  useEffect(() => {
    const stage = stageRef.current;
    if (stage?.grid) {
      stage.grid.visible = gridOn;
      stage.requestRender();
    }
  }, [gridOn, status]);

  const applyTexture = async () => {
    const stage = stageRef.current;
    if (!stage?.model) return;
    setNotice(null);
    const picked = await window.headTerminal.system.selectFile(parentFolder(path));
    if (!picked) return;
    if (previewFileKind(picked) !== "image") {
      setNotice(msg.preview.model.textureNotImage);
      return;
    }
    setApplying(true);
    try {
      const grant = await window.headTerminal.preview.grantFile(picked);
      const map = await new TextureLoader().loadAsync(grant.url);
      const current = stageRef.current;
      if (current !== stage || !stage.model) {
        map.dispose();
        return;
      }
      map.colorSpace = SRGBColorSpace;
      map.flipY = stage.textureFlipY;
      map.wrapS = RepeatWrapping;
      map.wrapT = RepeatWrapping;
      map.anisotropy = stage.renderer.capabilities.getMaxAnisotropy();
      map.needsUpdate = true;
      const material = new MeshStandardMaterial({
        map,
        roughness: 0.85,
        metalness: 0,
        wireframe: wireframeRef.current,
      });
      const replaced = new Set<Material>();
      let hasUv = false;
      stage.model.traverse((child) => {
        const mesh = child as Mesh;
        if (!mesh.isMesh) return;
        if (mesh.geometry.attributes.uv) hasUv = true;
        for (const old of materialsOf(mesh)) replaced.add(old);
        mesh.material = material;
      });
      replaced.forEach(disposeMaterial);
      setTexture(grant.name);
      if (!hasUv) setNotice(msg.preview.model.noUv);
      stage.requestRender();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      logEvent("warn", "preview.texture_failed", { message: detail });
      setNotice(`${msg.preview.model.textureFailed} ${detail}`);
    } finally {
      setApplying(false);
    }
  };

  const ready = status.state === "ready";
  const numbers = new Intl.NumberFormat(getLocale());

  return (
    <div
      ref={containerRef}
      className="preview-model"
      data-testid="preview-model"
      data-loaded={ready ? "true" : "false"}
      data-meshes={ready ? status.meshes : undefined}
      data-vertices={ready ? status.vertices : undefined}
      data-error={status.state === "error" ? status.message : undefined}
      data-texture={texture ?? undefined}
    >
      <div className="preview-viewer-bar">
        <button
          type="button"
          className="preview-button"
          data-testid="preview-model-texture"
          title={msg.preview.model.textureHint}
          disabled={!ready || applying}
          onClick={() => void applyTexture()}
        >
          <IconTexture size={13} />
          <span>{msg.preview.model.texture}</span>
        </button>
        <button
          type="button"
          className={`preview-button${wireframe ? " preview-button--on" : ""}`}
          data-testid="preview-model-wireframe"
          aria-pressed={wireframe}
          disabled={!ready}
          onClick={() => setWireframe((value) => !value)}
        >
          <IconWireframe size={13} />
          <span>{msg.preview.model.wireframe}</span>
        </button>
        <button
          type="button"
          className={`preview-button${gridOn ? " preview-button--on" : ""}`}
          aria-pressed={gridOn}
          disabled={!ready}
          onClick={() => setGridOn((value) => !value)}
        >
          <IconGrid size={13} />
          <span>{msg.preview.model.grid}</span>
        </button>
        <button
          type="button"
          className="preview-button preview-button--icon"
          title={msg.preview.model.reload}
          aria-label={msg.preview.model.reload}
          onClick={() => setReloadKey((value) => value + 1)}
        >
          <IconReload size={13} />
        </button>
        <span className="preview-viewer-bar__info">
          {ready && (
            <span>{msg.preview.model.stats(status.meshes, numbers.format(status.vertices))}</span>
          )}
          <span>{formatBytes(bytes)}</span>
        </span>
      </div>
      {texture && (
        <p className="preview-notice preview-notice--quiet">{msg.preview.model.textureApplied(texture)}</p>
      )}
      {ready && status.missing.map((name) => (
        <p key={name} className="preview-notice">
          {msg.preview.model.materialMissing(name)}
        </p>
      ))}
      {notice && <p className="preview-notice">{notice}</p>}
      <div ref={stageElementRef} className="preview-model__stage">
        <canvas ref={canvasRef} className="preview-model__canvas" />
        {status.state === "loading" && (
          <p className="preview-placeholder preview-model__overlay">{msg.preview.model.loading}</p>
        )}
        {status.state === "error" && (
          <p className="preview-placeholder preview-model__overlay" data-testid="preview-error" role="alert">
            {status.message}
          </p>
        )}
      </div>
    </div>
  );
}
