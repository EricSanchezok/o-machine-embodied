/**
 * Observation View (`observation/view/viewer_client_script.ts`) — Browser HTML and Three.js
 * 60 FPS Cinema Camera Gimbal + avatar/mob/bed FX script served by `observation/view/viewer.ts`.
 *
 * Responsibility: Build the standalone HTML document injected into `prismarine-viewer` tabs,
 * including proper GPU Geometry/Material/Texture disposal when pooled FX objects leave the scene.
 * Non-responsibility: Does NOT start HTTP/Socket.IO servers, query Mineflayer, or touch CDP.
 */

import {appearanceScript} from "./appearance.js";
import {horizonScript} from "./horizon_mesh.js";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/** The companion addColumn and removeColumn loops in the same MIT viewer
 * hard-code 0..255. Bind both to the connected dimension, including negative Y. */
export async function viewerEntry(minY = -64, height = 384): Promise<string> {
  if (
    !Number.isSafeInteger(minY) ||
    !Number.isSafeInteger(height) ||
    minY % 16 ||
    height % 16 ||
    height <= 0 ||
    height > 4096
  )
    throw Error("Invalid world dimensions.");
  const source = await readFile(require.resolve("prismarine-viewer/public/index.js"), "utf8");
  const loops = /for\(let (\w+)=0;\1<256;\1\+=16\)/g;
  if (source.match(loops)?.length !== 2) throw Error("Unexpected viewer height loops.");
  // viewer/index.js in prismarine-viewer 1.33.0 (MIT) recursively schedules its
  // render function. Retain that function for on-demand headless draws. The
  // interactive viewer continues using its own native animation loop.
  const scheduler = /window\.requestAnimationFrame\((\w+)\)/g;
  if (source.match(scheduler)?.length !== 1) throw Error("Unexpected viewer frame loop.");
  // Each WorldRenderer worker loads the full Minecraft registry and every nearby
  // column. A single on-demand camera can share one mesh worker. Leave the
  // parallel animation path in interactive tabs intact.
  const workers = /(WorldRenderer:class\{constructor\(\w+,\w+=)4(\)\{this\.sectionMeshs=)/g;
  if (source.match(workers)?.length !== 1) throw Error("Unexpected viewer worker pool.");
  return source
    .replace(workers, '$1(window.__omClientId==="vision_cdp"?1:4)$2')
    .replace(loops, "for(let $1=" + minY + ";$1<" + (minY + height) + ";$1+=16)")
    .replace(
      scheduler,
      '(window.__omClientId==="vision_cdp"?(window.__omDraw=$1):window.requestAnimationFrame($1))',
    );
}

export function buildCustomIndexHtml(): string {
  return `<!DOCTYPE html>
<html>
  <head>
    <title>O-Machine Minecraft 3D Viewer</title>
    <style type="text/css">
      html { overflow: hidden; }
      html, body { height: 100%; margin: 0; padding: 0; background: #0b1020; }
      canvas { height: 100%; width: 100%; font-size: 0; margin: 0; padding: 0; transition: filter 0.35s ease; }
    </style>
    <script type="text/javascript">
      // Ensure every browser tab carries a unique clientId so SSE cinema stream & Socket.IO match 1:1.
      (function ensureClientId() {
        var params = new URLSearchParams(window.location.search || '');
        if (!params.get('clientId')) {
          params.set('clientId', 'tab_' + Math.random().toString(36).slice(2, 10));
          var next = window.location.pathname + '?' + params.toString();
          try { window.history.replaceState(null, '', next); } catch (e) {}
        }
        window.__omClientId = params.get('clientId');
      })();

      // A connected socket alone does not guarantee a drawn scene.
      if (window.__omClientId === 'vision_cdp') {
        const NativeWorker = window.Worker;
        const columns = new Set();
        ${appearanceScript}
        window.__omPortrait = drawAppearance;
        ${horizonScript}
        const pending = new Map();
        let meshSequence = 0;
        const meshed = new Set();
        let captureMeshes;
        function finishSection(key, through) {
          // A missing neighbour replies immediately, even if its real column
          // is already in the queue. Each receipt covers only earlier work.
          if (through >= pending.get(key)) pending.delete(key);
          const waiting = captureMeshes?.waiting;
          if (waiting && through >= waiting.get(key)) waiting.delete(key);
        }
        window.Worker = class extends NativeWorker {
          constructor(...args) {
            super(...args);
            this.addEventListener('message', ({data}) => {
              if (data.type === 'sectionFinished') finishSection(data.key, data.processedSequence);
              if (data.type === 'geometry') {
                window.__omMeshReady = true;
                if (data.geometry.positions.length) meshed.add(data.key);
                else meshed.delete(data.key);
              }
            });
          }
          postMessage(data, ...rest) {
            if (data.type === 'chunk') {
              const column = data.x + ',' + data.z;
              if (!columns.has(column)) captureMeshes = undefined;
              columns.add(column);
            }
            if (data.type === 'unloadChunk') columns.delete(data.x + ',' + data.z);
            if (data.type === 'reset') { columns.clear(); pending.clear(); meshed.clear(); captureMeshes = undefined; }
            if (data.type === 'dirty') {
              const key = [data.x, data.y, data.z].map(n => Math.floor(n / 16) * 16).join(',');
              if (data.value) {
                data.meshSequence = ++meshSequence;
                pending.set(key, meshSequence);
              } else {
                finishSection(key, Infinity);
                meshed.delete(key);
              }
            }
            return super.postMessage(data, ...rest);
          }
        };
        window.__omCapture = (id, shot) => {
          const request = window.__omRequested;
          const scene = window.__omScene;
          if (!scene || !request || request.captureId !== id || !meshed.size || !window.__omDraw) return false;
          const p = request.eyePos;
          if (!columns.has(Math.floor(p.x/16)*16 + ',' + Math.floor(p.z/16)*16)) return false;
          const local = k => {
            const [x,y,z] = k.split(',').map(Number);
            return Math.abs(x + 8 - p.x) <= 24 && Math.abs(z + 8 - p.z) <= 24 &&
              Math.abs(y + 8 - p.y) <= 24;
          };
          // Wait for local work outstanding at the start of this exposure.
          // New columns change coverage. Later edits must not starve the shot.
          if (captureMeshes?.id !== id) {
            captureMeshes = { id, waiting: new Map([...pending].filter(([key]) => local(key))) };
          }
          if (captureMeshes.waiting.size || ![...meshed].some(local)) return false;
          if (!scene.children.some(obj => obj.material?.map?.image?.src?.includes('/textures/'))) return false;
          const source = document.querySelector('canvas');
          if (!source || source.width !== shot.width || source.height !== shot.height) return false;
          const gl = source.getContext('webgl2') || source.getContext('webgl');
          if (!gl || gl.isContextLost()) return false;

          const started = performance.now();
          let terrain;
          try { terrain = paintHorizon(request, scene, columns, window.__omSkyRgb); }
          catch { paintHorizon({}, scene, columns); }
          const horizonMs = performance.now() - started;
          const target = document.createElement('canvas');
          const {left, top, width, height} = shot.clip;
          target.width = width;
          target.height = height;
          const verify = Boolean(shot.verifyHorizon && terrain?.sections);
          const crop = target.getContext('2d', {willReadFrequently: verify});
          crop.filter = source.style.filter || 'none';
          // The page compositor may still show a previous pose. Copy the WebGL
          // buffer before yielding, while this exact draw owns its pixels.
          function draw() {
            request.applied = null;
            window.__omDraw();
            crop.drawImage(source, left, top, width, height, 0, 0, width, height);
          }
          if (verify) terrain.visible = drawWithHorizonCheck(draw, crop);
          else draw();
          if (!request.applied || gl.isContextLost()) return false;
          const encodeStart = performance.now();
          const jpeg = target.toDataURL('image/jpeg', shot.quality).split(',')[1];
          if (!jpeg) return false;
          return {
            ...request.applied, jpeg, columns: columns.size, terrain,
            horizonMs, jpegMs: performance.now() - encodeStart
          };
        };
      }

      // Hook WebGL clearColor/clear before prismarine-viewer boots so hardcoded 'lightblue' sky
      // reflects true Minecraft dawn / day / sunset / night / storm atmosphere.
      window.__omSkyRgb = [0.53, 0.78, 0.98];
      window.__omApplyAtmosphere = function(state) {
        if (!state) return;
        if (Array.isArray(state.skyRgb) && state.skyRgb.length === 3) {
          window.__omSkyRgb = state.skyRgb;
        }
        var c = document.querySelector('canvas');
        if (c && typeof state.canvasFilter === 'string') {
          c.style.filter = state.canvasFilter;
        }
      };
      (function patchWebGlSky() {
        function wrap(proto) {
          if (!proto || !proto.clear || !proto.clearColor || proto.__omPatched) return;
          var origClearColor = proto.clearColor;
          var origClear = proto.clear;
          proto.clearColor = function(r, g, b, a) {
            var s = window.__omSkyRgb;
            if (s && s.length === 3) {
              return origClearColor.call(this, s[0], s[1], s[2], a);
            }
            return origClearColor.call(this, r, g, b, a);
          };
          proto.clear = function(mask) {
            var s = window.__omSkyRgb;
            if (s && s.length === 3 && (mask & this.COLOR_BUFFER_BIT)) {
              origClearColor.call(this, s[0], s[1], s[2], 1.0);
            }
            return origClear.call(this, mask);
          };
          proto.__omPatched = true;
        }
        if (typeof WebGLRenderingContext !== 'undefined') wrap(WebGLRenderingContext.prototype);
        if (typeof WebGL2RenderingContext !== 'undefined') wrap(WebGL2RenderingContext.prototype);
      })();

      // 60 FPS Cinema Camera Gimbal + GPU-clean pooled FX renderer.
      (function installCinemaGimbal() {
        var gimbal = {
          frame: null,
          rxPerfMs: 0,
          lastRenderMs: 0,
          hasState: false,
          curEye: { x: 0, y: 0, z: 0 },
          curLook: { x: 0, y: 0, z: 0 },
          curYaw: 0,
          curPitch: 0,
          lastMode: null,
          modeBlendRemaining: 0
        };
        window.__omGimbal = gimbal;

        function disposeObject3D(obj) {
          if (!obj) return;
          var disposeOne = function(node) {
            if (!node) return;
            if (node.geometry && typeof node.geometry.dispose === 'function') {
              try { node.geometry.dispose(); } catch (e) {}
            }
            var mats = Array.isArray(node.material)
              ? node.material
              : (node.material ? [node.material] : []);
            for (var i = 0; i < mats.length; i++) {
              var m = mats[i];
              if (!m) continue;
              if (m.map && typeof m.map.dispose === 'function') {
                try { m.map.dispose(); } catch (e) {}
              }
              if (typeof m.dispose === 'function') {
                try { m.dispose(); } catch (e) {}
              }
            }
          };
          if (typeof obj.traverse === 'function') {
            obj.traverse(disposeOne);
          } else {
            disposeOne(obj);
          }
        }

        function lerpAngleJs(from, to, alpha) {
          var diff = (to - from) % (2 * Math.PI);
          if (diff > Math.PI) diff -= 2 * Math.PI;
          if (diff < -Math.PI) diff += 2 * Math.PI;
          return from + diff * alpha;
        }

        function expK(dt, tau) {
          if (tau <= 0 || dt <= 0) return 1;
          return 1 - Math.exp(-dt / tau);
        }

        function lookAngles(eye, target) {
          var dx = target.x - eye.x;
          var dy = target.y - eye.y;
          var dz = target.z - eye.z;
          var horiz = Math.hypot(dx, dz) || 0.0001;
          return { yaw: Math.atan2(-dx, -dz), pitch: Math.atan2(dy, horiz) };
        }

        function applyGimbal(camera) {
          var f = gimbal.frame;
          if (!f || !camera) return;
          var now = performance.now();
          var dt = gimbal.lastRenderMs > 0 ? Math.min(0.1, Math.max(0.001, (now - gimbal.lastRenderMs) / 1000)) : 0.016;
          gimbal.lastRenderMs = now;

          if (f.instant || !gimbal.hasState) {
            gimbal.curEye = { x: f.eyePos.x, y: f.eyePos.y, z: f.eyePos.z };
            if (f.lookAt) {
              gimbal.curLook = { x: f.lookAt.x, y: f.lookAt.y, z: f.lookAt.z };
            } else {
              gimbal.curLook = {
                x: f.eyePos.x - Math.sin(f.yaw) * 4,
                y: f.eyePos.y + Math.sin(f.pitch) * 4,
                z: f.eyePos.z - Math.cos(f.yaw) * 4
              };
            }
            gimbal.curYaw = f.yaw;
            gimbal.curPitch = f.pitch;
            gimbal.hasState = true;
            gimbal.lastMode = f.mode;
            gimbal.modeBlendRemaining = 0;
            camera.position.set(gimbal.curEye.x, gimbal.curEye.y, gimbal.curEye.z);
            camera.rotation.set(gimbal.curPitch, gimbal.curYaw, 0, 'ZYX');
            if (f.captureId) {
              if (f.horizon && camera.far < 2304) { camera.far=2304; camera.updateProjectionMatrix(); }
              f.applied = { captureId: f.captureId, aspect: camera.aspect, verticalFov: camera.fov };
            }
            camera.matrixWorldNeedsUpdate = true;
            return;
          }

          if (gimbal.lastMode && gimbal.lastMode !== f.mode) {
            gimbal.modeBlendRemaining = 0.75;
            gimbal.lastMode = f.mode;
          }
          if (gimbal.modeBlendRemaining > 0) {
            gimbal.modeBlendRemaining = Math.max(0, gimbal.modeBlendRemaining - dt);
          }

          if (f.mode === 'orbit_overview' && f.orbit) {
            var sinceRx = (now - gimbal.rxPerfMs) / 1000;
            var angle = f.orbit.startAngle + (f.orbit.elapsedSec + sinceRx) * f.orbit.omega;
            var desiredEye = {
              x: f.orbit.center.x + Math.cos(angle) * f.orbit.radius,
              y: f.orbit.center.y + f.orbit.height,
              z: f.orbit.center.z + Math.sin(angle) * f.orbit.radius
            };
            var desiredLook = {
              x: f.orbit.center.x,
              y: f.orbit.center.y + 1.5,
              z: f.orbit.center.z
            };
            var kOrbit = gimbal.modeBlendRemaining > 0 ? expK(dt, 0.24) : expK(dt, 0.05);
            gimbal.curEye.x += (desiredEye.x - gimbal.curEye.x) * kOrbit;
            gimbal.curEye.y += (desiredEye.y - gimbal.curEye.y) * kOrbit;
            gimbal.curEye.z += (desiredEye.z - gimbal.curEye.z) * kOrbit;
            gimbal.curLook.x += (desiredLook.x - gimbal.curLook.x) * kOrbit;
            gimbal.curLook.y += (desiredLook.y - gimbal.curLook.y) * kOrbit;
            gimbal.curLook.z += (desiredLook.z - gimbal.curLook.z) * kOrbit;
            var ang = lookAngles(gimbal.curEye, gimbal.curLook);
            gimbal.curYaw = ang.yaw;
            gimbal.curPitch = ang.pitch;
          } else if (f.mode === 'third_person' || f.mode === 'overview') {
            var kPos = expK(dt, 0.22);
            var kLook = expK(dt, 0.14);
            gimbal.curEye.x += (f.eyePos.x - gimbal.curEye.x) * kPos;
            gimbal.curEye.y += (f.eyePos.y - gimbal.curEye.y) * kPos;
            gimbal.curEye.z += (f.eyePos.z - gimbal.curEye.z) * kPos;
            if (f.lookAt) {
              gimbal.curLook.x += (f.lookAt.x - gimbal.curLook.x) * kLook;
              gimbal.curLook.y += (f.lookAt.y - gimbal.curLook.y) * kLook;
              gimbal.curLook.z += (f.lookAt.z - gimbal.curLook.z) * kLook;
              var ang3 = lookAngles(gimbal.curEye, gimbal.curLook);
              gimbal.curYaw = ang3.yaw;
              gimbal.curPitch = ang3.pitch;
            }
          } else {
            var kFpPos = expK(dt, 0.055);
            var kFpRot = expK(dt, 0.095);
            gimbal.curEye.x += (f.eyePos.x - gimbal.curEye.x) * kFpPos;
            gimbal.curEye.y += (f.eyePos.y - gimbal.curEye.y) * kFpPos;
            gimbal.curEye.z += (f.eyePos.z - gimbal.curEye.z) * kFpPos;
            gimbal.curYaw = lerpAngleJs(gimbal.curYaw, f.yaw, kFpRot);
            gimbal.curPitch += (f.pitch - gimbal.curPitch) * kFpRot;
            gimbal.curLook = {
              x: gimbal.curEye.x - Math.sin(gimbal.curYaw) * 4,
              y: gimbal.curEye.y + Math.sin(gimbal.curPitch) * 4,
              z: gimbal.curEye.z - Math.cos(gimbal.curYaw) * 4
            };
          }

          camera.position.set(gimbal.curEye.x, gimbal.curEye.y, gimbal.curEye.z);
          camera.rotation.set(gimbal.curPitch, gimbal.curYaw, 0, 'ZYX');
          camera.matrixWorldNeedsUpdate = true;
        }

        var fx = {
          root: null,
          gearRig: null,
          rightHandPivot: null,
          weaponMeshes: {},
          shieldMesh: null,
          slashRing: null,
          hitFlash: null,
          hitPos: null,
          arrowGroup: null,
          arrowStreak: null,
          sleepRig: null,
          sleepTorso: null,
          zzzSprites: [],
          mobGroup: null,
          mobPool: {},
          tagGroup: null,
          tagPool: {},
          bedGroup: null,
          bedPool: {},
          lastFxMs: 0,
          hasPos: false,
          curPos: { x: 0, y: 0, z: 0 },
          curYaw: 0,
          lastSwingSeq: 0,
          swingTimer: 0,
          slashTimer: 0,
          hitTimer: 0,
          lastShotSeq: 0,
          arrowFlight: null
        };
        window.__omFx = fx;

        function makeBox(T, w, h, d, color, extra) {
          var matOpts = Object.assign({ color: color }, extra || {});
          return new T.Mesh(new T.BoxGeometry(w, h, d), new T.MeshBasicMaterial(matOpts));
        }

        function makeNametagSprite(T, username) {
          var c = document.createElement('canvas');
          c.width = 256;
          c.height = 52;
          var ctx = c.getContext('2d');
          ctx.clearRect(0, 0, 256, 52);
          ctx.font = '600 24px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
          var tw = Math.min(228, Math.max(76, ctx.measureText(username).width + 26));
          var rx = (256 - tw) / 2;
          ctx.fillStyle = 'rgba(10, 14, 24, 0.56)';
          ctx.beginPath();
          var r = 8;
          ctx.moveTo(rx + r, 6);
          ctx.lineTo(rx + tw - r, 6);
          ctx.quadraticCurveTo(rx + tw, 6, rx + tw, 6 + r);
          ctx.lineTo(rx + tw, 46 - r);
          ctx.quadraticCurveTo(rx + tw, 46, rx + tw - r, 46);
          ctx.lineTo(rx + r, 46);
          ctx.quadraticCurveTo(rx, 46, rx, 46 - r);
          ctx.lineTo(rx, 6 + r);
          ctx.quadraticCurveTo(rx, 6, rx + r, 6);
          ctx.closePath();
          ctx.fill();
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillStyle = '#f8fafc';
          ctx.fillText(username, 128, 27);
          var tex = new T.CanvasTexture(c);
          var mat = new T.SpriteMaterial({
            map: tex,
            transparent: true,
            depthWrite: false,
            alphaTest: 0.01
          });
          var sp = new T.Sprite(mat);
          sp.__omOwned = true;
          sp.scale.set(1.52, 0.31, 1);
          return sp;
        }

        function makeZombieFaceMat(T) {
          var c = document.createElement('canvas');
          c.width = 64;
          c.height = 64;
          var ctx = c.getContext('2d');
          ctx.fillStyle = '#567d46';
          ctx.fillRect(0, 0, 64, 64);
          ctx.fillStyle = '#476939';
          ctx.fillRect(0, 0, 64, 10);
          ctx.fillRect(8, 12, 8, 8);
          ctx.fillRect(48, 16, 8, 8);
          ctx.fillStyle = '#648f52';
          ctx.fillRect(16, 8, 16, 8);
          ctx.fillRect(40, 48, 16, 8);
          ctx.fillStyle = '#141f11';
          ctx.fillRect(8, 28, 16, 10);
          ctx.fillRect(40, 28, 16, 10);
          ctx.fillStyle = '#3c5930';
          ctx.fillRect(26, 36, 12, 8);
          ctx.fillStyle = '#25381e';
          ctx.fillRect(20, 48, 24, 8);
          var faceTex = new T.CanvasTexture(c);
          faceTex.magFilter = T.NearestFilter;
          faceTex.minFilter = T.NearestFilter;
          var greenMat = new T.MeshBasicMaterial({ color: 0x4f753f });
          var darkGreenMat = new T.MeshBasicMaterial({ color: 0x426334 });
          var faceMat = new T.MeshBasicMaterial({ map: faceTex });
          return [greenMat, greenMat, darkGreenMat, darkGreenMat, greenMat, faceMat];
        }

        function makeCreeperFaceMat(T) {
          var c = document.createElement('canvas');
          c.width = 64;
          c.height = 64;
          var ctx = c.getContext('2d');
          ctx.fillStyle = '#4ea844';
          ctx.fillRect(0, 0, 64, 64);
          var shades = ['#3e8e35', '#68be5e', '#8bd480', '#387e30'];
          for (var py = 0; py < 8; py++) {
            for (var px = 0; px < 8; px++) {
              if ((px * 7 + py * 13) % 3 === 0) {
                ctx.fillStyle = shades[(px + py * 3) % shades.length];
                ctx.fillRect(px * 8, py * 8, 8, 8);
              }
            }
          }
          ctx.fillStyle = '#0d140c';
          ctx.fillRect(8, 16, 16, 16);
          ctx.fillRect(40, 16, 16, 16);
          ctx.fillRect(24, 32, 16, 12);
          ctx.fillRect(16, 40, 32, 12);
          ctx.fillRect(16, 48, 8, 12);
          ctx.fillRect(40, 48, 8, 12);
          var faceTex = new T.CanvasTexture(c);
          faceTex.magFilter = T.NearestFilter;
          faceTex.minFilter = T.NearestFilter;
          var sideMat = new T.MeshBasicMaterial({ color: 0x4ea844 });
          var topMat = new T.MeshBasicMaterial({ color: 0x5cb852 });
          var faceMat = new T.MeshBasicMaterial({ map: faceTex });
          return [sideMat, sideMat, topMat, sideMat, sideMat, faceMat];
        }

        function buildCustomMob(T, kind) {
          var g = new T.Group();
          var tintTargets = [];
          function reg(mesh) {
            if (Array.isArray(mesh.material)) {
              mesh.material.forEach(function(m) { tintTargets.push({ mat: m, base: m.color.getHex() }); });
            } else if (mesh.material && mesh.material.color) {
              tintTargets.push({ mat: mesh.material, base: mesh.material.color.getHex() });
            }
            return mesh;
          }

          var legs = [];
          var arms = [];
          if (kind === 'creeper') {
            var cHead = reg(new T.Mesh(new T.BoxGeometry(0.50, 0.50, 0.50), makeCreeperFaceMat(T)));
            cHead.position.set(0, 1.44, 0);
            var cBody = reg(makeBox(T, 0.46, 0.76, 0.28, 0x4aa140));
            cBody.position.set(0, 0.82, 0);
            var legOffsets = [[-0.13, -0.22], [0.13, -0.22], [-0.13, 0.22], [0.13, 0.22]];
            for (var li = 0; li < 4; li++) {
              var pivot = new T.Group();
              pivot.position.set(legOffsets[li][0], 0.44, legOffsets[li][1]);
              var lMesh = reg(makeBox(T, 0.22, 0.44, 0.22, li % 2 === 0 ? 0x3e8c35 : 0x4ca642));
              lMesh.position.set(0, -0.22, 0);
              pivot.add(lMesh);
              g.add(pivot);
              legs.push(pivot);
            }
            g.add(cHead, cBody);
          } else if (kind === 'skeleton' || kind === 'stray') {
            var skHead = reg(makeBox(T, 0.48, 0.48, 0.48, 0xd8d8d0));
            skHead.position.set(0, 1.66, 0);
            var skBody = reg(makeBox(T, 0.44, 0.70, 0.22, 0xc8c8be));
            skBody.position.set(0, 1.07, 0);
            var skLegL = new T.Group();
            skLegL.position.set(-0.12, 0.72, 0);
            var skLegLM = reg(makeBox(T, 0.14, 0.72, 0.14, 0xd2d2c8));
            skLegLM.position.set(0, -0.36, 0);
            skLegL.add(skLegLM);
            var skLegR = new T.Group();
            skLegR.position.set(0.12, 0.72, 0);
            var skLegRM = reg(makeBox(T, 0.14, 0.72, 0.14, 0xd2d2c8));
            skLegRM.position.set(0, -0.36, 0);
            skLegR.add(skLegRM);
            legs.push(skLegL, skLegR);
            g.add(skHead, skBody, skLegL, skLegR);
          } else {
            var zHead = reg(new T.Mesh(new T.BoxGeometry(0.50, 0.50, 0.50), makeZombieFaceMat(T)));
            zHead.position.set(0, 1.66, 0);
            var zBody = reg(makeBox(T, 0.50, 0.72, 0.26, 0x118d99));
            zBody.position.set(0, 1.06, 0);
            for (var ai = -1; ai <= 1; ai += 2) {
              var aPivot = new T.Group();
              aPivot.position.set(ai * 0.36, 1.32, 0);
              var sleeve = reg(makeBox(T, 0.22, 0.22, 0.28, 0x118d99));
              sleeve.position.set(0, 0, -0.10);
              var forearm = reg(makeBox(T, 0.22, 0.22, 0.44, 0x527a42));
              forearm.position.set(0, 0, -0.44);
              aPivot.add(sleeve, forearm);
              g.add(aPivot);
              arms.push(aPivot);
            }
            for (var zi = -1; zi <= 1; zi += 2) {
              var lPivot = new T.Group();
              lPivot.position.set(zi * 0.13, 0.72, 0);
              var pant = reg(makeBox(T, 0.23, 0.60, 0.24, 0x3b409e));
              pant.position.set(0, -0.30, 0);
              var shoe = reg(makeBox(T, 0.23, 0.12, 0.24, 0x4b5563));
              shoe.position.set(0, -0.66, 0);
              lPivot.add(pant, shoe);
              g.add(lPivot);
              legs.push(lPivot);
            }
            g.add(zHead, zBody);
          }
          g.__omTintTargets = tintTargets;
          g.__omLegs = legs;
          g.__omArms = arms;
          g.__omKind = kind;
          return g;
        }

        function buildVoxelBed(T, blanketHex) {
          var g = new T.Group();
          var legPos = [[-0.39, -0.39], [0.39, -0.39], [-0.39, 1.39], [0.39, 1.39]];
          for (var i = 0; i < 4; i++) {
            var leg = makeBox(T, 0.18, 0.22, 0.18, 0x855c33);
            leg.position.set(legPos[i][0], 0.11, legPos[i][1]);
            g.add(leg);
          }
          var frame = makeBox(T, 0.98, 0.14, 1.98, 0x9e6f3f);
          frame.position.set(0, 0.25, 0.50);
          var mattress = makeBox(T, 0.98, 0.25, 1.98, blanketHex || 0xf3f5f8);
          mattress.position.set(0, 0.445, 0.50);
          var quilt = makeBox(T, 0.99, 0.05, 1.30, 0xe2e8f0);
          quilt.position.set(0, 0.555, 0.80);
          var pillow = makeBox(T, 0.84, 0.08, 0.44, 0xffffff);
          pillow.position.set(0, 0.585, -0.18);
          g.add(frame, mattress, quilt, pillow);
          return g;
        }

        function makeSleepingSteveHeadMat(T) {
          var faceCanvas = document.createElement('canvas');
          faceCanvas.width = 64;
          faceCanvas.height = 64;
          var ctx = faceCanvas.getContext('2d');
          ctx.fillStyle = '#c89270';
          ctx.fillRect(0, 0, 64, 64);
          ctx.fillStyle = '#4a2e1b';
          ctx.fillRect(0, 0, 64, 16);
          ctx.fillRect(0, 16, 8, 8);
          ctx.fillRect(56, 16, 8, 8);
          ctx.fillStyle = '#3b2416';
          ctx.fillRect(10, 30, 16, 4);
          ctx.fillRect(38, 30, 16, 4);
          ctx.fillStyle = '#ad7757';
          ctx.fillRect(28, 36, 8, 8);
          ctx.fillStyle = '#6e4530';
          ctx.fillRect(22, 48, 20, 4);
          var faceTex = new T.CanvasTexture(faceCanvas);
          faceTex.magFilter = T.NearestFilter;
          faceTex.minFilter = T.NearestFilter;
          var hairMat = new T.MeshBasicMaterial({ color: 0x4a2e1b });
          var skinMat = new T.MeshBasicMaterial({ color: 0xc08a68 });
          var topMat = new T.MeshBasicMaterial({ map: faceTex });
          return [hairMat, hairMat, topMat, hairMat, skinMat, hairMat];
        }

        function makeZzzTexture(T) {
          var c = document.createElement('canvas');
          c.width = 64;
          c.height = 64;
          var ctx = c.getContext('2d');
          ctx.clearRect(0, 0, 64, 64);
          ctx.font = 'bold 46px sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.lineWidth = 7;
          ctx.strokeStyle = 'rgba(15, 23, 42, 0.78)';
          ctx.strokeText('Z', 32, 34);
          ctx.fillStyle = '#f8fafc';
          ctx.fillText('Z', 32, 34);
          return new T.CanvasTexture(c);
        }

        function buildWeaponGroup(T, kind, bladeColor) {
          var g = new T.Group();
          if (kind === 'sword') {
            var hilt = makeBox(T, 0.07, 0.24, 0.07, 0x5c3a21);
            hilt.position.set(0, 0.02, 0);
            var guard = makeBox(T, 0.08, 0.08, 0.34, 0x7c8594);
            guard.position.set(0, 0.16, 0);
            var blade = makeBox(T, 0.06, 0.78, 0.14, bladeColor);
            blade.position.set(0, 0.58, 0);
            var tip = makeBox(T, 0.055, 0.14, 0.09, bladeColor);
            tip.position.set(0, 1.02, 0);
            g.add(hilt, guard, blade, tip);
            g.rotation.x = -0.68;
          } else if (kind === 'bow') {
            var stave1 = makeBox(T, 0.06, 0.32, 0.06, 0x6b4423);
            stave1.position.set(0, 0.32, -0.14);
            stave1.rotation.x = 0.55;
            var staveMid = makeBox(T, 0.06, 0.34, 0.06, 0x7a4e28);
            staveMid.position.set(0, 0.06, -0.24);
            var stave2 = makeBox(T, 0.06, 0.32, 0.06, 0x6b4423);
            stave2.position.set(0, -0.20, -0.14);
            stave2.rotation.x = -0.55;
            var str = makeBox(T, 0.02, 0.88, 0.02, 0xefeadd);
            str.position.set(0, 0.06, -0.02);
            var shaft = makeBox(T, 0.035, 0.035, 0.72, 0x8b5e34);
            shaft.position.set(0, 0.06, -0.28);
            var head = makeBox(T, 0.06, 0.06, 0.12, 0xe2e8f0);
            head.position.set(0, 0.06, -0.66);
            var fletch = makeBox(T, 0.09, 0.09, 0.10, 0xf8fafc);
            fletch.position.set(0, 0.06, 0.04);
            g.add(stave1, staveMid, stave2, str, shaft, head, fletch);
          } else if (kind === 'pickaxe') {
            var handle = makeBox(T, 0.06, 0.72, 0.06, 0x6b4423);
            handle.position.set(0, 0.32, 0);
            var headTop = makeBox(T, 0.08, 0.10, 0.56, bladeColor);
            headTop.position.set(0, 0.66, 0);
            var prongA = makeBox(T, 0.075, 0.14, 0.10, bladeColor);
            prongA.position.set(0, 0.56, -0.26);
            var prongB = makeBox(T, 0.075, 0.14, 0.10, bladeColor);
            prongB.position.set(0, 0.56, 0.26);
            g.add(handle, headTop, prongA, prongB);
            g.rotation.x = -0.62;
          } else if (kind === 'axe') {
            var aHandle = makeBox(T, 0.06, 0.72, 0.06, 0x6b4423);
            aHandle.position.set(0, 0.32, 0);
            var aBlade = makeBox(T, 0.08, 0.30, 0.28, bladeColor);
            aBlade.position.set(0, 0.56, -0.14);
            g.add(aHandle, aBlade);
            g.rotation.x = -0.62;
          } else if (kind === 'torch') {
            var stick = makeBox(T, 0.08, 0.48, 0.08, 0x7c4d25);
            stick.position.set(0, 0.22, 0);
            var flame = makeBox(T, 0.11, 0.14, 0.11, 0xffc83d);
            flame.position.set(0, 0.50, 0);
            g.add(stick, flame);
            g.rotation.x = -0.35;
          }
          return g;
        }

        function ensureFxObjects(scene) {
          var T = window.THREE;
          if (!T || !scene) return false;
          if (fx.root && fx.root.parent === scene) return true;
          fx.root = new T.Group();
          fx.root.name = 'om_avatar_fx_root';

          fx.gearRig = new T.Group();
          fx.rightHandPivot = new T.Group();
          fx.rightHandPivot.position.set(0.39, 1.00, -0.16);
          fx.weaponMeshes = {
            sword_iron: buildWeaponGroup(T, 'sword', 0xe2e8f0),
            sword_diamond: buildWeaponGroup(T, 'sword', 0x38e8e0),
            sword_stone: buildWeaponGroup(T, 'sword', 0x9ca3af),
            sword_wood: buildWeaponGroup(T, 'sword', 0xb8844c),
            bow: buildWeaponGroup(T, 'bow', 0x6b4423),
            pick_iron: buildWeaponGroup(T, 'pickaxe', 0xe2e8f0),
            pick_stone: buildWeaponGroup(T, 'pickaxe', 0x9ca3af),
            pick_wood: buildWeaponGroup(T, 'pickaxe', 0xb8844c),
            axe_iron: buildWeaponGroup(T, 'axe', 0xdce4ee),
            torch: buildWeaponGroup(T, 'torch', 0xffc83d)
          };
          Object.keys(fx.weaponMeshes).forEach(function(k) {
            fx.weaponMeshes[k].visible = false;
            fx.rightHandPivot.add(fx.weaponMeshes[k]);
          });
          fx.gearRig.add(fx.rightHandPivot);

          var shield = new T.Group();
          var shieldWood = makeBox(T, 0.48, 0.88, 0.07, 0x9f7443);
          var shieldTrimTop = makeBox(T, 0.54, 0.08, 0.09, 0xcbd5e1);
          shieldTrimTop.position.set(0, 0.44, 0);
          var shieldTrimBot = makeBox(T, 0.54, 0.08, 0.09, 0xcbd5e1);
          shieldTrimBot.position.set(0, -0.44, 0);
          var shieldTrimL = makeBox(T, 0.07, 0.88, 0.09, 0xcbd5e1);
          shieldTrimL.position.set(-0.24, 0, 0);
          var shieldTrimR = makeBox(T, 0.07, 0.88, 0.09, 0xcbd5e1);
          shieldTrimR.position.set(0.24, 0, 0);
          var shieldBoss = makeBox(T, 0.16, 0.18, 0.11, 0xe2e8f0);
          shield.add(shieldWood, shieldTrimTop, shieldTrimBot, shieldTrimL, shieldTrimR, shieldBoss);
          shield.position.set(-0.42, 0.94, -0.28);
          shield.rotation.y = 0.42;
          shield.visible = false;
          fx.shieldMesh = shield;
          fx.gearRig.add(shield);
          fx.gearRig.visible = false;
          fx.root.add(fx.gearRig);

          var ringGeo = new T.RingGeometry(0.65, 1.38, 22, 1, 0.35, 2.44);
          var ringMat = new T.MeshBasicMaterial({
            color: 0xe6f8ff,
            transparent: true,
            opacity: 0,
            side: T.DoubleSide,
            depthWrite: false
          });
          fx.slashRing = new T.Mesh(ringGeo, ringMat);
          fx.slashRing.rotation.order = 'YXZ';
          fx.slashRing.visible = false;
          fx.root.add(fx.slashRing);

          fx.hitFlash = makeBox(T, 0.92, 1.92, 0.92, 0xff2222, {
            transparent: true,
            opacity: 0,
            depthWrite: false
          });
          fx.hitFlash.visible = false;
          fx.root.add(fx.hitFlash);

          var arrow = new T.Group();
          var aShaft = makeBox(T, 0.055, 0.055, 0.88, 0x8b5e34);
          var aTip = makeBox(T, 0.10, 0.10, 0.18, 0xf1f5f9);
          aTip.position.set(0, 0, 0.48);
          var aFletch = makeBox(T, 0.18, 0.18, 0.14, 0xffffff);
          aFletch.position.set(0, 0, -0.40);
          arrow.add(aShaft, aTip, aFletch);
          arrow.visible = false;
          fx.arrowGroup = arrow;
          fx.root.add(arrow);

          fx.arrowStreak = makeBox(T, 0.07, 0.07, 1.35, 0xffe066, {
            transparent: true,
            opacity: 0.72,
            depthWrite: false
          });
          fx.arrowStreak.visible = false;
          fx.root.add(fx.arrowStreak);

          var sRig = new T.Group();
          var headMat = makeSleepingSteveHeadMat(T);
          var sHead = new T.Mesh(new T.BoxGeometry(0.48, 0.48, 0.48), headMat);
          sHead.position.set(0, 0.24, -0.06);
          var sTorso = makeBox(T, 0.48, 0.24, 0.68, 0x18a2b2);
          sTorso.position.set(0, 0.13, 0.50);
          fx.sleepTorso = sTorso;
          var sArmLSleeve = makeBox(T, 0.20, 0.22, 0.28, 0x18a2b2);
          sArmLSleeve.position.set(-0.34, 0.12, 0.30);
          var sArmLHand = makeBox(T, 0.20, 0.20, 0.40, 0xc89270);
          sArmLHand.position.set(-0.34, 0.11, 0.62);
          var sArmRSleeve = makeBox(T, 0.20, 0.22, 0.28, 0x18a2b2);
          sArmRSleeve.position.set(0.34, 0.12, 0.30);
          var sArmRHand = makeBox(T, 0.20, 0.20, 0.40, 0xc89270);
          sArmRHand.position.set(0.34, 0.11, 0.62);
          var sLegL = makeBox(T, 0.22, 0.22, 0.60, 0x3b44a8);
          sLegL.position.set(-0.12, 0.12, 1.14);
          var sLegR = makeBox(T, 0.22, 0.22, 0.60, 0x3b44a8);
          sLegR.position.set(0.12, 0.12, 1.14);
          var sBootL = makeBox(T, 0.22, 0.22, 0.14, 0x52525b);
          sBootL.position.set(-0.12, 0.12, 1.50);
          var sBootR = makeBox(T, 0.22, 0.22, 0.14, 0x52525b);
          sBootR.position.set(0.12, 0.12, 1.50);
          sRig.add(sHead, sTorso, sArmLSleeve, sArmLHand, sArmRSleeve, sArmRHand, sLegL, sLegR, sBootL, sBootR);

          var zTex = makeZzzTexture(T);
          fx.zzzSprites = [];
          for (var zi = 0; zi < 3; zi++) {
            var sm = new T.SpriteMaterial({ map: zTex, transparent: true, opacity: 0, depthWrite: false });
            var sp = new T.Sprite(sm);
            sp.__omOwned = true;
            sp.scale.set(0.34, 0.34, 1);
            sRig.add(sp);
            fx.zzzSprites.push(sp);
          }
          sRig.visible = false;
          fx.sleepRig = sRig;
          fx.root.add(sRig);

          fx.mobGroup = new T.Group();
          fx.mobPool = {};
          fx.tagGroup = new T.Group();
          fx.tagPool = {};
          fx.bedGroup = new T.Group();
          fx.bedPool = {};
          fx.skinTexCache = {};
          fx.root.add(fx.mobGroup, fx.tagGroup, fx.bedGroup);

          scene.add(fx.root);
          return true;
        }

        function buildNormalizedSkinTexture(T, img) {
          var w = Math.max(64, img.naturalWidth || img.width || 64);
          var h = Math.max(32, img.naturalHeight || img.height || 64);
          var c = document.createElement('canvas');
          if (h * 2 === w) {
            c.width = w;
            c.height = w;
            var ctx = c.getContext('2d');
            ctx.imageSmoothingEnabled = false;
            ctx.clearRect(0, 0, w, w);
            ctx.drawImage(img, 0, 0);
            var s = w / 64;
            // Upgrade legacy 64x32 skins into 64x64 by mirroring right leg/arm onto left leg/arm UV islands.
            ctx.drawImage(img, 0 * s, 16 * s, 16 * s, 16 * s, 16 * s, 48 * s, 16 * s, 16 * s);
            ctx.drawImage(img, 40 * s, 16 * s, 16 * s, 16 * s, 32 * s, 48 * s, 16 * s, 16 * s);
          } else {
            c.width = w;
            c.height = h;
            var ctx2 = c.getContext('2d');
            ctx2.imageSmoothingEnabled = false;
            ctx2.clearRect(0, 0, w, h);
            ctx2.drawImage(img, 0, 0);
          }
          var tex = new T.CanvasTexture(c);
          tex.magFilter = T.NearestFilter;
          tex.minFilter = T.NearestFilter;
          tex.flipY = false;
          tex.wrapS = T.RepeatWrapping;
          tex.wrapT = T.RepeatWrapping;
          tex.needsUpdate = true;
          return tex;
        }

        function getOrLoadPlayerSkinTex(T, username, skinVer) {
          if (!username || !skinVer) return null;
          var key = username.toLowerCase() + ':' + skinVer;
          var entry = fx.skinTexCache[key];
          if (entry) return entry.tex;
          entry = { state: 'loading', tex: null };
          fx.skinTexCache[key] = entry;
          var img = new Image();
          img.crossOrigin = 'anonymous';
          img.onload = function() {
            try {
              entry.tex = buildNormalizedSkinTexture(T, img);
              entry.state = 'ready';
            } catch (e) {
              entry.state = 'error';
            }
          };
          img.onerror = function() {
            entry.state = 'error';
          };
          img.src = '/api/player-skin/' + encodeURIComponent(username) + '.png?v=' + encodeURIComponent(skinVer);
          return null;
        }

        function resolveWeaponKey(heldItem) {
          if (!heldItem) return null;
          if (heldItem === 'bow' || heldItem === 'crossbow') return 'bow';
          if (heldItem === 'diamond_sword' || heldItem === 'netherite_sword') return 'sword_diamond';
          if (heldItem === 'iron_sword' || heldItem === 'golden_sword') return 'sword_iron';
          if (heldItem === 'stone_sword') return 'sword_stone';
          if (heldItem === 'wooden_sword') return 'sword_wood';
          if (heldItem === 'iron_pickaxe' || heldItem === 'diamond_pickaxe' || heldItem === 'netherite_pickaxe') return 'pick_iron';
          if (heldItem === 'stone_pickaxe') return 'pick_stone';
          if (heldItem === 'wooden_pickaxe') return 'pick_wood';
          if (heldItem.indexOf('_axe') !== -1) return 'axe_iron';
          if (heldItem === 'torch' || heldItem === 'lantern') return 'torch';
          return null;
        }

        function updateAvatarFx(scene) {
          var f = gimbal.frame;
          var s = f && f.selfFx;
          if (!s || !ensureFxObjects(scene)) return;

          var now = performance.now();
          var dt = fx.lastFxMs > 0 ? Math.min(0.1, Math.max(0.001, (now - fx.lastFxMs) / 1000)) : 0.016;
          fx.lastFxMs = now;

          if (!fx.hasPos) {
            fx.curPos = { x: s.pos.x, y: s.pos.y, z: s.pos.z };
            fx.curYaw = s.yaw;
            fx.hasPos = true;
          } else {
            var k = expK(dt, 0.045);
            fx.curPos.x += (s.pos.x - fx.curPos.x) * k;
            fx.curPos.y += (s.pos.y - fx.curPos.y) * k;
            fx.curPos.z += (s.pos.z - fx.curPos.z) * k;
            fx.curYaw = lerpAngleJs(fx.curYaw, s.yaw, k);
          }

          var showGear = Boolean(s.visible && !s.isSleeping);
          fx.gearRig.visible = showGear;
          if (showGear) {
            fx.gearRig.position.set(fx.curPos.x, fx.curPos.y, fx.curPos.z);
            fx.gearRig.rotation.y = fx.curYaw;
            var wKey = resolveWeaponKey(s.heldItem);
            Object.keys(fx.weaponMeshes).forEach(function(k) {
              fx.weaponMeshes[k].visible = k === wKey;
            });
            fx.shieldMesh.visible = s.offhandItem === 'shield';
          }

          if (s.swingSeq && s.swingSeq !== fx.lastSwingSeq) {
            fx.lastSwingSeq = s.swingSeq;
            fx.swingTimer = 0.28;
            fx.slashTimer = 0.26;
            if (fx.slashRing) {
              var fwdX = -Math.sin(s.yaw);
              var fwdZ = -Math.cos(s.yaw);
              fx.slashRing.position.set(s.pos.x + fwdX * 0.78, s.pos.y + 1.08, s.pos.z + fwdZ * 0.78);
              fx.slashRing.rotation.set(-Math.PI / 2, s.yaw, 0);
              fx.slashRing.scale.set(0.85, 0.85, 1);
              fx.slashRing.visible = true;
            }
            if (s.swingTarget && fx.hitFlash) {
              fx.hitPos = { x: s.swingTarget.x, y: s.swingTarget.y, z: s.swingTarget.z };
              fx.hitFlash.position.set(s.swingTarget.x, s.swingTarget.y + 0.96, s.swingTarget.z);
              fx.hitTimer = 0.28;
              fx.hitFlash.visible = true;
            }
          }

          if (fx.swingTimer > 0) {
            fx.swingTimer = Math.max(0, fx.swingTimer - dt);
            var uSwing = 1 - fx.swingTimer / 0.28;
            var angle = uSwing < 0.2 ? 0.35 * (uSwing / 0.2)
              : uSwing < 0.65 ? 0.35 - 2.15 * ((uSwing - 0.2) / 0.45)
              : -1.80 * (1 - (uSwing - 0.65) / 0.35);
            fx.rightHandPivot.rotation.set(angle, 0, uSwing < 0.65 ? -0.22 * uSwing : 0);
          } else {
            fx.rightHandPivot.rotation.set(0, 0, 0);
          }

          if (fx.slashTimer > 0 && fx.slashRing) {
            fx.slashTimer = Math.max(0, fx.slashTimer - dt);
            var uSlash = 1 - fx.slashTimer / 0.26;
            fx.slashRing.material.opacity = 0.88 * (1 - uSlash);
            var sc = 0.82 + 0.52 * uSlash;
            fx.slashRing.scale.set(sc, sc, 1);
            fx.slashRing.visible = fx.slashTimer > 0;
          } else if (fx.slashRing) {
            fx.slashRing.visible = false;
          }

          if (s.shotSeq && s.shotSeq !== fx.lastShotSeq && s.shotFrom && s.shotTo) {
            fx.lastShotSeq = s.shotSeq;
            fx.arrowFlight = {
              from: { x: s.shotFrom.x, y: s.shotFrom.y, z: s.shotFrom.z },
              to: { x: s.shotTo.x, y: s.shotTo.y, z: s.shotTo.z },
              elapsed: 0,
              duration: 0.34,
              impacted: false
            };
          }

          if (fx.arrowFlight && fx.arrowGroup && fx.arrowStreak) {
            var af = fx.arrowFlight;
            af.elapsed += dt;
            var u = Math.min(1, af.elapsed / af.duration);
            var arc = Math.sin(u * Math.PI) * 0.48;
            var px = af.from.x + (af.to.x - af.from.x) * u;
            var py = af.from.y + (af.to.y - af.from.y) * u + arc;
            var pz = af.from.z + (af.to.z - af.from.z) * u;
            var uNext = Math.min(1, u + 0.06);
            var nx = af.from.x + (af.to.x - af.from.x) * uNext;
            var ny = af.from.y + (af.to.y - af.from.y) * uNext + Math.sin(uNext * Math.PI) * 0.48;
            var nz = af.from.z + (af.to.z - af.from.z) * uNext;
            fx.arrowGroup.position.set(px, py, pz);
            fx.arrowGroup.lookAt(nx, ny, nz);
            fx.arrowGroup.visible = true;

            var uPrev = Math.max(0, u - 0.14);
            var sx = af.from.x + (af.to.x - af.from.x) * uPrev;
            var sy = af.from.y + (af.to.y - af.from.y) * uPrev + Math.sin(uPrev * Math.PI) * 0.48;
            var sz = af.from.z + (af.to.z - af.from.z) * uPrev;
            fx.arrowStreak.position.set((px + sx) * 0.5, (py + sy) * 0.5, (pz + sz) * 0.5);
            fx.arrowStreak.lookAt(px, py, pz);
            fx.arrowStreak.visible = u > 0.04 && u < 0.98;

            if (u >= 0.90 && !af.impacted) {
              af.impacted = true;
              if (fx.hitFlash) {
                fx.hitPos = { x: af.to.x, y: af.to.y, z: af.to.z };
                fx.hitFlash.position.set(af.to.x, af.to.y + 0.35, af.to.z);
                fx.hitTimer = 0.32;
                fx.hitFlash.visible = true;
              }
            }
            if (af.elapsed >= af.duration) {
              fx.arrowGroup.visible = false;
              fx.arrowStreak.visible = false;
              fx.arrowFlight = null;
            }
          }

          if (fx.hitTimer > 0 && fx.hitFlash) {
            fx.hitTimer = Math.max(0, fx.hitTimer - dt);
            fx.hitFlash.material.opacity = 0.52 * (fx.hitTimer / 0.30);
            fx.hitFlash.visible = fx.hitTimer > 0;
          } else if (fx.hitFlash) {
            fx.hitFlash.visible = false;
          }

          var showSleep = Boolean(s.isSleeping && s.bedPos);
          fx.sleepRig.visible = showSleep;
          if (showSleep) {
            fx.sleepRig.position.set(s.bedPos.x, s.bedPos.y + 0.57, s.bedPos.z);
            fx.sleepRig.rotation.y = s.bedYaw || 0;
            var tSec = now / 1000;
            if (fx.sleepTorso) {
              fx.sleepTorso.scale.y = 1 + Math.sin(tSec * 2.2) * 0.06;
            }
            for (var i = 0; i < fx.zzzSprites.length; i++) {
              var sp = fx.zzzSprites[i];
              var phase = ((tSec * 0.42) + i * 0.333) % 1;
              sp.position.set(
                0.14 + Math.sin(phase * Math.PI * 2 + i) * 0.14,
                0.62 + phase * 1.45,
                -0.06 - phase * 0.12
              );
              var scZ = 0.24 + phase * 0.22;
              sp.scale.set(scZ, scZ, 1);
              sp.material.opacity = phase < 0.2 ? (phase / 0.2) * 0.92 : (1 - (phase - 0.2) / 0.8) * 0.92;
            }
          }

          var T = window.THREE;
          var activeMobIds = {};
          var mobs = Array.isArray(s.mobs) ? s.mobs : [];
          var kMob = expK(dt, 0.05);
          var tNowSec = now / 1000;
          var hitFlashCapturedByMob = false;
          for (var mi = 0; mi < mobs.length; mi++) {
            var m = mobs[mi];
            var mid = String(m.id);
            activeMobIds[mid] = true;
            var rec = fx.mobPool[mid];
            if (!rec || rec.kind !== m.name) {
              if (rec) {
                fx.mobGroup.remove(rec.mesh);
                disposeObject3D(rec.mesh);
              }
              var mesh = buildCustomMob(T, m.name);
              mesh.position.set(m.pos.x, m.pos.y, m.pos.z);
              mesh.rotation.y = m.yaw || 0;
              fx.mobGroup.add(mesh);
              rec = { kind: m.name, mesh: mesh, x: m.pos.x, y: m.pos.y, z: m.pos.z, yaw: m.yaw || 0, walkPhase: 0 };
              fx.mobPool[mid] = rec;
            }
            var dxm = m.pos.x - rec.x;
            var dzm = m.pos.z - rec.z;
            var speed = Math.hypot(dxm, dzm) / Math.max(0.016, dt);
            rec.x += (m.pos.x - rec.x) * kMob;
            rec.y += (m.pos.y - rec.y) * kMob;
            rec.z += (m.pos.z - rec.z) * kMob;
            rec.yaw = lerpAngleJs(rec.yaw, m.yaw || 0, kMob);
            rec.mesh.position.set(rec.x, rec.y, rec.z);
            rec.mesh.rotation.y = rec.yaw;

            if (speed > 0.35) {
              rec.walkPhase += dt * Math.min(12, speed * 2.2);
            }
            var swing = speed > 0.35 ? Math.sin(rec.walkPhase) * 0.55 : 0;
            var legs = rec.mesh.__omLegs || [];
            for (var li2 = 0; li2 < legs.length; li2++) {
              legs[li2].rotation.x = (li2 % 2 === 0 ? 1 : -1) * swing;
            }
            var arms = rec.mesh.__omArms || [];
            for (var ai2 = 0; ai2 < arms.length; ai2++) {
              arms[ai2].rotation.x = Math.sin(tNowSec * 3.5 + ai2) * 0.08;
            }

            var isHit = false;
            if (fx.hitTimer > 0 && fx.hitPos) {
              var hd = Math.hypot(rec.x - fx.hitPos.x, rec.z - fx.hitPos.z);
              if (hd < 2.2) {
                isHit = true;
                hitFlashCapturedByMob = true;
              }
            }
            var tints = rec.mesh.__omTintTargets || [];
            for (var ti = 0; ti < tints.length; ti++) {
              tints[ti].mat.color.setHex(isHit ? 0xff4242 : tints[ti].base);
            }
          }
          if (hitFlashCapturedByMob && fx.hitFlash) {
            fx.hitFlash.visible = false;
          }
          Object.keys(fx.mobPool).forEach(function(id) {
            if (!activeMobIds[id]) {
              fx.mobGroup.remove(fx.mobPool[id].mesh);
              disposeObject3D(fx.mobPool[id].mesh);
              delete fx.mobPool[id];
            }
          });

          var activeTags = {};
          var players = Array.isArray(s.players) ? s.players : [];
          for (var pi = 0; pi < players.length; pi++) {
            var pl = players[pi];
            var u = pl.username;
            activeTags[u] = true;
            var tagSp = fx.tagPool[u];
            if (!tagSp) {
              tagSp = makeNametagSprite(T, u);
              fx.tagGroup.add(tagSp);
              fx.tagPool[u] = tagSp;
            }
            tagSp.position.set(pl.pos.x, pl.pos.y + 2.16, pl.pos.z);
          }
          Object.keys(fx.tagPool).forEach(function(u) {
            if (!activeTags[u]) {
              fx.tagGroup.remove(fx.tagPool[u]);
              disposeObject3D(fx.tagPool[u]);
              delete fx.tagPool[u];
            }
          });

          var surfaces = s.surfaces || [];
          var pool = fx.surfacePool || (fx.surfacePool = new Map());
          var live = new Set();
          surfaces.forEach(function(face) {
            var signature = JSON.stringify(face);
            live.add(signature);
            if (pool.has(signature)) return;
            var canvas = document.createElement('canvas');
            canvas.width = face.pixels ? 128 : 512;
            canvas.height = face.pixels ? 128 : 256;
            var ctx = canvas.getContext('2d');
            if (face.pixels) {
              var rgba = Uint8ClampedArray.from(atob(face.pixels), function(c) { return c.charCodeAt(0); });
              ctx.putImageData(new ImageData(rgba,128,128),0,0);
            } else {
              ctx.fillStyle = face.color;
              ctx.fillRect(0,0,512,256);
              ctx.fillStyle = '#20180e';
              ctx.font = 'bold 48px sans-serif';
              ctx.textAlign = 'center';
              ctx.textBaseline = 'middle';
              (face.lines || []).forEach(function(line,i) {
                ctx.fillText(line,256,38 + 60*i,484);
              });
            }
            var texture = new T.CanvasTexture(canvas);
            texture.magFilter = T.NearestFilter;
            var board = new T.Mesh(new T.PlaneGeometry(face.width, face.height),
              new T.MeshBasicMaterial({map:texture,alphaTest:0.1}));
            board.position.set(face.x,face.y,face.z);
            board.rotation.set(face.pitch,face.yaw,face.rotation || 0,'YXZ');
            scene.add(board);
            pool.set(signature,board);
          });
          pool.forEach(function(board,signature) {
            if (!live.has(signature)) {
              scene.remove(board);
              disposeObject3D(board);
              pool.delete(signature);
            }
          });

          var activeBeds = {};
          var beds = Array.isArray(s.beds) ? s.beds : [];
          for (var bi = 0; bi < beds.length; bi++) {
            var b = beds[bi];
            activeBeds[b.key] = true;
            var bedMesh = fx.bedPool[b.key];
            if (!bedMesh) {
              bedMesh = buildVoxelBed(T, b.colorHex);
              fx.bedGroup.add(bedMesh);
              fx.bedPool[b.key] = bedMesh;
            }
            bedMesh.position.set(b.pos.x, b.pos.y, b.pos.z);
            bedMesh.rotation.y = b.yaw || 0;
          }
          Object.keys(fx.bedPool).forEach(function(bk) {
            if (!activeBeds[bk]) {
              fx.bedGroup.remove(fx.bedPool[bk]);
              disposeObject3D(fx.bedPool[bk]);
              delete fx.bedPool[bk];
            }
          });

          if (scene.traverse) {
            var skinnedPlayers = [];
            for (var spIdx = 0; spIdx < players.length; spIdx++) {
              if (players[spIdx] && players[spIdx].skinVer) skinnedPlayers.push(players[spIdx]);
            }
            scene.traverse(function(obj) {
              if (!obj) return;
              if (obj.isSprite && !obj.__omOwned && obj.visible) {
                obj.visible = false;
                return;
              }
              if (skinnedPlayers.length > 0 && obj.isSkinnedMesh && obj.material && obj.parent) {
                var isPlayerMesh = Boolean(
                  obj.__omPlayerSkinMesh ||
                  (obj.material.map && obj.material.map.image &&
                    String(obj.material.map.image.src || '').indexOf('steve.png') !== -1) ||
                  (obj.skeleton && obj.skeleton.bones && obj.skeleton.bones.length === 17)
                );
                if (!isPlayerMesh) return;
                var pPos = obj.parent.position;
                var bestPl = null;
                var bestDist = 1.35;
                for (var si = 0; si < skinnedPlayers.length; si++) {
                  var cand = skinnedPlayers[si];
                  var ddx = pPos.x - cand.pos.x;
                  var ddy = pPos.y - cand.pos.y;
                  var ddz = pPos.z - cand.pos.z;
                  var d = Math.sqrt(ddx * ddx + ddy * ddy + ddz * ddz);
                  if (d < bestDist) {
                    bestDist = d;
                    bestPl = cand;
                  }
                }
                if (bestPl) {
                  obj.__omPlayerSkinMesh = true;
                  var skinTex = getOrLoadPlayerSkinTex(T, bestPl.username, bestPl.skinVer);
                  if (skinTex && obj.material.map !== skinTex) {
                    obj.material.map = skinTex;
                    obj.material.needsUpdate = true;
                  }
                }
              }
            });
          }
        }

        var threeVal;
        Object.defineProperty(window, 'THREE', {
          configurable: true,
          enumerable: true,
          get: function() { return threeVal; },
          set: function(v) {
            threeVal = v;
            try {
              if (v && v.Object3D && v.Object3D.prototype && !v.Object3D.prototype.__omCinemaPatched) {
                var origUpdate = v.Object3D.prototype.updateMatrixWorld;
                v.Object3D.prototype.updateMatrixWorld = function() {
                  if (this && this.isScene && !this.__omInFx) {
                    window.__omScene = this;
                    this.__omInFx = true;
                    try { updateAvatarFx(this); } catch (e) {} finally { this.__omInFx = false; }
                  }
                  if (this && this.isPerspectiveCamera && !this.__omInGimbal) {
                    this.__omInGimbal = true;
                    try { applyGimbal(this); } finally { this.__omInGimbal = false; }
                  }
                  return origUpdate.apply(this, arguments);
                };
                v.Object3D.prototype.__omCinemaPatched = true;
              }
            } catch (e) {}
          }
        });

        function connectCameraStream() {
          var cid = encodeURIComponent(window.__omClientId || 'default');
          var es = new EventSource('/api/camera-stream?clientId=' + cid);
          es.onopen = function() { window.__omStreamReady = true; };
          es.onmessage = function(ev) {
            try {
              gimbal.frame = JSON.parse(ev.data);
              if (gimbal.frame.captureId) window.__omRequested = gimbal.frame;
              gimbal.rxPerfMs = performance.now();
            } catch (e) {}
          };
          es.onerror = function() {
            window.__omStreamReady = false;
            try { es.close(); } catch (e) {}
            setTimeout(connectCameraStream, 1000);
          };
        }
        window.addEventListener('DOMContentLoaded', connectCameraStream);
      })();

      function pollAtmosphere() {
        fetch('/api/atmosphere.json')
          .then(function(r) { return r.ok ? r.json() : null; })
          .then(function(d) { if (d) window.__omApplyAtmosphere(d); })
          .catch(function() {});
      }
      setInterval(pollAtmosphere, 1500);
      window.addEventListener('load', function() { setTimeout(pollAtmosphere, 250); });
    </script>
  </head>
  <body>
    <script type="text/javascript" src="index.js"></script>
  </body>
</html>`;
}
