// Executed inside the isolated Chromium camera. Meshes are retained between
// exposures. Only the tiles straddling a changed near footprint need recutting.
export const horizonScript = `
const surfaces = new Map(), batches = new Map();
let material;
function disposeSurface(tile) {
  if (tile.mesh) {
    tile.mesh.parent?.remove(tile.mesh);
    tile.mesh.geometry.dispose();
    tile.mesh = null;
  }
}
function paintHorizon(frame, scene, columns, sky) {
  const T = window.THREE, data = frame.horizon;
  if (!T || !scene) return;
  if (!material) {
    material = new T.MeshBasicMaterial({vertexColors:true, side:T.DoubleSide});
    material.onBeforeCompile = shader => {
      shader.uniforms.sky = {value:new T.Vector3(...sky)};
      material.sky = shader.uniforms.sky;
      shader.fragmentShader = 'uniform vec3 sky;\\n' + shader.fragmentShader.replace(
        '#include <dithering_fragment>',
        'gl_FragColor.rgb = mix(gl_FragColor.rgb,sky,0.74*smoothstep(40.0,2100.0,gl_FragCoord.z/gl_FragCoord.w));'
      );
    };
  }
  if(material.sky && sky)material.sky.value.set(...sky);
  if (!data) {
    for (const batch of batches.values()) disposeSurface(batch);
    batches.clear();
    surfaces.clear();
    return;
  }
  for (const k of data.remove) surfaces.delete(k);
  for (const tile of data.add) surfaces.set(tile.x+','+tile.z,tile);
  // Batch distant cells by region. Keep near cells separate so a changed
  // local chunk never rebuilds an entire neighborhood.
  const active=new Map();
  for(const [k,tile] of surfaces){
    const x=tile.x*64, z=tile.z*64;
    let mask=0;
    for(let i=0;i<16;i++) if(columns.has((x+(i>>2)*16)+','+(z+(i&3)*16)))mask|=1<<i;
    if(mask===65535)continue;
    const id=tile.step<8?k:'far'+Math.floor(tile.x/4)+','+Math.floor(tile.z/4);
    if(!active.has(id))active.set(id,[]);
    active.get(id).push({tile,mask});
  }
  for(const [id,batch] of batches){
    if(!active.has(id)){disposeSurface(batch);batches.delete(id)}
  }
  for(const [id,parts] of active){
    const old=batches.get(id);
    if(old && old.parts.length===parts.length && old.parts.every((a,i)=>a.tile===parts[i].tile && a.mask===parts[i].mask))continue;
    if(old)disposeSurface(old);
    const mesh=surfaceMesh(T,parts,data.floor);
    if(mesh)scene.add(mesh);
    batches.set(id,{parts,mesh});
  }
  let drawn=0;
  for (const batch of batches.values()) if (batch.mesh?.parent === scene) drawn+=batch.parts.length;
  return {sections:drawn, outer_section_blocks:data.farthest, detail:"approximate terrain, may be incomplete or outdated"};
}
// For an explicit distant view only, compare the requested crop with and without
// the retained terrain in the same browser turn. A loaded tile behind a wall
// contributes no pixels. The presented frame always has its normal material.
function drawWithHorizonCheck(region, draw) {
  const source = document.querySelector('canvas');
  if (!source || !material) { draw(); return false; }
  const [x,y,r,b] = region;
  const left = Math.floor(x*source.width), top = Math.floor(y*source.height);
  const target = document.createElement('canvas');
  const w = target.width = Math.ceil(r*source.width)-left;
  const h = target.height = Math.ceil(b*source.height)-top;
  const ctx = target.getContext('2d', {willReadFrequently:true});
  function pixels(){
    ctx.drawImage(source,left,top,w,h,0,0,w,h);
    return new Uint32Array(ctx.getImageData(0,0,w,h).data.buffer);
  }
  let nearby;
  try {
    material.visible = false;
    draw();
    nearby = pixels();
  } finally {
    material.visible = true;
    draw();
  }
  const full = pixels();
  for(let i=0;i<full.length;i++) if(nearby[i]!==full[i]) return true;
  return false;
}

function surfaceMesh(T,parts,floor) {
  const origin=parts[0].tile;
  const p=[], c=[], ix=[];
  for(const {tile,mask} of parts){
    const dx=(tile.x-origin.x)*64,dz=(tile.z-origin.z)*64;
    const raw=atob(tile.bytes), s=tile.step, n=64/s;
    function height(i,j){
      if(i<0 || j<0 || i>=n || j>=n)return 0;
      const k=5*(i*n+j);
      return (raw.charCodeAt(k)<<8)+raw.charCodeAt(k+1);
    }
    for(let i=0;i<n;i++)for(let j=0;j<n;j++){
      const x=dx+i*s,z=dz+j*s,h=height(i,j);
      if(!h || (mask & (1<<(((i*s)>>4)*4+((j*s)>>4)))))continue;
      const k=5*(i*n+j);
      const r=raw.charCodeAt(k+2)/255,g=raw.charCodeAt(k+3)/255,b=raw.charCodeAt(k+4)/255;
      function quad(shade,...vertices){
        const first=p.length/3;
        ix.push(first,first+1,first+2,first,first+2,first+3);
        p.push(...vertices);
        for(let a=0;a<4;a++) c.push(r*shade,g*shade,b*shade);
      }
      quad(1,x,h,z,x,h,z+s,x+s,h,z+s,x+s,h,z);
      for(const sign of [-1,1]){
        const X=x+(sign>0?s:0), Z=z+(sign>0?s:0);
        const tx=height(i+sign,j)||Math.max(0,h-24);
        const tz=height(i,j+sign)||Math.max(0,h-24);
        if(tx<h)quad(0.73,X,h,z,X,h,z+s,X,tx,z+s,X,tx,z);
        if(tz<h)quad(0.86,x,h,Z,x+s,h,Z,x+s,tz,Z,x,tz,Z);
      }
    }
  }
  if(!p.length)return;
  const geo=new T.BufferGeometry();
  geo.setAttribute('position',new T.Float32BufferAttribute(p,3));
  geo.setAttribute('color',new T.Float32BufferAttribute(c,3));
  geo.setIndex(ix);
  const mesh=new T.Mesh(geo,material);
  mesh.position.set(origin.x*64,floor,origin.z*64);
  return mesh;
}
`;
